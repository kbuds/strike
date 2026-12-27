'use strict';
/* Strike — touring gear pack lists with QR verification */

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const app = $('#app');
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const store = {
  get(k, d) { try { const v = localStorage.getItem(k); return v ? JSON.parse(v) : d; } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} },
  del(k) { try { localStorage.removeItem(k); } catch {} },
};
const state = { me: null, teamName: '', config: { baseUrl: location.origin } };
const isAdmin = () => state.me?.role === 'admin';
const uid = () => (crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36) + Math.random().toString(36).slice(2));
const fmtTime = (iso) => { if (!iso) return ''; const d = new Date(iso.includes('T') ? iso : iso.replace(' ', 'T') + 'Z'); return d.toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }); };

// ---------------- API ----------------
class ApiError extends Error { constructor(status, msg) { super(msg); this.status = status; } }
async function api(method, url, body) {
  let res;
  try {
    res = await fetch(url, {
      method, credentials: 'same-origin',
      headers: body !== undefined ? { 'Content-Type': 'application/json' } : {},
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  } catch (e) { throw new ApiError(0, 'You appear to be offline'); }
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && !url.startsWith('/api/login') && !url.startsWith('/api/signup')) { state.me = null; go('#/login'); }
  if (!res.ok) throw new ApiError(res.status, data.error || `Error ${res.status}`);
  return data;
}

// ---------------- UI helpers ----------------
let toastTimer;
function toast(msg, kind = '') {
  $('.toast')?.remove(); clearTimeout(toastTimer);
  const t = document.createElement('div'); t.className = `toast ${kind}`; t.textContent = msg;
  document.body.appendChild(t); toastTimer = setTimeout(() => t.remove(), 3200);
}
function modal(html, onMount) {
  const bg = document.createElement('div'); bg.className = 'modal-bg';
  bg.innerHTML = `<div class="modal">${html}</div>`;
  const close = () => bg.remove();
  bg.addEventListener('click', (e) => { if (e.target === bg) close(); });
  document.body.appendChild(bg);
  $$('[data-close]', bg).forEach((b) => b.addEventListener('click', close));
  onMount?.(bg, close);
  return close;
}
function confirmBox(title, text, okLabel = 'Confirm', danger = true) {
  return new Promise((resolve) => {
    modal(`<h3>${esc(title)}</h3><p class="muted">${esc(text)}</p>
      <div class="row" style="margin-top:18px"><button class="btn ghost grow" data-close>Cancel</button>
      <button class="btn ${danger ? 'danger' : 'primary'} grow" id="ok">${esc(okLabel)}</button></div>`,
      (m, close) => { $('#ok', m).onclick = () => { close(); resolve(true); }; $$('[data-close]', m).forEach((b) => b.addEventListener('click', () => resolve(false))); });
  });
}
function formData(form) { return Object.fromEntries(new FormData(form).entries()); }
function bindForm(form, handler) {
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = $('button[type=submit]', form), err = $('.err', form);
    if (err) err.textContent = '';
    if (btn) btn.disabled = true;
    try { await handler(formData(form)); } catch (ex) { if (err) err.textContent = ex.message; else toast(ex.message, 'error'); }
    finally { if (btn) btn.disabled = false; }
  });
}
const loading = () => { app.innerHTML = '<p class="muted">Loading…</p>'; };

// ---------------- sound / haptics ----------------
let audioCtx;
function primeAudio() { try { audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)(); if (audioCtx.state === 'suspended') audioCtx.resume(); } catch {} }
function beep(kind) {
  try {
    primeAudio(); if (!audioCtx) return;
    const tones = kind === 'ok' ? [[880, 0], [1320, .09]] : kind === 'bad' ? [[220, 0], [180, .14]] : [[600, 0]];
    for (const [f, t] of tones) {
      const o = audioCtx.createOscillator(), g = audioCtx.createGain();
      o.type = kind === 'bad' ? 'square' : 'sine'; o.frequency.value = f;
      g.gain.setValueAtTime(.0001, audioCtx.currentTime + t);
      g.gain.exponentialRampToValueAtTime(.25, audioCtx.currentTime + t + .01);
      g.gain.exponentialRampToValueAtTime(.0001, audioCtx.currentTime + t + .12);
      o.connect(g).connect(audioCtx.destination); o.start(audioCtx.currentTime + t); o.stop(audioCtx.currentTime + t + .14);
    }
  } catch {}
  if (navigator.vibrate) navigator.vibrate(kind === 'ok' ? 60 : kind === 'bad' ? [80, 60, 80] : 30);
}

// ---------------- offline check queue ----------------
const QKEY = 'rc_queue';
const queue = () => store.get(QKEY, []);
function updateQueuePill() {
  const n = queue().length, p = $('#queuePill');
  p.textContent = `${n} to sync`; p.classList.toggle('hidden', !n);
}
async function flushQueue() {
  let q = queue(); if (!q.length || !navigator.onLine) return updateQueuePill();
  for (const c of [...q]) {
    try { await api('POST', `/api/runs/${c.runId}/checks`, c); }
    catch (e) { if (e.status === 0) break; toast(`Sync: ${e.message}`, 'error'); }
    q = queue().filter((x) => x.clientId !== c.clientId); store.set(QKEY, q);
  }
  updateQueuePill();
  if (currentRun && !queue().length) refreshRun(currentRun.id, true);
}
window.addEventListener('online', () => { document.body.classList.remove('offline'); flushQueue(); });
window.addEventListener('offline', () => document.body.classList.add('offline'));
setInterval(flushQueue, 15000);

// ---------------- tag parsing ----------------
function parseTag(text) {
  if (!text) return null;
  const m = String(text).match(/\/t\/([0-9A-Za-z]{4,20})/i);
  if (m) return m[1].toUpperCase();
  const raw = String(text).trim();
  return /^[0-9A-Za-z]{4,20}$/.test(raw) ? raw.toUpperCase() : null;
}
// ---------------- router ----------------
const routes = [];
const route = (pattern, fn, opts = {}) => routes.push({ re: new RegExp('^' + pattern.replace(/:\w+/g, '([^/]+)') + '$'), fn, ...opts });
function go(hash) { if (location.hash === hash) render(); else location.hash = hash; }
let cleanup = null;
async function render() {
  cleanup?.(); cleanup = null; currentRun = null;
  const hash = location.hash.slice(1) || '/runs';
  const r = routes.find((x) => x.re.test(hash));
  if (!r) return go('#/runs');
  if (!r.public && !state.me) {
    if (!(await loadMe())) { store.set('rc_after_login', location.hash); return go('#/login'); }
  }
  const signedIn = !!state.me && !r.public;
  $('#topbar').classList.toggle('hidden', !signedIn);
  $('#tabbar').classList.toggle('hidden', !signedIn);
  $('#teamName').innerHTML = state.me ? `<b>${esc(state.teamName)}</b>${esc(state.me.name)} · ${isAdmin() ? 'Admin' : 'User'}` : '';
  $$('#tabbar a').forEach((a) => a.classList.toggle('active', hash.startsWith('/' + a.dataset.tab) || (a.dataset.tab === 'runs' && hash.startsWith('/run')) || (a.dataset.tab === 'lists' && hash.startsWith('/list'))));
  window.scrollTo(0, 0);
  try { await r.fn(...hash.match(r.re).slice(1).map(decodeURIComponent)); }
  catch (e) { app.innerHTML = `<h1>Hmm.</h1><p class="err">${esc(e.message)}</p><a class="btn" href="#/runs">Back</a>`; }
}
window.addEventListener('hashchange', render);

async function loadMe() {
  try {
    const d = await api('GET', '/api/me'); state.me = d.user; state.teamName = d.teamName;
    store.set('rc_me', d); return true;
  } catch (e) {
    if (e.status === 0) { const c = store.get('rc_me'); if (c) { state.me = c.user; state.teamName = c.teamName; return true; } }
    return false;
  }
}
function afterLogin() { const to = store.get('rc_after_login', '#/runs'); store.del('rc_after_login'); go(to); }

// ================= AUTH =================
route('/login', () => {
  app.innerHTML = `<div class="auth">
    <div class="brand"><div class="mark">${$('.brand .mark').innerHTML}</div>Strike</div>
    <div class="hero">Every case.<br><em>Every night.</em></div>
    <p class="sub">Scan it in, scan it out. Nothing gets left at the venue.</p>
    <form id="f">
      <label class="f"><span>Email</span><input type="email" name="email" autocomplete="email" required></label>
      <label class="f"><span>Password</span><input type="password" name="password" autocomplete="current-password" required></label>
      <div class="err"></div>
      <button class="btn primary block big" type="submit">Sign in</button>
    </form>
    ${state.config.allowSignup === false ? '<p class="muted small" style="margin-top:22px">Need an account? Ask your team admin to add you.</p>' : '<p class="muted small" style="margin-top:22px">New band or crew? <a href="#/signup">Create a team</a></p>'}
  </div>`;
  bindForm($('#f'), async (d) => { const r = await api('POST', '/api/login', d); state.me = r.user; await loadMe(); afterLogin(); });
}, { public: true });

route('/signup', () => {
  app.innerHTML = `<div class="auth">
    <div class="brand"><div class="mark">${$('.brand .mark').innerHTML}</div>Strike</div>
    <div class="hero">Start your <em>team</em></div>
    <p class="sub">You'll be the admin. Add your crew after.</p>
    <form id="f">
      <label class="f"><span>Band / team name</span><input type="text" name="teamName" required></label>
      <label class="f"><span>Your name</span><input type="text" name="name" required></label>
      <label class="f"><span>Email</span><input type="email" name="email" autocomplete="email" required></label>
      <label class="f"><span>Password (8+ characters)</span><input type="password" name="password" autocomplete="new-password" minlength="8" required></label>
      <div class="err"></div>
      <button class="btn primary block big" type="submit">Create team</button>
    </form>
    <p class="muted small" style="margin-top:22px">Already have an account? <a href="#/login">Sign in</a></p>
  </div>`;
  bindForm($('#f'), async (d) => { await api('POST', '/api/signup', d); await loadMe(); afterLogin(); });
}, { public: true });

// ================= RUNS =================
route('/runs', async () => {
  loading();
  const [runs, lists] = await Promise.all([api('GET', '/api/runs'), isAdmin() ? api('GET', '/api/lists') : []]);
  const open = runs.filter((r) => r.status === 'open'), done = runs.filter((r) => r.status === 'complete');
  const card = (r) => {
    const pct = r.total ? Math.round((r.checked / r.total) * 100) : 0;
    return `<a class="card" href="#/run/${r.id}">
      <div class="row spread"><div class="card-title">${esc(r.name)}</div>
      ${r.status === 'complete' ? '<span class="badge ok">Complete</span>' : `<span class="badge y">${esc(r.stage)}</span>`}</div>
      <div class="row spread small muted" style="margin-top:6px"><span>${r.checked} / ${r.total} loaded</span><span>${fmtTime(r.completed_at || r.created_at)}</span></div>
      <div class="bar mini-bar"><i style="width:${pct}%"></i></div></a>`;
  };
  app.innerHTML = `
    <div class="row spread"><div><h1>Runs</h1><p class="sub">Each pack, load-out or load-in is a run.</p></div>
    ${isAdmin() ? '<button class="btn primary" id="newRun">+ New run</button>' : ''}</div>
    <h2>Open (${open.length})</h2>
    ${open.map(card).join('') || `<div class="card muted">No open runs. ${isAdmin() ? 'Start one from a pack list.' : 'Ask an admin to start one.'}</div>`}
    ${done.length ? `<h2>Completed</h2>${done.slice(0, 25).map(card).join('')}` : ''}`;
  $('#newRun')?.addEventListener('click', () => newRunModal(lists));
});

function newRunModal(lists, preselect) {
  if (!lists.length) return toast('Create a pack list first', 'error');
  modal(`<h3>New run</h3><form id="f">
    <label class="f"><span>Pack list</span><select name="listId">${lists.map((l) => `<option value="${l.id}" ${l.id == preselect ? 'selected' : ''}>${esc(l.name)} (${l.item_count})</option>`).join('')}</select></label>
    <label class="f"><span>Stage</span><select name="stage"><option>Pack</option><option>Load-out</option><option>Load-in</option></select></label>
    <label class="f"><span>Name (optional)</span><input type="text" name="name" placeholder="e.g. Nov 18 — Brooklyn load-out"></label>
    <div class="err"></div>
    <div class="row"><button type="button" class="btn ghost grow" data-close>Cancel</button><button class="btn primary grow" type="submit">Start run</button></div>
  </form>`, (m, close) => bindForm($('#f', m), async (d) => { const r = await api('POST', '/api/runs', d); close(); go(`#/run/${r.id}`); }));
}

// ---------- run detail ----------
let currentRun = null;
async function refreshRun(id, quiet) {
  try {
    const run = await api('GET', `/api/runs/${id}`);
    // re-apply anything still waiting in the offline queue
    for (const c of queue().filter((x) => x.runId == id)) applyLocalCheck(run, c);
    store.set(`rc_run_${id}`, run);
    if (currentRun?.id == id || !quiet) { currentRun = run; drawRun(); }
  } catch (e) {
    if (e.status === 0) {
      const cached = store.get(`rc_run_${id}`);
      if (cached) { currentRun = cached; drawRun(); if (!quiet) toast('Offline — showing saved copy. Scans will sync.'); return; }
    }
    throw e;
  }
}
function applyLocalCheck(run, c) {
  const it = run.items.find((i) => i.item_id == c.itemId);
  if (it && !it.check_id) Object.assign(it, { check_id: 'local', method: c.method, note: c.note, at: c.at, checked_by: state.me?.name, pending: true });
}

route('/run/:id', async (id) => {
  loading();
  await refreshRun(id);
  const timer = setInterval(() => navigator.onLine && !scannerOpen && refreshRun(id, true), 8000);
  cleanup = () => { clearInterval(timer); closeScanner(); };
});

function drawRun() {
  const run = currentRun; if (!run) return;
  const left = run.items.filter((i) => !i.check_id), loaded = run.items.filter((i) => i.check_id);
  const total = run.items.length, pct = total ? Math.round((loaded.length / total) * 100) : 0;
  const open = run.status === 'open';
  const row = (i) => `<div class="li ${i.check_id ? (i.pending ? 'done pending' : 'done') : ''}" data-item="${i.item_id}">
    <div class="dot"></div>
    <div class="grow"><div class="name">${esc(i.name)}</div>
      <div class="meta">${i.category ? esc(i.category) + ' · ' : ''}<span class="tag">${esc(i.tag_id)}</span>
      ${i.check_id ? ` · <span class="badge ${i.method === 'manual' ? 'manual' : ''}">${esc(i.method)}</span> ${esc(i.checked_by || '')} ${fmtTime(i.at)}${i.pending ? ' · <b style="color:var(--yellow)">waiting to sync</b>' : ''}` : ''}
      ${i.method === 'manual' && i.note ? `<div class="meta">“${esc(i.note)}”</div>` : ''}</div></div>
    ${open && !i.check_id ? `<button class="btn sm" data-manual="${i.item_id}">Check</button>` : ''}
    ${open && i.check_id && !i.pending && isAdmin() ? `<button class="btn sm ghost" data-undo="${i.item_id}">Undo</button>` : ''}
  </div>`;
  app.innerHTML = `
    <div class="row spread no-print"><a href="#/runs" class="muted small" style="text-decoration:none">← Runs</a>
      <div class="row"><button class="btn sm ghost" id="hist">History</button>
      ${isAdmin() ? `${open ? '' : '<button class="btn sm" id="reopen">Reopen</button>'}<button class="btn sm danger" id="del">Delete</button>` : ''}</div></div>
    <div style="margin-top:14px"><span class="badge y">${esc(run.stage)}</span></div>
    <h1 style="margin-top:8px">${esc(run.name)}</h1>
    <div class="progress-wrap"><div class="count">${loaded.length}<span> / ${total}</span></div>
      <div class="bar"><i style="width:${pct}%"></i></div></div>
    ${open ? `
      <button class="btn primary big block" id="scanQR">${icon('qr')} Scan QR</button>
    ` : `<div class="banner done">✓ Complete — ${esc(run.completed_by_name || '')} · ${fmtTime(run.completed_at)}</div>`}
    <h2>Still to load (${left.length})</h2>
    <div class="list">${left.map(row).join('') || '<div class="li muted">Everything is accounted for.</div>'}</div>
    <h2>Loaded (${loaded.length})</h2>
    <div class="list">${loaded.map(row).join('') || '<div class="li muted">Nothing scanned yet.</div>'}</div>
    ${open ? `<div style="margin-top:24px">
      <button class="btn primary block big" id="complete" ${left.length ? 'disabled' : ''}>${left.length ? `${left.length} item${left.length > 1 ? 's' : ''} left` : 'Mark run complete'}</button>
      ${left.length ? '<p class="small muted" style="text-align:center">Every item must be scanned or manually checked before this run can be completed.</p>' : ''}</div>` : ''}`;

  $('#scanQR')?.addEventListener('click', openScanner);
  $('#complete')?.addEventListener('click', completeRun);
  $('#hist')?.addEventListener('click', showHistory);
  $('#reopen')?.addEventListener('click', async () => { await api('POST', `/api/runs/${run.id}/reopen`, {}); refreshRun(run.id); });
  $('#del')?.addEventListener('click', async () => { if (await confirmBox('Delete run?', 'This removes the run and its scan history.', 'Delete')) { await api('DELETE', `/api/runs/${run.id}`); go('#/runs'); } });
  $$('[data-manual]').forEach((b) => b.addEventListener('click', () => manualModal(Number(b.dataset.manual))));
  $$('[data-undo]').forEach((b) => b.addEventListener('click', async () => {
    try { await api('DELETE', `/api/runs/${run.id}/checks/${b.dataset.undo}`); refreshRun(run.id); } catch (e) { toast(e.message, 'error'); }
  }));
}

function manualModal(itemId) {
  const it = currentRun.items.find((i) => i.item_id === itemId);
  modal(`<h3>Check manually</h3><p><b>${esc(it.name)}</b> <span class="tag">${esc(it.tag_id)}</span></p>
    <form id="f"><label class="f"><span>Why wasn't the tag scanned? (required)</span>
      <textarea name="note" required maxlength="300" placeholder="e.g. Tag damaged, item in sealed case, borrowed from venue…"></textarea></label>
      <div class="err"></div>
      <div class="row"><button type="button" class="btn ghost grow" data-close>Cancel</button><button class="btn primary grow" type="submit">Mark loaded</button></div></form>`,
  (m, close) => bindForm($('#f', m), async (d) => {
    if (!d.note.trim()) throw new Error('A note is required for manual checks');
    await checkItem(it, 'manual', d.note.trim()); close();
  }));
}

/** Records a check. Works offline: queues the check and updates the screen immediately. Returns 'ok' | 'already' | 'queued'. */
async function checkItem(item, method, note = '') {
  const run = currentRun;
  if (item.check_id) return 'already';
  const c = { runId: run.id, itemId: item.item_id, method, note, clientId: uid(), at: new Date().toISOString() };
  applyLocalCheck(run, c);
  drawRunIfVisible();
  try {
    const r = await api('POST', `/api/runs/${run.id}/checks`, c);
    item.pending = false; store.set(`rc_run_${run.id}`, run); drawRunIfVisible();
    return r.already ? 'already' : 'ok';
  } catch (e) {
    if (e.status === 0) { store.set(QKEY, [...queue(), c]); store.set(`rc_run_${run.id}`, run); updateQueuePill(); return 'queued'; }
    Object.assign(item, { check_id: null, method: null, pending: false }); drawRunIfVisible();
    throw e;
  }
}
function drawRunIfVisible() { if (scannerOpen) updateScannerCount(); else drawRun(); }

/** Handles a QR scan inside a run */
async function handleScan(tagId, method) {
  const run = currentRun; if (!run || run.status !== 'open') return { kind: 'bad', title: 'Run is not open' };
  const item = run.items.find((i) => i.tag_id === tagId);
  if (!item) { beep('bad'); return { kind: 'bad', title: 'Not on this pack list', sub: `Tag ${tagId}` }; }
  if (item.check_id) { beep('info'); return { kind: '', title: item.name, sub: 'Already loaded' }; }
  try {
    const r = await checkItem(item, method);
    beep('ok');
    return { kind: 'ok', title: item.name, sub: r === 'queued' ? 'Loaded · will sync when online' : 'Loaded' };
  } catch (e) { beep('bad'); return { kind: 'bad', title: item.name, sub: e.message }; }
}

async function completeRun() {
  try { await api('POST', `/api/runs/${currentRun.id}/complete`, {}); beep('ok'); toast('Run complete. Drive safe.', 'ok'); refreshRun(currentRun.id); }
  catch (e) { toast(e.status === 0 ? 'You need to be online to complete a run' : e.message, 'error'); }
}

async function showHistory() {
  const h = await api('GET', `/api/runs/${currentRun.id}/history`);
  modal(`<h3>Scan history</h3><div class="list">${h.map((c) => `<div class="li"><div class="grow">
    <div class="name" style="${c.voided_at ? 'text-decoration:line-through;color:var(--muted)' : ''}">${esc(c.item_name)}</div>
    <div class="meta"><span class="badge ${c.method === 'manual' ? 'manual' : ''}">${esc(c.method)}</span> ${esc(c.user_name || '')} · ${fmtTime(c.at)}
    ${c.voided_at ? ` · undone by ${esc(c.voided_by_name || '')}` : ''}</div>
    ${c.note ? `<div class="meta">“${esc(c.note)}”</div>` : ''}</div></div>`).join('') || '<div class="li muted">No scans yet.</div>'}</div>
    <button class="btn block" style="margin-top:14px" data-close>Close</button>`);
}

// ---------- QR scanner ----------
let scannerOpen = false, scanStream = null, scanRaf = 0;
async function openScanner() {
  primeAudio();
  if (!navigator.mediaDevices?.getUserMedia) return toast('Camera not available in this browser', 'error');
  const el = document.createElement('div'); el.className = 'scanner'; el.id = 'scanner';
  el.innerHTML = `<video playsinline muted autoplay></video><div class="frame"></div>
    <div class="top"><div class="scan-count" id="scanCount"></div><button class="btn" id="closeScan">Done</button></div>
    <div class="bottom"><div class="scan-result" id="scanResult"><div class="k">Ready</div><div class="t">Point at a QR tag</div></div></div>`;
  document.body.appendChild(el); scannerOpen = true; updateScannerCount();
  $('#closeScan').onclick = () => { closeScanner(); drawRun(); };
  try {
    scanStream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment', width: { ideal: 1280 } }, audio: false });
  } catch (e) { closeScanner(); return toast('Camera permission denied', 'error'); }
  const video = $('video', el); video.srcObject = scanStream; await video.play().catch(() => {});
  const canvas = document.createElement('canvas'), ctx = canvas.getContext('2d', { willReadFrequently: true });
  let last = '', lastAt = 0, busy = false;
  const tick = async () => {
    if (!scannerOpen) return;
    if (video.readyState >= 2 && !busy && window.jsQR) {
      const w = 480, h = Math.round((video.videoHeight / video.videoWidth) * w) || 360;
      canvas.width = w; canvas.height = h; ctx.drawImage(video, 0, 0, w, h);
      const code = jsQR(ctx.getImageData(0, 0, w, h).data, w, h, { inversionAttempts: 'dontInvert' });
      if (code?.data) {
        const tag = parseTag(code.data), now = Date.now();
        if (tag && (tag !== last || now - lastAt > 3000)) {
          last = tag; lastAt = now; busy = true;
          const r = await handleScan(tag, 'qr'); showScanResult(r); busy = false;
        }
      }
    }
    scanRaf = requestAnimationFrame(tick);
  };
  scanRaf = requestAnimationFrame(tick);
}
function showScanResult(r) {
  const box = $('#scanResult'), sc = $('#scanner'); if (!box) return;
  box.className = `scan-result ${r.kind}`;
  box.innerHTML = `<div class="k">${esc(r.sub || '')}</div><div class="t">${esc(r.title)}</div>`;
  sc.classList.remove('flash-ok', 'flash-bad'); if (r.kind) sc.classList.add(r.kind === 'ok' ? 'flash-ok' : 'flash-bad');
  setTimeout(() => sc?.classList.remove('flash-ok', 'flash-bad'), 500);
  updateScannerCount();
}
function updateScannerCount() {
  const el = $('#scanCount'); if (!el || !currentRun) return;
  const n = currentRun.items.filter((i) => i.check_id).length;
  el.textContent = `${n} / ${currentRun.items.length}`;
}
function closeScanner() {
  scannerOpen = false; cancelAnimationFrame(scanRaf);
  scanStream?.getTracks().forEach((t) => t.stop()); scanStream = null;
  $('#scanner')?.remove();
}

// ================= TAG LANDING (QR scanned with the phone's own camera app) =================
route('/tag/:tagId', async (tagId) => {
  loading();
  const d = await api('GET', `/api/tags/${tagId}`);
  const unchecked = d.runs.filter((r) => !r.checked);
  let autoMsg = '';
  if (unchecked.length === 1 && d.runs.length === 1) {
    try { await api('POST', `/api/runs/${unchecked[0].id}/checks`, { tagId, method: 'qr', clientId: uid() }); unchecked[0].checked = 1; autoMsg = `Loaded into “${unchecked[0].name}”`; beep('ok'); }
    catch (e) { autoMsg = e.message; }
  }
  app.innerHTML = `<a href="#/runs" class="muted small" style="text-decoration:none">← Runs</a>
    <h1 style="margin-top:14px">${esc(d.item.name)}</h1>
    <p class="sub">${d.item.category ? esc(d.item.category) + ' · ' : ''}<span class="tag">${esc(d.item.tag_id)}</span>${d.item.owner ? ' · ' + esc(d.item.owner) : ''}</p>
    ${autoMsg ? `<div class="banner done">✓ ${esc(autoMsg)}</div>` : ''}
    <h2>Open runs with this item</h2>
    <div class="list">${d.runs.map((r) => `<div class="li ${r.checked ? 'done' : ''}"><div class="dot"></div>
      <div class="grow"><div class="name">${esc(r.name)}</div><div class="meta">${esc(r.stage)} · ${r.checked ? 'Loaded' : 'Not loaded yet'}</div></div>
      ${r.checked ? `<a class="btn sm ghost" href="#/run/${r.id}">Open</a>` : `<button class="btn sm primary" data-run="${r.id}">Mark loaded</button>`}</div>`).join('')
      || '<div class="li muted">This item isn\'t on any open run.</div>'}</div>
    <div style="margin-top:20px"><a class="btn block" href="#/gear/${d.item.id}">View gear details</a></div>`;
  $$('[data-run]').forEach((b) => b.addEventListener('click', async () => {
    try { await api('POST', `/api/runs/${b.dataset.run}/checks`, { tagId, method: 'qr', clientId: uid() }); beep('ok'); toast('Loaded', 'ok'); go(`#/run/${b.dataset.run}`); }
    catch (e) { toast(e.message, 'error'); }
  }));
});

// ================= GEAR =================
const gearMeta = (i) => [i.manufacturer, i.model].filter(Boolean).join(' ');
route('/gear', async () => {
  loading();
  const items = await api('GET', '/api/items');
  const draw = (q = '') => {
    const f = items.filter((i) => !q || `${i.name} ${i.category} ${i.owner} ${i.tag_id} ${i.manufacturer} ${i.model} ${i.serial}`.toLowerCase().includes(q.toLowerCase()));
    const groups = {}; f.forEach((i) => (groups[i.category || 'Uncategorized'] ||= []).push(i));
    $('#gearList').innerHTML = Object.entries(groups).map(([cat, list]) => `<h2>${esc(cat)} (${list.length})</h2><div class="list">
      ${list.map((i) => `<a class="li" href="#/gear/${i.id}"><div class="grow"><div class="name">${esc(i.name)}</div>
      <div class="meta"><span class="tag">${esc(i.tag_id)}</span>${gearMeta(i) ? ' · ' + esc(gearMeta(i)) : ''}${i.serial ? ' · SN ' + esc(i.serial) : ''}${i.owner ? ' · ' + esc(i.owner) : ''}</div></div><span class="muted">›</span></a>`).join('')}</div>`).join('')
      || `<div class="card muted" style="margin-top:16px">No gear yet.${isAdmin() ? ' <a href="#/gear/bulk">Bulk add your whole rig</a> in one go.' : ''}</div>`;
  };
  app.innerHTML = `<div class="row spread"><div><h1>Gear</h1><p class="sub">${items.length} tagged item${items.length === 1 ? '' : 's'}</p></div>
    <div class="row">${items.length ? '<a class="btn" href="#/labels">Labels</a>' : ''}${isAdmin() ? '<a class="btn" href="#/gear/bulk">Bulk add</a><button class="btn primary" id="add">+ Add gear</button>' : ''}</div></div>
    <input type="search" id="q" placeholder="Search name, make, model, serial, owner or tag">
    <div id="gearList"></div>`;
  draw(); $('#q').addEventListener('input', (e) => draw(e.target.value));
  $('#add')?.addEventListener('click', () => gearModal());
});

function gearModal(item) {
  const v = (k) => esc(item?.[k]);
  modal(`<h3>${item ? 'Edit gear' : 'Add gear'}</h3><form id="f">
    <label class="f"><span>Name</span><input type="text" name="name" required value="${v('name')}" placeholder="e.g. Bass head"></label>
    <label class="f"><span>Category</span><input type="text" name="category" list="cats" value="${v('category')}" placeholder="Backline, Guitars, Merch, Cables…"></label>
    ${CATS_DATALIST}
    <div class="row"><label class="f grow"><span>Manufacturer</span><input type="text" name="manufacturer" value="${v('manufacturer')}" placeholder="e.g. Ampeg"></label>
      <label class="f grow"><span>Model</span><input type="text" name="model" value="${v('model')}" placeholder="e.g. SVT-CL"></label></div>
    <label class="f"><span>Serial number</span><input type="text" name="serial" value="${v('serial')}" autocapitalize="characters" spellcheck="false"></label>
    <label class="f"><span>Owner</span><input type="text" name="owner" value="${v('owner')}" placeholder="Band, member or rental company"></label>
    <label class="f"><span>Notes</span><textarea name="notes" placeholder="Case number, condition, insurance value…">${v('notes')}</textarea></label>
    <p class="small muted">Only the name is required.</p>
    <div class="err"></div>
    <div class="row"><button type="button" class="btn ghost grow" data-close>Cancel</button><button class="btn primary grow" type="submit">${item ? 'Save' : 'Add + make tag'}</button></div>
  </form>`, (m, close) => bindForm($('#f', m), async (d) => {
    const r = item ? await api('PATCH', `/api/items/${item.id}`, d) : await api('POST', '/api/items', d);
    close(); go(`#/gear/${r.id}`);
  }));
}
const CATS_DATALIST = '<datalist id="cats"><option>Backline</option><option>Guitars</option><option>Bass</option><option>Drums</option><option>Keys</option><option>Cables</option><option>Stands</option><option>Merch</option><option>Lighting</option><option>Personal</option></datalist>';

// ---------- labels: settings + canvas previews ----------
const labelOpts = () => ({ ...RCLabel.DEFAULTS, ...store.get('rc_label', {}), baseUrl: state.config.baseUrl, team: state.teamName });
const saveLabelOpts = (patch) => store.set('rc_label', { ...store.get('rc_label', {}), ...patch });
const fmtLen = (inch, unit) => (unit === 'mm' ? `${Math.round(inch * 25.4)}` : `${+inch.toFixed(3)}`);
const fmtSize = (o) => `${fmtLen(o.w, o.unit)} × ${fmtLen(o.h, o.unit)} ${o.unit}`;
const labelReg = new Map(); let labelSeq = 0;
/** Returns a <canvas> placeholder; it's painted automatically once it lands in the page. */
function assetTag(item, cssWidth = 200) {
  const k = 'l' + (++labelSeq); labelReg.set(k, { item, cssWidth });
  return `<canvas class="lbl" data-k="${k}"></canvas>`;
}
function paintLabels(root = app) {
  const cs = $$('canvas.lbl[data-k]', root); if (!cs.length) return;
  const o = labelOpts();
  for (const c of cs) {
    const e = labelReg.get(c.dataset.k); c.removeAttribute('data-k'); if (!e) continue;
    labelReg.delete(c.dataset.k);
    let w = e.cssWidth; const maxH = e.cssWidth >= 280 ? 340 : 180;
    if ((w * o.h) / o.w > maxH) w = (maxH * o.w) / o.h;
    try { RCLabel.paintCanvas(c, e.item, o, w); } catch (err) { console.error(err); }
  }
}
new MutationObserver(() => paintLabels()).observe(app, { childList: true, subtree: true });
const bigTagWidth = () => Math.min(360, app.clientWidth - 80);
const labelSummary = (href = '#/labels') => { const o = labelOpts(); return `<p class="small muted no-print">Label: <b style="color:var(--white)">${fmtSize(o)}</b> · ${o.color ? 'Color' : 'B&amp;W'} · <a href="${href}">Change size or download</a></p>`; };
const loadScript = (src) => new Promise((res, rej) => { if ($(`script[src="${src}"]`)) return res(); const s = document.createElement('script'); s.src = src; s.onload = res; s.onerror = () => rej(new Error('Could not load ' + src)); document.head.appendChild(s); });
function download(blob, filename) {
  const url = URL.createObjectURL(blob), a = document.createElement('a');
  a.href = url; a.download = filename; document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
}
const slug = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40);

// ---------- bulk add ----------
const COLS = ['name', 'category', 'owner', 'manufacturer', 'model', 'serial', 'notes'];
const HEADER_ALIASES = {
  name: ['name', 'item', 'item name', 'description', 'asset'], category: ['category', 'type', 'group'], owner: ['owner', 'belongs to'],
  manufacturer: ['manufacturer', 'make', 'brand', 'mfr', 'mfg'], model: ['model', 'model number', 'model #'],
  serial: ['serial', 'serial number', 'serial #', 'sn', 's/n', 'serial no'], notes: ['notes', 'note', 'comments'],
};
function parseBulk(text, defaults) {
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const split = (line) => (line.includes('\t') ? line.split('\t') : line.split(',')).map((c) => c.trim());
  let order = COLS;
  if (lines.length) { // header row? map columns by name, in any order
    const head = split(lines[0]).map((h) => h.toLowerCase());
    const mapped = head.map((h) => Object.keys(HEADER_ALIASES).find((k) => HEADER_ALIASES[k].includes(h)) || null);
    if (mapped.includes('name')) { order = mapped; lines.shift(); }
  }
  const out = [];
  for (const line of lines) {
    const cells = split(line), row = {};
    order.forEach((k, i) => { if (k && cells[i] !== undefined) row[k] = row[k] ? `${row[k]}, ${cells[i]}` : cells[i]; });
    if (order === COLS && cells.length > COLS.length) row.notes = cells.slice(COLS.length - 1).join(', ');
    let name = row.name || ''; if (!name) continue;
    let qty = 1;
    const m = name.match(/^(.*?)\s*[x×]\s*(\d{1,2})$/i);
    if (m && +m[2] > 1) { name = m[1].trim(); qty = Math.min(+m[2], 50); }
    for (let n = 1; n <= qty; n++) {
      out.push({ ...Object.fromEntries(COLS.map((k) => [k, row[k] || ''])), name: qty > 1 ? `${name} #${n}` : name,
        category: row.category || defaults.category, owner: row.owner || defaults.owner, serial: qty > 1 ? '' : row.serial || '' });
    }
  }
  return out;
}

route('/gear/bulk', async () => {
  if (!isAdmin()) throw new Error('Only admins can add gear');
  loading();
  const [lists, existing] = await Promise.all([api('GET', '/api/lists'), api('GET', '/api/items')]);
  const existingNames = new Set(existing.map((i) => i.name.toLowerCase()));
  const existingSerials = new Set(existing.filter((i) => i.serial).map((i) => i.serial.toLowerCase()));
  const draft = store.get('rc_bulk_draft', { text: '', category: '', owner: '' });
  app.innerHTML = `<a href="#/gear" class="muted small" style="text-decoration:none">← Gear</a>
    <h1 style="margin-top:14px">Bulk add gear</h1>
    <p class="sub">Paste or type your assets, put them on a pack list, and get a QR asset tag for each one.</p>
    <label class="f"><span>Assets — one per line</span>
      <textarea id="bulk" style="min-height:180px;font-family:ui-monospace,Menlo,monospace;font-size:14px" spellcheck="false" placeholder="Bass head, Backline, Band, Ampeg, SVT-CL, AJ12345&#10;8x10 cab, Backline, Band, Ampeg, SVT-810E&#10;Jazzmaster, Guitars, Alex, Fender, AV II, US22001234&#10;Mic stand x6, Stands&#10;Merch tub x3, Merch">${esc(draft.text)}</textarea></label>
    <p class="small muted" style="margin-top:-6px">Column order: <b>name, category, owner, manufacturer, model, serial, notes</b>. Only the name is required, and blank columns are fine (<code>Snare,,, Ludwig, Supraphonic</code>).
      Pasting from a spreadsheet? Include its header row (Name, Make, Model, Serial…) and columns can be in any order.
      Add <b>x6</b> to the end of a name to make 6 numbered items.</p>
    <div class="row"><label class="f grow"><span>Default category</span><input type="text" id="defCat" list="cats" value="${esc(draft.category)}" placeholder="Used when a line has none"></label>
      <label class="f grow"><span>Default owner</span><input type="text" id="defOwner" value="${esc(draft.owner)}" placeholder="e.g. Band"></label></div>
    ${CATS_DATALIST}
    <label class="f"><span>Add to pack list</span><select id="listSel">
      <option value="">Don't add to a list</option>
      ${lists.map((l) => `<option value="${l.id}">${esc(l.name)} (${l.item_count} items)</option>`).join('')}
      <option value="new">+ New pack list…</option></select></label>
    <label class="f hidden" id="newListWrap"><span>New pack list name</span><input type="text" id="newList" placeholder="e.g. Fall tour — full backline"></label>

    <h2>Asset tag preview</h2>
    <div id="styleCtl"></div>
    <div class="preview-stage" id="stage" style="margin-top:8px"></div>
    <p class="small muted">Tag IDs are generated when you save. Each QR links to <span style="color:var(--white)">${esc(state.config.baseUrl)}/t/&lt;TAG&gt;</span>.</p>

    <h2 id="countH">Items (0)</h2>
    <div class="list" style="overflow-x:auto"><table class="parse"><thead><tr><th>Name</th><th>Make / model</th><th>Serial</th><th>Category</th><th>Owner</th></tr></thead><tbody id="rows"></tbody></table></div>
    <div style="position:sticky;bottom:calc(76px + var(--safe-b));margin-top:20px"><div class="err" id="err"></div>
      <button class="btn primary block big" id="save" disabled>Create tags</button></div>`;

  const sel = $('#listSel');
  const pre = store.get('rc_bulk_list'); store.del('rc_bulk_list');
  if (pre && lists.some((l) => l.id === pre)) sel.value = String(pre);
  let parsed = [], lastPreviewKey = '';
  const dash = '<span class="muted">—</span>';
  const update = () => {
    const defaults = { category: $('#defCat').value.trim(), owner: $('#defOwner').value.trim() };
    store.set('rc_bulk_draft', { text: $('#bulk').value, ...defaults });
    parsed = parseBulk($('#bulk').value, defaults);
    $('#countH').textContent = `Items (${parsed.length})`;
    $('#rows').innerHTML = parsed.slice(0, 300).map((r) => `<tr>
      <td><b>${esc(r.name)}</b>${existingNames.has(r.name.toLowerCase()) ? '<div class="warn">Already in your gear — this adds another</div>' : ''}${r.notes ? `<div class="small muted">${esc(r.notes)}</div>` : ''}</td>
      <td>${esc([r.manufacturer, r.model].filter(Boolean).join(' ')) || dash}</td>
      <td>${r.serial ? `<span class="tag">${esc(r.serial)}</span>${existingSerials.has(r.serial.toLowerCase()) ? '<div class="warn">Serial already on file</div>' : ''}` : dash}</td>
      <td>${esc(r.category) || dash}</td><td>${esc(r.owner) || dash}</td></tr>`).join('')
      || '<tr><td colspan="5" class="muted">Nothing yet — start typing above.</td></tr>';
    if (parsed.length > 300) $('#rows').insertAdjacentHTML('beforeend', `<tr><td colspan="5" class="muted">…and ${parsed.length - 300} more</td></tr>`);
    const target = sel.value === 'new' ? ($('#newList').value.trim() || 'new list') : sel.value ? sel.selectedOptions[0].text.replace(/ \(\d+ items\)$/, '') : '';
    $('#save').disabled = !parsed.length;
    $('#save').textContent = parsed.length ? `Create ${parsed.length} tag${parsed.length > 1 ? 's' : ''}${target ? ` → ${target}` : ''}` : 'Create tags';
    const first = parsed[0] || { name: 'Bass head', serial: 'AJ12345' };
    const key = JSON.stringify(first);
    if (key !== lastPreviewKey) { lastPreviewKey = key; $('#styleCtl').innerHTML = labelSummary(); $('#stage').innerHTML = assetTag(first, bigTagWidth()); }
  };
  ['#bulk', '#defCat', '#defOwner', '#newList'].forEach((s) => $(s).addEventListener('input', update));
  sel.addEventListener('change', () => { $('#newListWrap').classList.toggle('hidden', sel.value !== 'new'); update(); if (sel.value === 'new') $('#newList').focus(); });
  update();

  $('#save').onclick = async () => {
    $('#err').textContent = '';
    if (sel.value === 'new' && !$('#newList').value.trim()) { $('#err').textContent = 'Name the new pack list'; return; }
    $('#save').disabled = true;
    try {
      const r = await api('POST', '/api/items/bulk', {
        items: parsed,
        listId: sel.value && sel.value !== 'new' ? Number(sel.value) : undefined,
        newListName: sel.value === 'new' ? $('#newList').value.trim() : undefined,
      });
      store.del('rc_bulk_draft');
      store.set('rc_bulk_result', { ids: r.items.map((i) => i.id), listId: r.listId });
      go('#/gear/bulk-done');
    } catch (e) { $('#err').textContent = e.message; $('#save').disabled = false; }
  };
});

route('/gear/bulk-done', async () => {
  const res = store.get('rc_bulk_result'); if (!res) return go('#/gear');
  loading();
  const [items, lists] = await Promise.all([api('GET', '/api/items'), api('GET', '/api/lists')]);
  const created = items.filter((i) => res.ids.includes(i.id));
  const list = lists.find((l) => l.id === res.listId);
  const labelsHref = `#/labels/${res.ids.join(',')}`;
  app.innerHTML = `<a href="#/gear" class="muted small" style="text-decoration:none">← Gear</a>
    <h1 style="margin-top:14px">${created.length} tag${created.length === 1 ? '' : 's'} created</h1>
    <p class="sub">${list ? `Added to <b style="color:var(--white)">${esc(list.name)}</b> (now ${list.item_count} items).` : 'Not added to a pack list.'}</p>
    <div class="row" style="margin-bottom:14px">
      <a class="btn primary" href="${labelsHref}">Download / print labels</a>
      ${list ? `<a class="btn" href="#/list/${list.id}">Open pack list</a><button class="btn" id="startRun">Start a run</button>` : ''}
      <a class="btn ghost" href="#/gear/bulk">Add more</a></div>
    ${labelSummary(labelsHref)}
    <div class="tag-grid" style="margin-top:10px">${created.map((i) => `<a href="#/gear/${i.id}">${assetTag(i, 200)}</a>`).join('')}</div>`;
  $('#startRun')?.addEventListener('click', () => newRunModal(lists, list.id));
});

route('/gear/:id', async (id) => {
  loading();
  const items = await api('GET', '/api/items');
  const item = items.find((i) => i.id == id); if (!item) throw new Error('Gear not found');
  const url = `${state.config.baseUrl}/t/${item.tag_id}`;
  const spec = [['Manufacturer', item.manufacturer], ['Model', item.model], ['Serial number', item.serial], ['Category', item.category], ['Owner', item.owner]].filter(([, v]) => v);
  app.innerHTML = `<a href="#/gear" class="muted small" style="text-decoration:none">← Gear</a>
    <h1 style="margin-top:14px">${esc(item.name)}</h1>
    <p class="sub">${gearMeta(item) ? esc(gearMeta(item)) + ' · ' : ''}<span class="tag">${esc(item.tag_id)}</span></p>
    ${spec.length ? `<div class="list">${spec.map(([k, v]) => `<div class="li"><div class="grow muted small" style="text-transform:uppercase;letter-spacing:.08em;font-weight:800">${k}</div>
      <div style="font-weight:700;text-align:right;${k === 'Serial number' ? 'font-family:ui-monospace,Menlo,monospace' : ''}">${esc(v)}</div></div>`).join('')}</div>` : ''}
    ${item.notes ? `<h2>Notes</h2><div class="card" style="white-space:pre-wrap">${esc(item.notes)}</div>` : ''}
    <h2>Asset tag</h2>
    ${labelSummary(`#/labels/${item.id}`)}
    <div class="preview-stage">${assetTag(item, bigTagWidth())}</div>
    <p class="small muted" style="word-break:break-all">QR link: <span style="color:var(--white)">${esc(url)}</span></p>
    <div class="row" style="margin-top:18px">
      <a class="btn primary" href="#/labels/${item.id}">Download label</a>
      ${isAdmin() ? '<button class="btn" id="edit">Edit</button><button class="btn danger" id="del">Delete</button>' : ''}
    </div>`;
  $('#edit')?.addEventListener('click', () => gearModal(item));
  $('#del')?.addEventListener('click', async () => { if (await confirmBox('Delete gear?', `${item.name} will be removed from all pack lists.`, 'Delete')) { await api('DELETE', `/api/items/${item.id}`); go('#/gear'); } });
});

// ---------- labels page: size, preview, PDF / PNG ----------
const labelsView = async (ids) => {
  loading();
  let items = await api('GET', '/api/items');
  if (ids) { const set = new Set(ids.split(',').map(Number)); items = items.filter((i) => set.has(i.id)); }
  const cats = [...new Set(items.map((i) => i.category || 'Uncategorized'))];
  let cat = '';
  const selected = () => (cat ? items.filter((i) => (i.category || 'Uncategorized') === cat) : items);
  const { PRESETS } = RCLabel;

  app.innerHTML = `<a href="#/gear" class="muted small" style="text-decoration:none">← Gear</a>
    <h1 style="margin-top:14px">Labels</h1><p class="sub" id="lsub"></p>
    ${!ids && cats.length > 1 ? `<label class="f"><span>Which labels</span><select id="cat"><option value="">All gear</option>${cats.map((c) => `<option>${esc(c)}</option>`).join('')}</select></label>` : ''}
    <div class="card">
      <label class="f"><span>Label size</span><select id="preset"><option value="">Custom size</option>${PRESETS.map((p) => `<option value="${p.id}">${p.label}</option>`).join('')}</select></label>
      <div class="row" style="align-items:flex-end;flex-wrap:nowrap">
        <label class="f grow"><span>Width</span><input type="number" id="lw" step="any" inputmode="decimal"></label>
        <button class="btn sm ghost" id="swap" style="margin-bottom:14px" title="Swap width and height">⇄</button>
        <label class="f grow"><span>Height</span><input type="number" id="lh" step="any" inputmode="decimal"></label>
        <div class="seg" style="margin-bottom:14px;flex:none"><button data-unit="in">in</button><button data-unit="mm">mm</button></div>
      </div>
      <div class="row"><div class="seg"><button data-color="1">Color</button><button data-color="0">B&amp;W</button></div>
        <span class="small muted">Use B&amp;W for thermal printers.</span></div>
    </div>
    <h2>Preview</h2>
    <div class="preview-stage" id="stage"></div>
    <h2>Download</h2>
    <div class="card">
      <div class="row spread"><b>PDF</b><div class="seg"><button data-pdf="roll">One label per page</button><button data-pdf="sheet">Full sheet</button></div></div>
      <p class="small muted" id="pdfHint"></p>
      <div id="sheetOpts">
        <div class="row">
          <label class="f grow"><span>Paper</span><select id="paper"><option value="letter">Letter</option><option value="a4">A4</option></select></label>
          <label class="f grow"><span>Margin <i class="u"></i></span><input type="number" id="margin" step="any" inputmode="decimal"></label>
          <label class="f grow"><span>Gap <i class="u"></i></span><input type="number" id="gap" step="any" inputmode="decimal"></label>
        </div>
        <label class="row small" style="margin:-4px 0 14px;gap:8px;cursor:pointer"><input type="checkbox" id="cut"> Draw cut lines</label>
      </div>
      <button class="btn primary block" id="dlPdf">Download PDF</button>
    </div>
    <div class="card">
      <div class="row spread"><b>PNG</b><select id="dpi" style="width:auto;min-height:38px;padding:6px 10px">
        <option value="203">203 dpi (Zebra standard)</option><option value="300">300 dpi (Zebra 300 / inkjet)</option><option value="600">600 dpi (high-res)</option></select></div>
      <p class="small muted" id="pngHint"></p>
      <button class="btn block" id="dlPng">Download PNG</button>
    </div>
    <h2 id="allH"></h2>
    <div class="tag-grid" id="grid"></div>`;

  const toIn = (v, unit) => (unit === 'mm' ? Number(v) / 25.4 : Number(v));
  const show = (inch, unit) => (unit === 'mm' ? +(inch * 25.4).toFixed(1) : +(+inch).toFixed(3));
  const sync = () => {
    const o = labelOpts();
    $('#lw').value = show(o.w, o.unit); $('#lh').value = show(o.h, o.unit);
    $('#margin').value = show(o.margin, o.unit); $('#gap').value = show(o.gap, o.unit);
    $$('.u').forEach((e) => (e.textContent = `(${o.unit})`));
    const p = PRESETS.find((x) => Math.abs(x.w - o.w) < 0.005 && Math.abs(x.h - o.h) < 0.005);
    $('#preset').value = p ? p.id : '';
    $$('[data-unit]').forEach((b) => b.classList.toggle('on', b.dataset.unit === o.unit));
    $$('[data-color]').forEach((b) => b.classList.toggle('on', (b.dataset.color === '1') === o.color));
    $$('[data-pdf]').forEach((b) => b.classList.toggle('on', b.dataset.pdf === o.pdfMode));
    $('#paper').value = o.paper; $('#cut').checked = o.cut; $('#dpi').value = String(o.dpi);
    $('#sheetOpts').classList.toggle('hidden', o.pdfMode !== 'sheet');
    draw();
  };
  const draw = () => {
    const o = labelOpts(), list = selected(), n = list.length;
    $('#lsub').textContent = `${n} label${n === 1 ? '' : 's'} · ${fmtSize(o)}`;
    $('#stage').innerHTML = assetTag(list[0] || { name: 'Sample item', tag_id: 'XXXXXX' }, bigTagWidth());
    if (o.pdfMode === 'sheet') {
      const g = RCLabel.sheetGrid(o);
      $('#pdfHint').innerHTML = g.perPage
        ? `${g.perPage} per ${o.paper === 'a4' ? 'A4' : 'Letter'} page (${g.cols} × ${g.rows}), ${Math.ceil(n / g.perPage)} page${Math.ceil(n / g.perPage) === 1 ? '' : 's'}. For inkjet/laser sticker paper. Print at <b>100% / Actual size</b>, not "Fit to page".`
        : '<span style="color:var(--red)">Labels don\'t fit on the page. Reduce the size, margin or gap.</span>';
    } else {
      $('#pdfHint').innerHTML = `${n} page${n === 1 ? '' : 's'}, each exactly ${fmtSize(o)}. Best for Zebra / thermal roll printers: set the driver's label size to ${fmtSize(o)} and print at <b>100% / Actual size</b>.`;
    }
    const px = `${Math.round(o.w * o.dpi)} × ${Math.round(o.h * o.dpi)} px`;
    $('#pngHint').textContent = `Each PNG is ${px}${n > 1 ? `; downloads as a ZIP of ${n} files` : ''}. Pick your printer's DPI so the QR stays sharp.`;
    $('#dlPng').textContent = n > 1 ? `Download ${n} PNGs (ZIP)` : 'Download PNG';
    $('#dlPdf').textContent = `Download PDF${n > 1 ? ` (${n} labels)` : ''}`;
    $('#allH').textContent = n > 1 ? `All labels (${n})` : '';
    $('#grid').innerHTML = n > 1 ? list.slice(0, 60).map((i) => assetTag(i, 170)).join('') + (n > 60 ? `<div class="muted small" style="align-self:center">+${n - 60} more</div>` : '') : '';
  };
  let t;
  const setSize = () => {
    const o = labelOpts();
    const w = RCLabel.clampSize(toIn($('#lw').value, o.unit)), h = RCLabel.clampSize(toIn($('#lh').value, o.unit));
    saveLabelOpts({ w, h });
    clearTimeout(t); t = setTimeout(() => { const p = PRESETS.find((x) => Math.abs(x.w - w) < 0.005 && Math.abs(x.h - h) < 0.005); $('#preset').value = p ? p.id : ''; draw(); }, 250);
  };
  $('#lw').addEventListener('input', setSize); $('#lh').addEventListener('input', setSize);
  $('#lw').addEventListener('change', sync); $('#lh').addEventListener('change', sync);
  $('#preset').addEventListener('change', (e) => { const p = PRESETS.find((x) => x.id === e.target.value); if (p) { saveLabelOpts({ w: p.w, h: p.h }); sync(); } });
  $('#swap').onclick = () => { const o = labelOpts(); saveLabelOpts({ w: o.h, h: o.w }); sync(); };
  $$('[data-unit]').forEach((b) => (b.onclick = () => { saveLabelOpts({ unit: b.dataset.unit }); sync(); }));
  $$('[data-color]').forEach((b) => (b.onclick = () => { saveLabelOpts({ color: b.dataset.color === '1' }); sync(); }));
  $$('[data-pdf]').forEach((b) => (b.onclick = () => { saveLabelOpts({ pdfMode: b.dataset.pdf }); sync(); }));
  $('#paper').onchange = (e) => { saveLabelOpts({ paper: e.target.value }); draw(); };
  $('#cut').onchange = (e) => saveLabelOpts({ cut: e.target.checked });
  $('#dpi').onchange = (e) => { saveLabelOpts({ dpi: Number(e.target.value) }); draw(); };
  const setSpacing = () => { const o = labelOpts(); saveLabelOpts({ margin: Math.max(0, toIn($('#margin').value, o.unit) || 0), gap: Math.max(0, toIn($('#gap').value, o.unit) || 0) }); draw(); };
  $('#margin').addEventListener('input', setSpacing); $('#gap').addEventListener('input', setSpacing);
  $('#cat')?.addEventListener('change', (e) => { cat = e.target.value; draw(); });

  const busy = async (btn, fn) => {
    const label = btn.textContent; btn.disabled = true; btn.textContent = 'Building…';
    try { await fn(); } catch (e) { toast(e.message, 'error'); } finally { btn.disabled = false; btn.textContent = label; }
  };
  const fileBase = () => { const o = labelOpts(); return `strike-labels-${fmtSize(o).replace(/ × /, 'x').replace(/\s+/g, '')}`; };
  $('#dlPdf').onclick = () => busy($('#dlPdf'), async () => {
    const list = selected(); if (!list.length) throw new Error('No labels to download');
    await loadScript('/vendor/jspdf.js');
    download(RCLabel.renderPDF(list, labelOpts()), `${fileBase()}.pdf`);
  });
  $('#dlPng').onclick = () => busy($('#dlPng'), async () => {
    const list = selected(), o = labelOpts(); if (!list.length) throw new Error('No labels to download');
    const name = (i) => `${i.tag_id}-${slug(i.name)}.png`;
    if (list.length === 1) return download(new Blob([await RCLabel.renderPNG(list[0], o, o.dpi)], { type: 'image/png' }), name(list[0]));
    await loadScript('/vendor/fflate.js');
    const files = {};
    for (const i of list) files[name(i)] = [await RCLabel.renderPNG(i, o, o.dpi), { level: 0 }];
    download(new Blob([fflate.zipSync(files)], { type: 'application/zip' }), `${fileBase()}-${o.dpi}dpi.zip`);
  });
  sync();
};
route('/labels', () => labelsView());
route('/labels/:ids', (ids) => labelsView(ids));

// ================= PACK LISTS =================
route('/lists', async () => {
  loading();
  const lists = await api('GET', '/api/lists');
  app.innerHTML = `<div class="row spread"><div><h1>Pack lists</h1><p class="sub">Reusable templates — full backline, fly dates, festival kit.</p></div>
    ${isAdmin() ? '<button class="btn primary" id="add">+ New list</button>' : ''}</div>
    <div class="list">${lists.map((l) => `<a class="li" href="#/list/${l.id}"><div class="grow"><div class="name">${esc(l.name)}</div>
      <div class="meta">${l.item_count} item${l.item_count === 1 ? '' : 's'}</div></div><span class="muted">›</span></a>`).join('') || '<div class="li muted">No pack lists yet.</div>'}</div>`;
  $('#add')?.addEventListener('click', () => modal(`<h3>New pack list</h3><form id="f">
    <label class="f"><span>Name</span><input type="text" name="name" required placeholder="e.g. Full backline"></label><div class="err"></div>
    <div class="row"><button type="button" class="btn ghost grow" data-close>Cancel</button><button class="btn primary grow" type="submit">Create</button></div></form>`,
  (m, close) => bindForm($('#f', m), async (d) => { const l = await api('POST', '/api/lists', d); close(); go(`#/list/${l.id}`); })));
});

route('/list/:id', async (id) => {
  loading();
  const [list, items] = await Promise.all([api('GET', `/api/lists/${id}`), api('GET', '/api/items')]);
  const selected = new Set(list.items.map((i) => i.id));
  if (!isAdmin()) {
    app.innerHTML = `<a href="#/lists" class="muted small" style="text-decoration:none">← Lists</a><h1 style="margin-top:14px">${esc(list.name)}</h1>
      <p class="sub">${list.items.length} items</p><div class="list">${list.items.map((i) => `<div class="li"><div class="grow"><div class="name">${esc(i.name)}</div>
      <div class="meta">${esc(i.category)} · <span class="tag">${esc(i.tag_id)}</span></div></div></div>`).join('') || '<div class="li muted">Empty.</div>'}</div>`;
    return;
  }
  const draw = (q = '') => {
    const f = items.filter((i) => !q || `${i.name} ${i.category} ${i.tag_id}`.toLowerCase().includes(q.toLowerCase()));
    const groups = {}; f.forEach((i) => (groups[i.category || 'Uncategorized'] ||= []).push(i));
    $('#picker').innerHTML = Object.entries(groups).map(([cat, l]) => `<h2>${esc(cat)}</h2><div class="list">${l.map((i) => `
      <label class="li" style="cursor:pointer"><input type="checkbox" data-id="${i.id}" ${selected.has(i.id) ? 'checked' : ''}>
      <div class="grow"><div class="name">${esc(i.name)}</div><div class="meta"><span class="tag">${esc(i.tag_id)}</span>${i.owner ? ' · ' + esc(i.owner) : ''}</div></div></label>`).join('')}</div>`).join('')
      || `<div class="card muted">No gear yet. <a href="#/gear">Add gear</a> first.</div>`;
    $$('#picker input').forEach((c) => c.addEventListener('change', () => { c.checked ? selected.add(+c.dataset.id) : selected.delete(+c.dataset.id); $('#cnt').textContent = selected.size; }));
  };
  app.innerHTML = `<a href="#/lists" class="muted small" style="text-decoration:none">← Lists</a>
    <label class="f" style="margin-top:14px"><span>List name</span><input type="text" id="name" value="${esc(list.name)}"></label>
    <div class="row spread"><span class="muted"><b id="cnt" style="color:var(--yellow)">${selected.size}</b> items selected</span>
      <div class="row"><button class="btn danger sm" id="del">Delete</button><button class="btn sm" id="bulkTo">Bulk add new gear</button><button class="btn sm" id="start">Start run</button></div></div>
    <input type="search" id="q" placeholder="Filter gear" style="margin-top:12px">
    <div id="picker"></div>
    <div style="position:sticky;bottom:calc(76px + var(--safe-b));margin-top:20px"><button class="btn primary block big" id="save">Save list</button></div>`;
  draw(); $('#q').addEventListener('input', (e) => draw(e.target.value));
  const save = async () => { await api('PUT', `/api/lists/${list.id}`, { name: $('#name').value, itemIds: [...selected] }); };
  $('#save').onclick = async () => { try { await save(); toast('Saved', 'ok'); } catch (e) { toast(e.message, 'error'); } };
  $('#start').onclick = async () => { try { await save(); newRunModal(await api('GET', '/api/lists'), list.id); } catch (e) { toast(e.message, 'error'); } };
  $('#bulkTo').onclick = () => { store.set('rc_bulk_list', list.id); go('#/gear/bulk'); };
  $('#del').onclick = async () => { if (await confirmBox('Delete pack list?', 'Existing runs stay intact.', 'Delete')) { await api('DELETE', `/api/lists/${list.id}`); go('#/lists'); } };
});

// ================= TEAM =================
route('/team', async () => {
  loading();
  const members = await api('GET', '/api/members');
  app.innerHTML = `<div class="row spread"><div><h1>Team</h1><p class="sub">${esc(state.teamName)} · ${members.length} member${members.length === 1 ? '' : 's'}</p></div>
    ${isAdmin() ? '<button class="btn primary" id="add">+ Add member</button>' : ''}</div>
    ${isAdmin() ? `<h2 style="margin-top:8px">Band / team name</h2>
    <form class="card" id="teamForm">
      <label class="f" style="margin-bottom:10px"><span>Name</span><input type="text" name="name" maxlength="80" required value="${esc(state.teamName)}"></label>
      <p class="small muted" style="margin:0 0 12px">Shown in the app header and printed on every asset label.</p>
      <div class="err"></div>
      <button class="btn primary" type="submit">Save name</button>
    </form>` : ''}
    <div class="card small muted" style="margin-top:10px"><b style="color:var(--white)">Admins</b> manage gear, pack lists, runs and the team, and can undo scans or reopen runs.
      <b style="color:var(--white)">Users</b> scan gear and check items manually (with a note) and can complete runs.</div>
    <h2>Members</h2>
    <div class="list">${members.map((m) => `<div class="li"><div class="grow"><div class="name">${esc(m.name)}${m.id === state.me.id ? ' <span class="muted small">(you)</span>' : ''}</div>
      <div class="meta">${esc(m.email)}</div></div>
      ${isAdmin() && m.id !== state.me.id ? `<select data-role="${m.id}" style="width:auto;min-height:36px;padding:6px 10px"><option value="user" ${m.role === 'user' ? 'selected' : ''}>User</option><option value="admin" ${m.role === 'admin' ? 'selected' : ''}>Admin</option></select>
        <button class="btn sm ghost" data-reset="${m.id}">Reset PW</button><button class="btn sm danger" data-remove="${m.id}">✕</button>`
        : `<span class="badge ${m.role === 'admin' ? 'y' : ''}">${m.role === 'admin' ? 'Admin' : 'User'}</span>`}</div>`).join('')}</div>
    <h2>Your account</h2>
    <div class="row"><button class="btn" id="pw">Change password</button><button class="btn danger" id="logout">Sign out</button></div>`;

  $('#add')?.addEventListener('click', () => modal(`<h3>Add member</h3><form id="f">
    <label class="f"><span>Name</span><input type="text" name="name" required></label>
    <label class="f"><span>Email</span><input type="email" name="email" required></label>
    <label class="f"><span>Role</span><select name="role"><option value="user">User — scan and check gear</option><option value="admin">Admin — full control</option></select></label>
    <label class="f"><span>Temporary password (8+)</span><input type="text" name="password" minlength="8" required value="${uid().slice(0, 10)}"></label>
    <p class="small muted">Share the email and password with them. They can change it under Team → Your account.</p>
    <div class="err"></div>
    <div class="row"><button type="button" class="btn ghost grow" data-close>Cancel</button><button class="btn primary grow" type="submit">Add</button></div></form>`,
  (m, close) => bindForm($('#f', m), async (d) => { await api('POST', '/api/members', d); close(); render(); })));

  const teamForm = $('#teamForm');
  if (teamForm) bindForm(teamForm, async (d) => {
    const name = d.name.trim(), old = state.teamName;
    if (name === old) return toast('That is already the team name');
    const r = await api('PATCH', '/api/team', { name });
    state.teamName = r.teamName;
    store.set('rc_me', { user: state.me, teamName: r.teamName });
    $('#teamName').innerHTML = `<b>${esc(state.teamName)}</b>${esc(state.me.name)} · ${isAdmin() ? 'Admin' : 'User'}`;
    reprintPrompt(old, r.teamName, r.itemCount);
  });

  $$('[data-role]').forEach((s) => s.addEventListener('change', async () => {
    try { await api('PATCH', `/api/members/${s.dataset.role}`, { role: s.value }); toast('Role updated', 'ok'); } catch (e) { toast(e.message, 'error'); render(); }
  }));
  $$('[data-reset]').forEach((b) => b.addEventListener('click', () => modal(`<h3>Reset password</h3><form id="f">
    <label class="f"><span>New temporary password</span><input type="text" name="password" minlength="8" required value="${uid().slice(0, 10)}"></label>
    <p class="small muted">This signs them out everywhere.</p><div class="err"></div>
    <div class="row"><button type="button" class="btn ghost grow" data-close>Cancel</button><button class="btn primary grow" type="submit">Reset</button></div></form>`,
  (m, close) => bindForm($('#f', m), async (d) => { await api('PATCH', `/api/members/${b.dataset.reset}`, d); close(); toast('Password reset', 'ok'); }))));
  $$('[data-remove]').forEach((b) => b.addEventListener('click', async () => {
    if (await confirmBox('Remove member?', 'They will lose access to this team.', 'Remove')) { try { await api('DELETE', `/api/members/${b.dataset.remove}`); render(); } catch (e) { toast(e.message, 'error'); } }
  }));
  $('#pw').onclick = () => modal(`<h3>Change password</h3><form id="f">
    <label class="f"><span>Current password</span><input type="password" name="currentPassword" required></label>
    <label class="f"><span>New password (8+)</span><input type="password" name="newPassword" minlength="8" required></label><div class="err"></div>
    <div class="row"><button type="button" class="btn ghost grow" data-close>Cancel</button><button class="btn primary grow" type="submit">Save</button></div></form>`,
  (m, close) => bindForm($('#f', m), async (d) => { await api('POST', '/api/me/password', d); close(); toast('Password changed', 'ok'); }));
  $('#logout').onclick = async () => { await api('POST', '/api/logout', {}).catch(() => {}); state.me = null; store.del('rc_me'); go('#/login'); };
});

/** After a rename: new downloads already use the new name; offer to reprint the stickers already on the gear. */
function reprintPrompt(oldName, newName, count) {
  render(); // refresh the page behind the prompt with the new name
  if (!count) { toast(`Renamed to ${newName}`, 'ok'); return; }
  const stage = `<div class="preview-stage" style="margin:4px 0 14px">${assetTag({ name: 'Sample item', tag_id: 'XXXXXX' }, Math.min(300, window.innerWidth - 90))}</div>`;
  modal(`<h3>Team renamed</h3>
    <p class="muted" style="margin-top:0">Every label you download from now on says <b style="color:var(--white)">${esc(newName)}</b>.
    The ${count} label${count === 1 ? '' : 's'} already stuck on your gear still say “${esc(oldName)}”.</p>
    ${stage}
    <p class="small muted">Tag IDs and QR codes don't change, so old labels keep scanning fine. Reprinting is only needed to update the name.</p>
    <div class="row" style="margin-top:14px"><button class="btn ghost grow" data-close id="later">Not now</button>
      <button class="btn primary grow" id="reprint">Reprint all ${count} label${count === 1 ? '' : 's'}</button></div>`,
  (m, close) => {
    paintLabels(m); // the prompt lives outside the page, so draw its sample label here
    $('#reprint', m).onclick = () => { close(); go('#/labels'); };
  });
}

// ---------------- icons ----------------
function icon(name) {
  if (name === 'qr') return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><path d="M14 14h3v3h-3zM20 14v.01M14 20h.01M17 20h4v-3"/></svg>';
  return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M6 8.3a6 6 0 0 1 0 7.4M9.5 6a10 10 0 0 1 0 12M13 4a14 14 0 0 1 0 16M17 3a17 17 0 0 1 0 18"/></svg>';
}

// ---------------- boot ----------------
(async function boot() {
  if (!navigator.onLine) document.body.classList.add('offline');
  const m = location.pathname.match(/^\/t\/([0-9A-Za-z]{4,20})/i);
  if (m) {
    history.replaceState(null, '', '/#/tag/' + m[1].toUpperCase());
  }
  // QR codes encode PUBLIC_URL, so get it before drawing any labels (cached for offline use)
  state.config = store.get('rc_config', state.config);
  await api('GET', '/api/config').then((c) => { state.config = c; store.set('rc_config', c); }).catch(() => {});
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});
  updateQueuePill();
  await render();
  flushQueue();
})();
