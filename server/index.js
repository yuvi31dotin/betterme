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
    { projection: { passHash: 0, agentTokenHash: 0 } }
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
    { projection: { passHash: 0, agentTokenHash: 0 } }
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
  res.json({ googleClientId: GOOGLE_CLIENT_ID || null });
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
    if (!user) {
      user = {
        email,
        passHash: null,               // Google-only account; password login stays disabled until a password exists
        googleSub: claims.sub,
        plan: 'free',
        settings: {},
        createdAt: new Date(),
      };
      const result = await req.db.collection('users').insertOne(user);
      user._id = result.insertedId;
    } else if (!user.googleSub) {
      await req.db.collection('users').updateOne({ _id: user._id }, { $set: { googleSub: claims.sub } });
    }
    res.json({ token: signToken(user), email: user.email, plan: user.plan || 'free' });
  } catch (err) {
    console.error('[betterme] google auth failed:', err.message);
    res.status(401).json({ error: 'Google sign-in failed. Please try again.' });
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
  (state.money || []).forEach((m) => {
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
      doneOnLatestDay: day ? day.habitsDone.includes(h.id) : false,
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
          serverInfo: { name: 'betterme', version: '2.1.0' },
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
