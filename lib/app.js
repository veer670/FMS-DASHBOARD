'use strict';
/**
 * The dashboard's request handler, shared by:
 *   server.js     on your PC (node server.js)
 *   api/index.js  online on Vercel
 *
 * It serves the pages and proxies data from the FMS PostgREST API. The API
 * token is read from the environment (.env on your PC, Environment Variables on
 * Vercel) and is never sent to the browser. Every page and data call needs a
 * signed-in user (see lib/auth.js).
 */
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const auth = require('./auth');
const store = require('./store');
require('./build'); // listed here so Vercel bundles it

const API = (process.env.FMS_API_URL || 'https://asap.homelandgroup.org/api/db').replace(/\/+$/, '');
// The token is a JWT (three dot-separated parts starting "eyJ"). Pick it out even if extra text
// was pasted with it (a "Bearer " prefix, quotes, "FMS_API_TOKEN=", or other lines of .env).
const TOKEN = () => {
  const raw = String(process.env.FMS_API_TOKEN || '').trim();
  const m = raw.match(/eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/);
  return m ? m[0] : raw;
};
const CACHE_MS = Number(process.env.CACHE_SECONDS || 60) * 1000;
const PUBLIC = path.join(__dirname, '..', 'public');
const HOSTED = store.HOSTED;
const LOG_HINT = HOSTED ? 'See the Logs tab in Vercel.' : 'See the PowerShell window.';

// ---------- PostgREST client ----------
class ApiError extends Error {
  constructor(message, info) { super(message); this.info = info; }
}

// a failed connection (not an HTTP error) is tried again up to 2 times, 2 s and 4 s apart
async function get(p) {
  for (let attempt = 0; ; attempt++) {
    try { return await getOnce(p); }
    catch (e) {
      const retryable = e instanceof ApiError && !e.info?.status;
      if (!retryable || attempt >= (HOSTED ? 0 : 2)) throw e;
      console.warn(`[retry] GET /${p.split('?')[0]}: ${e.message}, trying again`);
      await new Promise(r => setTimeout(r, 2000 * (attempt + 1)));
    }
  }
}

async function getOnce(p) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), HOSTED ? 12000 : 20000);
  const started = Date.now();
  let res;
  try {
    res = await fetch(API + '/' + p, {
      headers: { Authorization: 'Bearer ' + TOKEN(), Accept: 'application/json' },
      signal: ctrl.signal,
    });
  } catch (e) {
    throw new ApiError(e.name === 'AbortError' ? `Timed out after ${HOSTED ? 12 : 20}s` : 'Connection failed: ' + (e.cause?.code || e.message), { request: 'GET /' + p });
  } finally {
    clearTimeout(timer);
  }
  const text = await res.text();
  const ms = Date.now() - started;
  if (ms > 5000) console.warn(`[slow] GET /${p} took ${ms} ms`);
  if (!res.ok) {
    let body;
    try { body = JSON.parse(text); } catch { body = text.slice(0, 500); }
    const info = { request: 'GET /' + p, status: res.status, body };
    if (res.status === 401) {
      info.fix = HOSTED
        ? 'The FMS_API_TOKEN in Vercel is not accepted. Copy only the token (it starts with eyJ) from .env, paste it as the value in Vercel > Environment Variables, then redeploy.'
        : 'The FMS_API_TOKEN in .env is not accepted. Check the token, then restart the server.';
      // shape only (never the token itself), to spot a broken copy-paste: a good token is 3 parts, about 107 characters
      const t = TOKEN();
      info.tokenCheck = { length: t.length, parts: t.split('.').map(x => x.length), rawLength: String(process.env.FMS_API_TOKEN || '').length };
      throw new ApiError('The FMS API refused the token (HTTP 401)', info);
    }
    throw new ApiError('HTTP ' + res.status, info);
  }
  return JSON.parse(text);
}

// ---------- data code (on your PC it reloads by itself when lib/build.js changes) ----------
const BUILD = require.resolve('./build');
let buildMtime = 0, buildData = require('./build').buildData;
function currentBuild() {
  if (HOSTED) return buildData;
  const m = fs.statSync(BUILD).mtimeMs;
  if (buildMtime && m !== buildMtime) {
    delete require.cache[BUILD];
    buildData = require(BUILD).buildData;
    cache = null; console.log('[reload] lib/build.js changed, using the new version');
  }
  buildMtime = m;
  return buildData;
}

// ---------- cached dataset (kept as JSON and gzip, ready to send) ----------
let cache = null;      // { at, json, gz }
let inflight = null;   // Promise while a fetch is running

const SNAP_FRESH_MS = 15 * 60 * 1000;   // online: an office copy younger than this is used as is
const LIVE_PAUSE_MS = 10 * 60 * 1000;   // online: after ASAP fails, use the copy without retrying for 10 min
let liveDownUntil = 0;

const pack = data => { const json = JSON.stringify(data); return { at: Date.now(), json, gz: zlib.gzipSync(json) }; };
const fromSnap = snap => ({ at: Date.now(), json: zlib.gunzipSync(snap.gz).toString('utf8'), gz: snap.gz });

async function live() {
  if (!TOKEN()) throw new ApiError('FMS_API_TOKEN is missing', { fix: HOSTED ? 'Add FMS_API_TOKEN in Vercel > Settings > Environment Variables, then redeploy.' : 'Copy .env.example to .env and paste the read-only token.' });
  return pack(await currentBuild()(get));
}

// On the PC: read ASAP, then send a copy to the online dashboard.
// It proves itself with a hash of the ASAP token, which the PC (.env) and Vercel both already have.
const SYNC_URL = String(process.env.SYNC_URL || 'https://fms-dashboard-ten.vercel.app').replace(/\/+$/, '');
const syncKey = () => crypto.createHash('sha256').update('fms-sync:' + TOKEN()).digest('hex');

async function sendOnline(gz) {
  if (store.KIND === 'redis') { await store.snapshotPut(gz); return 'online database'; }
  if (!SYNC_URL || SYNC_URL === 'off') return '';
  const res = await fetch(SYNC_URL + '/api/snapshot', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-FMS-Sync': syncKey() },
    body: JSON.stringify({ gz: gz.toString('base64') }),
    signal: AbortSignal.timeout(30000),
  });
  const j = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error((j.error || 'HTTP ' + res.status) + (res.status === 403 ? ' (the FMS_API_TOKEN in Vercel must be the same as in .env)' : ''));
  return SYNC_URL;
}

async function loadOnPc() {
  const c = await live();
  sendOnline(c.gz).then(to => to && console.log(`[sync] ${new Date().toLocaleTimeString('en-IN')} sent the data to ${to} (${Math.round(c.gz.length / 1024)} KB)`))
    .catch(e => console.warn('[sync] could not send the data online: ' + (e.cause?.code || e.message)));
  return c;
}

// Online: use a fresh office copy; otherwise try ASAP; if ASAP does not answer, use the last office copy.
async function loadOnline(force) {
  const snap = await store.snapshotGet().catch(e => { console.warn('[sync] ' + e.message); return null; });
  if (snap && !force && Date.now() - snap.at < SNAP_FRESH_MS) return fromSnap(snap);
  if (Date.now() >= liveDownUntil || !snap) {
    try { return await live(); }
    catch (e) {
      if (!snap) { e.info = { ...(e.info || {}), fix: 'ASAP does not answer the online server, and no copy from the office PC has arrived yet. Start the dashboard on the office PC (node server.js) and keep it running: it sends a copy here every 5 minutes.' }; throw e; }
      console.warn('[api] ASAP not reachable from here (' + e.message + '); showing the office copy');
      liveDownUntil = Date.now() + LIVE_PAUSE_MS;
    }
  }
  return fromSnap(snap);
}

async function getData(force) {
  if (!force && cache && Date.now() - cache.at < CACHE_MS) return cache;
  if (!inflight) {
    inflight = (HOSTED ? loadOnline(force) : loadOnPc())
      .then(c => (cache = c))
      .finally(() => { inflight = null; });
  }
  return inflight;
}

// On the PC: refresh and send the copy online every few minutes, even when nobody has the page open.
function startSync() {
  if (HOSTED || (store.KIND !== 'redis' && (!SYNC_URL || SYNC_URL === 'off'))) return false;
  const mins = Math.max(2, Number(process.env.SYNC_MINUTES || 5));
  const run = () => getData(true).catch(e => console.warn('[sync] could not read ASAP: ' + e.message));
  run();
  setInterval(run, mins * 60 * 1000);
  return mins;
}

// ---------- HTTP ----------
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.webp': 'image/webp', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
};
// files anyone may load before signing in
const PUBLIC_FILES = new Set(['/login.html', '/theme.css', '/theme.js', '/logo.png', '/favicon.png', '/hero.jpg']);
// pages that need a signed-in user (users.html needs an admin)
const PAGES = new Set(['/', '/index.html', '/dashboard.html', '/users.html']);

function send(res, status, body, type = 'application/json', extra = {}) {
  res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'same-origin', ...extra });
  res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
}
function redirect(res, to) { res.writeHead(302, { Location: to, 'Cache-Control': 'no-store' }); res.end(); }

// JSON body, max 10 KB (Vercel may have read the body already into req.body)
function readJson(req) {
  if (req.body !== undefined) {
    let b = req.body;
    if (Buffer.isBuffer(b)) b = b.toString('utf8');
    if (typeof b === 'string') {
      if (b.length > 10240) return Promise.reject(new auth.AuthError(413, 'Request too large.'));
      try { b = b ? JSON.parse(b) : {}; } catch { return Promise.reject(new auth.AuthError(400, 'Invalid request.')); }
    }
    return Promise.resolve(b && typeof b === 'object' ? b : {});
  }
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', c => { size += c.length; if (size > 10240) { reject(new auth.AuthError(413, 'Request too large.')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => { try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}); } catch { reject(new auth.AuthError(400, 'Invalid request.')); } });
    req.on('error', reject);
  });
}
// state-changing calls must be same-origin JSON (blocks cross-site form posts)
function sameOrigin(req) {
  if (!String(req.headers['content-type'] || '').startsWith('application/json')) return false;
  const origin = req.headers.origin;
  if (!origin) return true;
  const host = req.headers['x-forwarded-host'] || req.headers.host;
  try { return new URL(origin).host === host; } catch { return false; }
}
// visitor IP: Vercel passes it in a header; on your PC it is the socket address
function clientIp(req) {
  if (HOSTED) return String(req.headers['x-real-ip'] || req.headers['x-forwarded-for'] || '').split(',')[0].trim() || 'unknown';
  return req.socket?.remoteAddress || 'local';
}

async function handleAuthApi(req, res, p, user) {
  const m = req.method;

  if (p === '/api/session' && m === 'GET') {
    const setupNeeded = user ? false : await auth.setupNeeded();
    return send(res, 200, { user: user ? auth.pub(user) : null, setupNeeded, setupCode: setupNeeded && auth.setupCodeRequired() });
  }

  if (m !== 'GET' && !sameOrigin(req)) return send(res, 403, { error: 'Blocked: request must come from this site.' });

  const maxAge = auth.SESSION_HOURS * 3600;
  if (p === '/api/setup' && m === 'POST') {
    const u = await auth.setup(await readJson(req));
    console.log(`[auth] first admin "${u.username}" created`);
    return send(res, 200, { user: auth.pub(u) }, 'application/json', { 'Set-Cookie': auth.cookieHeader(req, await auth.newSession(u), maxAge) });
  }
  if (p === '/api/login' && m === 'POST') {
    const { user: u, token } = await auth.login(clientIp(req), await readJson(req));
    return send(res, 200, { user: auth.pub(u) }, 'application/json', { 'Set-Cookie': auth.cookieHeader(req, token, maxAge) });
  }
  if (p === '/api/logout' && m === 'POST') {
    return send(res, 200, { ok: true }, 'application/json', { 'Set-Cookie': auth.cookieHeader(req, '', 0) });
  }

  if (!user) return send(res, 401, { error: 'Please sign in.' });

  if (p === '/api/me/password' && m === 'POST') { await auth.changeOwnPassword(user, await readJson(req)); return send(res, 200, { ok: true }); }

  if (p === '/api/users' || p.startsWith('/api/users/')) {
    if (user.role !== 'admin') return send(res, 403, { error: 'Only admins can manage users.' });
    const id = p.split('/')[3];
    if (!id && m === 'GET') return send(res, 200, { users: await auth.listUsers() });
    if (!id && m === 'POST') { const u = await auth.createUser(user, await readJson(req)); console.log(`[auth] ${user.username} created user "${u.username}"`); return send(res, 201, { user: u }); }
    if (id && m === 'PATCH') return send(res, 200, { user: await auth.updateUser(user, id, await readJson(req)) });
    if (id && m === 'DELETE') { await auth.deleteUser(user, id); return send(res, 200, { ok: true }); }
  }
  return null; // not an auth route
}

// Online: the office PC posts its copy here; it is checked and kept in the online database.
async function receiveSnapshot(req, res) {
  if (!HOSTED && store.KIND !== 'redis') return send(res, 404, { error: 'Not found' });
  const given = Buffer.from(String(req.headers['x-fms-sync'] || ''));
  const want = Buffer.from(syncKey());
  if (!TOKEN() || given.length !== want.length || !crypto.timingSafeEqual(given, want)) return send(res, 403, { error: 'Not allowed' });
  let body = req.body;
  if (body === undefined) {
    body = await new Promise((resolve, reject) => {
      let size = 0; const chunks = [];
      req.on('data', c => { size += c.length; if (size > 4 * 1024 * 1024) { reject(new Error('too large')); req.destroy(); } else chunks.push(c); });
      req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8'))); req.on('error', reject);
    });
  }
  if (Buffer.isBuffer(body)) body = body.toString('utf8');
  if (typeof body === 'string') body = JSON.parse(body || '{}');
  const gz = Buffer.from(String(body.gz || ''), 'base64');
  const data = JSON.parse(zlib.gunzipSync(gz).toString('utf8')); // must be a real FMS dataset
  if (!Array.isArray(data.tasks) || !Array.isArray(data.projects)) return send(res, 400, { error: 'Not an FMS dataset' });
  await store.snapshotPut(gz);
  cache = null;
  console.log(`[sync] office copy received: ${data.tasks.length} tasks, ${Math.round(gz.length / 1024)} KB`);
  return send(res, 200, { ok: true, tasks: data.tasks.length });
}

async function handler(req, res) {
  const url = new URL(req.url, 'http://localhost');
  // on Vercel every address is routed to this one function as /api/index?__path=...
  let pathname = url.pathname;
  if (url.searchParams.has('__path')) {
    if (pathname === '/api/index' || pathname === '/api/index.js') pathname = '/' + url.searchParams.get('__path');
    url.searchParams.delete('__path');
  }

  if (pathname === '/api/snapshot' && req.method === 'POST') {
    try { return await receiveSnapshot(req, res); }
    catch (e) { console.error('[sync]', e.message); return send(res, e.status || 400, { error: 'Could not save the copy: ' + e.message }); }
  }

  let user = null;
  try {
    user = await auth.currentUser(req);
  } catch (e) {
    console.error('[store]', e.message);
    if (pathname.startsWith('/api/')) return send(res, e.status || 500, { error: e.message });
    if (pathname !== '/login.html' && !PUBLIC_FILES.has(pathname)) return redirect(res, '/login.html');
  }

  // accounts and sign-in
  if (pathname.startsWith('/api/') && pathname !== '/api/data' && pathname !== '/api/health') {
    try {
      const done = await handleAuthApi(req, res, pathname, user);
      if (done !== null) return;
    } catch (e) {
      if (e instanceof auth.AuthError || e instanceof store.StoreError) return send(res, e.status, { error: e.message });
      console.error('[auth]', e);
      return send(res, 500, { error: 'Something went wrong on the server. ' + LOG_HINT });
    }
    return send(res, 404, { error: 'Not found' });
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, { error: 'Method not allowed' });

  if (pathname.startsWith('/api/') && !user) return send(res, 401, { error: 'Please sign in.' });

  if (pathname === '/api/data') {
    try {
      const c = await getData(url.searchParams.has('refresh'));
      if (/\bgzip\b/.test(req.headers['accept-encoding'] || '')) return send(res, 200, c.gz, 'application/json', { 'Content-Encoding': 'gzip', Vary: 'Accept-Encoding' });
      return send(res, 200, c.json);
    } catch (e) {
      console.error('[api] ' + e.message, e.info ? JSON.stringify(e.info) : '');
      return send(res, 502, { error: e.message, detail: e.info || null });
    }
  }
  if (pathname === '/api/health') {
    return send(res, 200, { ok: true, api: API, store: store.KIND, cachedAt: cache ? new Date(cache.at).toISOString() : null });
  }

  // static files: pages need a signed-in user; only the sign-in page and its assets are open
  let rel;
  try { rel = decodeURIComponent(pathname); } catch { return send(res, 400, 'Bad request', 'text/plain'); }
  if (PAGES.has(rel)) {
    if (!user) return redirect(res, '/login.html' + (rel === '/' ? '' : '?next=' + encodeURIComponent(rel)));
    if (rel === '/users.html' && user.role !== 'admin') return redirect(res, '/dashboard.html');
  } else if (!PUBLIC_FILES.has(rel) && !user) {
    return redirect(res, '/login.html');
  }
  if (rel === '/login.html' && user) return redirect(res, '/dashboard.html');
  if (rel === '/') rel = '/index.html';
  const file = path.normalize(path.join(PUBLIC, rel));
  if (!file.startsWith(PUBLIC + path.sep)) return send(res, 403, { error: 'Forbidden' });
  let buf;
  try { buf = await fs.promises.readFile(file); } catch { return send(res, 404, 'Not found', 'text/plain'); }
  send(res, 200, buf, MIME[path.extname(file).toLowerCase()] || 'application/octet-stream');
}

module.exports = { handler, API, startSync, hasToken: () => !!TOKEN() };
