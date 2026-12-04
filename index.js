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
        // One account per email, one state doc per user.
        return Promise.all([
          db.collection('users').createIndex({ email: 1 }, { unique: true }),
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
app.use(express.json({ limit: '2mb' }));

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

/* ---------------- Auth ---------------- */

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
      plan: 'free',          // subscription status lives here (free / pro)
      settings: {},          // account-level settings live here
      createdAt: new Date(),
    };
    const result = await req.db.collection('users').insertOne(user);
    user._id = result.insertedId;
    res.status(201).json({ token: signToken(user), email: user.email, plan: user.plan });
  } catch (err) {
    if (err && err.code === 11000) return res.status(409).json({ error: 'An account with this email already exists. Log in instead.' });
    console.error('[betterme] signup failed:', err.message);
    res.status(500).json({ error: 'Signup failed. Try again.' });
  }
});

app.post('/api/auth/login', withDb, async (req, res) => {
  const email = String(req.body.email || '').trim().toLowerCase();
  const password = String(req.body.password || '');
  try {
    const user = await req.db.collection('users').findOne({ email });
    if (!user || !(await verifyPassword(password, user.passHash))) {
      return res.status(401).json({ error: 'Wrong email or password.' });
    }
    res.json({ token: signToken(user), email: user.email, plan: user.plan || 'free' });
  } catch (err) {
    console.error('[betterme] login failed:', err.message);
    res.status(500).json({ error: 'Login failed. Try again.' });
  }
});

app.get('/api/me', withDb, requireAuth, async (req, res) => {
  const user = await req.db.collection('users').findOne(
    { _id: new ObjectId(req.user.id) },
    { projection: { passHash: 0 } }
  );
  if (!user) return res.status(404).json({ error: 'Account not found.' });
  res.json({ email: user.email, plan: user.plan || 'free', settings: user.settings || {}, createdAt: user.createdAt });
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
    { projection: { passHash: 0 } }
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

app.get('/api/health', async (req, res) => {
  let dbStatus = 'down';
  try { await getDb(); dbStatus = 'connected'; } catch (e) { /* reported below */ }
  res.json({ ok: true, db: dbStatus });
});

/* ---------------- Static PWA + SPA fallback ---------------- */

const PUBLIC_DIR = path.join(__dirname, '..', 'public');
app.use(express.static(PUBLIC_DIR, { maxAge: '1h' }));
app.get(/^(?!\/api\/).*/, (req, res) => res.sendFile(path.join(PUBLIC_DIR, 'index.html')));

app.listen(PORT, () => {
  console.log(`[betterme] listening on port ${PORT}`);
});
