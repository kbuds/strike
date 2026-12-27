'use strict';
const path = require('node:path');
const fs = require('node:fs');
const crypto = require('node:crypto');
const express = require('express');
const { DatabaseSync } = require('node:sqlite');

const PORT = Number(process.env.PORT || 3000);
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const PUBLIC_URL = (process.env.PUBLIC_URL || '').replace(/\/$/, '');
const COOKIE_SECURE = process.env.COOKIE_SECURE === 'true';
const ALLOW_SIGNUP = process.env.ALLOW_SIGNUP !== 'false';
const SESSION_DAYS = 60;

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
const wrap = (fn) => (req, res, next) => { try { const r = fn(req, res); if (r !== undefined) res.json(r); } catch (e) { next(e); } };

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

app.get('/api/me', auth, wrap((req) => ({ user: publicUser(req.user), teamName: req.user.team_name })));

app.post('/api/me/password', auth, wrap((req) => {
  const pw = String(req.body.newPassword || '');
  if (!verifyPassword(String(req.body.currentPassword || ''), req.user.pass_hash)) throw bad('Current password is wrong');
  if (pw.length < 8) throw bad('Password must be at least 8 characters');
  db.prepare('UPDATE users SET pass_hash = ? WHERE id = ?').run(hashPassword(pw), req.user.id);
  return { ok: true };
}));

// ----- team settings (admin) -----
app.patch('/api/team', auth, admin, wrap((req) => {
  const name = str(req.body.name, 80);
  if (!name) throw bad('Team name is required');
  db.prepare('UPDATE teams SET name = ? WHERE id = ?').run(name, req.user.team_id);
  const { n } = one('SELECT COUNT(*) AS n FROM items WHERE team_id = ?', req.user.team_id);
  return { teamName: name, itemCount: n };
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
app.get('/api/items', auth, wrap((req) =>
  all('SELECT * FROM items WHERE team_id = ? ORDER BY category, name', req.user.team_id)));

const ITEM_FIELDS = ['name', 'category', 'owner', 'manufacturer', 'model', 'serial', 'notes'];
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
  db.prepare('UPDATE items SET name=?, category=?, owner=?, manufacturer=?, model=?, serial=?, notes=? WHERE id=?')
    .run(f.name, f.category, f.owner, f.manufacturer, f.model, f.serial, f.notes, it.id);
  return one('SELECT * FROM items WHERE id = ?', it.id);
}));
app.delete('/api/items/:id', auth, admin, wrap((req) => {
  db.prepare('DELETE FROM items WHERE id = ?').run(itemOf(req).id);
  return { ok: true };
}));

// ----- pack lists -----
app.get('/api/lists', auth, wrap((req) =>
  all(`SELECT l.*, (SELECT COUNT(*) FROM list_items li WHERE li.list_id = l.id) AS item_count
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
app.get('/api/lists/:id', auth, wrap((req) => {
  const l = listOf(req);
  l.items = all(`SELECT i.* FROM list_items li JOIN items i ON i.id = li.item_id WHERE li.list_id = ? ORDER BY i.category, i.name`, l.id);
  return l;
}));
app.post('/api/lists', auth, admin, wrap((req) => {
  const name = str(req.body.name, 120);
  if (!name) throw bad('List name required');
  return tx(() => {
    const id = db.prepare('INSERT INTO lists (team_id, name) VALUES (?,?)').run(req.user.team_id, name).lastInsertRowid;
    setListItems({ id }, req.body.itemIds, req.user.team_id);
    return one('SELECT * FROM lists WHERE id = ?', id);
  });
}));
app.put('/api/lists/:id', auth, admin, wrap((req) => {
  const l = listOf(req);
  const name = str(req.body.name, 120) || l.name;
  tx(() => {
    db.prepare('UPDATE lists SET name = ? WHERE id = ?').run(name, l.id);
    if (Array.isArray(req.body.itemIds)) setListItems(l, req.body.itemIds, req.user.team_id);
  });
  return { ok: true };
}));
app.delete('/api/lists/:id', auth, admin, wrap((req) => {
  db.prepare('DELETE FROM lists WHERE id = ?').run(listOf(req).id);
  return { ok: true };
}));

// ----- runs (one pack / load-out / load-in pass) -----
const STAGES = ['Pack', 'Load-out', 'Load-in'];
function runSummary(teamId, where = '', ...args) {
  return all(`SELECT r.*, u.name AS created_by_name,
      (SELECT COUNT(*) FROM run_items ri WHERE ri.run_id = r.id) AS total,
      (SELECT COUNT(DISTINCT c.item_id) FROM checks c WHERE c.run_id = r.id AND c.voided_at IS NULL) AS checked
    FROM runs r LEFT JOIN users u ON u.id = r.created_by WHERE r.team_id = ? ${where}
    ORDER BY r.status = 'complete', r.created_at DESC`, teamId, ...args);
}
app.get('/api/runs', auth, wrap((req) => runSummary(req.user.team_id)));

app.post('/api/runs', auth, admin, wrap((req) => {
  const list = one('SELECT * FROM lists WHERE id = ? AND team_id = ?', Number(req.body.listId), req.user.team_id);
  if (!list) throw bad('Pick a pack list');
  const stage = STAGES.includes(req.body.stage) ? req.body.stage : 'Pack';
  const name = str(req.body.name, 120) || `${list.name} — ${stage}`;
  return tx(() => {
    const id = db.prepare('INSERT INTO runs (team_id, list_id, name, stage, created_by) VALUES (?,?,?,?,?)')
      .run(req.user.team_id, list.id, name, stage, req.user.id).lastInsertRowid;
    const n = db.prepare(`INSERT INTO run_items (run_id, item_id, item_name, tag_id, category)
      SELECT ?, i.id, i.name, i.tag_id, i.category FROM list_items li JOIN items i ON i.id = li.item_id WHERE li.list_id = ?`)
      .run(id, list.id).changes;
    if (!n) throw bad('That pack list has no items yet');
    return { id };
  });
}));

function runOf(req) {
  const r = one('SELECT * FROM runs WHERE id = ? AND team_id = ?', Number(req.params.id), req.user.team_id);
  if (!r) throw new HttpError(404, 'Run not found');
  return r;
}
function runDetail(run) {
  const items = all(`SELECT ri.item_id, ri.item_name AS name, ri.tag_id, ri.category,
      c.id AS check_id, c.method, c.note, c.at, u.name AS checked_by
    FROM run_items ri
    LEFT JOIN checks c ON c.id = (SELECT id FROM checks WHERE run_id = ri.run_id AND item_id = ri.item_id AND voided_at IS NULL ORDER BY at LIMIT 1)
    LEFT JOIN users u ON u.id = c.user_id
    WHERE ri.run_id = ? ORDER BY ri.category, ri.item_name`, run.id);
  const completer = run.completed_by ? one('SELECT name FROM users WHERE id = ?', run.completed_by) : null;
  return { ...run, completed_by_name: completer?.name || null, items };
}
app.get('/api/runs/:id', auth, wrap((req) => runDetail(runOf(req))));

app.post('/api/runs/:id/checks', auth, wrap((req) => {
  const run = runOf(req);
  if (run.status !== 'open') throw new HttpError(409, 'This run is already complete');
  const method = ['qr', 'manual'].includes(req.body.method) ? req.body.method : null;
  if (!method) throw bad('Unknown check method');
  const note = str(req.body.note, 300);
  if (method === 'manual' && !note) throw bad('Manual checks need a note explaining why the tag was not scanned');
  const ri = req.body.tagId
    ? one('SELECT * FROM run_items WHERE run_id = ? AND tag_id = ?', run.id, str(req.body.tagId, 20).toUpperCase())
    : one('SELECT * FROM run_items WHERE run_id = ? AND item_id = ?', run.id, Number(req.body.itemId));
  if (!ri) throw new HttpError(404, 'That item is not on this pack list');
  const clientId = str(req.body.clientId, 64) || null;
  if (clientId && one('SELECT 1 FROM checks WHERE client_id = ?', clientId)) return { ok: true, duplicate: true, itemId: ri.item_id };
  if (one('SELECT 1 FROM checks WHERE run_id = ? AND item_id = ? AND voided_at IS NULL', run.id, ri.item_id))
    return { ok: true, already: true, itemId: ri.item_id, name: ri.item_name };
  const at = typeof req.body.at === 'string' && !isNaN(Date.parse(req.body.at)) ? new Date(req.body.at).toISOString() : new Date().toISOString();
  db.prepare('INSERT INTO checks (run_id, item_id, method, note, user_id, at, client_id) VALUES (?,?,?,?,?,?,?)')
    .run(run.id, ri.item_id, method, note, req.user.id, at, clientId);
  return { ok: true, itemId: ri.item_id, name: ri.item_name };
}));

// Admin: undo a check (kept in history as voided)
app.delete('/api/runs/:id/checks/:itemId', auth, admin, wrap((req) => {
  const run = runOf(req);
  if (run.status !== 'open') throw new HttpError(409, 'Reopen the run first');
  db.prepare("UPDATE checks SET voided_at = datetime('now'), voided_by = ? WHERE run_id = ? AND item_id = ? AND voided_at IS NULL")
    .run(req.user.id, run.id, Number(req.params.itemId));
  return { ok: true };
}));

app.post('/api/runs/:id/complete', auth, wrap((req) => {
  const run = runOf(req);
  if (run.status === 'complete') return { ok: true };
  const missing = all(`SELECT ri.item_name FROM run_items ri WHERE ri.run_id = ? AND NOT EXISTS
     (SELECT 1 FROM checks c WHERE c.run_id = ri.run_id AND c.item_id = ri.item_id AND c.voided_at IS NULL)`, run.id);
  if (missing.length) throw new HttpError(409, `Can't complete — ${missing.length} item(s) not scanned or checked: ${missing.slice(0, 5).map((m) => m.item_name).join(', ')}${missing.length > 5 ? '…' : ''}`);
  db.prepare("UPDATE runs SET status = 'complete', completed_at = datetime('now'), completed_by = ? WHERE id = ?").run(req.user.id, run.id);
  return { ok: true };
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
    JOIN run_items ri ON ri.run_id = c.run_id AND ri.item_id = c.item_id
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
  return { item, runs, url: `${baseUrl(req)}/t/${item.tag_id}` };
}));

app.get('/api/config', (req, res) => res.json({ baseUrl: baseUrl(req), allowSignup: ALLOW_SIGNUP }));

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
app.get(['/', '/t/:tagId'], (req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));

app.use('/api', (req, res) => res.status(404).json({ error: 'Not found' }));
app.use((err, req, res, next) => {
  const status = err.status || 500;
  if (status === 500) console.error(err);
  res.status(status).json({ error: status === 500 ? 'Server error' : err.message });
});

setInterval(() => db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(Date.now()), 3600e3).unref();
app.listen(PORT, () => console.log(`Strike running on :${PORT}`));
