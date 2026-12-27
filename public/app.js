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
const state = { me: null, teamName: '', team: {}, config: { baseUrl: location.origin, ownHosts: [location.host] } };
const isAdmin = () => state.me?.role === 'admin';
const uid = () => (crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36) + Math.random().toString(36).slice(2));
const fmtDate = (d) => (d ? new Date(d + 'T12:00:00').toLocaleDateString([], { month: 'short', day: 'numeric', year: new Date(d).getFullYear() === new Date().getFullYear() ? undefined : 'numeric' }) : '');
const todayStr = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
/** due badge: overdue / due today / due soon / due date */
function dueBadge(due, done) {
  if (!due || done) return '';
  const t = todayStr(), days = Math.round((new Date(due + 'T12:00:00') - new Date(t + 'T12:00:00')) / 864e5);
  if (days < 0) return `<span class="badge red">Overdue ${-days}d</span>`;
  if (days === 0) return '<span class="badge y">Due today</span>';
  return `<span class="badge ${days <= 2 ? 'y' : ''}">Due ${esc(fmtDate(due))}</span>`;
}
const fmtTime = (iso) => { if (!iso) return ''; const d = new Date(iso.includes('T') ? iso : iso.replace(' ', 'T') + 'Z'); return d.toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }); };

// ---------------- API ----------------
class ApiError extends Error { constructor(status, msg) { super(msg); this.status = status; } }
async function api(method, url, body, opts = {}) {
  let res;
  try {
    res = await fetch(url, {
      method, credentials: 'same-origin',
      headers: body !== undefined ? { 'Content-Type': 'application/json' } : {},
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  } catch (e) { throw new ApiError(0, 'You appear to be offline'); }
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && !opts.quiet && !url.startsWith('/api/login') && !url.startsWith('/api/signup')) { state.me = null; go('#/login'); }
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
/**
 * What did we scan? QR labels encode https://SERVER/t/TAG (uppercased for a denser QR). The server matters:
 * tag IDs are only unique per Strike server, so borrowed gear is matched on server + tag.
 * Returns { host, tag, own } | { host, loanToken } | null. A bare tag ID (typed / keyboard scanner) is treated as ours.
 */
const normHost = (h) => String(h || '').toLowerCase().replace(/\.$/, '').replace(/:443$/, '');
const isOwnHost = (h) => !h || [location.host, ...(state.config.ownHosts || [])].map(normHost).includes(normHost(h));
function parseTag(text) {
  if (!text) return null;
  const t = String(text).trim();
  const m = t.match(/^(?:https?:\/\/)?([^/\s?#]+)\/(t|l)\/([0-9A-Za-z]{4,64})\/?(?:[?#].*)?$/i);
  if (m) {
    const host = normHost(m[1]);
    if (m[2].toLowerCase() === 'l') return { host, loanToken: m[3].toUpperCase() };
    return { host, tag: m[3].toUpperCase(), own: isOwnHost(host) };
  }
  return /^[0-9A-Za-z]{4,20}$/.test(t) ? { host: '', tag: t.toUpperCase(), own: true } : null;
}

// ---------------- location (Android + iOS) ----------------
/*
 * Notes that shape this:
 * - Geolocation needs a secure origin (https). It works in Safari/Chrome tabs and in home-screen PWAs on both platforms.
 * - Ask from a tap (we do it from the scan button), never on page load: iOS and Chrome both quiet or block
 *   prompts that don't follow a user gesture, and iOS home-screen apps may ask again each launch.
 * - GPS takes seconds to lock, so we start watchPosition when the scanner opens and stamp each scan with the
 *   freshest fix; a scan never waits for GPS. Fixes older than 2 minutes are not used.
 * - iOS "Precise Location: Off" / Android "Approximate" give fixes that are kilometres wide: we keep the accuracy
 *   and label them approximate rather than drop them.
 * - Code 1 = denied (stop and explain how to fix per platform), 2 = unavailable (location services off),
 *   3 = timeout (keep watching; common indoors).
 * - iOS can pause watches when the app is backgrounded: we restart on visibilitychange.
 */
const Geo = (() => {
  const ua = navigator.userAgent;
  const isIOS = /iP(hone|ad|od)/.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const isAndroid = /Android/i.test(ua);
  const standalone = matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
  let last = null, watchId = null, perm = 'unknown', lastError = 0, users = 0;
  const subs = new Set(); const emit = () => subs.forEach((f) => { try { f(); } catch {} });
  const supported = () => 'geolocation' in navigator && window.isSecureContext;
  const pref = () => store.get('rc_geo', 'ask'); // per phone: 'on' | 'off' | 'ask'
  const teamOn = () => state.team?.recordLocations !== false;
  const wanted = () => supported() && teamOn() && pref() === 'on' && perm !== 'denied';
  const OPTS = { enableHighAccuracy: true, maximumAge: 15000, timeout: 30000 };
  const toFix = (p) => ({ lat: p.coords.latitude, lng: p.coords.longitude, acc: Math.round(p.coords.accuracy || 0), at: Date.now() });
  function onPos(p) {
    const f = toFix(p);
    // keep a precise older fix over a much worse new one for up to 30 s (first fixes are often wifi-only)
    if (!last || f.acc <= last.acc * 1.5 || Date.now() - last.at > 30000) last = f;
    lastError = 0; perm = 'granted'; emit();
  }
  function onErr(e) { lastError = e.code; if (e.code === 1) { perm = 'denied'; stopWatch(); } emit(); }
  function startWatch() { if (watchId == null && wanted()) { try { watchId = navigator.geolocation.watchPosition(onPos, onErr, OPTS); } catch {} } }
  function stopWatch() { if (watchId != null) navigator.geolocation.clearWatch(watchId); watchId = null; }
  async function queryPerm() {
    if (!supported()) return (perm = 'unsupported');
    try {
      const st = await navigator.permissions.query({ name: 'geolocation' });
      perm = st.state; st.onchange = () => { perm = st.state; if (perm === 'granted' && pref() === 'ask') store.set('rc_geo', 'on'); emit(); };
    } catch { /* older iOS: no Permissions API for geolocation; we learn the state from the first request */ }
    if (perm === 'granted' && pref() === 'ask') store.set('rc_geo', 'on');
    return perm;
  }
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && users > 0) { stopWatch(); startWatch(); } });
  return {
    isIOS, isAndroid, standalone, supported, pref, teamOn, wanted, queryPerm,
    get perm() { return perm; }, get last() { return last; }, get error() { return lastError; },
    on(f) { subs.add(f); return () => subs.delete(f); },
    /** Begin tracking while a screen needs it (scanner open). Balanced with release(). */
    use() { users++; startWatch(); },
    release() { users = Math.max(0, users - 1); if (!users) stopWatch(); },
    /** For the first scan right after the scanner opens: wait briefly (default 2.5 s) for GPS, then give up. */
    waitFix(ms = 2500) {
      const f = this.fix(); if (f || !wanted() || watchId == null || lastError === 2) return Promise.resolve(f);
      return new Promise((resolve) => {
        const t = setTimeout(() => { off(); resolve(this.fix()); }, ms);
        const off = this.on(() => { const g = this.fix(); if (g || perm === 'denied') { clearTimeout(t); off(); resolve(g); } });
      });
    },
    /** Freshest usable fix, or null. Never waits. */
    fix(maxAge = 120000) { return wanted() && last && Date.now() - last.at < maxAge ? { lat: +last.lat.toFixed(6), lng: +last.lng.toFixed(6), acc: last.acc } : null; },
    /** One-off fix for screens without a running watch (manual checks, tag pages). Resolves null rather than failing. */
    once(timeout = 6000, force = false) {
      return new Promise((resolve) => {
        if (!(force ? supported() : wanted())) return resolve(null);
        const f = this.fix(60000); if (f) return resolve(f);
        let done = false; const end = (v) => { if (!done) { done = true; resolve(v); } };
        setTimeout(() => end(null), timeout + 500);
        navigator.geolocation.getCurrentPosition((p) => { onPos(p); end(this.fix(60000) || { lat: p.coords.latitude, lng: p.coords.longitude, acc: Math.round(p.coords.accuracy) }); },
          (e) => { onErr(e); end(null); }, { enableHighAccuracy: true, maximumAge: 60000, timeout });
      });
    },
    /** Call from a tap. Turns location on for this phone and triggers the OS prompt. Resolves { ok, code }. */
    request() {
      store.set('rc_geo', 'on');
      return new Promise((resolve) => {
        if (!supported()) return resolve({ ok: false, code: -1 });
        navigator.geolocation.getCurrentPosition((p) => { onPos(p); resolve({ ok: true, fix: last }); },
          (e) => { onErr(e); resolve({ ok: e.code !== 1, code: e.code }); }, { enableHighAccuracy: true, maximumAge: 0, timeout: 15000 });
      });
    },
    turnOff() { store.set('rc_geo', 'off'); stopWatch(); emit(); },
    approx: (acc) => acc > 1000,
    accText: (acc) => (acc == null ? '' : acc >= 1000 ? `±${(acc / 1000).toFixed(acc >= 10000 ? 0 : 1)} km` : `±${Math.round(acc)} m`),
    /** Platform-specific steps to fix a denied / unavailable location. */
    help(code) {
      if (!supported()) return window.isSecureContext ? 'This browser has no location support.' : 'Location only works over https. Open Strike at its https address.';
      if (code === 2) {
        if (isIOS) return 'Location Services look off. Settings → Privacy &amp; Security → Location Services → turn it on.';
        if (isAndroid) return 'Turn on Location: swipe down for Quick Settings and tap <b>Location</b>. Indoors, also turn on Wi-Fi to help it lock.';
        return 'Your device could not work out where it is.';
      }
      if (isIOS) return `Settings → Privacy &amp; Security → Location Services → <b>Safari Websites</b> → <b>While Using the App</b>, with <b>Precise Location</b> on.
        Then Settings → Apps → Safari → <b>Location</b> → Ask or Allow.${standalone ? ' Close Strike from the app switcher and reopen it.' : ' Then reload this page.'}`;
      if (isAndroid) return `${standalone ? 'Long-press the Strike icon → App info → Permissions' : 'Tap the icon left of the address bar → Permissions'} → <b>Location</b> → Allow.
        Also check Settings → Apps → Chrome → Permissions → Location is “Allow while using the app” with <b>Use precise location</b> on.`;
      return 'Allow location for this site in your browser’s site settings, then reload.';
    },
  };
})();

// ---------------- maps ----------------
function mapsHref(lat, lng, label = 'Gear') {
  if (Geo.isIOS) return `https://maps.apple.com/?ll=${lat},${lng}&q=${encodeURIComponent(label)}`;
  if (Geo.isAndroid) return `geo:${lat},${lng}?q=${lat},${lng}(${encodeURIComponent(label)})`;
  return `https://www.google.com/maps/search/?api=1&query=${lat},${lng}`;
}
/** An OpenStreetMap pin plus an "Open in Maps" link. Accuracy sets the zoom; approximate fixes are labelled. */
function mapPin(e, label = 'Last scan') {
  if (!e || e.lat == null) return '';
  const span = Math.min(0.5, Math.max(0.004, ((e.acc || 100) * 3) / 111000));
  const bbox = [e.lng - span * 1.6, e.lat - span, e.lng + span * 1.6, e.lat + span].map((v) => v.toFixed(5)).join(',');
  const approx = Geo.approx(e.acc);
  return `<div class="map"><iframe loading="lazy" title="Map" referrerpolicy="no-referrer"
      src="https://www.openstreetmap.org/export/embed.html?bbox=${bbox}&amp;layer=mapnik&amp;marker=${e.lat},${e.lng}"></iframe></div>
    <div class="row spread small" style="margin-top:6px"><span class="muted">${esc(label)} ${e.acc != null ? `· ${Geo.accText(e.acc)}${approx ? ' · <b style="color:var(--yellow)">approximate</b>' : ''}` : ''}</span>
      <a href="${mapsHref(e.lat, e.lng, label)}" target="_blank" rel="noopener">Open in Maps ↗</a></div>`;
}
/** "Mar 3, 9:12 PM · Load-out · Borrowers Inc" */
const seenLine = (e) => (e ? [fmtTime(e.at), e.stage, e.team_name].filter(Boolean).map(esc).join(' · ') : '');

// ---------------- router ----------------
const routes = [];
const route = (pattern, fn, opts = {}) => routes.push({ re: new RegExp('^' + pattern.replace(/:\w+/g, '([^/]+)') + '$'), fn, ...opts });
function go(hash) { if (location.hash === hash) render(); else location.hash = hash; }
let cleanup = null;
async function render() {
  cleanup?.(); cleanup = null; currentRun = null;
  const full = location.hash.slice(1) || '/runs';
  const [hash, qs] = full.split('?'); state.query = new URLSearchParams(qs || '');
  const r = routes.find((x) => x.re.test(hash));
  if (!r) return go('#/runs');
  if (!r.public && !state.me) {
    if (!(await loadMe())) { store.set('rc_after_login', location.hash); return go('#/login'); }
  }
  if (r.either && !state.me) await loadMe(); // pages that work signed in or out (public tag page, loan links)
  const signedIn = !!state.me && (!r.public || r.either);
  $('#topbar').classList.toggle('hidden', !signedIn);
  $('#tabbar').classList.toggle('hidden', !signedIn);
  $('#teamName').innerHTML = state.me ? `<b>${esc(state.teamName)}</b>${esc(state.me.name)} · ${isAdmin() ? 'Admin' : 'User'}` : '';
  const tabOf = (h) => (/^\/(run|tag)/.test(h) ? 'runs' : /^\/(gear|borrow|loan|labels)/.test(h) ? 'gear' : /^\/list/.test(h) ? 'lists' : /^\/team/.test(h) ? 'team' : '');
  $$('#tabbar a').forEach((a) => a.classList.toggle('active', tabOf(hash) === a.dataset.tab));
  window.scrollTo(0, 0);
  try { await r.fn(...hash.match(r.re).slice(1).map(decodeURIComponent)); }
  catch (e) { app.innerHTML = `<h1>Hmm.</h1><p class="err">${esc(e.message)}</p><a class="btn" href="#/runs">Back</a>`; }
}
window.addEventListener('hashchange', render);

async function loadMe() {
  try {
    const d = await api('GET', '/api/me', undefined, { quiet: true }); state.me = d.user; state.teamName = d.teamName; state.team = d.team || {};
    store.set('rc_me', d); Geo.queryPerm(); return true;
  } catch (e) {
    if (e.status === 0) { const c = store.get('rc_me'); if (c) { state.me = c.user; state.teamName = c.teamName; state.team = c.team || {}; return true; } }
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
  const [runs, lists, links] = await Promise.all([api('GET', '/api/runs'), isAdmin() ? api('GET', '/api/lists') : [], isAdmin() ? api('GET', '/api/borrow-links') : []]);
  const open = runs.filter((r) => r.status === 'open'), done = runs.filter((r) => r.status === 'complete');
  const card = (r) => {
    const pct = r.total ? Math.round((r.checked / r.total) * 100) : 0;
    return `<a class="card" href="#/run/${r.id}">
      <div class="row spread"><div class="card-title">${esc(r.name)}</div>
      <span>${r.borrowed_total ? `<span class="badge borrowed">${r.borrowed_total} borrowed</span> ` : ''}${r.status === 'complete' ? '<span class="badge ok">Complete</span>' : `<span class="badge y">${esc(r.stage)}</span>`}</span></div>
      <div class="row spread small muted" style="margin-top:6px"><span>${r.checked} / ${r.total} loaded</span><span>${fmtTime(r.completed_at || r.created_at)}</span></div>
      <div class="bar mini-bar"><i style="width:${pct}%"></i></div></a>`;
  };
  app.innerHTML = `
    <div class="row spread"><div><h1>Runs</h1><p class="sub">Each pack, load-out or load-in is a run.</p></div>
    ${isAdmin() ? '<button class="btn primary" id="newRun">+ New run</button>' : ''}</div>
    <h2>Open (${open.length})</h2>
    ${open.map(card).join('') || `<div class="card muted">No open runs. ${isAdmin() ? 'Start one from a pack list.' : 'Ask an admin to start one.'}</div>`}
    ${done.length ? `<h2>Completed</h2>${done.slice(0, 25).map(card).join('')}` : ''}`;
  $('#newRun')?.addEventListener('click', () => newRunModal(lists, null, links));
});

/** source: pack list, or (for handing back) the gear borrowed on one loan / all borrowed gear */
function newRunModal(lists, preselect, links = [], opts = {}) {
  const live = links.filter((k) => k.out_count > 0 && k.status !== 'revoked');
  if (!lists.length && !live.length && !opts.borrowedAll) return toast('Create a pack list first', 'error');
  const src = opts.source || (preselect ? `list:${preselect}` : '');
  modal(`<h3>New run</h3><form id="f">
    <label class="f"><span>What to scan</span><select name="source" id="src">
      ${lists.length ? `<optgroup label="Pack lists">${lists.map((l) => `<option value="list:${l.id}" ${src === `list:${l.id}` ? 'selected' : ''}>${esc(l.name)} (${l.item_count})</option>`).join('')}</optgroup>` : ''}
      ${live.length || opts.borrowedAll ? `<optgroup label="Borrowed gear (to hand back)">${live.map((k) => `<option value="link:${k.id}" ${src === `link:${k.id}` ? 'selected' : ''}>${esc(k.owner_team || k.owner_host)} — ${esc(k.loan_name)} (${k.out_count})</option>`).join('')}
        <option value="borrowed:all" ${src === 'borrowed:all' ? 'selected' : ''}>All borrowed gear</option></optgroup>` : ''}
    </select></label>
    <label class="f"><span>Stage</span><select name="stage" id="stage"><option>Pack</option><option>Load-out</option><option>Load-in</option><option value="Return">Return to owner</option></select></label>
    <p class="small muted hidden" id="retHint">Completing a Return run marks the borrowed gear on it as handed back and tells each owner.</p>
    <label class="f"><span>Name (optional)</span><input type="text" name="name" placeholder="e.g. Nov 18 — Brooklyn load-out"></label>
    <div class="err"></div>
    <div class="row"><button type="button" class="btn ghost grow" data-close>Cancel</button><button class="btn primary grow" type="submit">Start run</button></div>
  </form>`, (m, close) => {
    const sync = () => { const borrowed = !$('#src', m).value.startsWith('list:'); if (borrowed) $('#stage', m).value = 'Return'; $('#retHint', m).classList.toggle('hidden', $('#stage', m).value !== 'Return'); };
    $('#src', m).onchange = sync; $('#stage', m).onchange = () => $('#retHint', m).classList.toggle('hidden', $('#stage', m).value !== 'Return');
    sync();
    bindForm($('#f', m), async (d) => {
      const [kind, id] = d.source.split(':');
      const body = { stage: d.stage, name: d.name, ...(kind === 'list' ? { listId: id } : kind === 'link' ? { linkId: id } : { borrowedAll: true }) };
      const r = await api('POST', '/api/runs', body); close(); go(`#/run/${r.id}`);
    });
  });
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
  const it = run.items.find((i) => i.item_id == c.itemId && (i.kind || 'own') === (c.kind || 'own'));
  if (it && !it.check_id) Object.assign(it, { check_id: 'local', method: c.method, note: c.note, at: c.at, checked_by: state.me?.name, pending: true, located: !!c.loc });
}

route('/run/:id', async (id) => {
  loading();
  await refreshRun(id);
  const timer = setInterval(() => navigator.onLine && !scannerOpen && refreshRun(id, true), 8000);
  kbScanTarget = async (ref) => { if (Geo.wanted() && !Geo.fix()) await Geo.once(3000); return handleScan(ref); };
  cleanup = () => { clearInterval(timer); closeScanner(); kbScanTarget = null; };
});

function drawRun() {
  const run = currentRun; if (!run) return;
  const left = run.items.filter((i) => !i.check_id), loaded = run.items.filter((i) => i.check_id);
  const total = run.items.length, pct = total ? Math.round((loaded.length / total) * 100) : 0;
  const open = run.status === 'open';
  const row = (i) => `<div class="li ${i.check_id ? (i.pending ? 'done pending' : 'done') : ''}" data-item="${i.item_id}" data-kind="${i.kind}">
    <div class="dot"></div>
    <div class="grow"><div class="name">${esc(i.name)}${i.kind === 'borrowed' ? ` <span class="badge borrowed">Borrowed${i.owner_team ? ' · ' + esc(i.owner_team) : ''}</span> ${dueBadge(i.due_at, run.stage === 'Return' && i.check_id)}` : ''}</div>
      <div class="meta">${i.category ? esc(i.category) + ' · ' : ''}<span class="tag">${esc(i.tag_id)}</span>${i.located ? ' · <span title="Location recorded">📍</span>' : ''}
      ${i.check_id ? ` · <span class="badge ${i.method === 'manual' ? 'manual' : ''}">${esc(i.method)}</span> ${esc(i.checked_by || '')} ${fmtTime(i.at)}${i.pending ? ' · <b style="color:var(--yellow)">waiting to sync</b>' : ''}` : ''}
      ${i.method === 'manual' && i.note ? `<div class="meta">“${esc(i.note)}”</div>` : ''}</div></div>
    ${open && !i.check_id ? `<button class="btn sm" data-manual="${i.item_id}" data-k="${i.kind}">Check</button>` : ''}
    ${open && i.check_id && !i.pending && isAdmin() ? `<button class="btn sm ghost" data-undo="${i.item_id}" data-k="${i.kind}">Undo</button>` : ''}
  </div>`;
  app.innerHTML = `
    <div class="row spread no-print"><a href="#/runs" class="muted small" style="text-decoration:none">← Runs</a>
      <div class="row"><button class="btn sm ghost" id="hist">History</button>
      ${isAdmin() ? `${open ? '' : '<button class="btn sm" id="reopen">Reopen</button>'}<button class="btn sm danger" id="del">Delete</button>` : ''}</div></div>
    <div style="margin-top:14px"><span class="badge y">${esc(run.stage)}</span>${run.items.some((i) => i.kind === 'borrowed') ? ` <span class="badge borrowed">${run.items.filter((i) => i.kind === 'borrowed').length} borrowed</span>` : ''}</div>
    <h1 style="margin-top:8px">${esc(run.name)}</h1>
    <div class="progress-wrap"><div class="count">${loaded.length}<span> / ${total}</span></div>
      <div class="bar"><i style="width:${pct}%"></i></div></div>
    ${open ? `
      <button class="btn primary big block" id="scanQR">${icon('qr')} Scan QR</button>
      ${locLine()}
      ${run.stage === 'Return' ? '<p class="small muted">Completing this run hands every borrowed item on it back to its owner, and tells them.</p>' : ''}
    ` : `<div class="banner done">✓ Complete — ${esc(run.completed_by_name || '')} · ${fmtTime(run.completed_at)}</div>`}
    <h2>Still to load (${left.length})</h2>
    <div class="list">${left.map(row).join('') || '<div class="li muted">Everything is accounted for.</div>'}</div>
    <h2>Loaded (${loaded.length})</h2>
    <div class="list">${loaded.map(row).join('') || '<div class="li muted">Nothing scanned yet.</div>'}</div>
    ${open ? `<div style="margin-top:24px">
      <button class="btn primary block big" id="complete" ${left.length ? 'disabled' : ''}>${left.length ? `${left.length} item${left.length > 1 ? 's' : ''} left` : 'Mark run complete'}</button>
      ${left.length ? '<p class="small muted" style="text-align:center">Every item must be scanned or manually checked before this run can be completed.</p>' : ''}</div>` : ''}`;

  $('#scanQR')?.addEventListener('click', () => withLocationAsk(() => openScanner({ onScan: handleScan, count: runCount })));
  $('#locFix')?.addEventListener('click', locHelpModal);
  $('#complete')?.addEventListener('click', completeRun);
  $('#hist')?.addEventListener('click', showHistory);
  $('#reopen')?.addEventListener('click', async () => { await api('POST', `/api/runs/${run.id}/reopen`, {}); refreshRun(run.id); });
  $('#del')?.addEventListener('click', async () => { if (await confirmBox('Delete run?', 'This removes the run and its scan history.', 'Delete')) { await api('DELETE', `/api/runs/${run.id}`); go('#/runs'); } });
  $$('[data-manual]').forEach((b) => b.addEventListener('click', () => manualModal(Number(b.dataset.manual), b.dataset.k)));
  $$('[data-undo]').forEach((b) => b.addEventListener('click', async () => {
    try { await api('DELETE', `/api/runs/${run.id}/checks/${b.dataset.undo}?kind=${b.dataset.k}`); refreshRun(run.id); } catch (e) { toast(e.message, 'error'); }
  }));
}

function manualModal(itemId, kind = 'own') {
  const it = currentRun.items.find((i) => i.item_id === itemId && i.kind === kind);
  modal(`<h3>Check manually</h3><p><b>${esc(it.name)}</b> <span class="tag">${esc(it.tag_id)}</span></p>
    <form id="f"><label class="f"><span>Why wasn't the tag scanned? (required)</span>
      <textarea name="note" required maxlength="300" placeholder="e.g. Tag damaged, item in sealed case, borrowed from venue…"></textarea></label>
      <div class="err"></div>
      <div class="row"><button type="button" class="btn ghost grow" data-close>Cancel</button><button class="btn primary grow" type="submit">Mark loaded</button></div></form>`,
  (m, close) => bindForm($('#f', m), async (d) => {
    if (!d.note.trim()) throw new Error('A note is required for manual checks');
    const loc = Geo.fix() || (Geo.wanted() ? await Geo.once(4000) : null);
    await checkItem(it, 'manual', d.note.trim(), loc); close();
  }));
}

/** Records a check. Works offline: queues the check and updates the screen immediately. Returns 'ok' | 'already' | 'queued'. */
async function checkItem(item, method, note = '', loc = Geo.fix()) {
  const run = currentRun;
  if (item.check_id) return 'already';
  // the location is captured now and travels with the check, even if it sits in the offline queue for hours
  const c = { runId: run.id, itemId: item.item_id, kind: item.kind || 'own', method, note, clientId: uid(), at: new Date().toISOString(), ...(loc ? { loc } : {}) };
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
const runCount = () => (currentRun ? `${currentRun.items.filter((i) => i.check_id).length} / ${currentRun.items.length}` : '');

/** Which run item does a scanned QR refer to? Own tags by ID; borrowed gear by its server + ID. */
function findRunItem(run, ref) {
  const own = run.items.find((i) => i.kind !== 'borrowed' && i.tag_id === ref.tag);
  if (ref.own && own) return own;
  const hosts = ref.host ? [normHost(ref.host)] : [location.host, ...(state.config.ownHosts || [])].map(normHost);
  return run.items.find((i) => i.kind === 'borrowed' && i.tag_id === ref.tag && hosts.includes(normHost(i.source_host))) || null;
}
/** Handles a QR scan inside a run */
async function handleScan(ref, method = 'qr') {
  const run = currentRun; if (!run || run.status !== 'open') return { kind: 'bad', title: 'Run is not open' };
  if (ref.loanToken) { beep('bad'); return { kind: 'bad', title: 'That’s a loan link', sub: 'Add it under Gear → Borrowed' }; }
  const item = findRunItem(run, ref);
  if (!item) { beep('bad'); return { kind: 'bad', title: 'Not on this pack list', sub: ref.own ? `Tag ${ref.tag}` : `Tag ${ref.tag} from ${ref.host}` }; }
  if (item.check_id) { beep('info'); return { kind: '', title: item.name, sub: 'Already loaded' }; }
  try {
    const r = await checkItem(item, method, '', Geo.fix() || await Geo.waitFix());
    beep('ok');
    const verb = run.stage === 'Return' ? 'Handed back' : 'Loaded';
    return { kind: 'ok', title: item.name, sub: (r === 'queued' ? `${verb} · will sync when online` : verb) + (item.kind === 'borrowed' ? ` · ${item.owner_team || 'borrowed'}` : '') };
  } catch (e) { beep('bad'); return { kind: 'bad', title: item.name, sub: e.message }; }
}

async function completeRun() {
  try {
    const r = await api('POST', `/api/runs/${currentRun.id}/complete`, {}); beep('ok');
    toast(r.returned ? `Run complete. ${r.returned} borrowed item${r.returned > 1 ? 's' : ''} handed back.` : 'Run complete. Drive safe.', 'ok'); refreshRun(currentRun.id);
  }
  catch (e) { toast(e.status === 0 ? 'You need to be online to complete a run' : e.message, 'error'); }
}

async function showHistory() {
  const h = await api('GET', `/api/runs/${currentRun.id}/history`);
  modal(`<h3>Scan history</h3><div class="list">${h.map((c) => `<div class="li"><div class="grow">
    <div class="name" style="${c.voided_at ? 'text-decoration:line-through;color:var(--muted)' : ''}">${esc(c.item_name)}</div>
    <div class="meta"><span class="badge ${c.method === 'manual' ? 'manual' : ''}">${esc(c.method)}</span> ${esc(c.user_name || '')} · ${fmtTime(c.at)}${c.lat != null ? ` · <a href="${mapsHref(c.lat, c.lng, c.item_name)}" target="_blank" rel="noopener">📍 map</a>` : ''}
    ${c.voided_at ? ` · undone by ${esc(c.voided_by_name || '')}` : ''}</div>
    ${c.note ? `<div class="meta">“${esc(c.note)}”</div>` : ''}</div></div>`).join('') || '<div class="li muted">No scans yet.</div>'}</div>
    <button class="btn block" style="margin-top:14px" data-close>Close</button>`);
}

// ---------- location prompts used by scanning screens ----------
/** Before the first scan on a phone, ask (from the tap) whether to record locations. Then run fn. */
function withLocationAsk(fn) {
  primeAudio();
  if (!Geo.supported() || !Geo.teamOn() || Geo.pref() !== 'ask' || Geo.perm === 'denied') return fn();
  if (Geo.perm === 'granted') { store.set('rc_geo', 'on'); return fn(); }
  modal(`<h3>Record where scans happen?</h3>
    <p class="muted" style="margin-top:0">Strike can stamp each scan with this phone’s location, so ${esc(state.teamName)} can see where gear was last checked.
    ${Geo.isIOS ? 'iPhone will ask next. Choose <b>Allow While Using App</b> and keep <b>Precise</b> on.' : Geo.isAndroid ? 'Your phone will ask next. Choose <b>While using the app</b> and <b>Precise</b>.' : 'Your browser will ask next.'}</p>
    <p class="small muted">Only used while the scanner is open. You can change this any time under Team → This phone.</p>
    <div class="row" style="margin-top:16px"><button class="btn ghost grow" id="no">Not on this phone</button><button class="btn primary grow" id="yes">Allow location</button></div>`,
  (m, close) => {
    $('#no', m).onclick = () => { Geo.turnOff(); close(); fn(); };
    $('#yes', m).onclick = async () => {
      const req = Geo.request(); // must start inside the tap
      close();
      const r = await req;
      if (!r.ok && r.code === 1) toast('Location blocked. Scans still work, just without a pin.', 'error');
      fn();
    };
  });
}
/** Small status line under the Scan button. */
function locLine() {
  if (!Geo.teamOn() || !Geo.supported()) return '';
  if (Geo.pref() === 'off') return '<p class="small muted loc-line">📍 Location off on this phone. <a href="#/team">Turn on</a></p>';
  if (Geo.perm === 'denied') return '<p class="small loc-line" style="color:var(--yellow)">📍 Location is blocked for Strike. <a href="#" id="locFix">How to fix</a></p>';
  return '';
}
function locHelpModal(e) {
  e?.preventDefault?.();
  modal(`<h3>Turn on location</h3><p class="muted" style="margin-top:0">${Geo.help(Geo.error === 2 ? 2 : 1)}</p>
    <div class="row" style="margin-top:14px"><button class="btn ghost grow" data-close>Close</button><button class="btn primary grow" id="retry">Try again</button></div>`,
  (m, close) => { $('#retry', m).onclick = async () => { const r = await Geo.request(); close(); toast(r.ok ? 'Location on' : 'Still blocked', r.ok ? 'ok' : 'error'); render(); }; });
}

// ---------- QR scanner (camera, flashlight, location) ----------
/*
 * openScanner({ onScan(ref) → {kind,title,sub} | null, count() → string, title, continuous })
 * Flashlight: Chrome on Android supports the "torch" constraint; Safari on iOS 17.4+ too. Some phones under-report it
 * (Samsung, iOS), so the button is shown on any phone and we just try. iOS 18 can report a stale torch setting,
 * so the on/off state is tracked here rather than read back. The choice is remembered per phone.
 */
let scannerOpen = false, scanStream = null, scanRaf = 0, torchOn = false, scanOpts = null;
const isPhone = () => Geo.isIOS || Geo.isAndroid || matchMedia('(pointer: coarse)').matches;
async function getBackCamera(deviceId) {
  return navigator.mediaDevices.getUserMedia({ audio: false, video: deviceId ? { deviceId: { exact: deviceId }, width: { ideal: 1280 } } : { facingMode: { ideal: 'environment' }, width: { ideal: 1280 } } });
}
async function setTorch(on) {
  const track = scanStream?.getVideoTracks()[0]; if (!track) return false;
  try { await track.applyConstraints({ advanced: [{ torch: on }] }); torchOn = on; }
  catch {
    // the default back camera may have no flash (multi-camera Android phones): try the other back cameras
    if (!on) return false;
    const cams = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'videoinput' && d.deviceId !== track.getSettings().deviceId && /back|rear|environment|0, facing back/i.test(d.label));
    for (const cam of cams) {
      let st; try { st = await getBackCamera(cam.deviceId); } catch { continue; }
      const t = st.getVideoTracks()[0];
      if (t.getCapabilities?.().torch === false) { st.getTracks().forEach((x) => x.stop()); continue; }
      try { await t.applyConstraints({ advanced: [{ torch: true }] }); } catch { st.getTracks().forEach((x) => x.stop()); continue; }
      scanStream.getTracks().forEach((x) => x.stop()); scanStream = st; const v = $('#scanner video'); if (v) { v.srcObject = st; v.play().catch(() => {}); }
      store.set('rc_cam', cam.deviceId); torchOn = true; break;
    }
    if (!torchOn) return false;
  }
  $('#torch')?.classList.toggle('on', torchOn);
  $('#torch')?.setAttribute('aria-pressed', String(torchOn));
  return true;
}
async function openScanner(opts = {}) {
  scanOpts = { count: () => '', ...opts };
  primeAudio();
  if (!navigator.mediaDevices?.getUserMedia) return toast(window.isSecureContext ? 'Camera not available in this browser' : 'The camera needs https', 'error');
  const el = document.createElement('div'); el.className = 'scanner'; el.id = 'scanner';
  el.innerHTML = `<video playsinline muted autoplay></video><div class="frame"></div>
    <div class="top"><div class="scan-count" id="scanCount"></div>
      <div class="row" style="gap:8px"><span class="scan-loc hidden" id="scanLoc"></span>
      <button class="btn torch ${isPhone() ? '' : 'hidden'}" id="torch" aria-label="Flashlight" aria-pressed="false">${icon('torch')}</button>
      <button class="btn" id="closeScan">Done</button></div></div>
    <div class="bottom"><div class="scan-result" id="scanResult"><div class="k">${esc(scanOpts.title || 'Ready')}</div><div class="t">Point at a QR tag</div></div></div>`;
  document.body.appendChild(el); scannerOpen = true; updateScannerCount();
  $('#closeScan').onclick = () => { closeScanner(); scanOpts.onClose?.(); };
  // location: start the GPS now so a fix is ready by the first scan
  Geo.use();
  const paintLoc = () => {
    const b = $('#scanLoc'); if (!b) return;
    if (!Geo.wanted()) return b.classList.add('hidden');
    const f = Geo.fix(); b.classList.remove('hidden');
    b.className = `scan-loc ${f ? (Geo.approx(f.acc) ? 'approx' : 'ok') : ''}`;
    b.textContent = f ? `📍 ${Geo.accText(f.acc)}` : '📍 …';
    b.title = f ? (Geo.approx(f.acc) ? 'Approximate location. Turn on Precise Location for better pins.' : 'Location locked') : 'Finding location';
  };
  const unsub = Geo.on(paintLoc); paintLoc(); el._unsub = unsub;
  try {
    const saved = store.get('rc_cam');
    scanStream = await getBackCamera(saved).catch(() => getBackCamera());
  } catch (e) { closeScanner(); return toast(e.name === 'NotAllowedError' ? 'Camera permission denied' : 'Could not open the camera', 'error'); }
  if (!scannerOpen) { scanStream.getTracks().forEach((t) => t.stop()); scanStream = null; return; }
  const video = $('video', el); video.srcObject = scanStream; await video.play().catch(() => {});
  torchOn = false;
  $('#torch').onclick = async () => {
    const want = !torchOn;
    const ok = await setTorch(want);
    if (!ok && want) { toast('This phone’s browser won’t let Strike use the flashlight', 'error'); return; }
    store.set('rc_torch', torchOn);
  };
  if (store.get('rc_torch') && isPhone()) setTimeout(() => setTorch(true), 250); // some phones ignore torch until frames flow
  const canvas = document.createElement('canvas'), ctx = canvas.getContext('2d', { willReadFrequently: true });
  let last = '', lastAt = 0, busy = false;
  const tick = async () => {
    if (!scannerOpen) return;
    if (video.readyState >= 2 && !busy && window.jsQR) {
      const w = 480, h = Math.round((video.videoHeight / video.videoWidth) * w) || 360;
      canvas.width = w; canvas.height = h; ctx.drawImage(video, 0, 0, w, h);
      const code = jsQR(ctx.getImageData(0, 0, w, h).data, w, h, { inversionAttempts: 'dontInvert' });
      if (code?.data) {
        const ref = parseTag(code.data), key = ref ? `${ref.host}/${ref.tag || ref.loanToken}` : code.data, now = Date.now();
        if (key !== last || now - lastAt > 3000) {
          last = key; lastAt = now; busy = true;
          const r = ref ? await scanOpts.onScan(ref) : (beep('bad'), { kind: 'bad', title: 'Not a Strike tag' });
          if (r) showScanResult(r);
          busy = false;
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
function updateScannerCount() { const el = $('#scanCount'); if (el && scanOpts) el.textContent = scanOpts.count() || ''; }
function closeScanner() {
  if (!scannerOpen && !$('#scanner')) return;
  scannerOpen = false; cancelAnimationFrame(scanRaf);
  const track = scanStream?.getVideoTracks()[0];
  if (torchOn && track) track.applyConstraints({ advanced: [{ torch: false }] }).catch(() => {});
  torchOn = false;
  scanStream?.getTracks().forEach((t) => t.stop()); scanStream = null;
  $('#scanner')?._unsub?.(); $('#scanner')?.remove();
  Geo.release();
  if (currentRun && location.hash.startsWith('#/run/')) drawRun();
}

// ---------- hardware scanners (Bluetooth / USB / handheld "keyboard wedge" mode) ----------
// They type the QR contents very fast and press Enter. We pick that up anywhere on a run screen
// that isn't a text field, so a Zebra/Honeywell trigger or a ring scanner works with no setup.
let wedge = { buf: '', t: 0, gaps: [] };
document.addEventListener('keydown', async (e) => {
  if (!kbScanTarget || e.ctrlKey || e.metaKey || e.altKey) return;
  const tag = document.activeElement?.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || $('.modal-bg')) return;
  const now = performance.now();
  if (now - wedge.t > 120) wedge = { buf: '', t: now, gaps: [] };
  if (e.key === 'Enter') {
    const txt = wedge.buf, fast = wedge.gaps.length >= 3 && wedge.gaps.reduce((a, b) => a + b, 0) / wedge.gaps.length < 50;
    wedge = { buf: '', t: 0, gaps: [] };
    if (txt.length < 4 || !fast) return;
    e.preventDefault();
    const ref = parseTag(txt); if (!ref) { beep('bad'); return toast('Scanned something that isn’t a Strike tag', 'error'); }
    const r = await kbScanTarget(ref);
    if (r) toast(`${r.title}${r.sub ? ' — ' + r.sub : ''}`, r.kind === 'ok' ? 'ok' : r.kind === 'bad' ? 'error' : '');
    return;
  }
  if (e.key.length === 1) { wedge.gaps.push(now - wedge.t); wedge.t = now; wedge.buf += e.key; }
});
let kbScanTarget = null;

// ================= TAG LANDING (QR scanned with the phone's own camera app) =================
route('/tag/:tagId', async (tagId) => {
  loading();
  if (!state.me) return publicTagPage(tagId);
  let d;
  try { d = await api('GET', `/api/tags/${tagId}`); }
  catch (e) { if (e.status === 404) return notOursTagPage(tagId); throw e; }
  const unchecked = d.runs.filter((r) => !r.checked);
  let autoMsg = '';
  const loc = async () => Geo.fix() || (Geo.wanted() ? await Geo.once(3000) : null);
  if (unchecked.length === 1 && d.runs.length === 1) {
    try { await api('POST', `/api/runs/${unchecked[0].id}/checks`, { tagId, method: 'qr', clientId: uid(), loc: await loc() }); unchecked[0].checked = 1; autoMsg = `Loaded into “${unchecked[0].name}”`; beep('ok'); }
    catch (e) { autoMsg = e.message; }
  }
  const L = d.loan;
  app.innerHTML = `<a href="#/runs" class="muted small" style="text-decoration:none">← Runs</a>
    <h1 style="margin-top:14px">${esc(d.item.name)}</h1>
    <p class="sub">${d.item.category ? esc(d.item.category) + ' · ' : ''}<span class="tag">${esc(d.item.tag_id)}</span>${d.item.owner ? ' · ' + esc(d.item.owner) : ''}</p>
    ${autoMsg ? `<div class="banner done">✓ ${esc(autoMsg)}</div>` : ''}
    ${L ? `<a class="card lent-card" href="#/loan/${L.id}"><div class="row spread"><b>${L.item_status === 'handed_back' ? 'Handed back by' : 'Lent to'} ${esc(L.borrower || 'another team')}</b>${dueBadge(L.due_at)}</div>
      <div class="small muted">${esc(L.name)}${isAdmin() ? ' · tap to check it back in' : ''}</div></a>` : ''}
    <h2>Open runs with this item</h2>
    <div class="list">${d.runs.map((r) => `<div class="li ${r.checked ? 'done' : ''}"><div class="dot"></div>
      <div class="grow"><div class="name">${esc(r.name)}</div><div class="meta">${esc(r.stage)} · ${r.checked ? 'Loaded' : 'Not loaded yet'}</div></div>
      ${r.checked ? `<a class="btn sm ghost" href="#/run/${r.id}">Open</a>` : `<button class="btn sm primary" data-run="${r.id}">Mark loaded</button>`}</div>`).join('')
      || '<div class="li muted">This item isn\'t on any open run.</div>'}</div>
    <div style="margin-top:20px"><a class="btn block" href="#/gear/${d.item.id}">View gear details</a></div>`;
  $$('[data-run]').forEach((b) => b.addEventListener('click', async () => {
    try { await api('POST', `/api/runs/${b.dataset.run}/checks`, { tagId, method: 'qr', clientId: uid(), loc: await loc() }); beep('ok'); toast('Loaded', 'ok'); go(`#/run/${b.dataset.run}`); }
    catch (e) { toast(e.message, 'error'); }
  }));
}, { public: true, either: true });

/** A tag on this server that isn't your team's: maybe borrowed from another team here, or someone else's gear. */
async function notOursTagPage(tagId) {
  const [borrowed, card] = await Promise.all([api('GET', '/api/borrowed'), api('GET', `/api/public/tags/${tagId}`).catch(() => null)]);
  const mine = borrowed.find((b) => b.status === 'out' && b.tag_id === tagId && isOwnHost(b.source_host));
  if (mine) return go(`#/borrowed/${mine.id}`);
  app.innerHTML = `<a href="#/gear" class="muted small" style="text-decoration:none">← Gear</a>
    <h1 style="margin-top:14px">${card ? esc(card.name) : 'Not your gear'}</h1>
    <p class="sub">${card ? `Belongs to <b style="color:var(--white)">${esc(card.team)}</b>` : `Tag <span class="tag">${esc(tagId)}</span> isn’t on ${esc(state.teamName)}.`}</p>
    ${card?.contact ? `<div class="card small">Owner contact: <b>${esc(card.contact)}</b></div>` : ''}
    ${isAdmin() ? `<div class="row" style="margin-top:16px"><button class="btn primary" id="imp">Add to our borrowed gear</button></div>` : '<p class="muted small">An admin can add it to your borrowed gear.</p>'}`;
  $('#imp')?.addEventListener('click', () => importModal({ host: location.host, tag: tagId, card }));
}

/** What a stranger sees after scanning a label: name card + "I found this" (only when the owner turned name cards on). */
async function publicTagPage(tagId) {
  const card = await api('GET', `/api/public/tags/${tagId}`).catch(() => null);
  const brand = `<div class="brand" style="margin-bottom:22px"><div class="mark">${$('.brand .mark').innerHTML}</div>Strike</div>`;
  if (!card) {
    app.innerHTML = `<div class="auth">${brand}<div class="hero">Gear <em>tag</em></div>
      <p class="sub">This label belongs to a band or crew using Strike. <span class="tag">${esc(tagId)}</span></p>
      <a class="btn primary block big" href="#/login" id="signin">Team member? Sign in</a>
      <p class="small muted" style="margin-top:18px">Borrowing this gear? Scan it from your own team’s Strike app.</p></div>`;
    $('#signin').onclick = () => store.set('rc_after_login', `#/tag/${tagId}`);
    return;
  }
  let loc = null;
  app.innerHTML = `<div class="auth">${brand}
    <p class="small muted" style="margin:0 0 6px;text-transform:uppercase;letter-spacing:.1em;font-weight:800">Belongs to ${esc(card.team)}</p>
    <div class="hero" style="font-size:34px">${esc(card.name)}</div>
    ${card.contact ? `<div class="card" style="margin-top:12px"><div class="small muted">Contact the owner</div><b>${linkify(card.contact)}</b></div>` : ''}
    <h2>Found this?</h2>
    <form id="f" class="card">
      <label class="f"><span>Where is it / message</span><textarea name="message" maxlength="500" placeholder="e.g. Left side-stage at the Ottobar, with the bar manager"></textarea></label>
      <label class="f"><span>How can they reach you? (optional)</span><input type="text" name="contact" maxlength="200" placeholder="Phone or email"></label>
      <button type="button" class="btn block" id="loc">${icon('pin')} Share my location</button>
      <p class="small muted" id="locMsg" style="margin:8px 0 0"></p>
      <div class="err"></div>
      <button class="btn primary block big" type="submit">Let ${esc(card.team)} know</button>
    </form>
    <p class="small muted" style="margin-top:18px">Borrowing this gear? Scan it from your own team’s Strike app. · <a href="#/login" id="signin">Team sign-in</a></p></div>`;
  $('#signin').onclick = () => store.set('rc_after_login', `#/tag/${tagId}`);
  $('#loc').onclick = async () => {
    $('#locMsg').textContent = 'Finding you…';
    loc = await Geo.once(10000, true);
    $('#locMsg').innerHTML = loc ? `📍 Location added (${Geo.accText(loc.acc)})${Geo.approx(loc.acc) ? ' · approximate' : ''}` : `Couldn’t get your location. ${Geo.help(Geo.error === 2 ? 2 : 1)}`;
    $('#loc').classList.toggle('hidden', !!loc);
  };
  bindForm($('#f'), async (d) => {
    await api('POST', `/api/public/tags/${tagId}/found`, { ...d, loc });
    $('#f').outerHTML = `<div class="banner done">Thanks! ${esc(card.team)} has been told.</div>`;
  });
}
const linkify = (c) => (/^[\w.+-]+@[\w-]+\.[\w.]+$/.test(c) ? `<a href="mailto:${esc(c)}">${esc(c)}</a>` : /^[+\d][\d\s().-]{6,}$/.test(c) ? `<a href="tel:${esc(c.replace(/[^\d+]/g, ''))}">${esc(c)}</a>` : esc(c));

// ================= LOAN LINK opened in a browser =================
route('/loanlink/:token', async (token) => {
  const url = `${location.origin}/l/${token}`;
  const brand = `<div class="brand" style="margin-bottom:22px"><div class="mark">${$('.brand .mark').innerHTML}</div>Strike</div>`;
  app.innerHTML = `<div class="auth">${brand}<div class="hero">Loan <em>link</em></div>
    <p class="sub">Someone is lending your team gear through Strike. Accept it in <b style="color:var(--white)">your own team’s</b> Strike: <b style="color:var(--white)">Gear → Borrowed → Add loan link</b>, then paste this link or scan the code below.</p>
    <div class="qr-box">${qrSvg(url)}</div>
    <div class="row" style="margin-top:14px"><button class="btn grow" id="copy">Copy link</button>${navigator.share ? '<button class="btn grow" id="share">Share</button>' : ''}</div>
    ${state.me && isAdmin() ? `<button class="btn primary block big" style="margin-top:14px" id="claim">Accept for ${esc(state.teamName)}</button>` : ''}
    <p class="small muted" style="margin-top:18px">The link works once. Your Strike server then reports scans of this gear back to the owner.</p></div>`;
  $('#copy').onclick = () => copyText(url);
  $('#share')?.addEventListener('click', () => navigator.share({ title: 'Strike loan link', url }).catch(() => {}));
  $('#claim')?.addEventListener('click', () => claimModal(url));
}, { public: true, either: true });

function qrSvg(text) {
  if (!window.qrcode) return `<code>${esc(text)}</code>`;
  const T = text.toUpperCase(), q = qrcode(0, 'M');
  q.addData(T, /^[0-9A-Z $%*+\-./:]+$/.test(T) ? 'Alphanumeric' : 'Byte'); q.make();
  return q.createSvgTag({ cellSize: 6, margin: 4, scalable: true });
}
async function copyText(t) {
  try { await navigator.clipboard.writeText(t); toast('Copied', 'ok'); }
  catch { const i = document.createElement('textarea'); i.value = t; document.body.appendChild(i); i.select(); document.execCommand('copy'); i.remove(); toast('Copied', 'ok'); }
}

// ================= GEAR =================
const gearMeta = (i) => [i.manufacturer, i.model].filter(Boolean).join(' ');
const gearTabs = (on) => `<div class="seg tabs" style="margin:2px 0 16px">${[['gear', 'Ours', '#/gear'], ['borrowed', 'Borrowed', '#/borrowed'], ['loans', 'Lent out', '#/loans']]
  .map(([k, t, h]) => `<a href="${h}" class="${k === on ? 'on' : ''}">${t}</a>`).join('')}</div>`;
const lentBadge = (i) => (i.loan_id ? `<span class="badge lent">${i.loan_item_status === 'handed_back' ? 'Handed back' : i.loan_status === 'pending' ? 'Lending' : 'Lent'}${i.loan_borrower ? ' · ' + esc(i.loan_borrower) : ''}</span> ${i.loan_item_status === 'out' ? dueBadge(i.loan_due) : ''}` : '');
route('/gear', async () => {
  loading();
  const items = await api('GET', '/api/items');
  const draw = (q = '') => {
    const f = items.filter((i) => !q || `${i.name} ${i.category} ${i.owner} ${i.tag_id} ${i.manufacturer} ${i.model} ${i.serial}`.toLowerCase().includes(q.toLowerCase()));
    const groups = {}; f.forEach((i) => (groups[i.category || 'Uncategorized'] ||= []).push(i));
    $('#gearList').innerHTML = Object.entries(groups).map(([cat, list]) => `<h2>${esc(cat)} (${list.length})</h2><div class="list">
      ${list.map((i) => `<a class="li" href="#/gear/${i.id}"><div class="grow"><div class="name">${esc(i.name)} ${lentBadge(i)}${i.found_open ? ' <span class="badge red">Found report</span>' : ''}</div>
      <div class="meta"><span class="tag">${esc(i.tag_id)}</span>${gearMeta(i) ? ' · ' + esc(gearMeta(i)) : ''}${i.serial ? ' · SN ' + esc(i.serial) : ''}${i.owner ? ' · ' + esc(i.owner) : ''}</div></div><span class="muted">›</span></a>`).join('')}</div>`).join('')
      || `<div class="card muted" style="margin-top:16px">No gear yet.${isAdmin() ? ' <a href="#/gear/bulk">Bulk add your whole rig</a> in one go.' : ''}</div>`;
  };
  const lent = items.filter((i) => i.loan_id).length;
  app.innerHTML = `${gearTabs('gear')}<div class="row spread"><div><h1>Gear</h1><p class="sub">${items.length} tagged item${items.length === 1 ? '' : 's'}${lent ? ` · ${lent} lent out` : ''}</p></div>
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
    <label class="row small check-row"><input type="checkbox" name="shareSerial" ${item?.share_serial ? 'checked' : ''}> Show the serial to teams that borrow this <span class="muted">(you can still change it per loan)</span></label>
    <label class="f"><span>Owner</span><input type="text" name="owner" value="${v('owner')}" placeholder="Band, member or rental company"></label>
    <label class="f"><span>Notes</span><textarea name="notes" placeholder="Case number, condition, insurance value…">${v('notes')}</textarea></label>
    <p class="small muted">Only the name is required.</p>
    <div class="err"></div>
    <div class="row"><button type="button" class="btn ghost grow" data-close>Cancel</button><button class="btn primary grow" type="submit">${item ? 'Save' : 'Add + make tag'}</button></div>
  </form>`, (m, close) => bindForm($('#f', m), async (d) => {
    d.shareSerial = !!d.shareSerial;
    const r = item ? await api('PATCH', `/api/items/${item.id}`, d) : await api('POST', '/api/items', d);
    close(); go(`#/gear/${r.id}`);
  }));
}
const CATS_DATALIST = '<datalist id="cats"><option>Backline</option><option>Guitars</option><option>Bass</option><option>Drums</option><option>Keys</option><option>Cables</option><option>Stands</option><option>Merch</option><option>Lighting</option><option>Personal</option></datalist>';

/** Own gear: is it lent out, where was it last scanned (by us or by the team borrowing it), found reports. */
function whereSection(item, w) {
  if (!w) return '';
  const L = w.loan, last = w.lastSeen, pin = w.lastLocated, open = w.found.filter((f) => !f.resolved_at);
  const ev = (e) => `<div class="li"><div class="grow"><div class="name small">${e.source === 'loan' ? esc(e.team_name) : esc(e.user_name || e.team_name)}${e.source === 'loan' ? ' <span class="badge borrowed">borrower</span>' : ''}</div>
    <div class="meta">${esc(fmtTime(e.at))} · ${esc(e.stage || e.method)}${e.run_name ? ' · ' + esc(e.run_name) : ''}${e.lat != null ? ` · <a href="${mapsHref(e.lat, e.lng, item.name)}" target="_blank" rel="noopener">📍 ${Geo.accText(e.acc)}</a>` : ''}</div></div></div>`;
  return `
    ${open.length ? `<h2>Found reports (${open.length})</h2>${open.map((f) => `<div class="card found"><div class="row spread"><b>Someone found this</b><span class="small muted">${esc(fmtTime(f.created_at))}</span></div>
      ${f.message ? `<p style="margin:8px 0">${esc(f.message)}</p>` : ''}${f.contact ? `<p class="small" style="margin:6px 0">Contact: <b>${linkify(f.contact)}</b></p>` : ''}
      ${mapPin(f, 'Where the finder was')}${isAdmin() ? `<button class="btn sm" style="margin-top:10px" data-resolve="${f.id}">Got it back</button>` : ''}</div>`).join('')}` : ''}
    <h2>Where is it</h2>
    ${L ? `<a class="card lent-card" href="#/loan/${L.id}"><div class="row spread"><b>${L.item_status === 'handed_back' ? 'Handed back by' : L.status === 'pending' ? 'Lending to' : 'Lent to'} ${esc(L.borrower_team || L.borrower || 'another team')}</b>${L.item_status === 'out' ? dueBadge(L.due_at) : '<span class="badge y">Check in</span>'}</div>
      <div class="small muted">${esc(L.name)}${L.status === 'pending' ? ' · link not claimed yet' : ''} · serial ${L.share_serial ? 'shared' : 'hidden'}</div></a>` : ''}
    <div class="card">
      ${last ? `<div class="small muted">Last scanned</div><div style="font-weight:800;margin:2px 0 8px">${seenLine(last)}</div>` : '<div class="muted small">Not scanned yet.</div>'}
      ${pin ? mapPin(pin, pin === last ? `Last scan · ${pin.team_name}` : `Last known location · ${fmtTime(pin.at)} · ${pin.team_name}`) : last ? '<div class="small muted">No location recorded for its scans yet.</div>' : ''}
    </div>
    ${w.events.length > 1 ? `<details class="history"><summary class="small muted">Scan history (${w.events.length})</summary><div class="list">${w.events.map(ev).join('')}</div></details>` : ''}`;
}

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
  const [items, where] = await Promise.all([api('GET', '/api/items'), api('GET', `/api/items/${id}/whereabouts`).catch(() => null)]);
  const item = items.find((i) => i.id == id); if (!item) throw new Error('Gear not found');
  const url = `${state.config.baseUrl}/t/${item.tag_id}`;
  const spec = [['Manufacturer', item.manufacturer], ['Model', item.model], ['Serial number', item.serial], ['Category', item.category], ['Owner', item.owner]].filter(([, v]) => v);
  app.innerHTML = `<a href="#/gear" class="muted small" style="text-decoration:none">← Gear</a>
    <h1 style="margin-top:14px">${esc(item.name)}</h1>
    <p class="sub">${gearMeta(item) ? esc(gearMeta(item)) + ' · ' : ''}<span class="tag">${esc(item.tag_id)}</span></p>
    ${spec.length ? `<div class="list">${spec.map(([k, v]) => `<div class="li"><div class="grow muted small" style="text-transform:uppercase;letter-spacing:.08em;font-weight:800">${k}</div>
      <div style="font-weight:700;text-align:right;${k === 'Serial number' ? 'font-family:ui-monospace,Menlo,monospace' : ''}">${esc(v)}</div></div>`).join('')}</div>` : ''}
    ${item.notes ? `<h2>Notes</h2><div class="card" style="white-space:pre-wrap">${esc(item.notes)}</div>` : ''}
    ${whereSection(item, where)}
    <h2>Asset tag</h2>
    ${labelSummary(`#/labels/${item.id}`)}
    <div class="preview-stage">${assetTag(item, bigTagWidth())}</div>
    <p class="small muted" style="word-break:break-all">QR link: <span style="color:var(--white)">${esc(url)}</span></p>
    <div class="row" style="margin-top:18px">
      <a class="btn primary" href="#/labels/${item.id}">Download label</a>
      ${isAdmin() && !item.loan_id ? `<a class="btn" href="#/loans/new?item=${item.id}">Lend</a>` : ''}
      ${isAdmin() ? '<button class="btn" id="edit">Edit</button><button class="btn danger" id="del">Delete</button>' : ''}
    </div>`;
  $('#edit')?.addEventListener('click', () => gearModal(item));
  $$('[data-resolve]').forEach((b) => b.addEventListener('click', async () => { await api('POST', `/api/found/${b.dataset.resolve}/resolve`, {}); render(); }));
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

// ================= BORROWED GEAR (other teams' gear, kept apart from yours) =================
const linkStatus = (k) => (k.status === 'revoked' ? '<span class="badge red">Revoked by owner</span>' : k.status === 'ended' ? '<span class="badge ok">Ended</span>' : '<span class="badge borrowed">Live</span>');
route('/borrowed', async () => {
  loading();
  const [items, links] = await Promise.all([api('GET', '/api/borrowed'), api('GET', '/api/borrow-links')]);
  const out = items.filter((b) => b.status === 'out'), back = items.filter((b) => b.status !== 'out');
  const groups = {}; out.forEach((b) => (groups[b.owner_team || b.source_host] ||= []).push(b));
  const overdue = out.filter((b) => b.due_at && b.due_at < todayStr()).length;
  const row = (b) => `<a class="li" href="#/borrowed/${b.id}"><div class="grow"><div class="name">${esc(b.name)} ${dueBadge(b.due_at, b.status !== 'out')}</div>
    <div class="meta"><span class="tag">${esc(b.tag_id)}</span>${b.category ? ' · ' + esc(b.category) : ''}${b.serial ? ' · SN ' + esc(b.serial) : ''}${b.link_id ? ' · 🔗 ' + esc(b.loan_name || 'loan') : ''}${b.last_scan_at ? ' · scanned ' + esc(fmtTime(b.last_scan_at)) : ''}</div></div><span class="muted">›</span></a>`;
  app.innerHTML = `${gearTabs('borrowed')}
    <div class="row spread"><div><h1>Borrowed</h1><p class="sub">${out.length} item${out.length === 1 ? '' : 's'} from other teams${overdue ? ` · <b style="color:var(--red)">${overdue} overdue</b>` : ''}. Kept separate from your own gear.</p></div></div>
    ${isAdmin() ? `<div class="row" style="margin-bottom:6px"><button class="btn primary" id="scanImp">${icon('qr')} Scan to import</button><button class="btn" id="addLink">Add loan link</button><button class="btn ghost" id="manual">Enter manually</button>
      ${out.length ? '<button class="btn ghost" id="ret">Start a Return run</button>' : ''}</div>` : ''}
    ${links.filter((k) => k.status === 'active' || k.out_count).length ? `<h2>Loans</h2>${links.filter((k) => k.status === 'active' || k.out_count).map((k) => `<a class="card" href="#/borrow/${k.id}">
      <div class="row spread"><div class="card-title">${esc(k.loan_name || 'Loan')}</div><span>${linkStatus(k)} ${dueBadge(k.due_at, !k.out_count)}</span></div>
      <div class="small muted" style="margin-top:4px">From <b style="color:var(--white)">${esc(k.owner_team || k.owner_host)}</b> · ${k.out_count} of ${k.item_count} still with you${k.pending_reports ? ` · ${k.pending_reports} update${k.pending_reports > 1 ? 's' : ''} waiting to send` : ''}</div></a>`).join('')}` : ''}
    ${Object.entries(groups).map(([owner, list]) => `<h2>From ${esc(owner)} (${list.length})</h2><div class="list">${list.map(row).join('')}</div>`).join('')
      || `<div class="card muted" style="margin-top:16px">Nothing borrowed right now.${isAdmin() ? ' Scan another team’s Strike label, or add the loan link they sent you.' : ''}</div>`}
    ${back.length ? `<details class="history"><summary class="small muted">Handed back (${back.length})</summary><div class="list">${back.slice(0, 100).map(row).join('')}</div></details>` : ''}`;
  $('#scanImp')?.addEventListener('click', scanToImport);
  $('#addLink')?.addEventListener('click', () => claimModal());
  $('#manual')?.addEventListener('click', () => importModal({}));
  $('#ret')?.addEventListener('click', async () => newRunModal([], null, links, { borrowedAll: true, source: links.find((k) => k.out_count) ? `link:${links.find((k) => k.out_count).id}` : 'borrowed:all' }));
});

/** Admin: scan another team's label (or a loan link QR) to bring it in. */
function scanToImport() {
  withLocationAsk(() => openScanner({
    title: 'Scan a borrowed tag or loan link',
    onScan: async (ref) => {
      if (ref.loanToken) { beep('ok'); closeScanner(); claimModal(`https://${ref.host}/l/${ref.loanToken}`); return null; }
      if (ref.own && !ref.host) { beep('bad'); return { kind: 'bad', title: 'Scan the QR, not a typed tag', sub: 'Need the server address' }; }
      beep('info'); closeScanner();
      importModal({ url: `https://${ref.host || location.host}/t/${ref.tag}`, autoLookup: true });
      return null;
    },
  }));
}

/** Import one borrowed item. Looks the tag up on the owner's server first (name card) to fill in what it can. */
async function importModal(pre = {}) {
  const lists = await api('GET', '/api/lists').catch(() => []);
  modal(`<h3>Add borrowed gear</h3><form id="f">
    <label class="f"><span>Tag link (scan it or paste it)</span><div class="row" style="flex-wrap:nowrap"><input type="text" name="url" id="url" value="${esc(pre.url || (pre.host ? `https://${pre.host}/t/${pre.tag}` : ''))}" placeholder="https://their-strike.example/t/ABC234" autocapitalize="off" spellcheck="false"><button type="button" class="btn" id="look">Look up</button></div></label>
    <p class="small muted" id="lookMsg" style="margin:-6px 0 12px"></p>
    <label class="f"><span>Item name</span><input type="text" name="name" required maxlength="120"></label>
    <div class="row"><label class="f grow"><span>Owner (band / company)</span><input type="text" name="ownerTeam" maxlength="80"></label>
      <label class="f grow"><span>Due back</span><input type="date" name="dueAt"></label></div>
    <label class="f"><span>Owner contact</span><input type="text" name="ownerContact" maxlength="200" placeholder="Who to call about it"></label>
    <div class="row"><label class="f grow"><span>Category</span><input type="text" name="category" list="cats"></label><label class="f grow"><span>Serial</span><input type="text" name="serial" maxlength="80" autocapitalize="characters"></label></div>
    ${CATS_DATALIST}
    ${lists.length ? `<label class="f"><span>Add to pack list</span><select name="listId"><option value="">Don't add to a list</option>${lists.map((l) => `<option value="${l.id}">${esc(l.name)}</option>`).join('')}</select></label>` : ''}
    <label class="f"><span>Notes</span><textarea name="notes" maxlength="500" placeholder="Condition when you got it, where it lives in the truck…"></textarea></label>
    <div class="err"></div>
    <div class="row"><button type="button" class="btn ghost grow" data-close>Cancel</button><button class="btn primary grow" type="submit">Add borrowed gear</button></div>
  </form>`, (m, close) => {
    const f = $('#f', m); let host = pre.host || '', tag = pre.tag || '';
    const fill = (k, v) => { if (v && !f[k].value) f[k].value = v; };
    if (pre.card) { fill('name', pre.card.name); fill('ownerTeam', pre.card.team); fill('ownerContact', pre.card.contact); fill('category', pre.card.category); }
    const look = async () => {
      const msg = $('#lookMsg', m); msg.textContent = 'Looking it up…';
      try {
        const r = await api('POST', '/api/borrowed/lookup', { url: f.url.value });
        if (r.kind === 'loan') { close(); return claimModal(f.url.value); }
        host = r.host; tag = r.tag;
        if (r.existing) { msg.innerHTML = `Already in your borrowed gear: <a href="#/borrowed/${r.existing.id}">${esc(r.existing.name)}</a>`; return; }
        if (r.card) { fill('name', r.card.name); fill('ownerTeam', r.card.team); fill('ownerContact', r.card.contact); fill('category', r.card.category); msg.innerHTML = `✓ Name card from <b>${esc(r.card.team)}</b> (${esc(r.host)})`; }
        else msg.textContent = `${r.cardError || 'No name card.'} Tag ${r.tag} on ${r.host}.`;
        f.name.focus();
      } catch (e) { msg.innerHTML = `<span style="color:var(--red)">${esc(e.message)}</span>`; }
    };
    $('#look', m).onclick = look;
    if (pre.autoLookup || (f.url.value && !pre.card)) look();
    bindForm(f, async (d) => {
      if (!host || !tag) { const r = await api('POST', '/api/borrowed/lookup', { url: d.url }); host = r.host; tag = r.tag; if (r.kind === 'loan') throw new Error('That’s a loan link. Use “Add loan link”.'); }
      const b = await api('POST', '/api/borrowed', { ...d, host, tag });
      close(); toast('Added to borrowed gear', 'ok'); go(`#/borrowed/${b.id}`);
    });
  });
}

/** Accept a loan link: our server claims it once on the owner's server and imports everything on the loan. */
async function claimModal(url = '') {
  const lists = await api('GET', '/api/lists').catch(() => []);
  modal(`<h3>Add loan link</h3><form id="f">
    <p class="muted" style="margin-top:0">Paste the loan link the owner sent you, or scan its QR. Everything on the loan is added to your borrowed gear, with due dates kept in sync.</p>
    <label class="f"><span>Loan link</span><input type="text" name="url" required value="${esc(url)}" placeholder="https://their-strike.example/l/…" autocapitalize="off" spellcheck="false"></label>
    ${lists.length ? `<label class="f"><span>Also add to pack list</span><select name="listId"><option value="">Don't add to a list</option>${lists.map((l) => `<option value="${l.id}">${esc(l.name)}</option>`).join('')}</select></label>` : ''}
    <div class="card small muted">Scans of this gear are shared with the owner: the time, <b style="color:var(--white)">${esc(state.teamName)}</b> as the team, the stage${state.team.recordLocations !== false ? ', and the location (you can switch location sharing off per loan)' : ''}.</div>
    <div class="err" style="margin-top:10px"></div>
    <div class="row"><button type="button" class="btn ghost grow" data-close>Cancel</button><button class="btn primary grow" type="submit">Accept loan</button></div>
  </form>`, (m, close) => bindForm($('#f', m), async (d) => {
    const k = await api('POST', '/api/borrow-links', d);
    close(); toast(`Loan from ${k.owner_team} added`, 'ok'); go(`#/borrow/${k.id}`);
  }));
}

route('/borrowed/:id', async (id) => {
  loading();
  const b = await api('GET', `/api/borrowed/${id}`);
  const live = b.link_id && b.link_status === 'active';
  const lastPin = b.scans.find((x) => x.lat != null);
  const spec = [['Owner', b.owner_team], ['Owner contact', b.owner_contact], ['Manufacturer', b.manufacturer], ['Model', b.model],
    ['Serial number', b.serial || (b.link_id ? '<span class="muted">Not shared by the owner</span>' : '')], ['Category', b.category], ['Their server', b.source_host]].filter(([, v]) => v);
  app.innerHTML = `<a href="#/borrowed" class="muted small" style="text-decoration:none">← Borrowed</a>
    <div style="margin-top:14px"><span class="badge borrowed">Borrowed</span> ${b.status === 'out' ? dueBadge(b.due_at) : '<span class="badge ok">Handed back</span>'}</div>
    <h1 style="margin-top:8px">${esc(b.name)}</h1>
    <p class="sub"><span class="tag">${esc(b.tag_id)}</span>${b.link_id ? ` · on loan <a href="#/borrow/${b.link_id}">${esc(b.loan_name || 'details')}</a>` : ''}</p>
    ${b.status !== 'out' ? `<div class="card small muted">Handed back ${esc(fmtTime(b.returned_at))}${b.return_note ? ` — ${esc(b.return_note)}` : ''}</div>` : ''}
    <div class="list">${spec.map(([k, v]) => `<div class="li"><div class="grow muted small" style="text-transform:uppercase;letter-spacing:.08em;font-weight:800">${k}</div>
      <div style="font-weight:700;text-align:right;${k === 'Serial number' ? 'font-family:ui-monospace,Menlo,monospace' : ''}">${k === 'Serial number' ? v : k === 'Owner contact' ? linkify(v) : esc(v)}</div></div>`).join('')}</div>
    ${b.notes ? `<h2>Your notes</h2><div class="card" style="white-space:pre-wrap">${esc(b.notes)}</div>` : ''}
    ${b.runs.length ? `<h2>On open runs</h2><div class="list">${b.runs.map((r) => `<a class="li" href="#/run/${r.id}"><div class="grow"><div class="name">${esc(r.name)}</div><div class="meta">${esc(r.stage)}</div></div><span class="muted">›</span></a>`).join('')}</div>` : ''}
    <h2>Your scans</h2>
    <div class="card">${b.scans.length ? `<div class="small muted">Last scanned</div><div style="font-weight:800;margin:2px 0 8px">${esc(fmtTime(b.scans[0].at))} · ${esc(b.scans[0].stage)} · ${esc(b.scans[0].user_name || '')}</div>${lastPin ? mapPin(lastPin, 'Last scan') : ''}` : '<span class="muted small">Not scanned yet.</span>'}
      ${live ? `<p class="small muted" style="margin:10px 0 0">${esc(b.owner_team || 'The owner')} sees these scans.</p>` : ''}</div>
    ${isAdmin() ? `<div class="row" style="margin-top:18px">
      ${b.status === 'out' ? '<button class="btn primary" id="ret">Hand back to owner</button>' : ''}
      <button class="btn" id="edit">${live ? 'Edit notes' : 'Edit'}</button>
      ${!(live && b.status === 'out') ? '<button class="btn danger" id="del">Delete</button>' : ''}</div>` : ''}`;
  $('#ret')?.addEventListener('click', () => modal(`<h3>Hand back ${esc(b.name)}?</h3>
    <form id="f"><label class="f"><span>Note (optional)</span><input type="text" name="note" placeholder="e.g. Back to Sam at the Ottobar"></label>
    <p class="small muted">${live ? `${esc(b.owner_team)} is told it’s on its way back, and confirms when they have it.` : 'It moves to “Handed back” and comes off your pack lists.'}</p><div class="err"></div>
    <div class="row"><button type="button" class="btn ghost grow" data-close>Cancel</button><button class="btn primary grow" type="submit">Hand back</button></div></form>`,
  (m, close) => bindForm($('#f', m), async (d) => { await api('POST', `/api/borrowed/${b.id}/return`, d); close(); toast('Handed back', 'ok'); render(); })));
  $('#edit')?.addEventListener('click', () => modal(`<h3>${live ? 'Your notes' : 'Edit borrowed gear'}</h3><form id="f">
    ${live ? '' : `<label class="f"><span>Name</span><input type="text" name="name" required value="${esc(b.name)}"></label>
    <div class="row"><label class="f grow"><span>Owner</span><input type="text" name="ownerTeam" value="${esc(b.owner_team)}"></label><label class="f grow"><span>Due back</span><input type="date" name="dueAt" value="${esc(b.due_at || '')}"></label></div>
    <label class="f"><span>Owner contact</span><input type="text" name="ownerContact" value="${esc(b.owner_contact)}"></label>
    <div class="row"><label class="f grow"><span>Category</span><input type="text" name="category" value="${esc(b.category)}"></label><label class="f grow"><span>Serial</span><input type="text" name="serial" value="${esc(b.serial)}"></label></div>`}
    <label class="f"><span>Notes</span><textarea name="notes">${esc(b.notes)}</textarea></label>
    ${live ? '<p class="small muted">Name, serial and due date come from the owner and update automatically.</p>' : ''}<div class="err"></div>
    <div class="row"><button type="button" class="btn ghost grow" data-close>Cancel</button><button class="btn primary grow" type="submit">Save</button></div></form>`,
  (m, close) => bindForm($('#f', m), async (d) => { await api('PATCH', `/api/borrowed/${b.id}`, d); close(); render(); })));
  $('#del')?.addEventListener('click', async () => { if (await confirmBox('Delete borrowed item?', 'Removes it and its history from your team. The owner’s records are not touched.', 'Delete')) { await api('DELETE', `/api/borrowed/${b.id}`); go('#/borrowed'); } });
});

route('/borrow/:id', async (id) => {
  loading();
  const k = await api('GET', `/api/borrow-links/${id}`);
  const out = k.items.filter((b) => b.status === 'out');
  const draw = (k) => {
    app.innerHTML = `<a href="#/borrowed" class="muted small" style="text-decoration:none">← Borrowed</a>
      <div style="margin-top:14px">${linkStatus(k)} ${dueBadge(k.due_at, !out.length)} ${k.loan_type ? `<span class="badge">${esc(LOAN_TYPES[k.loan_type] || k.loan_type)}</span>` : ''}</div>
      <h1 style="margin-top:8px">${esc(k.loan_name || 'Loan')}</h1>
      <p class="sub">From <b style="color:var(--white)">${esc(k.owner_team)}</b> · ${esc(k.owner_host)}${k.starts_at ? ` · ${esc(fmtDate(k.starts_at))}` : ''}${k.due_at ? ` → ${esc(fmtDate(k.due_at))}` : ''}</p>
      ${k.notes ? `<div class="card" style="white-space:pre-wrap">${esc(k.notes)}</div>` : ''}
      <div class="card small" style="margin-top:10px">
        <div class="row spread"><span>${k.status === 'active' ? `Sharing scans with ${esc(k.owner_team)}` : k.status === 'revoked' ? 'The owner revoked this loan. Nothing is shared any more.' : 'Loan ended.'}</span>
          <button class="btn sm" id="sync">Sync now</button></div>
        <div class="muted" style="margin-top:6px">${k.last_sync_at ? `Last synced ${esc(fmtTime(k.last_sync_at))}` : 'Not synced yet'}${k.pending_reports ? ` · <b style="color:var(--yellow)">${k.pending_reports} update${k.pending_reports > 1 ? 's' : ''} waiting to send</b> (retrying automatically)` : ''}</div>
        ${k.last_error ? `<div style="color:var(--red);margin-top:6px">${esc(k.last_error)}</div>` : ''}
        ${isAdmin() && k.status === 'active' ? `<label class="row check-row" style="margin-top:10px"><input type="checkbox" id="shareLoc" ${k.share_location ? 'checked' : ''}> Share scan locations with the owner</label>` : ''}
      </div>
      <h2>Gear (${out.length} with you)</h2>
      <div class="list">${k.items.map((b) => `<a class="li ${b.status !== 'out' ? 'done' : ''}" href="#/borrowed/${b.id}"><div class="grow"><div class="name">${esc(b.name)} ${b.status !== 'out' ? '<span class="badge ok">Back</span>' : ''}</div>
        <div class="meta"><span class="tag">${esc(b.tag_id)}</span>${b.serial ? ' · SN ' + esc(b.serial) : ' · serial hidden'}${b.last_scan_at ? ' · scanned ' + esc(fmtTime(b.last_scan_at)) : ''}</div></div><span class="muted">›</span></a>`).join('')}</div>
      ${isAdmin() ? `<div class="row" style="margin-top:18px">${out.length ? '<button class="btn primary" id="retRun">Start a Return run</button><button class="btn" id="retAll">Hand all back now</button>' : ''}
        ${k.status !== 'active' || !out.length ? '<button class="btn danger" id="del">Remove loan</button>' : ''}</div>` : ''}`;
    $('#sync').onclick = async () => { $('#sync').disabled = true; try { const r = await api('POST', `/api/borrow-links/${k.id}/sync`, {}); toast(r.last_error ? r.last_error : 'Synced', r.last_error ? 'error' : 'ok'); render(); } catch (e) { toast(e.message, 'error'); $('#sync').disabled = false; } };
    $('#shareLoc')?.addEventListener('change', async (e) => { await api('PATCH', `/api/borrow-links/${k.id}`, { shareLocation: e.target.checked }); toast(e.target.checked ? 'Locations shared with owner' : 'Locations no longer shared', 'ok'); });
    $('#retRun')?.addEventListener('click', () => newRunModal([], null, [k], { source: `link:${k.id}` }));
    $('#retAll')?.addEventListener('click', async () => { if (await confirmBox('Hand everything back?', `Marks all ${out.length} items as handed back and tells ${k.owner_team}. A Return run is better if you want to scan each one.`, 'Hand back', false)) { await api('POST', `/api/borrow-links/${k.id}/return`, {}); render(); } });
    $('#del')?.addEventListener('click', async () => { if (await confirmBox('Remove this loan?', 'The borrowed items stay in your history.', 'Remove')) { await api('DELETE', `/api/borrow-links/${k.id}`); go('#/borrowed'); } });
  };
  draw(k);
});

// ================= LOANS (your gear lent to other teams) =================
const LOAN_TYPES = { show: 'Single show', short: 'Short run', long: 'Long run', rental: 'Rental' };
const loanStatus = (l) => l.link_expired ? '<span class="badge red">Link expired</span>' : l.status === 'pending' ? '<span class="badge">Waiting for them</span>'
  : l.status === 'active' ? '<span class="badge lent">Out</span>' : l.status === 'ended' ? '<span class="badge ok">Back</span>' : '<span class="badge red">Revoked</span>';
route('/loans', async () => {
  loading();
  const loans = await api('GET', '/api/loans');
  const openL = loans.filter((l) => ['pending', 'active'].includes(l.status)), closed = loans.filter((l) => !['pending', 'active'].includes(l.status));
  const card = (l) => `<a class="card" href="#/loan/${l.id}"><div class="row spread"><div class="card-title">${esc(l.name)}</div><span>${loanStatus(l)} ${dueBadge(l.due_at, !['pending', 'active'].includes(l.status))}</span></div>
    <div class="small muted" style="margin-top:4px">${esc(l.borrower_team || l.borrower || 'Not claimed yet')} · ${l.item_count} item${l.item_count === 1 ? '' : 's'} · ${esc(LOAN_TYPES[l.loan_type] || '')}
    ${l.handed_back_count ? ` · <b style="color:var(--yellow)">${l.handed_back_count} handed back, check in</b>` : ''}${l.last_scan_at ? ` · last scan ${esc(fmtTime(l.last_scan_at))}` : ''}</div></a>`;
  app.innerHTML = `${gearTabs('loans')}
    <div class="row spread"><div><h1>Lent out</h1><p class="sub">Gear you’ve lent or rented to other teams, and where it was last scanned.</p></div>
    ${isAdmin() ? '<a class="btn primary" href="#/loans/new">+ Lend gear</a>' : ''}</div>
    ${openL.map(card).join('') || '<div class="card muted">Nothing lent out.</div>'}
    ${closed.length ? `<h2>Past loans</h2>${closed.slice(0, 30).map(card).join('')}` : ''}`;
});

route('/loans/new', async () => {
  if (!isAdmin()) throw new Error('Only admins can lend gear');
  loading();
  const items = await api('GET', '/api/items');
  const pre = new Set((state.query.get('item') || '').split(',').filter(Boolean).map(Number));
  const share = new Map(items.map((i) => [i.id, !!i.share_serial]));
  const sel = new Set([...pre].filter((id) => items.some((i) => i.id === id && !i.loan_id)));
  app.innerHTML = `<a href="#/loans" class="muted small" style="text-decoration:none">← Lent out</a>
    <h1 style="margin-top:14px">Lend gear</h1>
    <p class="sub">You’ll get a one-time link to send the other team. Their Strike reports every scan back to you.</p>
    <form id="f">
      <label class="f"><span>Loan name</span><input type="text" name="name" required maxlength="120" placeholder="e.g. Backline for Dec 18, Brooklyn"></label>
      <div class="row"><label class="f grow"><span>Lending to</span><input type="text" name="borrower" maxlength="120" placeholder="Band or company"></label>
        <label class="f grow"><span>Type</span><select name="type">${Object.entries(LOAN_TYPES).map(([k, v]) => `<option value="${k}">${v}</option>`).join('')}</select></label></div>
      <div class="row"><label class="f grow"><span>Starts</span><input type="date" name="startsAt" value="${todayStr()}"></label><label class="f grow"><span>Due back</span><input type="date" name="dueAt"></label></div>
      <label class="f"><span>Notes for them</span><textarea name="notes" maxlength="500" placeholder="Pickup / return details, condition, power needs…"></textarea></label>
      <h2 style="margin-top:12px">Gear <span id="cnt" style="color:var(--yellow)">${sel.size}</span></h2>
      <input type="search" id="q" placeholder="Filter gear">
      <div id="picker"></div>
      <div class="err" id="err"></div>
      <div style="position:sticky;bottom:calc(76px + var(--safe-b));margin-top:20px"><button class="btn primary block big" type="submit">Create loan link</button></div>
    </form>`;
  const draw = (q = '') => {
    const f = items.filter((i) => !q || `${i.name} ${i.category} ${i.tag_id} ${i.serial}`.toLowerCase().includes(q.toLowerCase()));
    const groups = {}; f.forEach((i) => (groups[i.category || 'Uncategorized'] ||= []).push(i));
    $('#picker').innerHTML = Object.entries(groups).map(([cat, l]) => `<h2>${esc(cat)}</h2><div class="list">${l.map((i) => `
      <div class="li ${i.loan_id ? 'disabled' : ''}"><input type="checkbox" data-id="${i.id}" ${sel.has(i.id) ? 'checked' : ''} ${i.loan_id ? 'disabled' : ''} aria-label="Lend ${esc(i.name)}">
        <div class="grow"><div class="name">${esc(i.name)} ${lentBadge(i)}</div><div class="meta"><span class="tag">${esc(i.tag_id)}</span>${i.serial ? ' · SN ' + esc(i.serial) : ''}</div></div>
        ${i.serial && !i.loan_id ? `<label class="mini-toggle" title="Show the serial to the borrowing team"><input type="checkbox" data-share="${i.id}" ${share.get(i.id) ? 'checked' : ''}> Share serial</label>` : ''}</div>`).join('')}</div>`).join('')
      || '<div class="card muted">No gear yet.</div>';
    $$('#picker [data-id]').forEach((c) => c.addEventListener('change', () => { c.checked ? sel.add(+c.dataset.id) : sel.delete(+c.dataset.id); $('#cnt').textContent = sel.size; }));
    $$('#picker [data-share]').forEach((c) => c.addEventListener('change', () => share.set(+c.dataset.share, c.checked)));
  };
  draw(); $('#q').addEventListener('input', (e) => draw(e.target.value));
  bindForm($('#f'), async (d) => {
    if (!sel.size) throw new Error('Pick at least one item to lend');
    const r = await api('POST', '/api/loans', { ...d, items: [...sel].map((id) => ({ id, shareSerial: share.get(id) })) });
    go(`#/loan/${r.id}`); setTimeout(() => shareLinkModal(r), 150);
  });
});

function shareLinkModal(r) {
  modal(`<h3>Send this to the other team</h3>
    <p class="muted" style="margin-top:0">They open it in <b style="color:var(--white)">their</b> Strike (Gear → Borrowed → Add loan link) or scan the code. It works once and expires in ${r.expiresDays} days.</p>
    <div class="qr-box">${qrSvg(r.shareUrl)}</div>
    <p class="small" style="word-break:break-all;margin:10px 0"><code>${esc(r.shareUrl)}</code></p>
    <p class="small muted">This is the only time the link is shown. Lost it? Make a new one from the loan page.</p>
    <div class="row"><button class="btn grow" id="copy">Copy link</button>${navigator.share ? '<button class="btn grow" id="share">Share…</button>' : ''}<button class="btn primary grow" data-close>Done</button></div>`,
  (m) => {
    $('#copy', m).onclick = () => copyText(r.shareUrl);
    $('#share', m)?.addEventListener('click', () => navigator.share({ title: 'Strike loan', text: `Gear loan from ${state.teamName}. Open in your Strike: Gear → Borrowed → Add loan link.`, url: r.shareUrl }).catch(() => {}));
  });
}

route('/loan/:id', async (id) => {
  loading();
  const l = await api('GET', `/api/loans/${id}`);
  const isOpen = ['pending', 'active'].includes(l.status);
  const pending = l.items.filter((i) => i.status !== 'returned');
  const located = l.items.map((i) => i.lastLocated).filter(Boolean).sort((a, b) => (a.at < b.at ? 1 : -1));
  const itemRow = (i) => `<div class="li ${i.status === 'returned' ? 'done' : ''}">
    ${isAdmin() && isOpen && i.status !== 'returned' ? `<input type="checkbox" data-ci="${i.item_id}" ${i.status === 'handed_back' ? 'checked' : ''} aria-label="Check in ${esc(i.name)}">` : '<div class="dot"></div>'}
    <div class="grow"><div class="name"><a href="#/gear/${i.item_id}" style="color:inherit;text-decoration:none">${esc(i.name)}</a>
      ${i.status === 'handed_back' ? '<span class="badge y">Handed back</span>' : i.status === 'returned' ? '<span class="badge ok">Back</span>' : ''}</div>
      <div class="meta"><span class="tag">${esc(i.tag_id)}</span>${i.serial ? ` · SN ${esc(i.serial)}` : ''}${i.last ? ` · ${seenLine(i.last)}` : ' · not scanned yet'}
        ${i.lastLocated ? ` · <a href="#" data-map="${i.item_id}">📍 map</a>` : ''}</div>
      <div class="map-slot" id="map-${i.item_id}"></div></div>
    ${isAdmin() && isOpen && i.serial ? `<label class="mini-toggle"><input type="checkbox" data-share="${i.item_id}" ${i.share_serial ? 'checked' : ''}> Serial</label>` : ''}</div>`;
  app.innerHTML = `<a href="#/loans" class="muted small" style="text-decoration:none">← Lent out</a>
    <div style="margin-top:14px">${loanStatus(l)} ${dueBadge(l.due_at, !isOpen)} <span class="badge">${esc(LOAN_TYPES[l.loan_type] || l.loan_type)}</span></div>
    <h1 style="margin-top:8px">${esc(l.name)}</h1>
    <p class="sub">${l.borrower_team ? `Claimed by <b style="color:var(--white)">${esc(l.borrower_team)}</b>${l.borrower_host ? ` (${esc(l.borrower_host)})` : ''} · ${esc(fmtTime(l.claimed_at))}` : `For ${esc(l.borrower || 'another team')} · link not claimed yet`}
      ${l.starts_at || l.due_at ? `<br>${esc(fmtDate(l.starts_at) || '')}${l.due_at ? ` → due ${esc(fmtDate(l.due_at))}` : ''}` : ''}</p>
    ${l.status === 'pending' ? `<div class="card"><b>${l.link_expired ? 'The link expired before anyone used it.' : 'Waiting for the other team to accept the link.'}</b>
      <p class="small muted" style="margin:6px 0 10px">For safety the link isn’t stored. If it got lost, make a new one (the old one stops working).</p>
      ${isAdmin() ? '<button class="btn" id="relink">Make a new link</button>' : ''}</div>` : ''}
    ${located.length ? `<h2>Last known location</h2><div class="card">${mapPin(located[0], `${located[0].team_name} · ${fmtTime(located[0].at)}`)}</div>` : l.status === 'active' ? '<div class="card small muted" style="margin-top:10px">No scan locations reported yet. You’ll see a map pin once they scan with location on.</div>' : ''}
    ${l.notes ? `<h2>Notes</h2><div class="card" style="white-space:pre-wrap">${esc(l.notes)}</div>` : ''}
    <h2>Gear (${pending.length} out of ${l.items.length})</h2>
    <div class="list">${l.items.map(itemRow).join('')}</div>
    ${isAdmin() && isOpen && pending.length ? `<div class="row" style="margin-top:12px"><button class="btn primary" id="checkin">Check in selected</button><button class="btn" id="end">Everything’s back</button><button class="btn ghost" id="add">Add gear</button></div>` : ''}
    ${l.events.length ? `<h2>Activity</h2><div class="list">${l.events.slice(0, 50).map((e) => `<div class="li"><div class="grow"><div class="name small">${esc(e.item_name || '')} · ${esc({ scan: 'Scanned', returned: 'Handed back', received: 'Received' }[e.type] || e.type)}</div>
      <div class="meta">${seenLine(e)}${e.lat != null ? ` · <a href="${mapsHref(e.lat, e.lng, e.item_name)}" target="_blank" rel="noopener">📍 ${Geo.accText(e.acc)}</a>` : ''}</div></div></div>`).join('')}</div>` : ''}
    ${isAdmin() ? `<div class="row" style="margin-top:22px">${isOpen ? '<button class="btn" id="edit">Edit / extend</button><button class="btn danger" id="revoke">Revoke</button>' : '<button class="btn danger" id="del">Delete</button>'}</div>` : ''}`;
  $$('[data-map]').forEach((a) => a.addEventListener('click', (e) => {
    e.preventDefault(); const it = l.items.find((x) => x.item_id == a.dataset.map), slot = $(`#map-${it.item_id}`);
    slot.innerHTML = slot.innerHTML ? '' : mapPin(it.lastLocated, `${it.lastLocated.team_name} · ${fmtTime(it.lastLocated.at)}`);
  }));
  $$('[data-share]').forEach((c) => c.addEventListener('change', async () => {
    try { await api('PATCH', `/api/loans/${l.id}`, { items: [{ id: +c.dataset.share, shareSerial: c.checked }] }); toast(c.checked ? 'Serial shared' : 'Serial hidden', 'ok'); } catch (e) { toast(e.message, 'error'); c.checked = !c.checked; }
  }));
  $('#relink')?.addEventListener('click', async () => { const r = await api('POST', `/api/loans/${l.id}/link`, {}); shareLinkModal(r); });
  $('#checkin')?.addEventListener('click', async () => {
    const ids = $$('[data-ci]').filter((c) => c.checked).map((c) => +c.dataset.ci);
    if (!ids.length) return toast('Tick the items that are back');
    const r = await api('POST', `/api/loans/${l.id}/checkin`, { itemIds: ids }); toast(r.ended ? 'All back. Loan closed.' : `${ids.length} checked in`, 'ok'); render();
  });
  $('#end')?.addEventListener('click', async () => { if (await confirmBox('Everything’s back?', 'Checks in every item and closes the loan.', 'Close loan', false)) { await api('POST', `/api/loans/${l.id}/end`, {}); render(); } });
  $('#revoke')?.addEventListener('click', async () => { if (await confirmBox('Revoke this loan?', 'Their Strike stops getting updates and you stop getting scans. Use this if the link went to the wrong team.', 'Revoke')) { await api('POST', `/api/loans/${l.id}/revoke`, {}); render(); } });
  $('#del')?.addEventListener('click', async () => { if (await confirmBox('Delete loan?', 'Removes the loan and its scan history.', 'Delete')) { await api('DELETE', `/api/loans/${l.id}`); go('#/loans'); } });
  $('#add')?.addEventListener('click', async () => {
    const all = (await api('GET', '/api/items')).filter((i) => !i.loan_id);
    modal(`<h3>Add gear to this loan</h3><div class="list" style="max-height:50vh;overflow:auto">${all.map((i) => `<label class="li"><input type="checkbox" value="${i.id}"><div class="grow"><div class="name">${esc(i.name)}</div><div class="meta"><span class="tag">${esc(i.tag_id)}</span></div></div></label>`).join('') || '<div class="li muted">Everything else is already lent out.</div>'}</div>
      <div class="row" style="margin-top:14px"><button class="btn ghost grow" data-close>Cancel</button><button class="btn primary grow" id="ok">Add</button></div>`,
    (m, close) => { $('#ok', m).onclick = async () => { const ids = $$('input:checked', m).map((c) => ({ id: +c.value })); if (ids.length) await api('PATCH', `/api/loans/${l.id}`, { addItems: ids }); close(); render(); }; });
  });
  $('#edit')?.addEventListener('click', () => modal(`<h3>Edit loan</h3><form id="f">
    <label class="f"><span>Name</span><input type="text" name="name" value="${esc(l.name)}" required></label>
    <div class="row"><label class="f grow"><span>Lending to</span><input type="text" name="borrower" value="${esc(l.borrower)}"></label>
      <label class="f grow"><span>Type</span><select name="type">${Object.entries(LOAN_TYPES).map(([k, v]) => `<option value="${k}" ${k === l.loan_type ? 'selected' : ''}>${v}</option>`).join('')}</select></label></div>
    <div class="row"><label class="f grow"><span>Starts</span><input type="date" name="startsAt" value="${esc(l.starts_at || '')}"></label><label class="f grow"><span>Due back</span><input type="date" name="dueAt" value="${esc(l.due_at || '')}"></label></div>
    <label class="f"><span>Notes for them</span><textarea name="notes">${esc(l.notes)}</textarea></label>
    <p class="small muted">Changes reach their Strike on its next sync (within about 10 minutes).</p><div class="err"></div>
    <div class="row"><button type="button" class="btn ghost grow" data-close>Cancel</button><button class="btn primary grow" type="submit">Save</button></div></form>`,
  (m, close) => bindForm($('#f', m), async (d) => { await api('PATCH', `/api/loans/${l.id}`, d); close(); render(); })));
});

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
  const [list, items, borrowedAll] = await Promise.all([api('GET', `/api/lists/${id}`), api('GET', '/api/items'), api('GET', '/api/borrowed')]);
  const selected = new Set(list.items.map((i) => i.id));
  const borrowed = borrowedAll.filter((b) => b.status === 'out');
  const selB = new Set(list.borrowed.map((b) => b.id));
  const count = () => selected.size + selB.size;
  if (!isAdmin()) {
    app.innerHTML = `<a href="#/lists" class="muted small" style="text-decoration:none">← Lists</a><h1 style="margin-top:14px">${esc(list.name)}</h1>
      <p class="sub">${list.items.length + list.borrowed.length} items</p><div class="list">${list.items.map((i) => `<div class="li"><div class="grow"><div class="name">${esc(i.name)}</div>
      <div class="meta">${esc(i.category)} · <span class="tag">${esc(i.tag_id)}</span></div></div></div>`).join('')}
      ${list.borrowed.map((b) => `<div class="li"><div class="grow"><div class="name">${esc(b.name)} <span class="badge borrowed">Borrowed · ${esc(b.owner_team || b.source_host)}</span></div>
      <div class="meta"><span class="tag">${esc(b.tag_id)}</span></div></div></div>`).join('')}${list.items.length + list.borrowed.length ? '' : '<div class="li muted">Empty.</div>'}</div>`;
    return;
  }
  const draw = (q = '') => {
    const f = items.filter((i) => !q || `${i.name} ${i.category} ${i.tag_id}`.toLowerCase().includes(q.toLowerCase()));
    const groups = {}; f.forEach((i) => (groups[i.category || 'Uncategorized'] ||= []).push(i));
    $('#picker').innerHTML = Object.entries(groups).map(([cat, l]) => `<h2>${esc(cat)}</h2><div class="list">${l.map((i) => `
      <label class="li" style="cursor:pointer"><input type="checkbox" data-id="${i.id}" ${selected.has(i.id) ? 'checked' : ''}>
      <div class="grow"><div class="name">${esc(i.name)}</div><div class="meta"><span class="tag">${esc(i.tag_id)}</span>${i.owner ? ' · ' + esc(i.owner) : ''}</div></div></label>`).join('')}</div>`).join('')
      || `<div class="card muted">No gear yet. <a href="#/gear">Add gear</a> first.</div>`;
    const fb = borrowed.filter((b) => !q || `${b.name} ${b.owner_team} ${b.tag_id}`.toLowerCase().includes(q.toLowerCase()));
    if (fb.length) $('#picker').insertAdjacentHTML('beforeend', `<h2>Borrowed from other teams</h2><div class="list">${fb.map((b) => `
      <label class="li" style="cursor:pointer"><input type="checkbox" data-bid="${b.id}" ${selB.has(b.id) ? 'checked' : ''}>
      <div class="grow"><div class="name">${esc(b.name)} <span class="badge borrowed">${esc(b.owner_team || b.source_host)}</span> ${dueBadge(b.due_at)}</div><div class="meta"><span class="tag">${esc(b.tag_id)}</span></div></div></label>`).join('')}</div>`);
    $$('#picker input[data-id]').forEach((c) => c.addEventListener('change', () => { c.checked ? selected.add(+c.dataset.id) : selected.delete(+c.dataset.id); $('#cnt').textContent = count(); }));
    $$('#picker input[data-bid]').forEach((c) => c.addEventListener('change', () => { c.checked ? selB.add(+c.dataset.bid) : selB.delete(+c.dataset.bid); $('#cnt').textContent = count(); }));
  };
  app.innerHTML = `<a href="#/lists" class="muted small" style="text-decoration:none">← Lists</a>
    <label class="f" style="margin-top:14px"><span>List name</span><input type="text" id="name" value="${esc(list.name)}"></label>
    <div class="row spread"><span class="muted"><b id="cnt" style="color:var(--yellow)">${count()}</b> items selected</span>
      <div class="row"><button class="btn danger sm" id="del">Delete</button><button class="btn sm" id="bulkTo">Bulk add new gear</button><button class="btn sm" id="start">Start run</button></div></div>
    <input type="search" id="q" placeholder="Filter gear" style="margin-top:12px">
    <div id="picker"></div>
    <div style="position:sticky;bottom:calc(76px + var(--safe-b));margin-top:20px"><button class="btn primary block big" id="save">Save list</button></div>`;
  draw(); $('#q').addEventListener('input', (e) => draw(e.target.value));
  const save = async () => { await api('PUT', `/api/lists/${list.id}`, { name: $('#name').value, itemIds: [...selected], borrowedIds: [...selB] }); };
  $('#save').onclick = async () => { try { await save(); toast('Saved', 'ok'); } catch (e) { toast(e.message, 'error'); } };
  $('#start').onclick = async () => { try { await save(); newRunModal(await api('GET', '/api/lists'), list.id); } catch (e) { toast(e.message, 'error'); } };
  $('#bulkTo').onclick = () => { store.set('rc_bulk_list', list.id); go('#/gear/bulk'); };
  $('#del').onclick = async () => { if (await confirmBox('Delete pack list?', 'Existing runs stay intact.', 'Delete')) { await api('DELETE', `/api/lists/${list.id}`); go('#/lists'); } };
});

// ================= TEAM =================
route('/team', async () => {
  loading();
  const [members, team, found] = await Promise.all([api('GET', '/api/members'), api('GET', '/api/team'), api('GET', '/api/found').catch(() => [])]);
  state.team = { ...state.team, ...team };
  await Geo.queryPerm();
  const openFound = found.filter((f) => !f.resolved_at);
  app.innerHTML = `<div class="row spread"><div><h1>Team</h1><p class="sub">${esc(state.teamName)} · ${members.length} member${members.length === 1 ? '' : 's'}</p></div>
    ${isAdmin() ? '<button class="btn primary" id="add">+ Add member</button>' : ''}</div>
    ${isAdmin() ? `<h2 style="margin-top:8px">Band / team name</h2>
    <form class="card" id="teamForm">
      <label class="f" style="margin-bottom:10px"><span>Name</span><input type="text" name="name" maxlength="80" required value="${esc(state.teamName)}"></label>
      <p class="small muted" style="margin:0 0 12px">Shown in the app header and printed on every asset label.</p>
      <div class="err"></div>
      <button class="btn primary" type="submit">Save name</button>
    </form>` : ''}
    ${openFound.length ? `<h2>Found reports (${openFound.length})</h2><div class="list">${openFound.map((f) => `<a class="li" href="#/gear/${f.item_id}"><div class="grow"><div class="name">${esc(f.item_name)} <span class="badge red">Found</span></div>
      <div class="meta">${esc(fmtTime(f.created_at))}${f.message ? ' · ' + esc(f.message.slice(0, 80)) : ''}${f.lat != null ? ' · 📍' : ''}</div></div><span class="muted">›</span></a>`).join('')}</div>` : ''}
    <h2>This phone</h2>
    <div class="card" id="phoneCard"></div>
    ${isAdmin() ? `<h2>Scan locations</h2>
    <div class="card">
      <label class="row check-row" style="margin:0"><input type="checkbox" id="recLoc" ${team.recordLocations ? 'checked' : ''}> <b>Record where scans happen</b></label>
      <p class="small muted" style="margin:8px 0 0">Each scan is stamped with the scanning phone’s location (if that phone allows it), so you can see where gear was last checked. Locations are also sent to the owner of borrowed gear, unless you switch that off on the loan.</p>
    </div>
    <h2>Name cards &amp; lost and found</h2>
    <form class="card" id="cardForm">
      <label class="row check-row" style="margin:0 0 10px"><input type="checkbox" name="nameCards" ${team.nameCards ? 'checked' : ''}> <b>Public name cards</b> <span class="muted small">(off by default)</span></label>
      <p class="small muted" style="margin:0 0 12px">When on, anyone who scans one of your labels sees the item name and <b>${esc(state.teamName)}</b>, and can send a “found it” report with their location. Other teams’ Strike servers can also read the name to fill in borrowed-gear imports. Serial numbers, notes and everything else stay private.</p>
      <label class="f"><span>Lost-and-found contact (shown on the card)</span><input type="text" name="contact" maxlength="200" value="${esc(team.contact)}" placeholder="e.g. Tour manager: 555-0100 or tm@band.com"></label>
      <div class="err"></div><button class="btn primary" type="submit">Save</button>
    </form>
    <h2>This server</h2>
    <div class="card small muted">Labels link to <b style="color:var(--white)">${esc(team.baseUrl)}</b>. Tags from these addresses count as your own gear: ${team.ownHosts.map((h) => `<span class="tag">${esc(h)}</span>`).join(' ')}.
      Moved domains? Add the old one to <code>OWN_HOSTS</code> in your server’s .env so old labels keep scanning as yours.</div>` : ''}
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

  const drawPhone = () => {
    const el = $('#phoneCard'); if (!el) return;
    const sup = Geo.supported(), pref = Geo.pref(), perm = Geo.perm, f = Geo.last;
    const status = !sup ? (window.isSecureContext ? 'Not supported in this browser' : 'Needs https') : !Geo.teamOn() ? 'Off for the whole team' : pref === 'off' ? 'Off on this phone'
      : perm === 'denied' ? 'Blocked in phone settings' : perm === 'granted' || pref === 'on' ? 'On' : 'Not set up yet';
    el.innerHTML = `<div class="row spread"><div><div class="small muted">Location for scans</div><b>${esc(status)}</b>${f ? `<div class="small muted">Last fix ${Geo.accText(f.acc)}${Geo.approx(f.acc) ? ' · approximate: turn on Precise Location' : ''}</div>` : ''}</div>
      <div class="row">${sup && Geo.teamOn() ? (pref === 'on' && perm !== 'denied' ? '<button class="btn sm" id="geoTest">Test</button><button class="btn sm ghost" id="geoOff">Turn off</button>'
        : perm === 'denied' ? '<button class="btn sm" id="geoHelp">How to fix</button>' : '<button class="btn sm primary" id="geoOn">Turn on</button>') : ''}</div></div>
      ${perm === 'denied' ? `<p class="small muted" style="margin:10px 0 0">${Geo.help(1)}</p>` : ''}
      ${Geo.isIOS && Geo.standalone ? '<p class="small muted" style="margin:10px 0 0">iPhone may ask again each time you open Strike from the Home Screen. That’s iOS, not a setting here.</p>' : ''}
      <div class="row spread" style="margin-top:12px;border-top:1px solid var(--line);padding-top:12px"><div><div class="small muted">Flashlight when scanning</div><b>${store.get('rc_torch') ? 'Turns on automatically' : 'Off until you tap it'}</b></div>
        ${store.get('rc_torch') ? '<button class="btn sm ghost" id="torchOff">Reset</button>' : ''}</div>`;
    $('#geoOn')?.addEventListener('click', async () => { const r = await Geo.request(); toast(r.ok ? 'Location on for this phone' : r.code === 1 ? 'Blocked. See how to fix.' : 'Couldn’t get a fix yet. It will keep trying while scanning.', r.ok ? 'ok' : 'error'); drawPhone(); });
    $('#geoTest')?.addEventListener('click', async () => { $('#geoTest').textContent = 'Locating…'; const f = await Geo.once(12000); toast(f ? `Got it: ${Geo.accText(f.acc)}${Geo.approx(f.acc) ? ' (approximate)' : ''}` : `No fix. ${Geo.error === 2 ? 'Location services may be off.' : 'Try outside or near a window.'}`, f ? 'ok' : 'error'); drawPhone(); });
    $('#geoOff')?.addEventListener('click', () => { Geo.turnOff(); drawPhone(); });
    $('#geoHelp')?.addEventListener('click', locHelpModal);
    $('#torchOff')?.addEventListener('click', () => { store.set('rc_torch', false); drawPhone(); });
  };
  drawPhone();
  $('#recLoc')?.addEventListener('change', async (e) => {
    try { const r = await api('PATCH', '/api/team', { recordLocations: e.target.checked }); state.team = r.team; toast(e.target.checked ? 'Scan locations on' : 'Scan locations off', 'ok'); drawPhone(); }
    catch (x) { toast(x.message, 'error'); e.target.checked = !e.target.checked; }
  });
  const cardForm = $('#cardForm');
  if (cardForm) bindForm(cardForm, async (d) => { const r = await api('PATCH', '/api/team', { nameCards: !!d.nameCards, contact: d.contact }); state.team = r.team; toast(r.team.nameCards ? 'Name cards on' : 'Name cards off', 'ok'); });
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
  if (name === 'torch') return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linejoin="round"><path d="M7 2h10v4l-3 4v11a1 1 0 0 1-1 1h-2a1 1 0 0 1-1-1V10L7 6z"/><path d="M7 6h10M12 13v2"/></svg>';
  if (name === 'pin') return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><path d="M12 22s7-6.2 7-12a7 7 0 0 0-14 0c0 5.8 7 12 7 12z"/><circle cx="12" cy="10" r="2.5"/></svg>';
  if (name === 'qr') return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><path d="M14 14h3v3h-3zM20 14v.01M14 20h.01M17 20h4v-3"/></svg>';
  return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M6 8.3a6 6 0 0 1 0 7.4M9.5 6a10 10 0 0 1 0 12M13 4a14 14 0 0 1 0 16M17 3a17 17 0 0 1 0 18"/></svg>';
}

// ---------------- boot ----------------
(async function boot() {
  if (!navigator.onLine) document.body.classList.add('offline');
  const m = location.pathname.match(/^\/t\/([0-9A-Za-z]{4,20})/i), ml = location.pathname.match(/^\/l\/([0-9A-Za-z]{10,64})/i);
  if (m) history.replaceState(null, '', '/#/tag/' + m[1].toUpperCase());
  else if (ml) history.replaceState(null, '', '/#/loanlink/' + ml[1].toUpperCase());
  // QR codes encode PUBLIC_URL, so get it before drawing any labels (cached for offline use)
  state.config = store.get('rc_config', state.config);
  await api('GET', '/api/config').then((c) => { state.config = c; store.set('rc_config', c); }).catch(() => {});
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});
  updateQueuePill();
  await render();
  flushQueue();
})();
