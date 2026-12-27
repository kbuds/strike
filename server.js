'use strict';
const path = require('node:path');
const fs = require('node:fs');
const crypto = require('node:crypto');
const http = require('node:http');
const https = require('node:https');
const dns = require('node:dns');
const net = require('node:net');
const express = require('express');
const { DatabaseSync } = require('node:sqlite');

const PORT = Number(process.env.PORT || 3000);
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const PUBLIC_URL = (process.env.PUBLIC_URL || '').replace(/\/$/, '');
const COOKIE_SECURE = process.env.COOKIE_SECURE === 'true';
const ALLOW_SIGNUP = process.env.ALLOW_SIGNUP !== 'false';
const SESSION_DAYS = 60;
const VERSION = require('./package.json').version;
// Other domains this server used to answer on (old QR labels still count as "ours"). Comma separated.
const OWN_HOSTS_ENV = (process.env.OWN_HOSTS || '').split(',').map((h) => normHost(h)).filter(Boolean);
// Testing only: talk to other Strike servers over plain http / on private networks.
const FED_ALLOW_HTTP = process.env.FED_ALLOW_HTTP === 'true';
const FED_ALLOW_PRIVATE = process.env.FED_ALLOW_PRIVATE === 'true';
const LINK_DAYS = 7; // an unclaimed loan link expires after this many days

function normHost(h) {
  let s = String(h || '').trim().toLowerCase();
  if (!s) return '';
  s = s.replace(/^[a-z]+:\/\//, '').split(/[/?#]/)[0].replace(/\.$/, '');
  s = s.replace(/:443$/, '');
  return /^[a-z0-9.-]+(:\d{1,5})?$/.test(s) || /^\[[0-9a-f:]+\](:\d{1,5})?$/.test(s) ? s : '';
}

fs.mkdirSync(DATA_DIR, { recursive: true });
const db = new DatabaseSync(path.join(DATA_DIR, 'strike.db'));
db.exec(`
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
CREATE TABLE IF NOT EXISTS teams (
  id INTEGER PRIMARY KEY, name TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY, team_id INTEGER NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  name TEXT NOT NULL, email TEXT NOT NULL UNIQUE COLLATE NOCASE, pass_hash TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('admin','user')), created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS sessions (
  token TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, expires_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS items (
  id INTEGER PRIMARY KEY, team_id INTEGER NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  tag_id TEXT NOT NULL UNIQUE, name TEXT NOT NULL, category TEXT NOT NULL DEFAULT '',
  owner TEXT NOT NULL DEFAULT '', notes TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS lists (
  id INTEGER PRIMARY KEY, team_id INTEGER NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  name TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS list_items (
  list_id INTEGER NOT NULL REFERENCES lists(id) ON DELETE CASCADE,
  item_id INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  PRIMARY KEY (list_id, item_id)
);
CREATE TABLE IF NOT EXISTS runs (
  id INTEGER PRIMARY KEY, team_id INTEGER NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  list_id INTEGER, name TEXT NOT NULL, stage TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','complete')),
  created_by INTEGER, created_at TEXT NOT NULL DEFAULT (datetime('now')),
  completed_at TEXT, completed_by INTEGER
);
CREATE TABLE IF NOT EXISTS run_items (
  run_id INTEGER NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  item_id INTEGER NOT NULL, item_name TEXT NOT NULL, tag_id TEXT NOT NULL, category TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (run_id, item_id)
);
CREATE TABLE IF NOT EXISTS checks (
  id INTEGER PRIMARY KEY, run_id INTEGER NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  item_id INTEGER NOT NULL, method TEXT NOT NULL CHECK (method IN ('qr','nfc','manual')),
  note TEXT NOT NULL DEFAULT '', user_id INTEGER, at TEXT NOT NULL, client_id TEXT UNIQUE,
  voided_at TEXT, voided_by INTEGER
);
CREATE INDEX IF NOT EXISTS idx_checks_run ON checks(run_id);
`);
// migrations: optional catalog fields on items
{
  const cols = db.prepare('PRAGMA table_info(items)').all().map((c) => c.name);
  for (const c of ['manufacturer', 'model', 'serial']) {
    if (!cols.includes(c)) db.exec(`ALTER TABLE items ADD COLUMN ${c} TEXT NOT NULL DEFAULT ''`);
  }
}
// v1.1 schema: borrowed gear, loans, scan locations, name cards. Versioned with PRAGMA user_version.
{
  const ver = db.prepare('PRAGMA user_version').get().user_version;
  const hasCol = (t, c) => db.prepare(`PRAGMA table_info(${t})`).all().some((x) => x.name === c);
  const addCol = (t, c, def) => { if (!hasCol(t, c)) db.exec(`ALTER TABLE ${t} ADD COLUMN ${c} ${def}`); };
  if (ver < 1) {
    db.exec('BEGIN');
    try {
      addCol('teams', 'record_locations', 'INTEGER NOT NULL DEFAULT 1');
      addCol('teams', 'name_cards', 'INTEGER NOT NULL DEFAULT 0');
      addCol('teams', 'contact', "TEXT NOT NULL DEFAULT ''");
      addCol('items', 'share_serial', 'INTEGER NOT NULL DEFAULT 0');
      addCol('checks', 'kind', "TEXT NOT NULL DEFAULT 'own'");
      addCol('checks', 'lat', 'REAL'); addCol('checks', 'lng', 'REAL'); addCol('checks', 'acc', 'REAL');
      if (!hasCol('run_items', 'kind')) {
        db.exec(`CREATE TABLE run_items_v1 (
          run_id INTEGER NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
          kind TEXT NOT NULL DEFAULT 'own' CHECK (kind IN ('own','borrowed')),
          item_id INTEGER NOT NULL, item_name TEXT NOT NULL, tag_id TEXT NOT NULL, category TEXT NOT NULL DEFAULT '',
          source_host TEXT NOT NULL DEFAULT '', owner_team TEXT NOT NULL DEFAULT '',
          PRIMARY KEY (run_id, kind, item_id));
          INSERT INTO run_items_v1 (run_id, item_id, item_name, tag_id, category) SELECT run_id, item_id, item_name, tag_id, category FROM run_items;
          DROP TABLE run_items;
          ALTER TABLE run_items_v1 RENAME TO run_items;`);
      }
      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_checks_item ON checks(run_id, kind, item_id);
        CREATE TABLE IF NOT EXISTS borrow_links (
          id INTEGER PRIMARY KEY, team_id INTEGER NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
          owner_host TEXT NOT NULL, owner_team TEXT NOT NULL DEFAULT '', remote_loan_id INTEGER,
          loan_name TEXT NOT NULL DEFAULT '', loan_type TEXT NOT NULL DEFAULT '', notes TEXT NOT NULL DEFAULT '',
          starts_at TEXT, due_at TEXT, key TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','ended','revoked')),
          share_location INTEGER NOT NULL DEFAULT 1, last_sync_at TEXT, last_error TEXT NOT NULL DEFAULT '',
          created_by INTEGER, created_at TEXT NOT NULL DEFAULT (datetime('now')));
        CREATE TABLE IF NOT EXISTS borrowed (
          id INTEGER PRIMARY KEY, team_id INTEGER NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
          source_host TEXT NOT NULL, tag_id TEXT NOT NULL, name TEXT NOT NULL, category TEXT NOT NULL DEFAULT '',
          owner_team TEXT NOT NULL DEFAULT '', owner_contact TEXT NOT NULL DEFAULT '',
          manufacturer TEXT NOT NULL DEFAULT '', model TEXT NOT NULL DEFAULT '', serial TEXT NOT NULL DEFAULT '',
          notes TEXT NOT NULL DEFAULT '', due_at TEXT,
          status TEXT NOT NULL DEFAULT 'out' CHECK (status IN ('out','returned')),
          link_id INTEGER REFERENCES borrow_links(id) ON DELETE SET NULL,
          imported_by INTEGER, created_at TEXT NOT NULL DEFAULT (datetime('now')),
          returned_at TEXT, returned_by INTEGER, return_note TEXT NOT NULL DEFAULT '');
        CREATE UNIQUE INDEX IF NOT EXISTS idx_borrowed_out ON borrowed(team_id, source_host, tag_id) WHERE status = 'out';
        CREATE TABLE IF NOT EXISTS list_borrowed (
          list_id INTEGER NOT NULL REFERENCES lists(id) ON DELETE CASCADE,
          borrowed_id INTEGER NOT NULL REFERENCES borrowed(id) ON DELETE CASCADE,
          PRIMARY KEY (list_id, borrowed_id));
        CREATE TABLE IF NOT EXISTS outbox (
          id INTEGER PRIMARY KEY, link_id INTEGER NOT NULL REFERENCES borrow_links(id) ON DELETE CASCADE,
          event_id TEXT NOT NULL UNIQUE, payload TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
          next_at INTEGER NOT NULL, last_error TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL DEFAULT (datetime('now')));
        CREATE TABLE IF NOT EXISTS loans (
          id INTEGER PRIMARY KEY, team_id INTEGER NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
          name TEXT NOT NULL, borrower TEXT NOT NULL DEFAULT '', loan_type TEXT NOT NULL DEFAULT 'show',
          starts_at TEXT, due_at TEXT, notes TEXT NOT NULL DEFAULT '',
          status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','active','ended','revoked')),
          token_hash TEXT UNIQUE, token_expires INTEGER, key_hash TEXT UNIQUE,
          borrower_team TEXT NOT NULL DEFAULT '', borrower_host TEXT NOT NULL DEFAULT '',
          claimed_at TEXT, last_contact_at TEXT, created_by INTEGER,
          created_at TEXT NOT NULL DEFAULT (datetime('now')), ended_at TEXT);
        CREATE TABLE IF NOT EXISTS loan_items (
          loan_id INTEGER NOT NULL REFERENCES loans(id) ON DELETE CASCADE,
          item_id INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE,
          share_serial INTEGER NOT NULL DEFAULT 0,
          status TEXT NOT NULL DEFAULT 'out' CHECK (status IN ('out','handed_back','returned')),
          handed_back_at TEXT, returned_at TEXT,
          PRIMARY KEY (loan_id, item_id));
        CREATE TABLE IF NOT EXISTS loan_events (
          id INTEGER PRIMARY KEY, loan_id INTEGER NOT NULL REFERENCES loans(id) ON DELETE CASCADE,
          item_id INTEGER NOT NULL, event_id TEXT NOT NULL, type TEXT NOT NULL, at TEXT NOT NULL,
          team_name TEXT NOT NULL DEFAULT '', stage TEXT NOT NULL DEFAULT '', lat REAL, lng REAL, acc REAL,
          received_at TEXT NOT NULL DEFAULT (datetime('now')), UNIQUE (loan_id, event_id));
        CREATE INDEX IF NOT EXISTS idx_loan_events_item ON loan_events(item_id, at);
        CREATE TABLE IF NOT EXISTS found_reports (
          id INTEGER PRIMARY KEY, team_id INTEGER NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
          item_id INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE,
          message TEXT NOT NULL DEFAULT '', contact TEXT NOT NULL DEFAULT '', lat REAL, lng REAL, acc REAL,
          created_at TEXT NOT NULL DEFAULT (datetime('now')), resolved_at TEXT, resolved_by INTEGER);
        PRAGMA user_version = 1;`);
      db.exec('COMMIT');
    } catch (e) { db.exec('ROLLBACK'); throw e; }
  }
}

// ---------- helpers ----------
const TAG_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
function newTagId() {
  for (;;) {
    let id = '';
    const bytes = crypto.randomBytes(6);
    for (const b of bytes) id += TAG_ALPHABET[b % TAG_ALPHABET.length];
    if (!db.prepare('SELECT 1 FROM items WHERE tag_id = ?').get(id)) return id;
  }
}
function hashPassword(pw) {
  const salt = crypto.randomBytes(16).toString('hex');
  return salt + ':' + crypto.scryptSync(pw, salt, 64).toString('hex');
}
function verifyPassword(pw, stored) {
  const [salt, hash] = stored.split(':');
  const calc = crypto.scryptSync(pw, salt, 64);
  return crypto.timingSafeEqual(calc, Buffer.from(hash, 'hex'));
}
function tx(fn) {
  db.exec('BEGIN');
  try { const r = fn(); db.exec('COMMIT'); return r; } catch (e) { db.exec('ROLLBACK'); throw e; }
}
class HttpError extends Error { constructor(status, msg) { super(msg); this.status = status; } }
const bad = (msg) => new HttpError(400, msg);
const str = (v, max = 200) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const plain = (o) => (o ? { ...o } : o);
const all = (sql, ...a) => db.prepare(sql).all(...a).map(plain);
const one = (sql, ...a) => plain(db.prepare(sql).get(...a));
const baseUrl = (req) => PUBLIC_URL || `${req.protocol}://${req.get('host')}`;
const sha256 = (v) => crypto.createHash('sha256').update(String(v)).digest('hex');
/** Random token in the QR-friendly tag alphabet (uppercase, no 0/O/1/I), so share links encode compactly. */
function newToken(len = 26) {
  let t = ''; const b = crypto.randomBytes(len);
  for (const x of b) t += TAG_ALPHABET[x % 32];
  return t;
}
/** 'YYYY-MM-DD' or null */
function validDate(v) {
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return null;
  const d = new Date(v + 'T00:00:00Z');
  return isNaN(d) || d.toISOString().slice(0, 10) !== v ? null : v;
}
const isoAt = (v) => {
  if (typeof v !== 'string' || isNaN(Date.parse(v))) return new Date().toISOString();
  const t = Math.min(Date.parse(v), Date.now() + 5 * 60e3); // no future timestamps
  return new Date(t).toISOString();
};
/** A location from a phone: { lat, lng, acc } in degrees / metres, or null if missing or nonsense. */
function parseLoc(l) {
  if (!l || typeof l !== 'object') return null;
  const lat = Number(l.lat), lng = Number(l.lng), acc = l.acc == null ? null : Number(l.acc);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) return null;
  if (lat === 0 && lng === 0) return null;
  return { lat: +lat.toFixed(6), lng: +lng.toFixed(6), acc: Number.isFinite(acc) && acc >= 0 ? Math.min(Math.round(acc), 1e6) : null };
}
const PUBLIC_HOST = PUBLIC_URL ? normHost(PUBLIC_URL) : '';
function ownHosts(req) {
  const set = new Set(OWN_HOSTS_ENV);
  if (PUBLIC_HOST) set.add(PUBLIC_HOST);
  else if (req) set.add(normHost(req.get('host')));
  return [...set].filter(Boolean);
}
const isOwnHost = (h, req) => !h || ownHosts(req).includes(normHost(h));
const teamRow = (id) => one('SELECT * FROM teams WHERE id = ?', id);

// tiny in-memory rate limiter for public / federation endpoints
function limiter(max, windowMs) {
  const hits = new Map();
  setInterval(() => { const now = Date.now(); for (const [k, v] of hits) if (v.reset < now) hits.delete(k); }, windowMs).unref();
  return (req, res, next) => {
    const now = Date.now(), k = req.ip || 'x';
    let h = hits.get(k);
    if (!h || h.reset < now) { h = { n: 0, reset: now + windowMs }; hits.set(k, h); }
    if (++h.n > max) { res.set('Retry-After', String(Math.ceil((h.reset - now) / 1000))); return res.status(429).json({ error: 'Too many requests. Try again in a minute.' }); }
    next();
  };
}

// ---------- talking to other Strike servers ----------
// Every outbound request goes through here: https only, no redirects, public IPs only (checked at connect
// time, so DNS rebinding can't sneak in), 8 s timeout, 1 MB response cap.
const blocked = new net.BlockList();
for (const [a, p] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 3]]) blocked.addSubnet(a, p, 'ipv4');
for (const [a, p] of [['::', 128], ['::1', 128], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8], ['2001:db8::', 32], ['64:ff9b::', 96]]) blocked.addSubnet(a, p, 'ipv6');
function isBlockedIp(ip) {
  const fam = net.isIP(ip); if (!fam) return true;
  const m = ip.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i);
  if (m) return blocked.check(m[1], 'ipv4');
  return blocked.check(ip, fam === 4 ? 'ipv4' : 'ipv6');
}
function safeLookup(hostname, options, cb) {
  dns.lookup(hostname, options, (err, address, family) => {
    if (err) return cb(err);
    const list = Array.isArray(address) ? address : [{ address, family }];
    if (!FED_ALLOW_PRIVATE && list.some((a) => isBlockedIp(a.address))) {
      const e = new Error('That server is on a private network address'); e.code = 'EPRIVATE'; return cb(e);
    }
    cb(null, address, family);
  });
}
class PeerError extends Error { constructor(status, msg) { super(msg); this.status = status; } }
function httpPeer(host, method, pathname, body, key) {
  return new Promise((resolve, reject) => {
    const h = normHost(host);
    if (!h) return reject(new PeerError(0, 'Bad server address'));
    const [hostname, port] = h.startsWith('[') ? [h.slice(1, h.indexOf(']')), h.split(']:')[1]] : h.split(':');
    if (!FED_ALLOW_PRIVATE && net.isIP(hostname) && isBlockedIp(hostname)) return reject(new PeerError(0, 'That server is on a private network address'));
    const lib = FED_ALLOW_HTTP ? http : https;
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body));
    const headers = { 'User-Agent': `Strike/${VERSION}`, Accept: 'application/json' };
    if (payload) { headers['Content-Type'] = 'application/json'; headers['Content-Length'] = payload.length; }
    if (key) headers.Authorization = `Bearer ${key}`;
    let done = false;
    const finish = (fn, v) => { if (!done) { done = true; clearTimeout(timer); fn(v); } };
    const req = lib.request({ hostname, port: port ? Number(port) : undefined, path: pathname, method, headers, lookup: safeLookup, timeout: 8000 }, (res) => {
      const chunks = []; let size = 0;
      res.on('data', (c) => { size += c.length; if (size > 1e6) { req.destroy(); finish(reject, new PeerError(0, 'Response too large')); } else chunks.push(c); });
      res.on('end', () => {
        let data = {};
        try { data = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch { return finish(reject, new PeerError(res.statusCode >= 400 ? res.statusCode : 0, 'That server did not answer like a Strike server')); }
        if (res.statusCode >= 300 && res.statusCode < 400) return finish(reject, new PeerError(0, 'That server redirected (not followed)'));
        if (res.statusCode >= 400) return finish(reject, new PeerError(res.statusCode, data.error || `Server answered ${res.statusCode}`));
        finish(resolve, data);
      });
      res.on('error', (e) => finish(reject, new PeerError(0, e.message)));
    });
    const timer = setTimeout(() => { req.destroy(); finish(reject, new PeerError(0, 'That server took too long to answer')); }, 8000);
    req.on('timeout', () => { req.destroy(); finish(reject, new PeerError(0, 'That server took too long to answer')); });
    req.on('error', (e) => finish(reject, new PeerError(0, e.code === 'EPRIVATE' ? e.message : e.code === 'ENOTFOUND' ? `Can't find ${hostname}` : `Couldn't reach ${hostname} (${e.code || e.message})`)));
    if (payload) req.write(payload);
    req.end();
  });
}
/** Same protocol either way; when the "other" server is this one (two teams on one deployment) skip the network. */
async function peer(host, method, pathname, body, key, ctx = {}) {
  if (isOwnHost(host, ctx.req)) {
    try { return localPeer(method, pathname, body, key, ctx); } catch (e) { throw new PeerError(e.status || 500, e.message); }
  }
  return httpPeer(host, method, pathname, body, key);
}

function parseCookies(header = '') {
  const out = {};
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}
function setSession(res, userId) {
  const token = crypto.randomBytes(32).toString('hex');
  const expires = Date.now() + SESSION_DAYS * 864e5;
  db.prepare('INSERT INTO sessions (token, user_id, expires_at) VALUES (?,?,?)').run(token, userId, expires);
  res.setHeader('Set-Cookie', `rc_session=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_DAYS * 86400}${COOKIE_SECURE ? '; Secure' : ''}`);
}
const publicUser = (u) => ({ id: u.id, name: u.name, email: u.email, role: u.role, teamId: u.team_id });

// ---------- app ----------
const app = express();
app.set('trust proxy', true);
app.use(express.json({ limit: '200kb' }));
app.use((req, res, next) => { if (!req.body || typeof req.body !== 'object') req.body = {}; next(); });

// Basic CSRF guard: state-changing API calls must be JSON (forms can't send that cross-site without CORS).
app.use('/api', (req, res, next) => {
  if (['POST', 'PUT', 'PATCH'].includes(req.method) && !req.is('application/json')) return res.status(415).json({ error: 'JSON required' });
  next();
});

app.use('/api', (req, res, next) => {
  const token = parseCookies(req.headers.cookie).rc_session;
  if (token) {
    const row = one(`SELECT u.*, t.name AS team_name, s.expires_at FROM sessions s JOIN users u ON u.id = s.user_id
                     JOIN teams t ON t.id = u.team_id WHERE s.token = ?`, token);
    if (row && row.expires_at > Date.now()) { req.user = row; req.token = token; }
  }
  next();
});
const auth = (req, res, next) => (req.user ? next() : res.status(401).json({ error: 'Not signed in' }));
const admin = (req, res, next) => (req.user?.role === 'admin' ? next() : res.status(403).json({ error: 'Admins only' }));
const wrap = (fn) => (req, res, next) => {
  try {
    const r = fn(req, res);
    if (r && typeof r.then === 'function') r.then((v) => { if (v !== undefined && !res.headersSent) res.json(v); }, next);
    else if (r !== undefined) res.json(r);
  } catch (e) { next(e); }
};

// ----- auth -----
app.post('/api/signup', wrap((req, res) => {
  if (!ALLOW_SIGNUP) throw new HttpError(403, 'New team sign-ups are turned off on this server. Ask an admin to add you.');
  const teamName = str(req.body.teamName, 80), name = str(req.body.name, 80), email = str(req.body.email, 120).toLowerCase();
  const password = typeof req.body.password === 'string' ? req.body.password : '';
  if (!teamName || !name || !email.includes('@')) throw bad('Team name, your name and a valid email are required');
  if (password.length < 8) throw bad('Password must be at least 8 characters');
  if (one('SELECT 1 FROM users WHERE email = ?', email)) throw bad('That email is already registered');
  const user = tx(() => {
    const teamId = db.prepare('INSERT INTO teams (name) VALUES (?)').run(teamName).lastInsertRowid;
    const id = db.prepare('INSERT INTO users (team_id, name, email, pass_hash, role) VALUES (?,?,?,?,?)')
      .run(teamId, name, email, hashPassword(password), 'admin').lastInsertRowid;
    return one('SELECT * FROM users WHERE id = ?', id);
  });
  setSession(res, user.id);
  return { user: publicUser(user), teamName };
}));

app.post('/api/login', wrap((req, res) => {
  const email = str(req.body.email, 120).toLowerCase();
  const user = one('SELECT * FROM users WHERE email = ?', email);
  if (!user || !verifyPassword(String(req.body.password || ''), user.pass_hash)) throw new HttpError(401, 'Wrong email or password');
  setSession(res, user.id);
  return { user: publicUser(user) };
}));

app.post('/api/logout', wrap((req, res) => {
  if (req.token) db.prepare('DELETE FROM sessions WHERE token = ?').run(req.token);
  res.setHeader('Set-Cookie', 'rc_session=; Path=/; Max-Age=0');
  return { ok: true };
}));

const teamSettings = (t) => ({ name: t.name, recordLocations: !!t.record_locations, nameCards: !!t.name_cards, contact: t.contact });
app.get('/api/me', auth, wrap((req) => ({ user: publicUser(req.user), teamName: req.user.team_name, team: teamSettings(teamRow(req.user.team_id)) })));

app.post('/api/me/password', auth, wrap((req) => {
  const pw = String(req.body.newPassword || '');
  if (!verifyPassword(String(req.body.currentPassword || ''), req.user.pass_hash)) throw bad('Current password is wrong');
  if (pw.length < 8) throw bad('Password must be at least 8 characters');
  db.prepare('UPDATE users SET pass_hash = ? WHERE id = ?').run(hashPassword(pw), req.user.id);
  return { ok: true };
}));

// ----- team settings (admin) -----
app.get('/api/team', auth, wrap((req) => ({ ...teamSettings(teamRow(req.user.team_id)), ownHosts: ownHosts(req), baseUrl: baseUrl(req) })));
app.patch('/api/team', auth, admin, wrap((req) => {
  const t = teamRow(req.user.team_id), b = req.body;
  const name = 'name' in b ? str(b.name, 80) : t.name;
  if (!name) throw bad('Team name is required');
  const rec = 'recordLocations' in b ? (b.recordLocations ? 1 : 0) : t.record_locations;
  const cards = 'nameCards' in b ? (b.nameCards ? 1 : 0) : t.name_cards;
  const contact = 'contact' in b ? str(b.contact, 200) : t.contact;
  db.prepare('UPDATE teams SET name = ?, record_locations = ?, name_cards = ?, contact = ? WHERE id = ?').run(name, rec, cards, contact, t.id);
  const { n } = one('SELECT COUNT(*) AS n FROM items WHERE team_id = ?', t.id);
  return { teamName: name, itemCount: n, team: teamSettings(teamRow(t.id)) };
}));

// ----- team members (admin) -----
app.get('/api/members', auth, wrap((req) =>
  all('SELECT id, name, email, role, created_at FROM users WHERE team_id = ? ORDER BY role, name', req.user.team_id)));

app.post('/api/members', auth, admin, wrap((req) => {
  const name = str(req.body.name, 80), email = str(req.body.email, 120).toLowerCase();
  const role = req.body.role === 'admin' ? 'admin' : 'user';
  const password = String(req.body.password || '');
  if (!name || !email.includes('@')) throw bad('Name and valid email required');
  if (password.length < 8) throw bad('Temporary password must be at least 8 characters');
  if (one('SELECT 1 FROM users WHERE email = ?', email)) throw bad('That email is already registered');
  const id = db.prepare('INSERT INTO users (team_id, name, email, pass_hash, role) VALUES (?,?,?,?,?)')
    .run(req.user.team_id, name, email, hashPassword(password), role).lastInsertRowid;
  return one('SELECT id, name, email, role, created_at FROM users WHERE id = ?', id);
}));

function assertNotLastAdmin(teamId, userId) {
  const admins = all("SELECT id FROM users WHERE team_id = ? AND role = 'admin'", teamId);
  if (admins.length === 1 && admins[0].id === userId) throw bad('A team needs at least one admin');
}
function memberOf(req) {
  const m = one('SELECT * FROM users WHERE id = ? AND team_id = ?', Number(req.params.id), req.user.team_id);
  if (!m) throw new HttpError(404, 'Member not found');
  return m;
}
app.patch('/api/members/:id', auth, admin, wrap((req) => {
  const m = memberOf(req);
  if (req.body.role) {
    const role = req.body.role === 'admin' ? 'admin' : 'user';
    if (role === 'user') assertNotLastAdmin(req.user.team_id, m.id);
    db.prepare('UPDATE users SET role = ? WHERE id = ?').run(role, m.id);
  }
  if (req.body.password) {
    if (String(req.body.password).length < 8) throw bad('Password must be at least 8 characters');
    db.prepare('UPDATE users SET pass_hash = ? WHERE id = ?').run(hashPassword(String(req.body.password)), m.id);
    db.prepare('DELETE FROM sessions WHERE user_id = ?').run(m.id);
  }
  return one('SELECT id, name, email, role, created_at FROM users WHERE id = ?', m.id);
}));
app.delete('/api/members/:id', auth, admin, wrap((req) => {
  const m = memberOf(req);
  if (m.id === req.user.id) throw bad("You can't remove yourself");
  assertNotLastAdmin(req.user.team_id, m.id);
  db.prepare('DELETE FROM users WHERE id = ?').run(m.id);
  return { ok: true };
}));

// ----- gear items -----
const ITEM_SELECT = `SELECT i.*, l.id AS loan_id, l.name AS loan_name, l.status AS loan_status, l.due_at AS loan_due,
    COALESCE(NULLIF(l.borrower_team, ''), l.borrower) AS loan_borrower, li.status AS loan_item_status,
    (SELECT COUNT(*) FROM found_reports f WHERE f.item_id = i.id AND f.resolved_at IS NULL) AS found_open
  FROM items i
  LEFT JOIN loan_items li ON li.item_id = i.id AND li.status != 'returned'
    AND li.loan_id IN (SELECT id FROM loans WHERE status IN ('pending','active'))
  LEFT JOIN loans l ON l.id = li.loan_id`;
app.get('/api/items', auth, wrap((req) =>
  all(`${ITEM_SELECT} WHERE i.team_id = ? GROUP BY i.id ORDER BY i.category, i.name`, req.user.team_id)));

const ITEM_FIELDS = ['name', 'category', 'owner', 'manufacturer', 'model', 'serial', 'notes'];
const bool01 = (v) => (v === true || v === 1 || v === '1' || v === 'true' || v === 'on' ? 1 : 0);
const FIELD_MAX = { name: 120, category: 60, owner: 60, manufacturer: 80, model: 80, serial: 80, notes: 500 };
function itemFields(body) {
  return Object.fromEntries(ITEM_FIELDS.map((k) => [k, str(body[k], FIELD_MAX[k])]));
}
const insertItem = (teamId, f) => db.prepare(
  'INSERT INTO items (team_id, tag_id, name, category, owner, manufacturer, model, serial, notes) VALUES (?,?,?,?,?,?,?,?,?)'
).run(teamId, newTagId(), f.name, f.category, f.owner, f.manufacturer, f.model, f.serial, f.notes).lastInsertRowid;
app.post('/api/items', auth, admin, wrap((req) => {
  const f = itemFields(req.body);
  if (!f.name) throw bad('Item name required');
  const id = insertItem(req.user.team_id, f);
  if (bool01(req.body.shareSerial)) db.prepare('UPDATE items SET share_serial = 1 WHERE id = ?').run(id);
  return one('SELECT * FROM items WHERE id = ?', id);
}));
// Bulk add: create many items at once and optionally put them on a pack list (existing or new)
app.post('/api/items/bulk', auth, admin, wrap((req) => {
  const rows = Array.isArray(req.body.items) ? req.body.items.map(itemFields).filter((r) => r.name) : [];
  if (!rows.length) throw bad('Add at least one item');
  if (rows.length > 500) throw bad('Max 500 items at a time');
  const teamId = req.user.team_id;
  return tx(() => {
    let listId = null;
    const newListName = str(req.body.newListName, 120);
    if (newListName) listId = db.prepare('INSERT INTO lists (team_id, name) VALUES (?,?)').run(teamId, newListName).lastInsertRowid;
    else if (req.body.listId) {
      const l = one('SELECT id FROM lists WHERE id = ? AND team_id = ?', Number(req.body.listId), teamId);
      if (!l) throw bad('Pack list not found');
      listId = l.id;
    }
    const link = db.prepare('INSERT OR IGNORE INTO list_items (list_id, item_id) VALUES (?,?)');
    const ids = rows.map((f) => {
      const id = insertItem(teamId, f);
      if (listId) link.run(listId, id);
      return id;
    });
    const items = all(`SELECT * FROM items WHERE id IN (${ids.map(() => '?').join(',')}) ORDER BY id`, ...ids);
    return { items, listId };
  });
}));

function itemOf(req) {
  const it = one('SELECT * FROM items WHERE id = ? AND team_id = ?', Number(req.params.id), req.user.team_id);
  if (!it) throw new HttpError(404, 'Item not found');
  return it;
}
app.patch('/api/items/:id', auth, admin, wrap((req) => {
  const it = itemOf(req);
  const f = { ...it, ...Object.fromEntries(Object.entries(itemFields(req.body)).filter(([k]) => k in req.body)) };
  if (!f.name) throw bad('Item name required');
  const share = 'shareSerial' in req.body ? bool01(req.body.shareSerial) : it.share_serial;
  db.prepare('UPDATE items SET name=?, category=?, owner=?, manufacturer=?, model=?, serial=?, notes=?, share_serial=? WHERE id=?')
    .run(f.name, f.category, f.owner, f.manufacturer, f.model, f.serial, f.notes, share, it.id);
  return one('SELECT * FROM items WHERE id = ?', it.id);
}));
app.delete('/api/items/:id', auth, admin, wrap((req) => {
  db.prepare('DELETE FROM items WHERE id = ?').run(itemOf(req).id);
  return { ok: true };
}));
/** Where is it? Own scans + scans reported by teams it's lent to, newest first. */
function whereabouts(item, teamName, limit = 25) {
  const own = all(`SELECT c.at, c.lat, c.lng, c.acc, c.method, r.stage, r.name AS run_name, u.name AS user_name, 'own' AS source, ? AS team_name
    FROM checks c JOIN runs r ON r.id = c.run_id LEFT JOIN users u ON u.id = c.user_id
    WHERE c.kind = 'own' AND c.item_id = ? AND c.voided_at IS NULL ORDER BY c.at DESC LIMIT ?`, teamName, item.id, limit);
  const lent = all(`SELECT e.at, e.lat, e.lng, e.acc, e.type AS method, e.stage, l.name AS run_name, '' AS user_name, 'loan' AS source, e.team_name, e.loan_id
    FROM loan_events e JOIN loans l ON l.id = e.loan_id WHERE e.item_id = ? AND l.team_id = ? ORDER BY e.at DESC LIMIT ?`, item.id, item.team_id, limit);
  const events = [...own, ...lent].sort((a, b) => (a.at < b.at ? 1 : -1)).slice(0, limit);
  return { lastSeen: events[0] || null, lastLocated: events.find((e) => e.lat != null) || null, events };
}
app.get('/api/items/:id/whereabouts', auth, wrap((req) => {
  const it = itemOf(req);
  const loan = one(`SELECT l.id, l.name, l.status, l.due_at, l.starts_at, l.borrower, l.borrower_team, li.status AS item_status, li.share_serial
    FROM loan_items li JOIN loans l ON l.id = li.loan_id WHERE li.item_id = ? AND l.status IN ('pending','active') AND li.status != 'returned'`, it.id);
  const found = all('SELECT * FROM found_reports WHERE item_id = ? ORDER BY created_at DESC LIMIT 20', it.id);
  return { ...whereabouts(it, req.user.team_name), loan, found };
}));

// ----- pack lists -----
app.get('/api/lists', auth, wrap((req) =>
  all(`SELECT l.*, (SELECT COUNT(*) FROM list_items li WHERE li.list_id = l.id)
         + (SELECT COUNT(*) FROM list_borrowed lb JOIN borrowed b ON b.id = lb.borrowed_id WHERE lb.list_id = l.id AND b.status = 'out') AS item_count,
       (SELECT COUNT(*) FROM list_borrowed lb JOIN borrowed b ON b.id = lb.borrowed_id WHERE lb.list_id = l.id AND b.status = 'out') AS borrowed_count
       FROM lists l WHERE team_id = ? ORDER BY name`, req.user.team_id)));

function listOf(req) {
  const l = one('SELECT * FROM lists WHERE id = ? AND team_id = ?', Number(req.params.id), req.user.team_id);
  if (!l) throw new HttpError(404, 'Pack list not found');
  return l;
}
function setListItems(list, itemIds, teamId) {
  db.prepare('DELETE FROM list_items WHERE list_id = ?').run(list.id);
  const ins = db.prepare('INSERT OR IGNORE INTO list_items (list_id, item_id) SELECT ?, id FROM items WHERE id = ? AND team_id = ?');
  for (const iid of itemIds || []) ins.run(list.id, Number(iid), teamId);
}
function setListBorrowed(list, ids, teamId) {
  db.prepare('DELETE FROM list_borrowed WHERE list_id = ?').run(list.id);
  const ins = db.prepare("INSERT OR IGNORE INTO list_borrowed (list_id, borrowed_id) SELECT ?, id FROM borrowed WHERE id = ? AND team_id = ? AND status = 'out'");
  for (const b of ids || []) ins.run(list.id, Number(b), teamId);
}
app.get('/api/lists/:id', auth, wrap((req) => {
  const l = listOf(req);
  l.items = all(`SELECT i.* FROM list_items li JOIN items i ON i.id = li.item_id WHERE li.list_id = ? ORDER BY i.category, i.name`, l.id);
  l.borrowed = all(`SELECT b.* FROM list_borrowed lb JOIN borrowed b ON b.id = lb.borrowed_id WHERE lb.list_id = ? AND b.status = 'out' ORDER BY b.category, b.name`, l.id);
  return l;
}));
app.post('/api/lists', auth, admin, wrap((req) => {
  const name = str(req.body.name, 120);
  if (!name) throw bad('List name required');
  return tx(() => {
    const id = db.prepare('INSERT INTO lists (team_id, name) VALUES (?,?)').run(req.user.team_id, name).lastInsertRowid;
    setListItems({ id }, req.body.itemIds, req.user.team_id);
    if (Array.isArray(req.body.borrowedIds)) setListBorrowed({ id }, req.body.borrowedIds, req.user.team_id);
    return one('SELECT * FROM lists WHERE id = ?', id);
  });
}));
app.put('/api/lists/:id', auth, admin, wrap((req) => {
  const l = listOf(req);
  const name = str(req.body.name, 120) || l.name;
  tx(() => {
    db.prepare('UPDATE lists SET name = ? WHERE id = ?').run(name, l.id);
    if (Array.isArray(req.body.itemIds)) setListItems(l, req.body.itemIds, req.user.team_id);
    if (Array.isArray(req.body.borrowedIds)) setListBorrowed(l, req.body.borrowedIds, req.user.team_id);
  });
  return { ok: true };
}));
app.delete('/api/lists/:id', auth, admin, wrap((req) => {
  db.prepare('DELETE FROM lists WHERE id = ?').run(listOf(req).id);
  return { ok: true };
}));

// ----- runs (one pack / load-out / load-in / return pass) -----
const STAGES = ['Pack', 'Load-out', 'Load-in', 'Return'];
function runSummary(teamId, where = '', ...args) {
  return all(`SELECT r.*, u.name AS created_by_name,
      (SELECT COUNT(*) FROM run_items ri WHERE ri.run_id = r.id) AS total,
      (SELECT COUNT(*) FROM run_items ri WHERE ri.run_id = r.id AND ri.kind = 'borrowed') AS borrowed_total,
      (SELECT COUNT(*) FROM run_items ri WHERE ri.run_id = r.id AND EXISTS
        (SELECT 1 FROM checks c WHERE c.run_id = r.id AND c.kind = ri.kind AND c.item_id = ri.item_id AND c.voided_at IS NULL)) AS checked
    FROM runs r LEFT JOIN users u ON u.id = r.created_by WHERE r.team_id = ? ${where}
    ORDER BY r.status = 'complete', r.created_at DESC`, teamId, ...args);
}
app.get('/api/runs', auth, wrap((req) => runSummary(req.user.team_id)));

const addOwnFromList = db.prepare(`INSERT OR IGNORE INTO run_items (run_id, kind, item_id, item_name, tag_id, category)
  SELECT ?, 'own', i.id, i.name, i.tag_id, i.category FROM list_items li JOIN items i ON i.id = li.item_id WHERE li.list_id = ?`);
const addBorrowedFromList = db.prepare(`INSERT OR IGNORE INTO run_items (run_id, kind, item_id, item_name, tag_id, category, source_host, owner_team)
  SELECT ?, 'borrowed', b.id, b.name, b.tag_id, b.category, b.source_host, b.owner_team
  FROM list_borrowed lb JOIN borrowed b ON b.id = lb.borrowed_id WHERE lb.list_id = ? AND b.status = 'out'`);
const addBorrowedWhere = (where) => db.prepare(`INSERT OR IGNORE INTO run_items (run_id, kind, item_id, item_name, tag_id, category, source_host, owner_team)
  SELECT ?, 'borrowed', b.id, b.name, b.tag_id, b.category, b.source_host, b.owner_team FROM borrowed b WHERE b.team_id = ? AND b.status = 'out' AND ${where}`);

// A run comes from a pack list, or (for handing gear back) from everything borrowed on one loan / from one owner.
app.post('/api/runs', auth, admin, wrap((req) => {
  const teamId = req.user.team_id;
  const stage = STAGES.includes(req.body.stage) ? req.body.stage : 'Pack';
  let list = null, link = null, ownerTeam = '';
  if (req.body.listId) {
    list = one('SELECT * FROM lists WHERE id = ? AND team_id = ?', Number(req.body.listId), teamId);
    if (!list) throw bad('Pick a pack list');
  } else if (req.body.linkId) {
    link = one('SELECT * FROM borrow_links WHERE id = ? AND team_id = ?', Number(req.body.linkId), teamId);
    if (!link) throw bad('Loan not found');
  } else if (req.body.borrowedAll || req.body.borrowedOwner) {
    ownerTeam = str(req.body.borrowedOwner, 80);
  } else throw bad('Pick a pack list');
  const src = list ? list.name : link ? `${link.owner_team || link.owner_host} — ${link.loan_name}` : `${ownerTeam || 'Borrowed gear'}`;
  const name = str(req.body.name, 120) || `${src} — ${stage}`;
  return tx(() => {
    const id = db.prepare('INSERT INTO runs (team_id, list_id, name, stage, created_by) VALUES (?,?,?,?,?)')
      .run(teamId, list?.id ?? null, name, stage, req.user.id).lastInsertRowid;
    let n = 0;
    if (list) n = addOwnFromList.run(id, list.id).changes + addBorrowedFromList.run(id, list.id).changes;
    else if (link) n = addBorrowedWhere('b.link_id = ?').run(id, teamId, link.id).changes;
    else n = ownerTeam ? addBorrowedWhere('b.owner_team = ?').run(id, teamId, ownerTeam).changes : addBorrowedWhere('1').run(id, teamId).changes;
    if (!n) throw bad(list ? 'That pack list has no items yet' : 'Nothing borrowed to hand back');
    return { id };
  });
}));

function runOf(req) {
  const r = one('SELECT * FROM runs WHERE id = ? AND team_id = ?', Number(req.params.id), req.user.team_id);
  if (!r) throw new HttpError(404, 'Run not found');
  return r;
}
function runDetail(run) {
  const items = all(`SELECT ri.kind, ri.item_id, ri.item_name AS name, ri.tag_id, ri.category, ri.source_host, ri.owner_team,
      b.due_at, b.status AS borrowed_status, b.link_id,
      c.id AS check_id, c.method, c.note, c.at, c.lat IS NOT NULL AS located, u.name AS checked_by
    FROM run_items ri
    LEFT JOIN borrowed b ON ri.kind = 'borrowed' AND b.id = ri.item_id
    LEFT JOIN checks c ON c.id = (SELECT id FROM checks WHERE run_id = ri.run_id AND kind = ri.kind AND item_id = ri.item_id AND voided_at IS NULL ORDER BY at LIMIT 1)
    LEFT JOIN users u ON u.id = c.user_id
    WHERE ri.run_id = ? ORDER BY ri.kind, ri.category, ri.item_name`, run.id);
  const completer = run.completed_by ? one('SELECT name FROM users WHERE id = ?', run.completed_by) : null;
  return { ...run, completed_by_name: completer?.name || null, items };
}
app.get('/api/runs/:id', auth, wrap((req) => runDetail(runOf(req))));

/** Finds the run item a scan refers to. A QR carries its server's host: our own tags have no host here. */
function findRunItem(req, run) {
  const b = req.body;
  if (b.itemId != null) {
    const kind = b.kind === 'borrowed' ? 'borrowed' : 'own';
    return one('SELECT * FROM run_items WHERE run_id = ? AND kind = ? AND item_id = ?', run.id, kind, Number(b.itemId));
  }
  const tag = str(b.tagId, 20).toUpperCase(), host = normHost(b.host);
  if (!tag) return null;
  if (isOwnHost(host, req)) {
    const own = one("SELECT * FROM run_items WHERE run_id = ? AND kind = 'own' AND tag_id = ?", run.id, tag);
    if (own) return own;
  }
  // borrowed gear: matched on server + tag (tag IDs are only unique per server). Also covers another team on this server.
  const hosts = host ? [host] : ownHosts(req);
  for (const h of hosts) {
    const ri = one("SELECT * FROM run_items WHERE run_id = ? AND kind = 'borrowed' AND tag_id = ? AND source_host = ?", run.id, tag, h);
    if (ri) return ri;
  }
  return null;
}

app.post('/api/runs/:id/checks', auth, wrap((req) => {
  const run = runOf(req);
  if (run.status !== 'open') throw new HttpError(409, 'This run is already complete');
  const method = ['qr', 'manual'].includes(req.body.method) ? req.body.method : null;
  if (!method) throw bad('Unknown check method');
  const note = str(req.body.note, 300);
  if (method === 'manual' && !note) throw bad('Manual checks need a note explaining why the tag was not scanned');
  const ri = findRunItem(req, run);
  if (!ri) throw new HttpError(404, 'That item is not on this pack list');
  const clientId = str(req.body.clientId, 64) || null;
  const res = { ok: true, itemId: ri.item_id, kind: ri.kind, name: ri.item_name };
  if (clientId && one('SELECT 1 FROM checks WHERE client_id = ?', clientId)) return { ...res, duplicate: true };
  if (one('SELECT 1 FROM checks WHERE run_id = ? AND kind = ? AND item_id = ? AND voided_at IS NULL', run.id, ri.kind, ri.item_id)) return { ...res, already: true };
  const at = isoAt(req.body.at);
  const loc = teamRow(req.user.team_id).record_locations ? parseLoc(req.body.loc) : null;
  tx(() => {
    db.prepare('INSERT INTO checks (run_id, kind, item_id, method, note, user_id, at, client_id, lat, lng, acc) VALUES (?,?,?,?,?,?,?,?,?,?,?)')
      .run(run.id, ri.kind, ri.item_id, method, note, req.user.id, at, clientId, loc?.lat ?? null, loc?.lng ?? null, loc?.acc ?? null);
    if (ri.kind === 'borrowed') queueLoanEvent(ri.item_id, 'scan', { at, stage: run.stage, loc, teamName: req.user.team_name, eventId: clientId });
  });
  kickOutbox();
  return { ...res, located: !!loc };
}));

// Admin: undo a check (kept in history as voided)
app.delete('/api/runs/:id/checks/:itemId', auth, admin, wrap((req) => {
  const run = runOf(req);
  if (run.status !== 'open') throw new HttpError(409, 'Reopen the run first');
  const kind = req.query.kind === 'borrowed' ? 'borrowed' : 'own';
  db.prepare("UPDATE checks SET voided_at = datetime('now'), voided_by = ? WHERE run_id = ? AND kind = ? AND item_id = ? AND voided_at IS NULL")
    .run(req.user.id, run.id, kind, Number(req.params.itemId));
  return { ok: true };
}));

app.post('/api/runs/:id/complete', auth, wrap((req) => {
  const run = runOf(req);
  if (run.status === 'complete') return { ok: true };
  const missing = all(`SELECT ri.item_name FROM run_items ri WHERE ri.run_id = ? AND NOT EXISTS
     (SELECT 1 FROM checks c WHERE c.run_id = ri.run_id AND c.kind = ri.kind AND c.item_id = ri.item_id AND c.voided_at IS NULL)`, run.id);
  if (missing.length) throw new HttpError(409, `Can't complete — ${missing.length} item(s) not scanned or checked: ${missing.slice(0, 5).map((m) => m.item_name).join(', ')}${missing.length > 5 ? '…' : ''}`);
  let returned = 0;
  tx(() => {
    db.prepare("UPDATE runs SET status = 'complete', completed_at = datetime('now'), completed_by = ? WHERE id = ?").run(req.user.id, run.id);
    // A completed Return run hands every borrowed item on it back to its owner.
    if (run.stage === 'Return') {
      for (const ri of all("SELECT item_id FROM run_items WHERE run_id = ? AND kind = 'borrowed'", run.id)) {
        if (returnBorrowed(ri.item_id, req.user, `Return run: ${run.name}`)) returned++;
      }
    }
  });
  kickOutbox();
  return { ok: true, returned };
}));
app.post('/api/runs/:id/reopen', auth, admin, wrap((req) => {
  db.prepare("UPDATE runs SET status = 'open', completed_at = NULL, completed_by = NULL WHERE id = ?").run(runOf(req).id);
  return { ok: true };
}));
app.delete('/api/runs/:id', auth, admin, wrap((req) => {
  db.prepare('DELETE FROM runs WHERE id = ?').run(runOf(req).id);
  return { ok: true };
}));
app.get('/api/runs/:id/history', auth, wrap((req) => {
  const run = runOf(req);
  return all(`SELECT c.*, ri.item_name, u.name AS user_name, v.name AS voided_by_name FROM checks c
    JOIN run_items ri ON ri.run_id = c.run_id AND ri.kind = c.kind AND ri.item_id = c.item_id
    LEFT JOIN users u ON u.id = c.user_id LEFT JOIN users v ON v.id = c.voided_by
    WHERE c.run_id = ? ORDER BY c.at DESC`, run.id);
}));

// ----- tag lookup (where a scanned NFC/QR URL lands) -----
app.get('/api/tags/:tagId', auth, wrap((req) => {
  const item = one('SELECT * FROM items WHERE tag_id = ? AND team_id = ?', str(req.params.tagId, 20).toUpperCase(), req.user.team_id);
  if (!item) throw new HttpError(404, 'No gear with that tag on your team');
  const runs = all(`SELECT r.id, r.name, r.stage, EXISTS(SELECT 1 FROM checks c WHERE c.run_id = r.id AND c.item_id = ? AND c.voided_at IS NULL) AS checked
    FROM runs r JOIN run_items ri ON ri.run_id = r.id AND ri.item_id = ?
    WHERE r.team_id = ? AND r.status = 'open' ORDER BY r.created_at DESC`, item.id, item.id, req.user.team_id);
  const loan = one(`SELECT l.id, l.name, l.status, l.due_at, COALESCE(NULLIF(l.borrower_team,''), l.borrower) AS borrower, li.status AS item_status
    FROM loan_items li JOIN loans l ON l.id = li.loan_id WHERE li.item_id = ? AND l.status IN ('pending','active') AND li.status != 'returned'`, item.id);
  return { item, runs, loan, url: `${baseUrl(req)}/t/${item.tag_id}` };
}));

// =====================================================================
//  Phase 2 — public name cards + lost & found (opt-in per team, never serials)
// =====================================================================
const publicLimit = limiter(60, 60e3), foundLimit = limiter(5, 10 * 60e3), claimLimit = limiter(10, 60e3);
function publicCard(tag) {
  const row = one(`SELECT i.id, i.tag_id, i.name, i.category, i.team_id, t.name AS team, t.contact, t.name_cards
    FROM items i JOIN teams t ON t.id = i.team_id WHERE i.tag_id = ?`, str(tag, 20).toUpperCase());
  if (!row || !row.name_cards) throw new HttpError(404, 'No public info for that tag');
  return { row, card: { tag: row.tag_id, name: row.name, category: row.category, team: row.team, contact: row.contact || '', lostAndFound: true } };
}
const cors = (req, res, next) => { res.set('Access-Control-Allow-Origin', '*'); res.set('Cache-Control', 'no-store'); next(); };
app.get('/api/public/tags/:tag', cors, publicLimit, wrap((req) => publicCard(req.params.tag).card));
app.post('/api/public/tags/:tag/found', foundLimit, wrap((req) => {
  const { row } = publicCard(req.params.tag);
  const message = str(req.body.message, 500), contact = str(req.body.contact, 200), loc = parseLoc(req.body.loc);
  if (!message && !contact && !loc) throw bad('Add a message, a way to reach you, or your location');
  const { n } = one('SELECT COUNT(*) AS n FROM found_reports WHERE item_id = ? AND resolved_at IS NULL', row.id);
  if (n >= 25) throw new HttpError(429, 'This item already has a lot of open reports');
  db.prepare('INSERT INTO found_reports (team_id, item_id, message, contact, lat, lng, acc) VALUES (?,?,?,?,?,?,?)')
    .run(row.team_id, row.id, message, contact, loc?.lat ?? null, loc?.lng ?? null, loc?.acc ?? null);
  return { ok: true, team: row.team };
}));
app.get('/api/found', auth, wrap((req) => all(`SELECT f.*, i.name AS item_name, i.tag_id FROM found_reports f JOIN items i ON i.id = f.item_id
  WHERE f.team_id = ? ORDER BY f.resolved_at IS NOT NULL, f.created_at DESC LIMIT 100`, req.user.team_id)));
app.post('/api/found/:id/resolve', auth, admin, wrap((req) => {
  const r = db.prepare("UPDATE found_reports SET resolved_at = datetime('now'), resolved_by = ? WHERE id = ? AND team_id = ? AND resolved_at IS NULL")
    .run(req.user.id, Number(req.params.id), req.user.team_id);
  if (!r.changes) throw new HttpError(404, 'Report not found');
  return { ok: true };
}));

// =====================================================================
//  Phase 3, owner side — loans. A loan's share link is claimed once by the borrowing team's server,
//  which gets a private key back and uses it to report scans (time, team, location) and returns.
// =====================================================================
const LOAN_TYPES = ['show', 'short', 'long', 'rental'];
const loanUrl = (req, token) => `${baseUrl(req)}/l/${token}`;
function loanOf(req) {
  const l = one('SELECT * FROM loans WHERE id = ? AND team_id = ?', Number(req.params.id), req.user.team_id);
  if (!l) throw new HttpError(404, 'Loan not found');
  return l;
}
const publicLoan = (l) => { const { token_hash, key_hash, ...rest } = l; return { ...rest, link_expired: l.status === 'pending' && l.token_expires < Date.now() }; };
function loanItemsDetail(loan) {
  const items = all(`SELECT li.*, i.name, i.tag_id, i.category, i.manufacturer, i.model, i.serial FROM loan_items li
    JOIN items i ON i.id = li.item_id WHERE li.loan_id = ? ORDER BY i.category, i.name`, loan.id);
  for (const it of items) {
    it.last = one('SELECT at, type, team_name, stage, lat, lng, acc FROM loan_events WHERE loan_id = ? AND item_id = ? ORDER BY at DESC LIMIT 1', loan.id, it.item_id);
    it.lastLocated = one('SELECT at, type, team_name, stage, lat, lng, acc FROM loan_events WHERE loan_id = ? AND item_id = ? AND lat IS NOT NULL ORDER BY at DESC LIMIT 1', loan.id, it.item_id);
  }
  return items;
}
function assertLoanable(teamId, itemIds, exceptLoan = 0) {
  if (!itemIds.length) throw bad('Pick at least one item to lend');
  if (itemIds.length > 500) throw bad('Max 500 items per loan');
  for (const id of itemIds) {
    const it = one('SELECT id, name FROM items WHERE id = ? AND team_id = ?', id, teamId);
    if (!it) throw bad('One of those items is not on your team');
    const busy = one(`SELECT l.name FROM loan_items li JOIN loans l ON l.id = li.loan_id
      WHERE li.item_id = ? AND l.id != ? AND l.status IN ('pending','active') AND li.status != 'returned'`, id, exceptLoan);
    if (busy) throw bad(`${it.name} is already out on “${busy.name}”`);
  }
}
const parseLoanItems = (arr) => (Array.isArray(arr) ? arr : []).map((x) => (x && typeof x === 'object' ? { id: Number(x.id), share: 'shareSerial' in x ? bool01(x.shareSerial) : null } : { id: Number(x), share: null }))
  .filter((x) => Number.isInteger(x.id));

app.get('/api/loans', auth, wrap((req) => all(`SELECT l.id, l.name, l.borrower, l.borrower_team, l.borrower_host, l.loan_type, l.starts_at, l.due_at, l.status,
    l.claimed_at, l.last_contact_at, l.created_at, l.ended_at, l.token_expires,
    (SELECT COUNT(*) FROM loan_items li WHERE li.loan_id = l.id) AS item_count,
    (SELECT COUNT(*) FROM loan_items li WHERE li.loan_id = l.id AND li.status = 'returned') AS returned_count,
    (SELECT COUNT(*) FROM loan_items li WHERE li.loan_id = l.id AND li.status = 'handed_back') AS handed_back_count,
    (SELECT MAX(at) FROM loan_events e WHERE e.loan_id = l.id AND e.type = 'scan') AS last_scan_at
  FROM loans l WHERE l.team_id = ? ORDER BY l.status IN ('ended','revoked'), COALESCE(l.due_at, '9999'), l.created_at DESC`, req.user.team_id)
  .map((l) => ({ ...l, link_expired: l.status === 'pending' && l.token_expires < Date.now() }))));

app.post('/api/loans', auth, admin, wrap((req) => {
  const b = req.body, teamId = req.user.team_id;
  const name = str(b.name, 120), borrower = str(b.borrower, 120);
  if (!name) throw bad('Give the loan a name, e.g. “Backline for Nov 18”');
  const items = parseLoanItems(b.items);
  const ids = [...new Set(items.map((x) => x.id))];
  assertLoanable(teamId, ids);
  const startsAt = validDate(b.startsAt), dueAt = validDate(b.dueAt);
  if (b.dueAt && !dueAt) throw bad('Due date is not a valid date');
  if (startsAt && dueAt && dueAt < startsAt) throw bad('Due date is before the start date');
  const token = newToken();
  const id = tx(() => {
    const id = db.prepare(`INSERT INTO loans (team_id, name, borrower, loan_type, starts_at, due_at, notes, token_hash, token_expires, created_by)
      VALUES (?,?,?,?,?,?,?,?,?,?)`).run(teamId, name, borrower, LOAN_TYPES.includes(b.type) ? b.type : 'show', startsAt, dueAt,
      str(b.notes, 500), sha256(token), Date.now() + LINK_DAYS * 864e5, req.user.id).lastInsertRowid;
    const ins = db.prepare('INSERT INTO loan_items (loan_id, item_id, share_serial) SELECT ?, id, ? FROM items WHERE id = ?');
    for (const x of items) if (ids.includes(x.id)) { ins.run(id, x.share ?? one('SELECT share_serial FROM items WHERE id = ?', x.id).share_serial, x.id); ids.splice(ids.indexOf(x.id), 1); }
    return id;
  });
  return { id, token, shareUrl: loanUrl(req, token), expiresDays: LINK_DAYS };
}));

app.get('/api/loans/:id', auth, wrap((req) => {
  const l = loanOf(req);
  const events = all(`SELECT e.*, i.name AS item_name FROM loan_events e LEFT JOIN items i ON i.id = e.item_id
    WHERE e.loan_id = ? ORDER BY e.at DESC LIMIT 100`, l.id);
  return { ...publicLoan(l), items: loanItemsDetail(l), events };
}));

app.patch('/api/loans/:id', auth, admin, wrap((req) => {
  const l = loanOf(req), b = req.body;
  if (['ended', 'revoked'].includes(l.status)) throw new HttpError(409, 'This loan is closed');
  const name = 'name' in b ? str(b.name, 120) || l.name : l.name;
  const dueAt = 'dueAt' in b ? validDate(b.dueAt) : l.due_at;
  if (b.dueAt && !dueAt) throw bad('Due date is not a valid date');
  const startsAt = 'startsAt' in b ? validDate(b.startsAt) : l.starts_at;
  tx(() => {
    db.prepare('UPDATE loans SET name = ?, borrower = ?, loan_type = ?, starts_at = ?, due_at = ?, notes = ? WHERE id = ?').run(
      name, 'borrower' in b ? str(b.borrower, 120) : l.borrower, LOAN_TYPES.includes(b.type) ? b.type : l.loan_type,
      startsAt, dueAt, 'notes' in b ? str(b.notes, 500) : l.notes, l.id);
    // per-item serial sharing
    for (const x of parseLoanItems(b.items)) if (x.share !== null) db.prepare('UPDATE loan_items SET share_serial = ? WHERE loan_id = ? AND item_id = ?').run(x.share, l.id, x.id);
    const add = parseLoanItems(b.addItems).filter((x) => !one('SELECT 1 FROM loan_items WHERE loan_id = ? AND item_id = ?', l.id, x.id));
    if (add.length) {
      assertLoanable(l.team_id, add.map((x) => x.id), l.id);
      for (const x of add) db.prepare('INSERT INTO loan_items (loan_id, item_id, share_serial) SELECT ?, id, ? FROM items WHERE id = ?')
        .run(l.id, x.share ?? one('SELECT share_serial FROM items WHERE id = ?', x.id).share_serial, x.id);
    }
    for (const x of parseLoanItems(b.removeItems)) db.prepare('DELETE FROM loan_items WHERE loan_id = ? AND item_id = ?').run(l.id, x.id);
    if (!one('SELECT 1 FROM loan_items WHERE loan_id = ?', l.id)) throw bad('A loan needs at least one item. Revoke or end it instead.');
  });
  return { ok: true };
}));

app.post('/api/loans/:id/link', auth, admin, wrap((req) => {
  const l = loanOf(req);
  if (l.status !== 'pending') throw new HttpError(409, 'This link was already claimed. Revoke the loan and make a new one if it went to the wrong team.');
  const token = newToken();
  db.prepare('UPDATE loans SET token_hash = ?, token_expires = ? WHERE id = ?').run(sha256(token), Date.now() + LINK_DAYS * 864e5, l.id);
  return { token, shareUrl: loanUrl(req, token), expiresDays: LINK_DAYS };
}));

function maybeEndLoan(loanId) {
  const left = one("SELECT COUNT(*) AS n FROM loan_items WHERE loan_id = ? AND status != 'returned'", loanId).n;
  if (!left) db.prepare("UPDATE loans SET status = 'ended', ended_at = datetime('now'), token_hash = NULL WHERE id = ? AND status IN ('pending','active')").run(loanId);
  return !left;
}
// Owner confirms gear is physically back
app.post('/api/loans/:id/checkin', auth, admin, wrap((req) => {
  const l = loanOf(req);
  const ids = Array.isArray(req.body.itemIds) ? req.body.itemIds.map(Number) : [];
  if (!ids.length) throw bad('Pick the items that came back');
  let ended = false;
  tx(() => {
    const up = db.prepare("UPDATE loan_items SET status = 'returned', returned_at = datetime('now') WHERE loan_id = ? AND item_id = ? AND status != 'returned'");
    for (const id of ids) up.run(l.id, id);
    ended = maybeEndLoan(l.id);
  });
  return { ok: true, ended };
}));
app.post('/api/loans/:id/end', auth, admin, wrap((req) => {
  const l = loanOf(req);
  tx(() => {
    db.prepare("UPDATE loan_items SET status = 'returned', returned_at = COALESCE(returned_at, datetime('now')) WHERE loan_id = ?").run(l.id);
    maybeEndLoan(l.id);
  });
  return { ok: true };
}));
app.post('/api/loans/:id/revoke', auth, admin, wrap((req) => {
  const l = loanOf(req);
  db.prepare("UPDATE loans SET status = 'revoked', token_hash = NULL, ended_at = datetime('now') WHERE id = ?").run(l.id);
  return { ok: true };
}));
app.delete('/api/loans/:id', auth, admin, wrap((req) => {
  const l = loanOf(req);
  if (l.status === 'active') throw new HttpError(409, 'End or revoke the loan first');
  db.prepare('DELETE FROM loans WHERE id = ?').run(l.id);
  return { ok: true };
}));

// ---- federation API (called by the borrowing team's Strike server, no cookies) ----
function loanPayload(l) {
  const team = teamRow(l.team_id);
  const items = all(`SELECT i.tag_id, i.name, i.category, i.manufacturer, i.model, i.serial, li.share_serial, li.status
    FROM loan_items li JOIN items i ON i.id = li.item_id WHERE li.loan_id = ? ORDER BY i.category, i.name`, l.id)
    .map((x) => ({ tag: x.tag_id, name: x.name, category: x.category, manufacturer: x.manufacturer, model: x.model,
      serial: x.share_serial ? x.serial : '', serialShared: !!x.share_serial, status: x.status }));
  return { loan: { id: l.id, name: l.name, type: l.loan_type, startsAt: l.starts_at, dueAt: l.due_at, status: l.status, notes: l.notes,
    ownerTeam: team.name, ownerContact: team.contact || '' }, items };
}
function fedClaim(body, ctx = {}) {
  const token = str(body.token, 64).toUpperCase();
  const l = token && one('SELECT * FROM loans WHERE token_hash = ?', sha256(token));
  if (!l || l.status !== 'pending') throw new HttpError(404, 'That loan link is not valid, or it was already used');
  if (l.token_expires < Date.now()) throw new HttpError(410, 'That loan link expired. Ask the owner for a new one.');
  if (ctx.teamId && ctx.teamId === l.team_id) throw bad("That's your own team's loan link");
  const key = newToken(40);
  const r = db.prepare(`UPDATE loans SET status = 'active', token_hash = NULL, key_hash = ?, borrower_team = ?, borrower_host = ?,
    claimed_at = datetime('now'), last_contact_at = datetime('now') WHERE id = ? AND status = 'pending' AND token_hash = ?`)
    .run(sha256(key), str(body.team, 80) || 'Borrowing team', normHost(body.host), l.id, sha256(token));
  if (!r.changes) throw new HttpError(404, 'That loan link was already used');
  return { key, ...loanPayload(one('SELECT * FROM loans WHERE id = ?', l.id)) };
}
function fedLoanByKey(key) {
  const l = key && one('SELECT * FROM loans WHERE key_hash = ?', sha256(key));
  if (!l) throw new HttpError(401, 'Unknown loan key');
  if (l.status === 'revoked') throw new HttpError(410, 'The owner revoked this loan');
  db.prepare("UPDATE loans SET last_contact_at = datetime('now') WHERE id = ?").run(l.id);
  return l;
}
function fedEvents(l, body) {
  const evs = Array.isArray(body.events) ? body.events.slice(0, 200) : [];
  let accepted = 0;
  tx(() => {
    for (const e of evs) {
      if (!e || typeof e !== 'object') continue;
      const type = ['scan', 'returned', 'received'].includes(e.type) ? e.type : null;
      const id = str(e.id, 64), tag = str(e.tag, 20).toUpperCase();
      if (!type || !id || !tag) continue;
      const li = one('SELECT li.* FROM loan_items li JOIN items i ON i.id = li.item_id WHERE li.loan_id = ? AND i.tag_id = ?', l.id, tag);
      if (!li) continue;
      const loc = parseLoc(e.loc);
      const r = db.prepare(`INSERT OR IGNORE INTO loan_events (loan_id, item_id, event_id, type, at, team_name, stage, lat, lng, acc)
        VALUES (?,?,?,?,?,?,?,?,?,?)`).run(l.id, li.item_id, id, type, isoAt(e.at), str(e.team, 80) || l.borrower_team, str(e.stage, 30),
        loc?.lat ?? null, loc?.lng ?? null, loc?.acc ?? null);
      if (r.changes) accepted++;
      if (type === 'returned' && li.status === 'out') db.prepare("UPDATE loan_items SET status = 'handed_back', handed_back_at = datetime('now') WHERE loan_id = ? AND item_id = ?").run(l.id, li.item_id);
    }
  });
  return { ok: true, accepted, status: one('SELECT status FROM loans WHERE id = ?', l.id).status };
}
const bearer = (req) => (String(req.get('authorization') || '').match(/^Bearer\s+([A-Za-z0-9]{20,80})$/) || [])[1] || '';
app.post('/api/fed/claim', claimLimit, wrap((req) => fedClaim(req.body)));
app.get('/api/fed/loan', claimLimit, wrap((req) => loanPayload(fedLoanByKey(bearer(req)))));
app.post('/api/fed/events', limiter(120, 60e3), wrap((req) => fedEvents(fedLoanByKey(bearer(req)), req.body)));
app.get('/api/fed/hello', cors, (req, res) => res.json({ strike: true, version: VERSION }));

/** In-process version of the federation API, for two teams on the same server. */
function localPeer(method, pathname, body, key, ctx) {
  const m = pathname.match(/^\/api\/public\/tags\/([0-9A-Za-z]{4,20})$/);
  if (method === 'GET' && m) return publicCard(m[1]).card;
  if (method === 'POST' && pathname === '/api/fed/claim') return fedClaim(body, ctx);
  if (method === 'GET' && pathname === '/api/fed/loan') return loanPayload(fedLoanByKey(key));
  if (method === 'POST' && pathname === '/api/fed/events') return fedEvents(fedLoanByKey(key), body);
  throw new HttpError(404, 'Not found');
}

// =====================================================================
//  Phase 1 + 3, borrower side — gear borrowed from other teams. Kept apart from your own items.
// =====================================================================
/** Parses a scanned QR / pasted link: { host, tag } or { host, loanToken }. */
function parseRef(v) {
  const s = String(v || '').trim();
  let m = s.match(/^(?:https?:\/\/)?([^/\s?#]+)\/(t|l)\/([0-9A-Za-z]{4,64})\/?(?:[?#].*)?$/i);
  if (m) {
    const host = normHost(m[1]);
    if (!host) return null;
    return m[2].toLowerCase() === 't' ? { host, tag: m[3].toUpperCase() } : { host, loanToken: m[3].toUpperCase() };
  }
  return null;
}
function borrowedOf(req) {
  const b = one('SELECT * FROM borrowed WHERE id = ? AND team_id = ?', Number(req.params.id), req.user.team_id);
  if (!b) throw new HttpError(404, 'Borrowed item not found');
  return b;
}
const BORROWED_SELECT = `SELECT b.*, k.loan_name, k.status AS link_status, k.owner_host AS link_host, k.last_sync_at, k.last_error AS link_error,
    (SELECT MAX(c.at) FROM checks c WHERE c.kind = 'borrowed' AND c.item_id = b.id AND c.voided_at IS NULL) AS last_scan_at
  FROM borrowed b LEFT JOIN borrow_links k ON k.id = b.link_id`;
app.get('/api/borrowed', auth, wrap((req) => all(`${BORROWED_SELECT} WHERE b.team_id = ?
  ORDER BY b.status = 'returned', b.owner_team, b.category, b.name`, req.user.team_id)));
app.get('/api/borrowed/:id', auth, wrap((req) => {
  const b = one(`${BORROWED_SELECT} WHERE b.id = ? AND b.team_id = ?`, Number(req.params.id), req.user.team_id);
  if (!b) throw new HttpError(404, 'Borrowed item not found');
  b.scans = all(`SELECT c.at, c.method, c.lat, c.lng, c.acc, r.stage, r.name AS run_name, u.name AS user_name FROM checks c
    JOIN runs r ON r.id = c.run_id LEFT JOIN users u ON u.id = c.user_id WHERE c.kind = 'borrowed' AND c.item_id = ? AND c.voided_at IS NULL
    ORDER BY c.at DESC LIMIT 25`, b.id);
  b.runs = all(`SELECT r.id, r.name, r.stage FROM runs r JOIN run_items ri ON ri.run_id = r.id AND ri.kind = 'borrowed' AND ri.item_id = ?
    WHERE r.status = 'open'`, b.id);
  return b;
}));

// Look up a scanned / pasted tag before importing it: is it ours, already here, and what does the owner's name card say?
app.post('/api/borrowed/lookup', auth, admin, wrap(async (req) => {
  const ref = parseRef(req.body.url) || (req.body.host && req.body.tag ? { host: normHost(req.body.host), tag: str(req.body.tag, 20).toUpperCase() } : null);
  if (!ref || !ref.host) throw bad("That doesn't look like a Strike tag link (https://server/t/TAG)");
  if (ref.loanToken) return { ...ref, kind: 'loan' };
  if (isOwnHost(ref.host, req) && one('SELECT 1 FROM items WHERE tag_id = ? AND team_id = ?', ref.tag, req.user.team_id)) {
    throw bad("That's your own gear, not borrowed");
  }
  const existing = one("SELECT id, name FROM borrowed WHERE team_id = ? AND source_host = ? AND tag_id = ? AND status = 'out'", req.user.team_id, ref.host, ref.tag);
  let card = null, cardError = '';
  try { card = await peer(ref.host, 'GET', `/api/public/tags/${ref.tag}`, undefined, undefined, { req }); }
  catch (e) { cardError = e.status === 404 ? "The owner hasn't turned on name cards, so fill in the details yourself." : e.message; }
  if (card && typeof card === 'object') card = { name: str(card.name, 120), category: str(card.category, 60), team: str(card.team, 80), contact: str(card.contact, 200) };
  return { ...ref, kind: 'tag', existing: existing || null, card, cardError };
}));

const BORROWED_FIELDS = { name: 120, category: 60, ownerTeam: 80, ownerContact: 200, manufacturer: 80, model: 80, serial: 80, notes: 500 };
app.post('/api/borrowed', auth, admin, wrap((req) => {
  const b = req.body;
  const host = normHost(b.host) || (parseRef(b.url) || {}).host, tag = (str(b.tag, 20) || (parseRef(b.url) || {}).tag || '').toUpperCase();
  if (!host || !/^[0-9A-Z]{4,20}$/.test(tag)) throw bad('Server and tag ID are required');
  if (isOwnHost(host, req) && one('SELECT 1 FROM items WHERE tag_id = ? AND team_id = ?', tag, req.user.team_id)) throw bad("That's your own gear, not borrowed");
  const f = Object.fromEntries(Object.entries(BORROWED_FIELDS).map(([k, n]) => [k, str(b[k], n)]));
  if (!f.name) throw bad('Item name required');
  const dueAt = validDate(b.dueAt);
  if (one("SELECT 1 FROM borrowed WHERE team_id = ? AND source_host = ? AND tag_id = ? AND status = 'out'", req.user.team_id, host, tag)) throw bad('That item is already in your borrowed gear');
  const id = tx(() => {
    const id = db.prepare(`INSERT INTO borrowed (team_id, source_host, tag_id, name, category, owner_team, owner_contact, manufacturer, model, serial, notes, due_at, imported_by)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(req.user.team_id, host, tag, f.name, f.category, f.ownerTeam, f.ownerContact, f.manufacturer, f.model, f.serial, f.notes, dueAt, req.user.id).lastInsertRowid;
    if (b.listId) {
      const l = one('SELECT id FROM lists WHERE id = ? AND team_id = ?', Number(b.listId), req.user.team_id);
      if (l) db.prepare('INSERT OR IGNORE INTO list_borrowed (list_id, borrowed_id) VALUES (?,?)').run(l.id, id);
    }
    return id;
  });
  return one('SELECT * FROM borrowed WHERE id = ?', id);
}));
app.patch('/api/borrowed/:id', auth, admin, wrap((req) => {
  const it = borrowedOf(req), b = req.body;
  // details of gear on a live loan come from the owner; you can still keep your own notes on it
  const locked = it.link_id && one("SELECT 1 FROM borrow_links WHERE id = ? AND status = 'active'", it.link_id);
  const f = {};
  for (const [k, n] of Object.entries(BORROWED_FIELDS)) f[k] = k in b && (!locked || k === 'notes') ? str(b[k], n) : it[{ ownerTeam: 'owner_team', ownerContact: 'owner_contact' }[k] || k];
  if (!f.name) throw bad('Item name required');
  const dueAt = 'dueAt' in b && !locked ? validDate(b.dueAt) : it.due_at;
  db.prepare(`UPDATE borrowed SET name=?, category=?, owner_team=?, owner_contact=?, manufacturer=?, model=?, serial=?, notes=?, due_at=? WHERE id=?`)
    .run(f.name, f.category, f.ownerTeam, f.ownerContact, f.manufacturer, f.model, f.serial, f.notes, dueAt, it.id);
  return one('SELECT * FROM borrowed WHERE id = ?', it.id);
}));
app.delete('/api/borrowed/:id', auth, admin, wrap((req) => {
  const it = borrowedOf(req);
  if (it.status === 'out' && it.link_id && one("SELECT 1 FROM borrow_links WHERE id = ? AND status = 'active'", it.link_id))
    throw bad('This item is on a live loan. Hand it back to the owner instead of deleting it.');
  db.prepare('DELETE FROM borrowed WHERE id = ?').run(it.id);
  return { ok: true };
}));
/** Gear that went back to its owner comes off pack lists and off open runs where it wasn't scanned yet (so they can still be completed). */
function dropReturned(id) {
  db.prepare('DELETE FROM list_borrowed WHERE borrowed_id = ?').run(id);
  db.prepare(`DELETE FROM run_items WHERE kind = 'borrowed' AND item_id = ? AND run_id IN (SELECT id FROM runs WHERE status = 'open' AND stage != 'Return')
    AND NOT EXISTS (SELECT 1 FROM checks c WHERE c.run_id = run_items.run_id AND c.kind = 'borrowed' AND c.item_id = run_items.item_id AND c.voided_at IS NULL)`).run(id);
}
/** Marks one borrowed item as handed back and tells the owner (if it came in on a loan). Call inside tx(). */
function returnBorrowed(id, user, note = '') {
  const it = one('SELECT * FROM borrowed WHERE id = ?', id);
  if (!it || it.status !== 'out') return false;
  db.prepare("UPDATE borrowed SET status = 'returned', returned_at = datetime('now'), returned_by = ?, return_note = ? WHERE id = ?").run(user?.id ?? null, str(note, 300), id);
  dropReturned(id);
  queueLoanEvent(id, 'returned', { at: new Date().toISOString(), teamName: user ? teamRow(user.team_id).name : '' });
  return true;
}
app.post('/api/borrowed/:id/return', auth, admin, wrap((req) => {
  const it = borrowedOf(req);
  if (it.status !== 'out') throw bad('Already handed back');
  tx(() => returnBorrowed(it.id, req.user, str(req.body.note, 300)));
  kickOutbox();
  return { ok: true };
}));

// ---- loan links (borrower side) ----
function linkOf(req) {
  const k = one('SELECT * FROM borrow_links WHERE id = ? AND team_id = ?', Number(req.params.id), req.user.team_id);
  if (!k) throw new HttpError(404, 'Loan not found');
  return k;
}
const publicLink = (k) => { const { key, ...rest } = k; return rest; };
/** Brings local borrowed rows in line with what the owner says is on the loan. Call inside tx(). */
function applyLoanPayload(link, data, user) {
  const L = data.loan || {};
  const status = L.status === 'revoked' ? 'revoked' : L.status === 'ended' ? 'ended' : 'active';
  db.prepare(`UPDATE borrow_links SET owner_team = ?, loan_name = ?, loan_type = ?, notes = ?, starts_at = ?, due_at = ?, status = ?,
    last_sync_at = datetime('now'), last_error = '' WHERE id = ?`).run(str(L.ownerTeam, 80) || link.owner_team, str(L.name, 120) || link.loan_name,
    str(L.type, 20), str(L.notes, 500), validDate(L.startsAt), validDate(L.dueAt), status, link.id);
  const items = Array.isArray(data.items) ? data.items.slice(0, 500) : [];
  const seen = new Set();
  for (const r of items) {
    const tag = str(r.tag, 20).toUpperCase(); if (!/^[0-9A-Z]{4,20}$/.test(tag)) continue;
    seen.add(tag);
    const f = { name: str(r.name, 120) || tag, category: str(r.category, 60), manufacturer: str(r.manufacturer, 80), model: str(r.model, 80), serial: r.serialShared ? str(r.serial, 80) : '' };
    let row = one("SELECT * FROM borrowed WHERE team_id = ? AND source_host = ? AND tag_id = ? AND status = 'out'", link.team_id, link.owner_host, tag);
    if (r.status === 'returned') { // owner checked it back in
      if (row && row.link_id === link.id) {
        db.prepare("UPDATE borrowed SET status = 'returned', returned_at = datetime('now'), return_note = 'Checked in by the owner' WHERE id = ?").run(row.id);
        dropReturned(row.id);
      }
      continue;
    }
    if (row && row.link_id && row.link_id !== link.id && one("SELECT 1 FROM borrow_links WHERE id = ? AND status = 'active'", row.link_id)) continue;
    if (row) {
      db.prepare(`UPDATE borrowed SET name=?, category=CASE WHEN category = '' THEN ? ELSE category END, manufacturer=?, model=?, serial=?,
        owner_team=?, owner_contact=?, due_at=?, link_id=? WHERE id=?`).run(f.name, f.category, f.manufacturer, f.model, f.serial,
        str(L.ownerTeam, 80), str(L.ownerContact, 200), validDate(L.dueAt), link.id, row.id);
    } else if (r.status !== 'handed_back' && status === 'active') {
      db.prepare(`INSERT INTO borrowed (team_id, source_host, tag_id, name, category, owner_team, owner_contact, manufacturer, model, serial, due_at, link_id, imported_by)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(link.team_id, link.owner_host, tag, f.name, f.category, str(L.ownerTeam, 80), str(L.ownerContact, 200),
        f.manufacturer, f.model, f.serial, validDate(L.dueAt), link.id, user?.id ?? null);
    }
  }
  // the owner took items off the loan
  for (const row of all("SELECT id, tag_id FROM borrowed WHERE link_id = ? AND status = 'out'", link.id)) {
    if (!seen.has(row.tag_id)) {
      db.prepare("UPDATE borrowed SET status = 'returned', returned_at = datetime('now'), return_note = 'Removed from the loan by the owner' WHERE id = ?").run(row.id);
      dropReturned(row.id);
    }
  }
}
app.get('/api/borrow-links', auth, wrap((req) => all(`SELECT k.*, (SELECT COUNT(*) FROM borrowed b WHERE b.link_id = k.id AND b.status = 'out') AS out_count,
    (SELECT COUNT(*) FROM borrowed b WHERE b.link_id = k.id) AS item_count,
    (SELECT COUNT(*) FROM outbox o WHERE o.link_id = k.id) AS pending_reports
  FROM borrow_links k WHERE k.team_id = ? ORDER BY k.status != 'active', COALESCE(k.due_at, '9999'), k.created_at DESC`, req.user.team_id).map(publicLink)));
app.get('/api/borrow-links/:id', auth, wrap((req) => {
  const k = linkOf(req);
  return { ...publicLink(k), items: all(`${BORROWED_SELECT} WHERE b.link_id = ? ORDER BY b.status = 'returned', b.category, b.name`, k.id),
    pending_reports: one('SELECT COUNT(*) AS n FROM outbox WHERE link_id = ?', k.id).n };
}));
// Claim a loan link: our server calls the owner's server once, gets a private key, imports the items.
app.post('/api/borrow-links', auth, admin, wrap(async (req) => {
  const ref = parseRef(req.body.url);
  if (!ref || !ref.loanToken) throw bad("That doesn't look like a Strike loan link (https://server/l/…)");
  const me = teamRow(req.user.team_id);
  let data;
  try {
    data = await peer(ref.host, 'POST', '/api/fed/claim', { token: ref.loanToken, team: me.name, host: ownHosts(req)[0] || '' }, undefined, { req, teamId: me.id });
  } catch (e) { throw new HttpError(e.status >= 400 && e.status < 500 ? 400 : 502, e.message); }
  if (!data || typeof data.key !== 'string' || !data.loan) throw new HttpError(502, 'That server did not answer like a Strike server');
  const id = tx(() => {
    const id = db.prepare('INSERT INTO borrow_links (team_id, owner_host, remote_loan_id, key, created_by) VALUES (?,?,?,?,?)')
      .run(me.id, ref.host, Number(data.loan.id) || null, data.key, req.user.id).lastInsertRowid;
    const link = one('SELECT * FROM borrow_links WHERE id = ?', id);
    applyLoanPayload(link, data, req.user);
    for (const b of all("SELECT id FROM borrowed WHERE link_id = ? AND status = 'out'", id)) queueLoanEvent(b.id, 'received', { at: new Date().toISOString(), teamName: me.name });
    if (req.body.listId) {
      const l = one('SELECT id FROM lists WHERE id = ? AND team_id = ?', Number(req.body.listId), me.id);
      if (l) db.prepare("INSERT OR IGNORE INTO list_borrowed (list_id, borrowed_id) SELECT ?, id FROM borrowed WHERE link_id = ? AND status = 'out'").run(l.id, id);
    }
    return id;
  });
  kickOutbox();
  return publicLink(one('SELECT * FROM borrow_links WHERE id = ?', id));
}));
app.patch('/api/borrow-links/:id', auth, admin, wrap((req) => {
  const k = linkOf(req);
  if ('shareLocation' in req.body) db.prepare('UPDATE borrow_links SET share_location = ? WHERE id = ?').run(bool01(req.body.shareLocation), k.id);
  return publicLink(one('SELECT * FROM borrow_links WHERE id = ?', k.id));
}));
app.post('/api/borrow-links/:id/sync', auth, wrap(async (req) => {
  const k = linkOf(req);
  await flushLink(k.id, true); // "Sync now" skips the retry backoff
  await syncLink(k.id);
  const fresh = one('SELECT * FROM borrow_links WHERE id = ?', k.id);
  return { ...publicLink(fresh), pending_reports: one('SELECT COUNT(*) AS n FROM outbox WHERE link_id = ?', k.id).n };
}));
app.post('/api/borrow-links/:id/return', auth, admin, wrap((req) => {
  const k = linkOf(req);
  let n = 0;
  tx(() => { for (const b of all("SELECT id FROM borrowed WHERE link_id = ? AND status = 'out'", k.id)) if (returnBorrowed(b.id, req.user, str(req.body.note, 300) || 'Handed back')) n++; });
  kickOutbox();
  return { ok: true, returned: n };
}));
app.delete('/api/borrow-links/:id', auth, admin, wrap((req) => {
  const k = linkOf(req);
  if (k.status === 'active' && one("SELECT 1 FROM borrowed WHERE link_id = ? AND status = 'out'", k.id)) throw bad('Hand the gear back first');
  db.prepare('DELETE FROM borrow_links WHERE id = ?').run(k.id);
  return { ok: true };
}));

// ---- outbox: scans / returns reported to owners, retried with backoff until they land ----
/** Queue an event for the owner of a borrowed item. Call inside tx(). Only gear that came in on a loan has an owner to tell. */
function queueLoanEvent(borrowedId, type, { at, stage = '', loc = null, teamName = '', eventId = null } = {}) {
  const b = one('SELECT b.*, k.status AS link_status, k.share_location FROM borrowed b JOIN borrow_links k ON k.id = b.link_id WHERE b.id = ?', borrowedId);
  if (!b || b.link_status !== 'active') return;
  const id = eventId ? `${type}-${eventId}` : `${type}-${crypto.randomUUID()}`;
  const ev = { id, type, tag: b.tag_id, at, stage, team: teamName || teamRow(b.team_id).name, loc: b.share_location ? loc : null };
  db.prepare('INSERT OR IGNORE INTO outbox (link_id, event_id, payload, next_at) VALUES (?,?,?,?)').run(b.link_id, id, JSON.stringify(ev), Date.now());
}
const flushing = new Set();
async function flushLink(linkId, force = false) {
  if (flushing.has(linkId)) return;
  flushing.add(linkId);
  try {
    for (let guard = 0; guard < 20; guard++) {
      const link = one('SELECT * FROM borrow_links WHERE id = ?', linkId);
      if (!link || link.status === 'revoked') { db.prepare('DELETE FROM outbox WHERE link_id = ?').run(linkId); return; }
      const rows = all('SELECT * FROM outbox WHERE link_id = ? AND next_at <= ? ORDER BY id LIMIT 100', linkId, force ? Infinity : Date.now());
      if (!rows.length) return;
      try {
        const r = await peer(link.owner_host, 'POST', '/api/fed/events', { events: rows.map((x) => JSON.parse(x.payload)) }, link.key);
        db.prepare(`DELETE FROM outbox WHERE id IN (${rows.map(() => '?').join(',')})`).run(...rows.map((x) => x.id));
        if (r?.status === 'ended') db.prepare("UPDATE borrow_links SET status = 'ended' WHERE id = ? AND status = 'active'").run(linkId);
        db.prepare("UPDATE borrow_links SET last_error = '' WHERE id = ?").run(linkId);
      } catch (e) {
        if (e.status === 410 || e.status === 401) {
          db.prepare("UPDATE borrow_links SET status = 'revoked', last_error = ? WHERE id = ?").run(e.message, linkId);
          db.prepare('DELETE FROM outbox WHERE link_id = ?').run(linkId);
          return;
        }
        const up = db.prepare('UPDATE outbox SET attempts = attempts + 1, next_at = ?, last_error = ? WHERE id = ?');
        for (const x of rows) up.run(Date.now() + Math.min(3600e3, 15e3 * 2 ** Math.min(x.attempts, 10)) * (0.8 + Math.random() * 0.4), e.message, x.id);
        db.prepare('UPDATE borrow_links SET last_error = ? WHERE id = ?').run(e.message, linkId);
        return;
      }
    }
  } finally { flushing.delete(linkId); }
}
async function syncLink(linkId) {
  const link = one('SELECT * FROM borrow_links WHERE id = ?', linkId);
  if (!link || link.status === 'revoked') return;
  try {
    const data = await peer(link.owner_host, 'GET', '/api/fed/loan', undefined, link.key);
    tx(() => applyLoanPayload(link, data, null));
  } catch (e) {
    if (e.status === 410 || e.status === 401) db.prepare("UPDATE borrow_links SET status = 'revoked', last_error = ?, last_sync_at = datetime('now') WHERE id = ?").run(e.message, linkId);
    else db.prepare('UPDATE borrow_links SET last_error = ? WHERE id = ?').run(e.message, linkId);
  }
}
let kickTimer = null;
function kickOutbox() { clearTimeout(kickTimer); kickTimer = setTimeout(runOutbox, 300); }
async function runOutbox() {
  for (const { link_id } of all('SELECT DISTINCT link_id FROM outbox WHERE next_at <= ?', Date.now())) await flushLink(link_id).catch((e) => console.error('outbox', e));
}
setInterval(runOutbox, 20e3).unref();
// keep due dates, names, serial sharing and check-ins in step with the owner
setInterval(async () => {
  for (const { id } of all("SELECT id FROM borrow_links WHERE status IN ('active','ended') AND (last_sync_at IS NULL OR last_sync_at < datetime('now', '-10 minutes')) LIMIT 50")) {
    await syncLink(id).catch((e) => console.error('sync', e));
  }
}, 120e3).unref();

app.get('/api/config', (req, res) => res.json({ baseUrl: baseUrl(req), allowSignup: ALLOW_SIGNUP, ownHosts: ownHosts(req), version: VERSION }));

// ---------- static ----------
const VENDOR = {
  'jsQR.js': 'jsqr/dist/jsQR.js',
  'qrcode.js': 'qrcode-generator/dist/qrcode.js',
  'jspdf.js': 'jspdf/dist/jspdf.umd.min.js',
  'fflate.js': 'fflate/umd/index.js',
};
app.get('/vendor/:file', (req, res, next) => {
  const mod = VENDOR[req.params.file];
  if (!mod) return next();
  res.set('Cache-Control', 'public, max-age=604800').sendFile(path.join(__dirname, 'node_modules', mod));
});
app.use(express.static(path.join(__dirname, 'public'), { index: false, maxAge: 0 }));
app.get(['/', '/t/:tagId', '/l/:token'], (req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));

app.use('/api', (req, res) => res.status(404).json({ error: 'Not found' }));
app.use((err, req, res, next) => {
  const status = err.status || 500;
  if (status === 500) console.error(err);
  res.status(status).json({ error: status === 500 ? 'Server error' : err.message });
});

setInterval(() => db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(Date.now()), 3600e3).unref();
app.listen(PORT, () => console.log(`Strike running on :${PORT}`));
