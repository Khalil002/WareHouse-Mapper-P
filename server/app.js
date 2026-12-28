// HTTP layer: static files, security middleware, REST API v1 and the live change stream (SSE).
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import * as M from '../public/shared/model.js';
import { ROOT, loadConfig } from './config.js';
import { openPool, toApiError } from './pg.js';
import { openDb } from './db.js';
import { openAuth, generatePassword } from './auth.js';
import { openAudit } from './audit.js';
import { RateLimiter, securityHeaders, isHttps, clientIp, readCookie, sessionCookie, safeEqual } from './security.js';
import { authRoutes, dataRoutes } from './routes.js';

const COOKIE = 'wmp_sid';
const PUBLIC_API = new Set(['/api/v1/health', '/api/v1/auth/status', '/api/v1/auth/login', '/api/v1/auth/logout']);
const ADMIN_ONLY = [/^\/api\/v1\/users(\/|$)/, /^\/api\/v1\/tokens(\/|$)/, /^\/api\/v1\/audit$/, /^\/api\/v1\/import$/, /^\/api\/v1\/reset$/];
const PROTECTED_PAGES = (p) => p === '/' || p === '/index.html' || p.startsWith('/docs/');
const STATIC_DIRS = { '/docs/': path.join(ROOT, 'docs'), '/': path.join(ROOT, 'public') };
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon',
  '.webmanifest': 'application/manifest+json', '.md': 'text/markdown; charset=utf-8',
};

// Demo accounts are public on purpose (shown on the sign-in page in demo mode) and protected
// from being deleted or changed, so one visitor can't lock out the next.
export const DEMO_ACCOUNTS = [
  { username: 'admin', password: 'Map-Demo-2026!', role: 'admin', name: 'Demo Admin' },
  { username: 'worker', password: 'Pick-Demo-2026!', role: 'worker', name: 'Demo Worker' },
];

async function bootstrapAccounts(auth, cfg, log) {
  if (await auth.userCount() > 0) return;
  if (cfg.demoMode) {
    for (const a of DEMO_ACCOUNTS) await auth.createUser({ ...a, mustChangePassword: false, demo: true });
    log('[auth] demo mode: created demo accounts "admin" and "worker" (passwords on the sign-in page)');
    return;
  }
  const generated = !cfg.adminPassword;
  const password = cfg.adminPassword || generatePassword();
  await auth.createUser({ username: cfg.adminUsername, name: 'Administrator', password, role: 'admin', mustChangePassword: generated });
  if (generated) {
    log([
      '',
      '┌────────────────────────────────────────────────────────────┐',
      '│ First boot: admin account created                          │',
      `│   username: ${cfg.adminUsername.padEnd(47)}│`,
      `│   password: ${password.padEnd(47)}│`,
      '│ You must choose a new password at first sign-in.           │',
      '│ This password is shown only once.                          │',
      '└────────────────────────────────────────────────────────────┘',
      '',
    ].join('\n'));
  } else {
    log(`[auth] first boot: admin account "${cfg.adminUsername}" created from ADMIN_PASSWORD`);
  }
}

/** Connects to the database, then builds the server. Call `close()` to stop everything. */
export async function createServer(overrides = {}) {
  const cfg = loadConfig(overrides);
  const log = overrides.quiet ? () => {} : console.log;
  const pool = await openPool(cfg);
  let db;
  const audit = openAudit(pool);
  const auth = openAuth(pool, { idleHours: cfg.sessionIdleHours, maxDays: cfg.sessionMaxDays });
  try {
    db = await openDb(pool, { seedDemo: cfg.demoMode || cfg.seedDemo });
    await bootstrapAccounts(auth, cfg, log);
  } catch (e) { await pool.end(); throw e; }

  const clients = new Set();
  const bootId = Math.random().toString(36).slice(2);
  const apiLimiter = new RateLimiter(cfg.apiRatePerMinute, 60e3);
  const loginLimiter = new RateLimiter(5, 15 * 60e3); // per username + IP
  const ipLimiter = new RateLimiter(30, 15 * 60e3); // sign-in attempts per IP
  const ipOf = (req) => clientIp(req, cfg);
  const cookieFor = (req, token) => sessionCookie(COOKIE, token, { maxAgeSeconds: auth.sessionMaxAgeSeconds, secure: cfg.cookieSecure || isHttps(req, cfg) });
  const clearCookie = (req) => sessionCookie(COOKIE, '', { maxAgeSeconds: 0, secure: cfg.cookieSecure || isHttps(req, cfg) });

  function broadcast(kind) {
    const payload = JSON.stringify({ kind, revision: db.state.revision, lastSeq: db.state.lastSeq });
    for (const res of clients) res.write(`event: change\ndata: ${payload}\n\n`);
  }
  function notifyWebhook(movements) {
    if (!cfg.webhookUrl || !movements.length) return;
    fetch(cfg.webhookUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ event: 'movements.created', movements }) })
      .catch((e) => console.warn(`[webhook] ${e.message}`));
  }
  /** Runs `fn` on a draft; saves and broadcasts only if all of it succeeds. */
  const mutate = (kind, fn) => db.mutate(fn, () => broadcast(kind));
  /** Replaces all data with what `build` returns. */
  const replace = (kind, build) => db.replace(build, () => broadcast(kind));

  // Dev live reload: browsers reload when a file under public/ changes.
  let watcher = null;
  if (cfg.liveReload) {
    let t = null;
    try {
      watcher = fs.watch(path.join(ROOT, 'public'), { recursive: true }, () => {
        clearTimeout(t);
        t = setTimeout(() => { for (const res of clients) res.write('event: reload\ndata: {}\n\n'); }, 150);
      });
    } catch (e) { console.warn(`[live-reload] ${e.message}`); }
  }

  // Demo: put the sample data back (and drop visitor-made accounts) every N minutes.
  let resetTimer = null;
  if (cfg.demoMode && cfg.demoResetMinutes > 0) {
    resetTimer = setInterval(async () => {
      try {
        await replace('reset', M.demoState);
        await auth.removeNonDemoUsers();
        await audit.log('demo.reset');
      } catch (e) { console.warn(`[demo] reset failed: ${e.message}`); }
    }, cfg.demoResetMinutes * 60e3);
    resetTimer.unref();
  }

  /* --------------------------- routes --------------------------- */
  const routes = [];
  const route = (method, pattern, handler) => {
    const keys = [];
    const re = new RegExp(`^${pattern.replace(/:(\w+)/g, (_, k) => { keys.push(k); return '([^/]+)'; })}/?$`);
    routes.push({ method, re, keys, handler });
  };
  authRoutes(route, { auth, audit, cfg, cookieFor, clearCookie, loginLimiter, ipLimiter, ipOf, demoAccounts: DEMO_ACCOUNTS.map(({ username, password, role }) => ({ username, password, role })) });
  dataRoutes(route, { db, mutate, replace, notifyWebhook, cfg });

  /* -------------------------- helpers --------------------------- */
  const send = (res, status, body, headers = {}) => {
    const isText = typeof body === 'string';
    res.writeHead(status, { 'content-type': isText ? 'text/plain; charset=utf-8' : 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers });
    res.end(isText ? body : JSON.stringify(body));
  };
  const fail = (res, status, code, message, headers) => send(res, status, { error: { code, message } }, headers);

  async function readBody(req) {
    const chunks = [];
    let size = 0;
    for await (const c of req) {
      size += c.length;
      if (size > cfg.maxBodyBytes) throw new M.ModelError('Request body too large', 413, 'too_large');
      chunks.push(c);
    }
    if (!size) return {};
    if (!String(req.headers['content-type'] || '').includes('application/json')) throw new M.ModelError('Send JSON (Content-Type: application/json)', 415, 'unsupported_media_type');
    try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw new M.ModelError('Body must be valid JSON'); }
  }

  function serveStatic(req, res, pathname) {
    for (const [prefix, dir] of Object.entries(STATIC_DIRS)) {
      if (!pathname.startsWith(prefix)) continue;
      let rel;
      try { rel = decodeURIComponent(pathname.slice(prefix.length)) || 'index.html'; } catch { return send(res, 400, 'Bad request'); }
      if (rel.endsWith('/')) rel += 'index.html';
      const file = path.join(dir, rel);
      if (!file.startsWith(dir + path.sep)) return send(res, 403, 'Forbidden');
      if (!fs.existsSync(file) || !fs.statSync(file).isFile()) {
        if (prefix === '/') return send(res, 404, 'Not found');
        continue;
      }
      res.writeHead(200, { 'content-type': MIME[path.extname(file)] || 'application/octet-stream', 'cache-control': rel.startsWith('vendor/') ? 'public, max-age=604800' : 'no-cache' });
      if (req.method === 'HEAD') return res.end();
      return fs.createReadStream(file).pipe(res);
    }
    return send(res, 404, 'Not found');
  }

  /* ------------------------- request flow ------------------------ */
  /** Answers with the error, whether it came from the model, the database or a bug. */
  function failWith(res, err) {
    const e = err instanceof M.ModelError ? err : toApiError(err);
    if (!e || e.status >= 500) console.error(err);
    if (res.headersSent) return res.destroy();
    if (!e) return fail(res, 500, 'internal', 'Internal server error');
    return fail(res, e.status, e.code, e.message, e.retryAfter ? { 'retry-after': String(e.retryAfter) } : {});
  }

  const server = http.createServer((req, res) => { handle(req, res).catch((e) => failWith(res, e)); });

  async function handle(req, res) {
    const url = new URL(req.url, 'http://localhost');
    const { pathname } = url;
    securityHeaders(res, { https: isHttps(req, cfg) });
    const cookieToken = readCookie(req, COOKIE);

    // 1. Pages and assets. The app itself and the docs need a signed-in user.
    if (!pathname.startsWith('/api/')) {
      if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, 'Method not allowed');
      if (PROTECTED_PAGES(pathname)) {
        const s = await auth.session(cookieToken);
        if (!s || s.user.mustChangePassword) {
          res.writeHead(302, { location: '/login.html', 'cache-control': 'no-store' });
          return res.end();
        }
      }
      return serveStatic(req, res, pathname);
    }

    // 2. CORS: off unless an origin is listed in CORS_ORIGINS (token clients only, never cookies).
    const origin = req.headers.origin;
    if (origin && cfg.corsOrigins.includes(origin)) {
      res.setHeader('access-control-allow-origin', origin);
      res.setHeader('vary', 'origin');
      res.setHeader('access-control-allow-headers', 'authorization, content-type, idempotency-key');
      res.setHeader('access-control-allow-methods', 'GET, POST, PUT, DELETE');
      res.setHeader('access-control-max-age', '600');
    }
    if (req.method === 'OPTIONS') return send(res, 204, '');

    // 3. Rate limit every client address.
    if (pathname !== '/api/v1/events') {
      const wait = apiLimiter.hit(ipOf(req));
      if (wait) return fail(res, 429, 'rate_limited', 'Too many requests', { 'retry-after': String(wait) });
    }

    // 4. Who is calling: an API token (Authorization: Bearer wmp_...) or a session cookie.
    const bearer = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim();
    let actor = null;
    if (bearer) {
      actor = await auth.token(bearer);
      if (!actor) return fail(res, 401, 'invalid_token', 'Unknown or revoked API token');
    } else {
      actor = await auth.session(cookieToken);
    }
    const unsafe = !['GET', 'HEAD'].includes(req.method);

    if (!PUBLIC_API.has(pathname)) {
      if (!actor) return fail(res, 401, 'login_required', 'Sign in to use WarehouseMapper');
      if (actor.kind === 'session' && actor.user.mustChangePassword && pathname !== '/api/v1/auth/password') {
        return fail(res, 403, 'password_change_required', 'Choose a new password first');
      }
    }
    if (actor?.kind === 'session' && unsafe) {
      // 5. CSRF: cookie-authenticated writes must come from this site and carry the session's token.
      if (origin && origin !== `${isHttps(req, cfg) ? 'https' : 'http'}://${req.headers.host}`) return fail(res, 403, 'csrf', 'Cross-site request refused');
      if (pathname !== '/api/v1/auth/logout' && !safeEqual(req.headers['x-csrf-token'], actor.csrf)) return fail(res, 403, 'csrf', 'Missing or invalid CSRF token. Reload the page.');
    }
    if (actor?.kind === 'token') {
      if (actor.scope === 'read' && unsafe) return fail(res, 403, 'insufficient_scope', 'This API token is read-only');
      if (pathname.startsWith('/api/v1/auth/password')) return fail(res, 403, 'forbidden', 'Not available to API tokens');
    }
    // 6. Admin-only areas.
    if (ADMIN_ONLY.some((re) => re.test(pathname)) && actor?.user.role !== 'admin') return fail(res, 403, 'forbidden', 'Only an admin can do this');

    // Live change stream.
    if (pathname === '/api/v1/events' && req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
      res.write(`retry: 2000\nevent: hello\ndata: ${JSON.stringify({ revision: db.state.revision, lastSeq: db.state.lastSeq, bootId, liveReload: cfg.liveReload })}\n\n`);
      clients.add(res);
      const ping = setInterval(() => res.write(': ping\n\n'), 25000);
      req.on('close', () => { clearInterval(ping); clients.delete(res); });
      return;
    }

    for (const r of routes) {
      if (r.method !== req.method) continue;
      const m = r.re.exec(pathname);
      if (!m) continue;
      try {
        const params = Object.fromEntries(r.keys.map((k, i) => [k, decodeURIComponent(m[i + 1])]));
        const body = ['POST', 'PUT'].includes(req.method) ? await readBody(req) : {};
        let out = await r.handler({ req, params, body, query: url.searchParams, actor, token: cookieToken });
        let status = 200;
        if (Array.isArray(out)) [status, out] = out;
        if (out && out.setCookie !== undefined) {
          const { setCookie, ...rest } = out;
          return send(res, status, rest, { 'set-cookie': setCookie });
        }
        if (out && out.csv) return send(res, 200, M.exportCsv(db.state, out.csv), { 'content-type': 'text/csv; charset=utf-8', 'content-disposition': `attachment; filename="${out.csv}.csv"` });
        if (out && out.csvText) return send(res, 200, out.csvText, { 'content-type': 'text/csv; charset=utf-8', 'content-disposition': 'attachment; filename="stock-import-template.csv"' });
        if (out && out.download) return send(res, 200, out.download, { 'content-disposition': 'attachment; filename="warehouse-snapshot.json"' });
        return send(res, status, out);
      } catch (e) {
        return failWith(res, e);
      }
    }
    return fail(res, 404, 'not_found', `No route ${req.method} ${pathname}`);
  }

  server.on('close', () => { watcher?.close(); clearInterval(resetTimer); for (const c of clients) c.end(); });

  /** Stops accepting requests, lets the current change finish, then disconnects. */
  async function close() {
    const stopped = new Promise((r) => { server.close(r); });
    server.closeIdleConnections();
    for (const c of clients) c.end();
    await Promise.race([stopped, new Promise((r) => { setTimeout(r, 3000).unref(); })]);
    server.closeAllConnections();
    await db.idle();
    await pool.end();
  }
  return { server, db, auth, cfg, close };
}
