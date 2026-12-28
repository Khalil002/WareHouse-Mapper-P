import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createServer, DEMO_ACCOUNTS } from '../server/app.js';

const ADMIN = { username: 'admin', password: 'Correct-Horse-42' };

/** Starts a server on a random port with its own data folder. */
async function start(opts = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wmp-'));
  const { server } = createServer({ dataDir, quiet: true, seedDemo: true, adminPassword: ADMIN.password, ...opts });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const origin = `http://127.0.0.1:${server.address().port}`;
  /** A client: keeps the session cookie and CSRF token like a browser would. */
  const client = (base = {}) => {
    const c = { cookie: '', csrf: '', ...base };
    c.call = async (method, p, body, headers = {}) => {
      const h = { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers };
      if (c.cookie) h.cookie = c.cookie;
      if (c.csrf && method !== 'GET') h['x-csrf-token'] = c.csrf;
      if (c.bearer) h.authorization = `Bearer ${c.bearer}`;
      const res = await fetch(origin + (p.startsWith('/api') || p.startsWith('/') && !p.startsWith('/auth') && p.includes('.') ? p : `/api/v1${p}`), {
        method, headers: h, body: body !== undefined ? JSON.stringify(body) : undefined, redirect: 'manual',
      });
      const setCookie = res.headers.get('set-cookie');
      if (setCookie) c.cookie = setCookie.split(';')[0];
      const type = res.headers.get('content-type') || '';
      const out = { status: res.status, headers: res.headers, body: type.includes('json') ? await res.json() : await res.text() };
      if (out.body?.csrfToken) c.csrf = out.body.csrfToken;
      return out;
    };
    c.login = async (u, p) => c.call('POST', '/auth/login', { username: u, password: p });
    return c;
  };
  const admin = client();
  return { server, origin, client, admin, dataDir };
}

test('first boot creates the admin; the API needs a session or token', async () => {
  const { server, client, admin, dataDir } = await start();
  try {
    const anon = client();
    assert.equal((await anon.call('GET', '/health')).status, 200);
    assert.equal((await anon.call('GET', '/inventory')).status, 401);
    const r = await admin.login('ADMIN', ADMIN.password);
    assert.equal(r.status, 200);
    assert.match(r.headers.get('set-cookie'), /HttpOnly/);
    assert.match(r.headers.get('set-cookie'), /SameSite=Strict/);
    assert.equal(r.body.user.role, 'admin');
    assert.equal((await admin.call('GET', '/inventory')).status, 200);
    // nothing secret is stored in clear text
    const stored = fs.readFileSync(path.join(dataDir, 'auth.json'), 'utf8');
    assert.ok(!stored.includes(ADMIN.password));
    assert.ok(!stored.includes(admin.cookie.split('=')[1]));
  } finally { server.close(); }
});

test('generated admin password must be changed at first sign-in', async () => {
  const logs = [];
  const orig = console.log;
  console.log = (m) => logs.push(String(m));
  let s;
  try { s = await start({ adminPassword: '', quiet: false }); } finally { console.log = orig; }
  const { server, admin } = s;
  try {
    const password = logs.join('\n').match(/password: (\S+)/)[1];
    const r = await admin.login('admin', password);
    assert.equal(r.body.user.mustChangePassword, true);
    const blocked = await admin.call('GET', '/inventory');
    assert.equal(blocked.status, 403);
    assert.equal(blocked.body.error.code, 'password_change_required');
    assert.equal((await admin.call('POST', '/auth/password', { current: password, password: 'short' })).status, 400);
    const oldCookie = admin.cookie;
    const ch = await admin.call('POST', '/auth/password', { current: password, password: 'A-much-better-pass-1' });
    assert.equal(ch.status, 200);
    assert.notEqual(admin.cookie, oldCookie); // session rotated
    assert.equal((await admin.call('GET', '/inventory')).status, 200);
  } finally { server.close(); }
});

test('only accounts made by an admin can sign in; roles and resets', async () => {
  const { server, client, admin } = await start();
  try {
    await admin.login('admin', ADMIN.password);
    assert.equal((await admin.call('POST', '/users', { username: 'ana', password: 'short', role: 'worker' })).status, 400);
    assert.equal((await admin.call('POST', '/users', { username: 'ana', password: 'ana-password-1', role: 'worker' })).status, 400); // contains username
    const created = await admin.call('POST', '/users', { username: 'ana', name: 'Ana', password: 'Temp-Pass-9921', role: 'worker' });
    assert.equal(created.status, 201);
    assert.equal(created.body.mustChangePassword, true);

    const ana = client();
    assert.equal((await ana.login('ana', 'wrong-password-x')).status, 401);
    assert.equal((await ana.login('nobody', 'Temp-Pass-9921')).status, 401);
    await ana.login('ana', 'Temp-Pass-9921');
    await ana.call('POST', '/auth/password', { current: 'Temp-Pass-9921', password: 'My-Own-Secret-77' });
    assert.equal((await ana.call('GET', '/snapshot')).status, 200);
    assert.equal((await ana.call('GET', '/users')).status, 403);
    assert.equal((await ana.call('GET', '/tokens')).status, 403);
    assert.equal((await ana.call('GET', '/audit')).status, 403);
    assert.equal((await ana.call('POST', '/reset', { demo: true })).status, 403);

    // admin resets Ana's password: she is signed out at once
    await admin.call('PUT', `/users/${created.body.id}`, { password: 'Reset-Pass-5050' });
    assert.equal((await ana.call('GET', '/snapshot')).status, 401);
    assert.equal((await admin.call('DELETE', `/users/${created.body.id}`)).status, 200);
    assert.equal((await ana.login('ana', 'Reset-Pass-5050')).status, 401);
    // the last admin can't be removed or demoted
    const me = (await admin.call('GET', '/users')).body.data.find((u) => u.username === 'admin');
    assert.equal((await admin.call('DELETE', `/users/${me.id}`)).status, 400);
    assert.equal((await admin.call('PUT', `/users/${me.id}`, { role: 'worker' })).status, 400);
    const log = (await admin.call('GET', '/audit')).body.data.map((e) => e.event);
    for (const ev of ['login.success', 'login.failure', 'user.created', 'password.changed', 'user.password_reset', 'user.deleted']) assert.ok(log.includes(ev), ev);
  } finally { server.close(); }
});

test('CSRF, cross-site requests, sign-out and page protection', async () => {
  const { server, origin, client, admin } = await start();
  try {
    await admin.login('admin', ADMIN.password);
    const csrf = admin.csrf;
    admin.csrf = '';
    assert.equal((await admin.call('POST', '/products', { code: 'Q1', description: 'q' })).body.error.code, 'csrf');
    admin.csrf = 'wrong';
    assert.equal((await admin.call('POST', '/products', { code: 'Q1', description: 'q' })).status, 403);
    admin.csrf = csrf;
    assert.equal((await admin.call('POST', '/products', { code: 'Q1', description: 'q' }, { origin: 'https://evil.example' })).status, 403);
    assert.equal((await admin.call('POST', '/products', { code: 'Q1', description: 'q' }, { origin })).status, 201);
    // JSON only
    const form = await fetch(`${origin}/api/v1/products`, { method: 'POST', headers: { cookie: admin.cookie, 'x-csrf-token': csrf, 'content-type': 'application/x-www-form-urlencoded' }, body: 'code=Q2&description=x' });
    assert.equal(form.status, 415);

    const page = await fetch(`${origin}/`, { redirect: 'manual' });
    assert.equal(page.status, 302);
    assert.equal(page.headers.get('location'), '/login.html');
    const ok = await fetch(`${origin}/`, { redirect: 'manual', headers: { cookie: admin.cookie } });
    assert.equal(ok.status, 200);
    assert.match(ok.headers.get('content-security-policy'), /script-src 'self'/);
    assert.equal(ok.headers.get('x-frame-options'), 'DENY');
    assert.equal(ok.headers.get('x-content-type-options'), 'nosniff');

    await admin.call('POST', '/auth/logout', {});
    assert.equal((await admin.call('GET', '/snapshot')).status, 401);
    // a stolen-but-ended cookie stays dead
    const replay = client({ cookie: admin.cookie });
    assert.equal((await replay.call('GET', '/snapshot')).status, 401);
  } finally { server.close(); }
});

test('sign-in attempts are rate limited', async () => {
  const { server, client } = await start();
  try {
    const c = client();
    for (let i = 0; i < 5; i++) assert.equal((await c.login('admin', `wrong-${i}-password`)).status, 401);
    const r = await c.login('admin', ADMIN.password); // right password, but locked
    assert.equal(r.status, 429);
    assert.ok(Number(r.headers.get('retry-after')) > 0);
  } finally { server.close(); }
});

test('ERP flow with an API token: read, post an idempotent movement, sync the ledger', async () => {
  const { server, client, admin } = await start();
  try {
    await admin.login('admin', ADMIN.password);
    const ro = await admin.call('POST', '/tokens', { name: 'BI', scope: 'read' });
    const rw = await admin.call('POST', '/tokens', { name: 'ERP', scope: 'read-write' });
    assert.match(rw.body.token, /^wmp_/);
    assert.equal((await admin.call('GET', '/tokens')).body.data[0].token, undefined); // never shown again
    const reader = client({ bearer: ro.body.token });
    const erp = client({ bearer: rw.body.token });

    const inv = await reader.call('GET', '/inventory');
    assert.equal(inv.status, 200);
    const umb = inv.body.data.find((i) => i.code === 'UMB-01');
    assert.equal((await reader.call('POST', '/movements', { type: 'issue', from: 'NORTH-F1-A2', qty: 1 })).status, 403);
    assert.equal((await erp.call('GET', '/users')).status, 403);

    const { lastSeq } = (await erp.call('GET', '/movements?limit=1')).body;
    const mv = { type: 'issue', from: 'NORTH-F1-A2', qty: 2, reference: 'SO-1001' };
    const r1 = await erp.call('POST', '/movements', mv, { 'idempotency-key': 'so-1001-l1' });
    assert.equal(r1.status, 201);
    assert.equal(r1.body.user, 'token:ERP');
    const r2 = await erp.call('POST', '/movements', mv, { 'idempotency-key': 'so-1001-l1' });
    assert.equal(r2.body.duplicate, true);
    assert.equal((await erp.call('GET', '/inventory/UMB-01')).body.boxes, umb.boxes - 2);
    const feed = await erp.call('GET', `/movements?since=${lastSeq}`);
    assert.equal(feed.body.data.length, 1);
    const bad = await erp.call('POST', '/movements', { type: 'issue', from: 'NORTH-F1-A2', qty: 999 });
    assert.equal(bad.body.error.code, 'insufficient_stock');
    assert.match((await erp.call('GET', '/inventory?format=csv')).body, /^productId,code,description/);

    await admin.call('DELETE', `/tokens/${rw.body.id}`);
    assert.equal((await erp.call('GET', '/inventory')).status, 401);
    assert.equal((await client({ bearer: 'wmp_forged' }).call('GET', '/inventory')).status, 401);
  } finally { server.close(); }
});

test('several areas move in one request', async () => {
  const { server, admin } = await start();
  try {
    await admin.login('admin', ADMIN.password);
    const wh = (await admin.call('GET', '/warehouses')).body.data[0];
    const ids = [];
    for (const x of [1, 3]) ids.push((await admin.call('POST', '/placements', { warehouseId: wh.id, x, y: 1 })).body.id);
    const r = await admin.call('POST', '/placements/move', { moves: ids.map((id, i) => ({ id, x: 5 + i * 2, y: 6 })) });
    assert.equal(r.status, 200);
    const all = (await admin.call('GET', '/placements')).body.data;
    assert.deepEqual(ids.map((id) => all.find((p) => p.id === id)).map((p) => [p.x, p.y]), [[5, 6], [7, 6]]);
    assert.equal((await admin.call('POST', '/placements/move', { moves: [{ id: 'nope', x: 0, y: 0 }] })).status, 404);
  } finally { server.close(); }
});

test('products and areas CRUD, snapshot export and import', async () => {
  const { server, admin } = await start();
  try {
    await admin.login('admin', ADMIN.password);
    const p = await admin.call('POST', '/products', { code: 'NEW-1', description: 'New thing', unitsPerBox: 6 });
    assert.equal(p.status, 201);
    const wh = (await admin.call('GET', '/warehouses')).body.data[0];
    const pl = await admin.call('POST', '/placements', { warehouseId: wh.id, x: 5, y: 5, productId: p.body.id });
    assert.equal((await admin.call('PUT', `/placements/${pl.body.id}`, { boxes: 3 })).status, 400);
    await admin.call('POST', '/movements', { type: 'receipt', to: pl.body.id, qty: 3 });
    const snap = await admin.call('GET', '/export');
    assert.equal((await admin.call('POST', '/import', snap.body)).status, 200);
    assert.equal((await admin.call('GET', '/inventory/NEW-1')).body.boxes, 3);
    assert.equal((await admin.call('DELETE', '/products/NEW-1')).status, 409);
  } finally { server.close(); }
});

test('demo mode: public demo accounts that visitors cannot break', async () => {
  const { server, client } = await start({ demoMode: true, adminPassword: '' });
  try {
    const st = await client().call('GET', '/auth/status');
    assert.deepEqual(st.body.demo.accounts.map((a) => a.username), ['admin', 'worker']);
    const admin = client();
    const [a, w] = DEMO_ACCOUNTS;
    assert.equal((await admin.login(a.username, a.password)).body.user.mustChangePassword, false);
    const users = (await admin.call('GET', '/users')).body.data;
    const worker = users.find((u) => u.username === w.username);
    assert.equal((await admin.call('DELETE', `/users/${worker.id}`)).body.error.code, 'demo_protected');
    assert.equal((await admin.call('PUT', `/users/${worker.id}`, { password: 'Hijack-Attempt-1' })).status, 403);
    assert.equal((await admin.call('POST', '/auth/password', { current: a.password, password: 'Hijack-Attempt-2' })).status, 403);
    assert.equal((await admin.call('POST', '/reset', { demo: false })).status, 403);
    assert.equal((await admin.call('POST', '/import', {})).status, 403);
    assert.equal((await admin.call('POST', '/reset', { demo: true })).status, 200);
  } finally { server.close(); }
});
