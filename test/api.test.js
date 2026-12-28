import nodeTest from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import pg from 'pg';
import { createServer, DEMO_ACCOUNTS } from '../server/app.js';

// These tests need a real PostgreSQL. `npm test` starts a temporary one in Docker, or set
// TEST_DATABASE_URL to a server where the user may create databases.
const TEST_URL = process.env.TEST_DATABASE_URL;
const test = (name, fn) => nodeTest(name, { skip: TEST_URL ? false : 'needs PostgreSQL: start Docker or set TEST_DATABASE_URL' }, fn);

const ADMIN = { username: 'admin', password: 'Correct-Horse-42' };

async function sql(url, text, params) {
  const c = new pg.Client({ connectionString: url });
  await c.connect();
  try { return (await c.query(text, params)).rows; } finally { await c.end(); }
}

/** Starts a server on a random port with its own database, or on `databaseUrl` if given. */
async function start({ databaseUrl, ...opts } = {}) {
  const name = `wmp_test_${crypto.randomBytes(6).toString('hex')}`;
  const url = new URL(databaseUrl || TEST_URL);
  if (!databaseUrl) {
    await sql(TEST_URL, `CREATE DATABASE ${name}`);
    url.pathname = `/${name}`;
  }
  const { server, db, close: stop } = await createServer({ databaseUrl: url.href, quiet: true, seedDemo: true, adminPassword: ADMIN.password, ...opts });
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
  const close = async () => {
    await stop();
    if (!databaseUrl) await sql(TEST_URL, `DROP DATABASE ${name} WITH (FORCE)`);
  };
  return { origin, client, admin, db, stop, close, databaseUrl: url.href };
}

test('first boot creates the admin; the API needs a session or token', async () => {
  const { close, client, admin, databaseUrl } = await start();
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
    const stored = JSON.stringify([await sql(databaseUrl, 'SELECT * FROM users'), await sql(databaseUrl, 'SELECT * FROM sessions')]);
    assert.ok(stored.includes('admin'));
    assert.ok(!stored.includes(ADMIN.password));
    assert.ok(!stored.includes(admin.cookie.split('=')[1]));
  } finally { await close(); }
});

test('generated admin password must be changed at first sign-in', async () => {
  const logs = [];
  const orig = console.log;
  console.log = (m) => logs.push(String(m));
  let s;
  try { s = await start({ adminPassword: '', quiet: false }); } finally { console.log = orig; }
  const { close, admin } = s;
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
  } finally { await close(); }
});

test('only accounts made by an admin can sign in; roles and resets', async () => {
  const { close, client, admin } = await start();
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
  } finally { await close(); }
});

test('CSRF, cross-site requests, sign-out and page protection', async () => {
  const { close, origin, client, admin } = await start();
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
  } finally { await close(); }
});

test('sign-in attempts are rate limited', async () => {
  const { close, client } = await start();
  try {
    const c = client();
    for (let i = 0; i < 5; i++) assert.equal((await c.login('admin', `wrong-${i}-password`)).status, 401);
    const r = await c.login('admin', ADMIN.password); // right password, but locked
    assert.equal(r.status, 429);
    assert.ok(Number(r.headers.get('retry-after')) > 0);
  } finally { await close(); }
});

test('ERP flow with an API token: read, post an idempotent movement, sync the ledger', async () => {
  const { close, client, admin } = await start();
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
  } finally { await close(); }
});

test('several areas move in one request', async () => {
  const { close, admin } = await start();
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
  } finally { await close(); }
});

test('products and areas CRUD, snapshot export and import', async () => {
  const { close, admin } = await start();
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
  } finally { await close(); }
});

test('demo mode: public demo accounts that visitors cannot break', async () => {
  const { close, client } = await start({ demoMode: true, adminPassword: '' });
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
  } finally { await close(); }
});

/** Every kind of change, so the tests below cover every table. */
async function makeChanges(admin) {
  const ok = async (method, p, body) => {
    const r = await admin.call(method, p, body);
    assert.ok(r.status < 300, `${method} ${p}: ${JSON.stringify(r.body)}`);
    return r.body;
  };
  const box = await ok('POST', '/box-types', { name: 'Crate', width: 0.333, depth: 0.1, height: 0.7 });
  const p = await ok('POST', '/products', { code: 'NANDU-1', description: "O'Brien \"ñ\" 📦", unitsPerBox: 6, boxTypeId: box.id, weightKg: 0.1 });
  const wh = await ok('POST', '/warehouses', { code: 'east', name: 'East', width: 20.5, length: 12, floors: [{ name: 'One' }, { name: 'Two', width: 8 }] });
  const fl = await ok('POST', `/warehouses/${wh.id}/floors`, { name: 'Three' });
  const a = await ok('POST', '/placements', { warehouseId: wh.id, x: 1, y: 1, productId: p.id, quantity: 9, boxTypeId: box.id });
  const b = await ok('POST', '/placements', { warehouseId: wh.id, floorId: fl.id, x: 1.234, y: 2 });
  const gone = await ok('POST', '/placements', { warehouseId: wh.id, x: 4, y: 4, productId: p.id, quantity: 2 });
  await ok('POST', '/movements', { type: 'transfer', from: a.id, to: b.id, qty: 4, externalId: 'x-1' });
  await ok('POST', '/movements', { type: 'issue', from: gone.id, qty: 2 }); // empties the area, so it is removed
  await ok('PUT', `/placements/${a.id}`, { x: 3, note: 'near the door' });
  const door = await ok('POST', '/doors', { warehouseId: wh.id, floorId: fl.id, x: 2, y: 0 });
  await ok('PUT', `/doors/${door.id}`, { width: 2 });
  await ok('PUT', '/settings', { doorColor: '#123456' });
  await ok('POST', '/import/stock', { csv: 'Product Code,Product Description,Quantity,Warehouse\nCSV-1,From CSV,7,EAST' });
  await ok('DELETE', `/box-types/${box.id}`); // products and areas that used it lose the reference
  await ok('DELETE', '/warehouses/NORTH?force=true');
  return { a, b, p, wh };
}

test('a restart gives back exactly the same data, sessions and security log', async () => {
  const one = await start();
  let two;
  try {
    await one.admin.login('admin', ADMIN.password);
    await makeChanges(one.admin);
    const before = structuredClone(one.db.state);
    await one.stop();
    two = await start({ databaseUrl: one.databaseUrl });
    assert.deepEqual(two.db.state, before);
    const again = two.client({ cookie: one.admin.cookie });
    assert.equal((await again.call('GET', '/snapshot')).status, 200);
    assert.ok((await again.call('GET', '/audit')).body.data.some((e) => e.event === 'login.success'));
  } finally { await two?.close(); await one.close().catch(() => {}); }
});

test('an exported snapshot can be imported into another installation', async () => {
  const one = await start();
  const two = await start({ seedDemo: false });
  try {
    for (const s of [one, two]) await s.admin.login('admin', ADMIN.password);
    await makeChanges(one.admin);
    const { body } = await one.admin.call('GET', '/export');
    assert.equal((await two.admin.call('POST', '/import', body)).status, 200);
    const inventory = async (s) => (await s.admin.call('GET', '/inventory')).body.data
      .map((i) => [i.productId, i.code, i.units, i.locations.map((l) => [l.code, l.boxes])]);
    assert.deepEqual(await inventory(two), await inventory(one));
    assert.equal(two.db.state.movements.length, one.db.state.movements.length);
  } finally { await one.close(); await two.close(); }
});

test('a change the database refuses leaves no trace', async () => {
  const { close, admin, db, databaseUrl } = await start();
  try {
    await admin.login('admin', ADMIN.password);
    const before = structuredClone(db.state);
    // fails on the last insert of the transaction, after the area itself has been written
    await sql(databaseUrl, 'ALTER TABLE movements ADD CONSTRAINT no_more CHECK (seq <= 0) NOT VALID');
    const wh = before.warehouses[0];
    const r = await admin.call('POST', '/placements', { warehouseId: wh.id, productId: before.products[0].id, quantity: 1 });
    assert.equal(r.status, 409);
    assert.deepEqual(db.state, before);
    assert.equal((await sql(databaseUrl, 'SELECT count(*)::int AS n FROM placements'))[0].n, before.placements.length);
    assert.equal((await sql(databaseUrl, 'SELECT revision::int AS n FROM app_state'))[0].n, before.revision);
    // text PostgreSQL can't store is the caller's mistake, not a server error
    assert.equal((await admin.call('POST', '/products', { code: 'NUL', description: 'a\0b' })).status, 400);
    assert.equal((await admin.call('POST', '/products', { code: 'DATE', description: 'x', createdAt: 'infinity' })).status, 400);
    await assert.rejects(sql(databaseUrl, 'DELETE FROM movements'), /append-only/);
  } finally { await close(); }
});

test('changes sent at the same time are all kept', async () => {
  const { close, admin, db } = await start();
  try {
    await admin.login('admin', ADMIN.password);
    const { lastSeq } = db.state;
    const area = db.state.placements.find((p) => p.boxes);
    const boxes = area.boxes;
    const rs = await Promise.all(Array.from({ length: 25 }, () => admin.call('POST', '/movements', { type: 'receipt', to: area.id, qty: 1 })));
    assert.ok(rs.every((r) => r.status === 201));
    assert.equal(db.state.placements.find((p) => p.id === area.id).boxes, boxes + 25);
    assert.deepEqual(rs.map((r) => r.body.seq).sort((a, b) => a - b), Array.from({ length: 25 }, (_, i) => lastSeq + 1 + i));
  } finally { await close(); }
});

test('two servers on one database never overwrite each other', async () => {
  const one = await start();
  const two = await start({ databaseUrl: one.databaseUrl });
  try {
    await one.admin.login('admin', ADMIN.password);
    await two.admin.login('admin', ADMIN.password);
    assert.equal((await one.admin.call('POST', '/products', { code: 'ONE', description: 'one' })).status, 201);
    assert.equal((await two.admin.call('POST', '/products', { code: 'TWO', description: 'two' })).status, 201);
    assert.deepEqual(two.db.state.products.slice(-2).map((p) => p.code), ['ONE', 'TWO']);
  } finally { await two.close(); await one.close(); }
});

test('sign-in limit holds when attempts arrive together', async () => {
  const { close, client } = await start();
  try {
    const rs = await Promise.all(Array.from({ length: 12 }, () => client().login('admin', 'wrong-password-1')));
    assert.equal(rs.filter((r) => r.status === 401).length, 5);
    assert.equal(rs.filter((r) => r.status === 429).length, 7);
  } finally { await close(); }
});

test('survives losing its database connections', async () => {
  const { close, admin, databaseUrl } = await start();
  try {
    await admin.login('admin', ADMIN.password);
    await sql(databaseUrl, 'SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid()');
    await new Promise((r) => setTimeout(r, 100));
    assert.equal((await admin.call('POST', '/products', { code: 'BACK', description: 'again' })).status, 201);
  } finally { await close(); }
});
