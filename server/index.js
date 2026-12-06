/* BetterMe v2 — API + static server.
 *
 * One Node process does everything:
 *   - serves the PWA from ../public
 *   - accounts (email + password, scrypt-hashed, JWT sessions)
 *   - whole-state sync per user (see README: "Why whole-state sync?")
 *   - full data export + data/account deletion
 *
 * Config comes ONLY from environment variables:
 *   MONGODB_URI  — MongoDB Atlas connection string (set in Azure App Settings)
 *   JWT_SECRET   — long random string used to sign session tokens
 *   GOOGLE_CLIENT_ID — (optional, v2.1) OAuth 2.0 Web client ID for Google
 *                      sign-in. If unset, Google sign-in is disabled (501).
 *   ANTHROPIC_API_KEY — (optional, v2.4) enables the Muse-tab chat at
 *                      POST /api/chat. If unset, that route returns 501.
 *   RESEND_API_KEY — (optional) enables outgoing email via Resend: the
 *                      welcome email (v2.5) and, since v2.7, the 6-digit
 *                      verification code a new email/password signup must
 *                      enter before the account activates. If unset,
 *                      email verification is DISABLED and signup behaves
 *                      exactly as before (immediate account + token), so
 *                      the owner can never be locked out by an unfinished
 *                      email setup.
 *   MAIL_FROM    — (optional, v2.5) From address for the welcome email;
 *                  defaults to 'BetterMe <welcome@yuvi31.in>'.
 *   OWNER_EMAIL  — (optional, v2.6) the owner's account email. Only that
 *                  account can read GET /api/admin/users (404 for everyone
 *                  else) and sees the Users panel in Profile.
 *   AI_MODEL     — (optional, v2.4) chat model override;
 *                  defaults to claude-haiku-4-5-20251001.
 *   PORT         — set automatically by Azure; defaults to 8080 locally
 *
 * The server boots and serves the app even if MongoDB is unreachable;
 * only the /api routes need the database.
 */
'use strict';

const path = require('path');
const crypto = require('crypto');
const express = require('express');
const jwt = require('jsonwebtoken');
const { MongoClient, ObjectId } = require('mongodb');

const PORT = process.env.PORT || 8080;
const MONGODB_URI = process.env.MONGODB_URI || '';
const DB_NAME = process.env.MONGODB_DB || 'betterme';
// v2.6: the owner's account email. Only this account can read
// GET /api/admin/users, and /api/me reports isOwner for it. While unset,
// nobody is the owner and the admin route 404s for everyone.
const OWNER_EMAIL = (process.env.OWNER_EMAIL || '').trim().toLowerCase();

// If JWT_SECRET is missing we fall back to an ephemeral one so the app can
// still run locally — tokens simply won't survive a restart. Set it in Azure.
let JWT_SECRET = process.env.JWT_SECRET || '';
if (!JWT_SECRET) {
  JWT_SECRET = crypto.randomBytes(32).toString('hex');
  console.warn('[betterme] JWT_SECRET not set — using an ephemeral secret. Sessions will reset on restart.');
}
if (!MONGODB_URI) {
  console.warn('[betterme] MONGODB_URI not set — API routes will return 503 until it is configured.');
}

/* ---------------- MongoDB (lazy, retrying) ---------------- */

let db = null;
let dbPromise = null;

function getDb() {
  if (db) return Promise.resolve(db);
  if (!MONGODB_URI) return Promise.reject(new Error('MONGODB_URI not configured'));
  if (!dbPromise) {
    const client = new MongoClient(MONGODB_URI, { serverSelectionTimeoutMS: 8000 });
    dbPromise = client.connect()
      .then(() => {
        db = client.db(DB_NAME);
        // One account per email, one state doc per user, one account per
        // username (v2.4). The username index is partial so legacy accounts
        // created before usernames existed (no username field) don't collide.
        return Promise.all([
          db.collection('users').createIndex({ email: 1 }, { unique: true }),
          db.collection('users').createIndex(
            { username: 1 },
            { unique: true, partialFilterExpression: { username: { $type: 'string' } } }
          ).catch((e) => { console.warn('[betterme] username index:', e.message); }),
        ]).then(() => db);
      })
      .catch((err) => { dbPromise = null; throw err; });
  }
  return dbPromise;
}

/* ---------------- Password hashing (scrypt, built into Node) ---------------- */

function hashPassword(password) {
  return new Promise((resolve, reject) => {
    const salt = crypto.randomBytes(16).toString('hex');
    crypto.scrypt(password, salt, 64, (err, key) => {
      if (err) return reject(err);
      resolve(salt + ':' + key.toString('hex'));
    });
  });
}

function verifyPassword(password, stored) {
  return new Promise((resolve, reject) => {
    const [salt, hex] = String(stored).split(':');
    if (!salt || !hex) return resolve(false);
    crypto.scrypt(password, salt, 64, (err, key) => {
      if (err) return reject(err);
      const expected = Buffer.from(hex, 'hex');
      resolve(expected.length === key.length && crypto.timingSafeEqual(expected, key));
    });
  });
}

/* ---------------- App + middleware ---------------- */

const app = express();
app.use(express.json({ limit: '8mb' })); // states can carry user photos (data URLs) since v2.4

// Attach req.db, or 503 if the database isn't reachable yet.
async function withDb(req, res, next) {
  try {
    req.db = await getDb();
    next();
  } catch (err) {
    res.status(503).json({ error: 'Database unavailable. Check MONGODB_URI on the server.' });
  }
}

// Require a valid JWT; attaches req.user = { id, email }.
function requireAuth(req, res, next) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : '';
  if (!token) return res.status(401).json({ error: 'Not logged in.' });
  try {
    const payload = jwt.verify(token, JWT_SECRET);
    req.user = { id: payload.sub, email: payload.email };
    next();
  } catch (err) {
    res.status(401).json({ error: 'Session expired. Please log in again.' });
  }
}

function signToken(user) {
  return jwt.sign({ sub: String(user._id), email: user.email }, JWT_SECRET, { expiresIn: '30d' });
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/* ---------------- Usernames + phone (v2.4) ----------------
 * Every account has a unique, IMMUTABLE username, bound to the account at
 * creation (email signup, or the claim step after a first Google sign-in).
 * No route in this server ever updates a user's username after it is set. */

const USERNAME_RE = /^[a-z][a-z0-9_.]{2,19}$/; // 3–20 chars, starts with a letter

function cleanUsername(raw) {
  return String(raw || '').trim().toLowerCase();
}
function validUsername(u) {
  return USERNAME_RE.test(u);
}
function cleanPhone(raw) {
  return String(raw || '').replace(/[\s()-]/g, '');
}
function validPhone(p) {
  return /^\+?\d{10,15}$/.test(p);
}
async function usernameTaken(db, username) {
  const found = await db.collection('users').findOne({ username }, { projection: { _id: 1 } });
  return !!found;
}
function dupKeyField(err) {
  if (!err || err.code !== 11000) return null;
  if (err.keyPattern && err.keyPattern.username) return 'username';
  if (err.keyPattern && err.keyPattern.email) return 'email';
  const msg = String(err.message || '');
  if (/username/.test(msg)) return 'username';
  if (/email/.test(msg)) return 'email';
  return null;
}

/* ---------------- Welcome email (v2.5) ----------------
 * Fire-and-forget greeting sent ONLY when a brand-new account is created:
 * a successful email signup, or a successful Google username-claim that
 * completes a first sign-in. Never sent on login.
 *
 * Sent through Resend's HTTP API with the global fetch — no new
 * dependency. Gated on RESEND_API_KEY: while it is unset this is a silent
 * no-op. Nothing here is awaited by the auth routes and every failure is
 * swallowed, so a broken mail provider can never break or delay signup. */

const RESEND_API_KEY = process.env.RESEND_API_KEY || '';
const MAIL_FROM = process.env.MAIL_FROM || 'BetterMe <welcome@yuvi31.in>';

function sendWelcomeEmail(user) {
  if (!RESEND_API_KEY) return; // not configured: skip silently
  try {
    const email = user && user.email ? String(user.email) : '';
    const username = user && user.username ? String(user.username) : '';
    if (!email) return;
    const who = username ? '@' + username : 'there';
    const subject = 'Welcome to BetterMe, ' + who;
    const appUrl = 'https://app.yuvi31.in';
    const steps = [
      'Set your goal — one line that points your days.',
      'Add your first block — one chunk of your day: study, gym, work.',
      'Add a habit — one small thing to repeat daily and watch the streak grow.',
    ];
    const text =
      'Welcome to BetterMe, ' + who + '\n\n' +
      'BetterMe is your personal Life OS: daily blocks, habits, time tracking, ' +
      'money and a long-range roadmap — free, private, and yours.\n\n' +
      'Your first 3 steps:\n' +
      steps.map((s, i) => (i + 1) + '. ' + s).join('\n') + '\n\n' +
      'Open your Life OS: ' + appUrl + '\n\n' +
      '— Yuvraj Gupta, developer of BetterMe\n';
    const html =
      '<div style="font-family:Arial,Helvetica,sans-serif;max-width:560px;margin:0 auto;padding:24px;color:#232320;line-height:1.6">' +
      '<h1 style="font-size:22px;margin:0 0 12px">Welcome to BetterMe, ' + who + '</h1>' +
      '<p style="margin:0 0 16px">BetterMe is your personal Life OS: daily blocks, habits, time tracking, money and a long-range roadmap — free, private, and yours.</p>' +
      '<p style="margin:0 0 8px"><b>Your first 3 steps:</b></p>' +
      '<ol style="margin:0 0 20px;padding-left:20px">' +
      steps.map((s) => '<li style="margin-bottom:6px">' + s + '</li>').join('') +
      '</ol>' +
      '<p style="margin:0 0 20px"><a href="' + appUrl + '" style="display:inline-block;background:#1A1A1A;color:#ffffff;text-decoration:none;font-weight:bold;padding:11px 22px;border-radius:999px">Open your Life OS</a></p>' +
      '<p style="margin:0;color:#676761">— Yuvraj Gupta, developer of BetterMe</p>' +
      '</div>';
    fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { 'Authorization': 'Bearer ' + RESEND_API_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: MAIL_FROM, to: email, subject, html, text }),
    }).catch(() => { /* fire-and-forget: a failed send is dropped, never surfaced */ });
  } catch (err) {
    /* never let the greeting break signup */
  }
}

/* ---------------- Email verification (v2.7) ----------------
 * New email/password signups must prove they own the address. Signup
 * creates the account in a pending state (emailVerified:false) and mails
 * a 6-digit code; POST /api/auth/verify activates the account. Only the
 * SHA-256 hash of a code is ever stored, codes expire after 10 minutes,
 * allow at most 5 attempts, and are single-use. POST /api/auth/resend
 * issues a fresh code (invalidating the old one), at most once a minute.
 *
 * The whole feature is gated on RESEND_API_KEY: with no mail provider
 * configured nobody could receive a code, so verification turns OFF and
 * signup stays immediate (EMAIL_VERIFICATION below) — the owner can
 * never be locked out by an unfinished email setup. /api/config reports
 * which mode the server is in. Accounts created before v2.7 have no
 * emailVerified field and are treated as verified (see isVerified), so
 * the upgrade locks nobody out. Google sign-ins skip the code entirely:
 * Google already verified the address. */

const EMAIL_VERIFICATION = !!RESEND_API_KEY;
const VERIFY_TTL_MS = 10 * 60 * 1000;
const VERIFY_MAX_ATTEMPTS = 5;
const VERIFY_RESEND_WAIT_MS = 60 * 1000;

function isVerified(user) {
  return !user || user.emailVerified !== false; // absent field (pre-v2.7) = verified
}

function hashVerifyCode(code) {
  return crypto.createHash('sha256').update(String(code)).digest('hex');
}

// Stores a fresh code's hash on the user doc (invalidating any previous
// code and resetting the attempt counter) and returns the plaintext code
// so the caller can email it. The plaintext is never stored.
async function issueVerifyCode(db, userId) {
  const code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
  const now = new Date();
  await db.collection('users').updateOne(
    { _id: userId },
    {
      $set: {
        verifyCodeHash: hashVerifyCode(code),
        verifyExpires: new Date(now.getTime() + VERIFY_TTL_MS),
        verifyAttempts: 0,
        verifyLastSentAt: now,
      },
    }
  );
  return code;
}

function sendVerificationEmail(email, code) {
  if (!RESEND_API_KEY) return; // not configured: skip silently
  try {
    if (!email) return;
    const subject = 'Your BetterMe verification code';
    const text =
      'Your BetterMe verification code is ' + code + '\n\n' +
      'Enter it in the app to finish creating your account. It expires in 10 minutes.\n' +
      'If you did not try to sign up for BetterMe, you can safely ignore this email.\n\n' +
      '— BetterMe\n';
    const html =
      '<div style="font-family:Arial,Helvetica,sans-serif;max-width:560px;margin:0 auto;padding:24px;color:#232320;line-height:1.6">' +
      '<h1 style="font-size:22px;margin:0 0 12px">Your BetterMe verification code</h1>' +
      '<p style="margin:0 0 16px">Enter this code in the app to finish creating your account. It expires in 10 minutes.</p>' +
      '<p style="font-size:30px;font-weight:bold;letter-spacing:8px;margin:0 0 20px">' + code + '</p>' +
      '<p style="margin:0;color:#676761">If you did not try to sign up for BetterMe, you can safely ignore this email.</p>' +
      '</div>';
    fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { 'Authorization': 'Bearer ' + RESEND_API_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: MAIL_FROM, to: email, subject, html, text }),
    }).catch(() => { /* fire-and-forget: the user can always request a fresh code */ });
  } catch (err) {
    /* never let email trouble break signup */
  }
}

// Short-lived token that authorises exactly one thing: the username
// claim step for this email. Issued by Google sign-in (carries the
// Google subject), by email verification, and by v2.7 signups/logins
// that still owe a username (via:'email').
function signSetupToken(email, googleSub) {
  const claims = { purpose: 'claim-username', email };
  if (googleSub) claims.googleSub = googleSub;
  else claims.via = 'email';
  return jwt.sign(claims, JWT_SECRET, { expiresIn: '15m' });
}

/* ---------------- Auth ---------------- */

/* v2.7: signup is step 1 of 2 — email + password ONLY. The username and
 * (optional) phone are collected later, in the claim step, once the
 * email is proven. With verification on, the account starts pending and
 * NO session token is issued until POST /api/auth/verify succeeds. */
app.post('/api/auth/signup', withDb, async (req, res) => {
  const email = String(req.body.email || '').trim().toLowerCase();
  const password = String(req.body.password || '');
  if (!EMAIL_RE.test(email)) return res.status(400).json({ error: 'Enter a valid email address.' });
  if (password.length < 8) return res.status(400).json({ error: 'Password must be at least 8 characters.' });
  try {
    const existing = await req.db.collection('users').findOne({ email });
    if (existing) return res.status(409).json({ error: 'An account with this email already exists. Log in instead.' });
    const user = {
      email,
      passHash: await hashPassword(password),
      emailVerified: !EMAIL_VERIFICATION, // pending until the code is entered (when verification is on)
      plan: 'free',          // subscription status lives here (free / pro)
      settings: {},          // account-level settings live here
      createdAt: new Date(),
    };
    const result = await req.db.collection('users').insertOne(user);
    user._id = result.insertedId;
    if (EMAIL_VERIFICATION) {
      const code = await issueVerifyCode(req.db, user._id);
      sendVerificationEmail(email, code);
      return res.status(201).json({ needsVerification: true, email });
    }
    // Verification off (no mail provider configured): the account is
    // active immediately, exactly as before v2.7 — but it still owes a
    // username, so the claim step comes next for the client.
    res.status(201).json({
      token: signToken(user),
      needsUsername: true,
      setupToken: signSetupToken(email, null),
      email: user.email, username: null, phone: null, plan: user.plan,
    });
  } catch (err) {
    const dup = dupKeyField(err);
    if (dup === 'email') return res.status(409).json({ error: 'An account with this email already exists. Log in instead.' });
    console.error('[betterme] signup failed:', err.message);
    res.status(500).json({ error: 'Signup failed. Try again.' });
  }
});

/* v2.7: step 2 of signup — prove the email with the 6-digit code.
 * Success clears the code (single-use) and either returns the session
 * (account already has a username) or hands back a setup token for the
 * claim step. All failures are plain-language 400s. */
app.post('/api/auth/verify', withDb, async (req, res) => {
  const email = String(req.body.email || '').trim().toLowerCase();
  const code = String(req.body.code || '').trim();
  try {
    const users = req.db.collection('users');
    const user = await users.findOne({ email });
    if (!user || isVerified(user) || !user.verifyCodeHash) {
      return res.status(400).json({ error: 'That code is not valid anymore. Request a new code and try again.' });
    }
    if (!user.verifyExpires || new Date(user.verifyExpires).getTime() < Date.now()) {
      await users.updateOne({ _id: user._id }, { $unset: { verifyCodeHash: '', verifyExpires: '', verifyAttempts: '' } });
      return res.status(400).json({ error: 'That code has expired. Request a new one.' });
    }
    const given = Buffer.from(hashVerifyCode(code), 'hex');
    const stored = Buffer.from(String(user.verifyCodeHash), 'hex');
    const match = given.length === stored.length && crypto.timingSafeEqual(given, stored);
    if (!match) {
      const attempts = (user.verifyAttempts || 0) + 1;
      if (attempts >= VERIFY_MAX_ATTEMPTS) {
        // Too many wrong tries: the code is cancelled, a fresh one is needed.
        await users.updateOne({ _id: user._id }, { $unset: { verifyCodeHash: '', verifyExpires: '', verifyAttempts: '' } });
        return res.status(400).json({ error: 'Too many wrong tries — that code is now cancelled. Request a new code.' });
      }
      await users.updateOne({ _id: user._id }, { $set: { verifyAttempts: attempts } });
      return res.status(400).json({ error: "That code isn't right. Check it and try again." });
    }
    await users.updateOne({ _id: user._id }, {
      $set: { emailVerified: true },
      $unset: { verifyCodeHash: '', verifyExpires: '', verifyAttempts: '' },
    });
    user.emailVerified = true;
    if (!user.username) {
      return res.json({ needsUsername: true, setupToken: signSetupToken(email, null), email });
    }
    res.json({ token: signToken(user), email: user.email, username: user.username, phone: user.phone || null, plan: user.plan || 'free' });
  } catch (err) {
    console.error('[betterme] verify failed:', err.message);
    res.status(500).json({ error: 'Verification failed. Try again.' });
  }
});

/* v2.7: send a fresh verification code. Issuing one invalidates the
 * previous code and resets the attempt counter; at most one send per
 * account per minute. The answer is the same calm 200 whether or not
 * the account exists, so the route can't be used to enumerate emails. */
app.post('/api/auth/resend', withDb, async (req, res) => {
  const email = String(req.body.email || '').trim().toLowerCase();
  if (!EMAIL_VERIFICATION) return res.status(400).json({ error: 'Email verification is not switched on for this app.' });
  try {
    const user = await req.db.collection('users').findOne({ email });
    if (!user || isVerified(user)) return res.json({ ok: true });
    const last = user.verifyLastSentAt ? new Date(user.verifyLastSentAt).getTime() : 0;
    const waitMs = last + VERIFY_RESEND_WAIT_MS - Date.now();
    if (waitMs > 0) {
      return res.status(429).json({ error: 'A code was just sent. Wait a few seconds, then try again.', retryAfter: Math.ceil(waitMs / 1000) });
    }
    const code = await issueVerifyCode(req.db, user._id);
    sendVerificationEmail(email, code);
    res.json({ ok: true });
  } catch (err) {
    console.error('[betterme] resend failed:', err.message);
    res.status(500).json({ error: 'Could not send a new code. Try again.' });
  }
});

app.post('/api/auth/login', withDb, async (req, res) => {
  const email = String(req.body.email || '').trim().toLowerCase();
  const password = String(req.body.password || '');
  try {
    const user = await req.db.collection('users').findOne({ email });
    if (!user || !user.passHash || !(await verifyPassword(password, user.passHash))) {
      return res.status(401).json({ error: 'Wrong email or password.' });
    }
    if (!isVerified(user)) {
      // v2.7: the account exists but its email was never confirmed. The
      // client answers by showing the code screen (with a resend option).
      return res.status(403).json({ error: 'email_not_verified', email: user.email });
    }
    if (!user.username && user.emailVerified !== undefined) {
      // A v2.7 account that never finished the claim step (tab closed
      // mid-signup): send it back to claim rather than into a half-made
      // account. Pre-v2.7 accounts without a username are grandfathered
      // and log in exactly as before (username: null below).
      return res.json({ needsUsername: true, setupToken: signSetupToken(email, null), email: user.email });
    }
    res.json({ token: signToken(user), email: user.email, username: user.username || null, phone: user.phone || null, plan: user.plan || 'free' });
  } catch (err) {
    console.error('[betterme] login failed:', err.message);
    res.status(500).json({ error: 'Login failed. Try again.' });
  }
});

app.get('/api/me', withDb, requireAuth, async (req, res) => {
  const user = await req.db.collection('users').findOne(
    { _id: new ObjectId(req.user.id) },
    { projection: { passHash: 0, agentTokenHash: 0, verifyCodeHash: 0, verifyExpires: 0, verifyAttempts: 0, verifyLastSentAt: 0 } }
  );
  if (!user) return res.status(404).json({ error: 'Account not found.' });
  res.json({
    username: user.username || null,
    phone: user.phone || null,
    email: user.email,
    plan: user.plan || 'free',
    settings: user.settings || {},
    createdAt: user.createdAt,
    isOwner: !!OWNER_EMAIL && String(user.email || '').toLowerCase() === OWNER_EMAIL, // v2.6
  });
});

/* ---------------- Owner admin (v2.6) ----------------
 * GET /api/admin/users — the owner's user list. Deliberately
 * indistinguishable from a missing route for everyone else: without a
 * valid session it is the usual 401, and for any signed-in account whose
 * email is not OWNER_EMAIL (or while OWNER_EMAIL is unset) it is a 404.
 * lastActive is the user's state document updatedAt (stamped by every
 * PUT /api/state), falling back to the account's createdAt. */

app.get('/api/admin/users', withDb, requireAuth, async (req, res) => {
  try {
    if (!OWNER_EMAIL) return res.status(404).json({ error: 'Not found.' });
    const me = await req.db.collection('users').findOne(
      { _id: new ObjectId(req.user.id) },
      { projection: { email: 1 } }
    );
    if (!me || String(me.email || '').toLowerCase() !== OWNER_EMAIL) {
      return res.status(404).json({ error: 'Not found.' });
    }
    const usersCol = req.db.collection('users');
    const now = new Date();
    const startToday = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
    const start7d = new Date(now.getTime() - 7 * 24 * 3600 * 1000);
    const [total, today, last7d, users, states] = await Promise.all([
      usersCol.countDocuments({}),
      usersCol.countDocuments({ createdAt: { $gte: startToday } }),
      usersCol.countDocuments({ createdAt: { $gte: start7d } }),
      usersCol.find({}, { projection: { username: 1, email: 1, phone: 1, createdAt: 1 } })
        .sort({ createdAt: -1 })
        .limit(500)
        .toArray(),
      req.db.collection('states').find({}, { projection: { updatedAt: 1 } }).toArray(),
    ]);
    const activeBy = {};
    states.forEach((s) => { if (s && s.updatedAt) activeBy[String(s._id)] = s.updatedAt; });
    res.json({
      totals: { total, today, last7d },
      users: users.map((u) => {
        const created = u.createdAt ? new Date(u.createdAt) : null;
        const active = activeBy[String(u._id)] ? new Date(activeBy[String(u._id)]) : created;
        return {
          username: u.username || null,
          email: u.email,
          phone: u.phone || null,
          createdAt: created ? created.toISOString() : null,
          lastActive: active ? active.toISOString() : null,
        };
      }),
    });
  } catch (err) {
    console.error('[betterme] admin users failed:', err.message);
    res.status(500).json({ error: 'Could not load users.' });
  }
});

/* ---------------- Username availability + people search (v2.4) ---------------- */

// Public: the signup form checks availability before an account exists.
app.get('/api/users/check', withDb, async (req, res) => {
  const u = cleanUsername(req.query.u);
  if (!validUsername(u)) return res.json({ available: false, valid: false });
  const taken = await usernameTaken(req.db, u);
  res.json({ available: !taken, valid: true });
});

// Logged-in users can find each other by username. Only @username and a
// display name are exposed — never email or phone.
app.get('/api/users/search', requireAuth, withDb, async (req, res) => {
  const q = cleanUsername(req.query.q);
  if (q.length < 2) return res.json({ results: [] });
  const rx = new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
  const users = await req.db.collection('users')
    .find({ username: rx, _id: { $ne: new ObjectId(req.user.id) } }, { projection: { username: 1 } })
    .limit(10)
    .toArray();
  const results = [];
  for (const u of users) {
    let displayName = u.username;
    const doc = await req.db.collection('states').findOne({ _id: String(u._id) }, { projection: { 'state.profile': 1 } });
    const name = doc && doc.state && doc.state.profile && String(doc.state.profile.name || '').trim();
    if (name) displayName = name;
    results.push({ username: u.username, displayName });
  }
  res.json({ results });
});

/* ---------------- Whole-state sync ----------------
 * The user's entire app state (tasks, habits, check-ins, money, notes,
 * roadmap) is one JSON document. GET pulls it, PUT replaces it.
 * Simple and reliable for a single-user-per-account app; see README. */

app.get('/api/state', withDb, requireAuth, async (req, res) => {
  const doc = await req.db.collection('states').findOne({ _id: req.user.id });
  if (!doc) return res.json({ state: null, updatedAt: null, version: 0 });
  res.json({ state: doc.state, updatedAt: doc.updatedAt, version: doc.version || 1 });
});

app.put('/api/state', withDb, requireAuth, async (req, res) => {
  const state = req.body && req.body.state;
  if (!state || typeof state !== 'object' || Array.isArray(state)) {
    return res.status(400).json({ error: 'Body must be { state: <object> }.' });
  }
  const now = new Date();
  const result = await req.db.collection('states').findOneAndUpdate(
    { _id: req.user.id },
    { $set: { state, updatedAt: now }, $inc: { version: 1 } },
    { upsert: true, returnDocument: 'after' }
  );
  const doc = result && result.value ? result.value : await req.db.collection('states').findOne({ _id: req.user.id });
  res.json({ ok: true, updatedAt: now, version: doc ? doc.version : 1 });
});

/* ---------------- Export + delete (the user owns the data) ---------------- */

app.get('/api/export', withDb, requireAuth, async (req, res) => {
  const user = await req.db.collection('users').findOne(
    { _id: new ObjectId(req.user.id) },
    { projection: { passHash: 0, agentTokenHash: 0, verifyCodeHash: 0, verifyExpires: 0, verifyAttempts: 0, verifyLastSentAt: 0 } }
  );
  const doc = await req.db.collection('states').findOne({ _id: req.user.id });
  const payload = {
    exportedAt: new Date().toISOString(),
    account: user ? { email: user.email, plan: user.plan || 'free', createdAt: user.createdAt } : null,
    state: doc ? doc.state : null,
    stateUpdatedAt: doc ? doc.updatedAt : null,
  };
  res.setHeader('Content-Disposition', 'attachment; filename="betterme-export.json"');
  res.json(payload);
});

// Delete ONLY the synced life data; the login stays.
app.delete('/api/account-data', withDb, requireAuth, async (req, res) => {
  await req.db.collection('states').deleteOne({ _id: req.user.id });
  res.json({ ok: true });
});

// Delete everything: life data + the account itself.
app.delete('/api/account', withDb, requireAuth, async (req, res) => {
  await req.db.collection('states').deleteOne({ _id: req.user.id });
  await req.db.collection('users').deleteOne({ _id: new ObjectId(req.user.id) });
  res.json({ ok: true });
});

/* ---------------- Public config (v2.1) ----------------
 * The frontend uses this to decide whether to show the Google button. */

const GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID || '';

app.get('/api/config', (req, res) => {
  // v2.7: emailVerification tells the client whether signup runs the
  // 6-digit code flow (it mirrors EMAIL_VERIFICATION — on exactly when a
  // mail provider is configured).
  res.json({ googleClientId: GOOGLE_CLIENT_ID || null, emailVerification: EMAIL_VERIFICATION });
});

/* ---------------- Google sign-in (v2.1) ----------------
 * The browser gets an ID token from Google Identity Services; we verify it
 * here with Node's built-in crypto against Google's JWKS — no extra deps.
 * RS256 signature + aud/iss/exp checks, per Google's verification guidance. */

let jwksCache = { keys: null, fetchedAt: 0 };

async function fetchGoogleKeys() {
  if (jwksCache.keys && Date.now() - jwksCache.fetchedAt < 3600 * 1000) return jwksCache.keys;
  const r = await fetch('https://www.googleapis.com/oauth2/v3/certs');
  if (!r.ok) throw new Error('Could not fetch Google signing keys.');
  const j = await r.json();
  jwksCache = { keys: j.keys || [], fetchedAt: Date.now() };
  return jwksCache.keys;
}

function b64urlJson(segment) {
  let b64 = String(segment).replace(/-/g, '+').replace(/_/g, '/');
  while (b64.length % 4) b64 += '=';
  return JSON.parse(Buffer.from(b64, 'base64').toString('utf8'));
}

function b64urlBuf(segment) {
  let b64 = String(segment).replace(/-/g, '+').replace(/_/g, '/');
  while (b64.length % 4) b64 += '=';
  return Buffer.from(b64, 'base64');
}

async function verifyGoogleIdToken(idToken) {
  const parts = String(idToken || '').split('.');
  if (parts.length !== 3) throw new Error('Malformed ID token.');
  const header = b64urlJson(parts[0]);
  const payload = b64urlJson(parts[1]);
  if (header.alg !== 'RS256') throw new Error('Unexpected token algorithm.');
  const keys = await fetchGoogleKeys();
  const jwk = keys.find((k) => k.kid === header.kid);
  if (!jwk) {
    // Key rotation: refetch once before giving up.
    jwksCache = { keys: null, fetchedAt: 0 };
    const fresh = await fetchGoogleKeys();
    const retry = fresh.find((k) => k.kid === header.kid);
    if (!retry) throw new Error('Unknown signing key.');
    return verifyWithKey(retry, parts, payload);
  }
  return verifyWithKey(jwk, parts, payload);
}

function verifyWithKey(jwk, parts, payload) {
  const key = crypto.createPublicKey({ key: jwk, format: 'jwk' });
  const verifier = crypto.createVerify('RSA-SHA256');
  verifier.update(parts[0] + '.' + parts[1]);
  verifier.end();
  if (!verifier.verify(key, b64urlBuf(parts[2]))) throw new Error('Bad token signature.');
  if (payload.aud !== GOOGLE_CLIENT_ID) throw new Error('Token was issued for a different app.');
  if (payload.iss !== 'accounts.google.com' && payload.iss !== 'https://accounts.google.com') {
    throw new Error('Token was not issued by Google.');
  }
  if (!payload.exp || payload.exp * 1000 < Date.now()) throw new Error('Token has expired.');
  if (!payload.sub || !payload.email) throw new Error('Token is missing identity claims.');
  return payload;
}

// The 501 check runs BEFORE withDb so "not configured" is reported as such
// even if the database is also unreachable.
function googleConfigured(req, res, next) {
  if (!GOOGLE_CLIENT_ID) {
    return res.status(501).json({ error: 'Google sign-in is not configured on this server (GOOGLE_CLIENT_ID is not set).' });
  }
  next();
}

app.post('/api/auth/google', googleConfigured, withDb, async (req, res) => {
  const credential = String((req.body && req.body.credential) || '');
  if (!credential) return res.status(400).json({ error: 'Missing Google credential.' });
  try {
    const claims = await verifyGoogleIdToken(credential);
    const email = String(claims.email).trim().toLowerCase();
    let user = await req.db.collection('users').findOne({ email });
    if (user && !user.googleSub) {
      // Linking Google to an existing account also verifies its email:
      // Google has already proven the address belongs to this person.
      await req.db.collection('users').updateOne({ _id: user._id }, { $set: { googleSub: claims.sub, emailVerified: true } });
      user.googleSub = claims.sub;
      user.emailVerified = true;
    }
    if (!user || !user.username) {
      // v2.4: a Google account is only complete once it has a username.
      // Hand back a short-lived setup token; /api/auth/claim-username
      // finishes the job. No account document is created before that.
      // No verification code either — Google already verified the email.
      return res.json({ needsUsername: true, setupToken: signSetupToken(email, claims.sub), email });
    }
    res.json({ token: signToken(user), email: user.email, username: user.username, phone: user.phone || null, plan: user.plan || 'free' });
  } catch (err) {
    console.error('[betterme] google auth failed:', err.message);
    res.status(401).json({ error: 'Google sign-in failed. Please try again.' });
  }
});

/* Completes account creation: binds an immutable username (and an
 * optional phone) to the identity proven by a setup token. The token
 * comes from a first Google sign-in (carries the Google subject), from
 * email verification (v2.7), or from a v2.7 signup/login that still owes
 * a username. Creates the account if it doesn't exist yet (Google), or
 * claims the username for an account that does (email flow, legacy
 * Google accounts). */
app.post('/api/auth/claim-username', withDb, async (req, res) => {
  const setupToken = String((req.body && req.body.setupToken) || '');
  const username = cleanUsername(req.body && req.body.username);
  const phone = cleanPhone(req.body && req.body.phone);
  let claims;
  try {
    claims = jwt.verify(setupToken, JWT_SECRET);
    if (claims.purpose !== 'claim-username' || !claims.email || (!claims.googleSub && claims.via !== 'email')) throw new Error('bad setup token');
  } catch (err) {
    return res.status(401).json({ error: 'setup_expired', message: 'That setup step expired. Sign in again to restart it.' });
  }
  if (!validUsername(username)) {
    return res.status(400).json({ error: 'invalid_username', message: 'Username must be 3–20 characters: lowercase letters, digits, underscore or dot, starting with a letter.' });
  }
  // v2.7: phone is OPTIONAL now — validated only when actually provided.
  if (phone && !validPhone(phone)) {
    return res.status(400).json({ error: 'invalid_phone', message: 'That phone number doesn\'t look right — check it, or leave the field empty.' });
  }
  try {
    const email = String(claims.email).trim().toLowerCase();
    let user = await req.db.collection('users').findOne({ email });
    if (user && user.username) {
      // Already claimed (double-submit, or claimed earlier): just log in.
      return res.json({ token: signToken(user), email: user.email, username: user.username, phone: user.phone || null, plan: user.plan || 'free' });
    }
    if (await usernameTaken(req.db, username)) {
      return res.status(409).json({ error: 'username_taken', message: 'That username is taken. Try another.' });
    }
    if (!user) {
      user = {
        email,
        username,
        phone: phone || null,
        passHash: null,               // Google-only account; password login stays disabled until a password exists
        googleSub: claims.googleSub,
        emailVerified: true,          // Google verified the address (email-flow tokens never reach this branch)
        plan: 'free',
        settings: {},
        createdAt: new Date(),
      };
      const result = await req.db.collection('users').insertOne(user);
      user._id = result.insertedId;
    } else {
      // Account exists without a username (verified email signup, or a
      // legacy Google account): set it exactly once.
      const set = { username, phone: phone || null, emailVerified: true };
      if (claims.googleSub) set.googleSub = claims.googleSub;
      await req.db.collection('users').updateOne({ _id: user._id }, { $set: set });
      user.username = username; user.phone = set.phone; user.emailVerified = true;
    }
    sendWelcomeEmail(user); // v2.5: claim completed account creation — greet once (fire-and-forget)
    res.status(201).json({ token: signToken(user), email: user.email, username: user.username, phone: user.phone, plan: user.plan || 'free' });
  } catch (err) {
    const dup = dupKeyField(err);
    if (dup === 'username') return res.status(409).json({ error: 'username_taken', message: 'That username is taken. Try another.' });
    console.error('[betterme] claim-username failed:', err.message);
    res.status(500).json({ error: 'Could not finish sign-up. Try again.' });
  }
});

/* ---------------- AI agent tokens (v2.1) ----------------
 * A user can mint a long-lived token for THEIR OWN AI agent. Only the
 * SHA-256 hash is stored; the plaintext is returned exactly once. */

function hashAgentToken(token) {
  return crypto.createHash('sha256').update(String(token)).digest('hex');
}

app.post('/api/agent-token', withDb, requireAuth, async (req, res) => {
  const token = 'bm_' + crypto.randomBytes(24).toString('base64url');
  await req.db.collection('users').updateOne(
    { _id: new ObjectId(req.user.id) },
    { $set: { agentTokenHash: hashAgentToken(token), agentTokenCreatedAt: new Date() } }
  );
  res.status(201).json({ token });
});

app.delete('/api/agent-token', withDb, requireAuth, async (req, res) => {
  await req.db.collection('users').updateOne(
    { _id: new ObjectId(req.user.id) },
    { $unset: { agentTokenHash: '', agentTokenCreatedAt: '' } }
  );
  res.json({ ok: true });
});

/* ---------------- MCP agent connector (v2.1) ----------------
 * Minimal Model Context Protocol server over plain HTTP POST + JSON-RPC.
 * The user's own agent connects with the agent token above and can read
 * the user's state/summary and update today's task statuses. BetterMe
 * stores no agent data — the token hash is the only trace.
 *
 * Transport note: this is the simple request/response JSON-RPC POST form.
 * It does not implement the SSE half of the streamable-HTTP transport or
 * server-initiated messages; clients that require streaming may not work.
 * See README "Connect your AI agent (MCP)". */

async function requireAgent(req, res, next) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : '';
  if (!token) return res.status(401).json({ error: 'Missing agent token.' });
  try {
    req.db = await getDb();
  } catch (err) {
    return res.status(503).json({ error: 'Database unavailable. Check MONGODB_URI on the server.' });
  }
  const user = await req.db.collection('users').findOne({ agentTokenHash: hashAgentToken(token) });
  if (!user) return res.status(401).json({ error: 'Invalid agent token.' });
  req.user = { id: String(user._id), email: user.email };
  next();
}

async function loadUserState(db, userId) {
  const doc = await db.collection('states').findOne({ _id: userId });
  return doc ? doc.state : null;
}

// "Today" for agent purposes = the most recent day recorded in the state
// (the server cannot know the user's timezone; the app's latest day is it).
function latestDayKey(state) {
  const keys = Object.keys((state && state.days) || {}).sort();
  return keys.length ? keys[keys.length - 1] : null;
}

function taskStatus(t) {
  if (t.done) return 'done';
  if (t.removed) return 'removed';
  if (t.working) return 'working';
  return 'pending';
}

function summarizeState(state) {
  if (!state) return { note: 'No synced data yet. Open BetterMe and log in to create your first sync.' };
  const tk = latestDayKey(state);
  const day = tk ? state.days[tk] : null;
  const byChannel = {};
  (Array.isArray(state.money) ? state.money : []).forEach((m) => {
    const ch = byChannel[m.account] || (byChannel[m.account] = { credit: 0, debit: 0, net: 0 });
    if (m.type === 'credit') ch.credit += m.amount || 0; else ch.debit += m.amount || 0;
    ch.net = ch.credit - ch.debit;
  });
  return {
    date: tk,
    goal: state.goal || '',
    tasks: day ? day.tasks.map((t) => ({ title: t.name, mins: t.mins, status: taskStatus(t) })) : [],
    habits: (state.habits || []).map((h) => ({
      name: h.name,
      streak: h.streak || 0,
      doneOnLatestDay: day ? (day.habitsDone || []).includes(h.id) : false,
    })),
    moneyByChannel: byChannel,
  };
}

function serverMinsNow() {
  const d = new Date();
  return d.getUTCHours() * 60 + d.getUTCMinutes(); // stamps are approximate (server UTC); the app re-stamps locally on next open if needed
}

async function mcpUpdateTasks(db, userId, updates) {
  if (!Array.isArray(updates) || updates.length === 0 || updates.length > 50) {
    throw new Error('`updates` must be an array of 1–50 items.');
  }
  const doc = await db.collection('states').findOne({ _id: userId });
  if (!doc || !doc.state) throw new Error('No synced state found for this account.');
  const state = doc.state;
  const tk = latestDayKey(state);
  if (!tk || !state.days[tk]) throw new Error('No day data found in the synced state.');
  const day = state.days[tk];
  const results = [];
  for (const u of updates) {
    const title = u && typeof u.title === 'string' ? u.title.trim() : '';
    const status = u && typeof u.status === 'string' ? u.status.toLowerCase() : '';
    if (!title) { results.push({ title: (u && u.title) || null, ok: false, error: 'A non-empty string `title` is required.' }); continue; }
    if (!['working', 'done', 'removed'].includes(status)) {
      results.push({ title, ok: false, error: '`status` must be one of: working, done, removed.' }); continue;
    }
    const t = day.tasks.find((x) => String(x.name || '').trim().toLowerCase() === title.toLowerCase());
    if (!t) { results.push({ title, ok: false, error: 'No task with that title on ' + tk + '.' }); continue; }
    if (status === 'done') {
      t.done = true; t.working = false;
      if (t.startedMin == null) t.startedMin = serverMinsNow();
      t.finishedMin = serverMinsNow();
    } else if (status === 'working') {
      t.working = true; t.done = false;
      if (t.startedMin == null) t.startedMin = serverMinsNow();
    } else { // removed — flagged only; it stays on the day's record as "given"
      t.removed = true; t.working = false;
    }
    results.push({ title, ok: true, status });
  }
  const now = new Date();
  await db.collection('states').findOneAndUpdate(
    { _id: userId },
    { $set: { state, updatedAt: now }, $inc: { version: 1 } }
  );
  return { date: tk, results };
}

const MCP_TOOLS = [
  {
    name: 'get_state',
    description: "Return the authenticated user's full synced BetterMe state JSON (tasks, habits, check-ins, money, notes, roadmap).",
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'get_summary',
    description: "Return a compact digest: the latest day's tasks with statuses, habit streaks, money totals by channel, and the user's goal.",
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'update_tasks',
    description: "Update statuses of tasks on the user's latest recorded day, matched by exact title (case-insensitive). Statuses: working, done, removed (removed only flags the task; it stays counted as given).",
    inputSchema: {
      type: 'object',
      properties: {
        updates: {
          type: 'array', minItems: 1, maxItems: 50,
          items: {
            type: 'object',
            properties: {
              title: { type: 'string' },
              status: { type: 'string', enum: ['working', 'done', 'removed'] },
            },
            required: ['title', 'status'],
          },
        },
      },
      required: ['updates'],
    },
  },
];

function mcpText(payload) {
  return { content: [{ type: 'text', text: typeof payload === 'string' ? payload : JSON.stringify(payload, null, 2) }] };
}

async function handleMcpMessage(msg, req) {
  const isNotification = !msg || msg.id === undefined || msg.id === null;
  const reply = (result) => (isNotification ? null : { jsonrpc: '2.0', id: msg.id, result });
  const fail = (code, message) => (isNotification ? null : { jsonrpc: '2.0', id: msg.id, error: { code, message } });
  const method = msg && msg.method;
  const params = (msg && msg.params) || {};
  try {
    switch (method) {
      case 'initialize':
        return reply({
          protocolVersion: params.protocolVersion || '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: { name: 'betterme', version: '2.4.0' },
        });
      case 'ping':
        return reply({});
      case 'tools/list':
        return reply({ tools: MCP_TOOLS });
      case 'tools/call': {
        const name = params.name;
        const args = params.arguments || {};
        if (name === 'get_state') {
          const state = await loadUserState(req.db, req.user.id);
          return reply(mcpText(state || { note: 'No synced data yet.' }));
        }
        if (name === 'get_summary') {
          const state = await loadUserState(req.db, req.user.id);
          return reply(mcpText(summarizeState(state)));
        }
        if (name === 'update_tasks') {
          try {
            const out = await mcpUpdateTasks(req.db, req.user.id, args.updates);
            return reply(mcpText(out));
          } catch (err) {
            const r = mcpText('update_tasks failed: ' + err.message);
            r.isError = true;
            return reply(r);
          }
        }
        return fail(-32602, 'Unknown tool: ' + String(name));
      }
      default:
        return fail(-32601, 'Method not found: ' + String(method));
    }
  } catch (err) {
    console.error('[betterme] mcp error:', err.message);
    return fail(-32603, 'Internal error.');
  }
}

app.post('/mcp', requireAgent, async (req, res) => {
  const body = req.body;
  const batch = Array.isArray(body);
  const messages = batch ? body : [body];
  const out = [];
  for (const m of messages) {
    const r = await handleMcpMessage(m, req);
    if (r) out.push(r);
  }
  if (!out.length) return res.status(202).end(); // notifications only
  res.json(batch ? out : out[0]);
});

/* ---------------- Muse-tab chat (v2.4) ----------------
 * POST /api/chat lets a logged-in user talk to an AI assistant that can see
 * a compact summary of their own BetterMe data. The AI key belongs to the
 * app OWNER (server env), never to end users. Without ANTHROPIC_API_KEY
 * the route answers 501 and the app keeps its offline computed answers. */

const ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY || '';
const AI_MODEL = process.env.AI_MODEL || 'claude-haiku-4-5-20251001';

function habitStreakEndingAt(log, endKey) {
  let streak = 0;
  let k = endKey;
  if (!log[k]) k = addDaysKey(k, -1);
  while (log[k]) { streak++; k = addDaysKey(k, -1); }
  return streak;
}
function addDaysKey(key, n) {
  const p = String(key).split('-');
  const d = new Date(+p[0], +p[1] - 1, +p[2]);
  d.setDate(d.getDate() + n);
  const pad2 = (x) => String(x).padStart(2, '0');
  return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate());
}

function buildChatContext(state) {
  if (!state) return { note: 'The user has no synced BetterMe data yet.' };
  const tk = latestDayKey(state);
  const day = tk ? state.days[tk] : null;
  const entries = state.money && Array.isArray(state.money.entries) ? state.money.entries
    : (Array.isArray(state.money) ? state.money : []);
  const weekStart = tk ? addDaysKey(tk, -6) : null;
  let weekIn = 0, weekOut = 0, allIn = 0, allOut = 0;
  entries.forEach((e) => {
    const amt = +e.amount || 0;
    if (e.type === 'credit') allIn += amt; else allOut += amt;
    if (weekStart && e.date >= weekStart && e.date <= tk) {
      if (e.type === 'credit') weekIn += amt; else weekOut += amt;
    }
  });
  return {
    goal: (state.settings && state.settings.goal) || '',
    today: tk,
    todaysBlocks: day ? (day.tasks || []).map((t) => ({
      title: t.title, mins: t.mins, status: t.status,
    })) : [],
    habits: (state.habits || []).map((h) => ({
      name: h.name,
      streakDays: tk ? habitStreakEndingAt(h.log || {}, tk) : 0,
      totalLoggedDays: Object.keys(h.log || {}).length,
    })),
    moneyThisWeek: { in: weekIn, out: weekOut },
    moneyAllTime: { in: allIn, out: allOut, balance: allIn - allOut },
    roadmap: (state.roadmap || []).map((p) => ({
      phase: p.name,
      done: (p.milestones || []).filter((m) => m.done).length,
      total: (p.milestones || []).length,
    })),
  };
}

app.post('/api/chat', requireAuth, async (req, res) => {
  if (!ANTHROPIC_API_KEY) return res.status(501).json({ error: 'chat_not_configured' });
  const raw = req.body && Array.isArray(req.body.messages) ? req.body.messages : [];
  const messages = raw
    .filter((m) => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string')
    .slice(-20)
    .map((m) => ({ role: m.role, content: m.content.slice(0, 2000) }));
  if (!messages.length || messages[messages.length - 1].role !== 'user') {
    return res.status(400).json({ error: 'Send at least one user message.' });
  }
  let state = null;
  try {
    const database = await getDb();
    state = await loadUserState(database, req.user.id);
  } catch (err) { /* chat still works without the data summary */ }
  let system;
  try {
    system =
      'You are Muse, the assistant inside BetterMe, the user\'s personal Life OS app. ' +
      'Answer briefly and practically, grounded in the user\'s own data below. If the data does not cover something, say so plainly instead of guessing. ' +
      'All money amounts are in Indian rupees (₹). Here is the user\'s current BetterMe summary as JSON:\n' +
      JSON.stringify(buildChatContext(state));
  } catch (err) {
    system = 'You are Muse, the assistant inside BetterMe, the user\'s personal Life OS app. Answer briefly and practically. The user\'s data summary is unavailable right now.';
  }
  try {
    const r = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': ANTHROPIC_API_KEY,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({ model: AI_MODEL, max_tokens: 600, system, messages }),
    });
    if (!r.ok) {
      console.error('[betterme] chat upstream status:', r.status);
      return res.status(502).json({ error: 'chat_unavailable', message: 'The assistant is unavailable right now. Try again in a bit.' });
    }
    const j = await r.json();
    const reply = (j.content || []).filter((b) => b && b.type === 'text').map((b) => b.text).join('\n').trim();
    if (!reply) return res.status(502).json({ error: 'chat_unavailable', message: 'The assistant sent an empty reply. Try again.' });
    res.json({ reply });
  } catch (err) {
    console.error('[betterme] chat failed:', err.message);
    res.status(502).json({ error: 'chat_unavailable', message: 'The assistant is unavailable right now. Try again in a bit.' });
  }
});

app.get('/api/health', async (req, res) => {
  let dbStatus = 'down';
  try { await getDb(); dbStatus = 'connected'; } catch (e) { /* reported below */ }
  res.json({ ok: true, db: dbStatus });
});

/* ---------------- Static PWA + SPA fallback ---------------- */

const PUBLIC_DIR = path.join(__dirname, '..', 'public');
app.use(express.static(PUBLIC_DIR, { maxAge: '1h' }));
app.get(/^(?!\/(api|mcp)(\/|$)).*/, (req, res) => res.sendFile(path.join(PUBLIC_DIR, 'index.html')));

app.listen(PORT, () => {
  console.log(`[betterme] listening on port ${PORT}`);
});
