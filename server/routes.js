// REST API v1. Each handler gets { req, params, body, query, actor } and returns a JSON value,
// [status, value], or a special object ({ csv }, { csvText }, { download }, { setCookie }).
import * as M from '../public/shared/model.js';

const force = (query) => query.get('force') === 'true';
const listOut = (data, query, csv) => (query.get('format') === 'csv' ? { csv } : { data });
const notFound = (what) => new M.ModelError(`${what} not found`, 404, 'not_found');

export function authRoutes(route, { auth, audit, cfg, cookieFor, clearCookie, loginLimiter, ipLimiter, ipOf, demoAccounts }) {
  route('GET', '/api/v1/auth/status', ({ actor }) => ({
    user: actor?.kind === 'session' ? actor.user : null,
    csrfToken: actor?.kind === 'session' ? actor.csrf : null,
    demo: cfg.demoMode ? { accounts: demoAccounts } : null,
  }));

  route('POST', '/api/v1/auth/login', async ({ req, body }) => {
    const ip = ipOf(req);
    const uname = String(body.username || '').trim().toLowerCase();
    const key = `${ip}|${uname}`;
    const wait = loginLimiter.blocked(key) || ipLimiter.hit(ip);
    if (wait) {
      await audit.log('login.blocked', { username: uname, ip });
      throw Object.assign(new M.ModelError(`Too many sign-in attempts. Try again in ${Math.ceil(wait / 60)} minute(s).`, 429, 'rate_limited'), { retryAfter: wait });
    }
    loginLimiter.hit(key); // counted before the check, so attempts sent in parallel can't slip past the limit
    try {
      const { token, csrf, user } = await auth.login(uname, body.password, { ip, ua: req.headers['user-agent'] });
      loginLimiter.reset(key);
      await audit.log('login.success', { username: user.username, ip });
      return { user, csrfToken: csrf, setCookie: cookieFor(req, token) };
    } catch (e) {
      if (e.code === 'bad_credentials') await audit.log('login.failure', { username: uname, ip });
      throw e;
    }
  });

  route('POST', '/api/v1/auth/logout', async ({ req, actor, token }) => {
    await auth.logout(token);
    if (actor?.kind === 'session') await audit.log('logout', { username: actor.user.username, ip: ipOf(req) });
    return { ok: true, setCookie: clearCookie(req) };
  });

  route('POST', '/api/v1/auth/password', async ({ req, body, actor }) => {
    if (actor?.kind !== 'session') throw new M.ModelError('Sign in first', 401, 'login_required');
    const ip = ipOf(req);
    const { token, csrf, user } = await auth.changeOwnPassword(actor, body.current, body.password, { ip, ua: req.headers['user-agent'] });
    await audit.log('password.changed', { username: user.username, ip });
    return { user, csrfToken: csrf, setCookie: cookieFor(req, token) };
  });

  /* accounts: admins only (enforced in app.js) */
  route('GET', '/api/v1/users', async () => ({ data: await auth.listUsers() }));
  route('POST', '/api/v1/users', async ({ body, actor }) => {
    const u = await auth.createUser({ username: body.username, name: body.name, password: body.password, role: body.role, mustChangePassword: body.mustChangePassword !== false });
    await audit.log('user.created', { by: actor.user.username, username: u.username, role: u.role });
    return [201, u];
  });
  route('PUT', '/api/v1/users/:id', async ({ params, body, actor }) => {
    const u = await auth.updateUser(params.id, { name: body.name, role: body.role, password: body.password });
    await audit.log(body.password ? 'user.password_reset' : 'user.updated', { by: actor.user.username, username: u.username });
    return u;
  });
  route('DELETE', '/api/v1/users/:id', async ({ params, actor }) => {
    const r = await auth.deleteUser(params.id, actor.user.id);
    await audit.log('user.deleted', { by: actor.user.username, id: params.id });
    return r;
  });

  /* API tokens for the ERP / scripts: admins only */
  route('GET', '/api/v1/tokens', async () => ({ data: await auth.listTokens() }));
  route('POST', '/api/v1/tokens', async ({ body, actor }) => {
    const t = await auth.createToken({ name: body.name, scope: body.scope }, actor.user);
    await audit.log('token.created', { by: actor.user.username, name: t.name, scope: t.scope });
    return [201, t];
  });
  route('DELETE', '/api/v1/tokens/:id', async ({ params, actor }) => {
    const r = await auth.revokeToken(params.id);
    await audit.log('token.revoked', { by: actor.user.username, id: params.id });
    return r;
  });

  route('GET', '/api/v1/audit', async ({ query }) => ({ data: await audit.tail(Math.min(Number(query.get('limit')) || 200, 1000)) }));
}

export function dataRoutes(route, { db, mutate, replace, notifyWebhook, cfg }) {
  route('GET', '/api/v1/health', async () => {
    await db.ping(); // answers 503 if the database is unreachable
    return { ok: true, schemaVersion: M.SCHEMA_VERSION, revision: db.state.revision, demo: cfg.demoMode };
  });

  // Everything the UI needs in one call. `movements` = how many recent ledger rows to include.
  route('GET', '/api/v1/snapshot', ({ query }) => {
    const n = Math.min(Number(query.get('movements') ?? 200) || 0, 5000);
    const s = db.state;
    return { ...s, movements: n ? s.movements.slice(-n) : [] };
  });
  route('GET', '/api/v1/search', ({ query }) => M.search(db.state, query.get('q') || '', { limit: Math.min(Number(query.get('limit') || 20), 100) }));

  /* box defaults */
  route('GET', '/api/v1/box-types', () => ({ data: db.state.boxTypes }));
  route('POST', '/api/v1/box-types', async ({ body }) => [201, await mutate('boxTypes', (s) => M.createBoxType(s, body))]);
  route('PUT', '/api/v1/box-types/:id', ({ params, body }) => mutate('boxTypes', (s) => M.updateBoxType(s, params.id, body)));
  route('DELETE', '/api/v1/box-types/:id', ({ params }) => mutate('boxTypes', (s) => M.deleteBoxType(s, params.id)));

  /* products (`:ref` = app id or product code) */
  route('GET', '/api/v1/products', ({ query }) => {
    const q = M.normText(query.get('q') || '');
    return listOut(db.state.products.filter((p) => !q || M.normText(`${p.code} ${p.description} ${p.barcode} ${p.category}`).includes(q)), query, 'products');
  });
  route('GET', '/api/v1/products/:ref', ({ params }) => M.findProduct(db.state, params.ref) || (() => { throw notFound('Product'); })());
  route('POST', '/api/v1/products', async ({ body }) => [201, await mutate('products', (s) => M.createProduct(s, body))]);
  route('PUT', '/api/v1/products/:ref', ({ params, body }) => mutate('products', (s) => M.updateProduct(s, params.ref, body)));
  route('DELETE', '/api/v1/products/:ref', ({ params }) => mutate('products', (s) => M.deleteProduct(s, params.ref)));

  /* warehouses + floors (`:id` = id or warehouse code) */
  route('GET', '/api/v1/warehouses', () => ({ data: db.state.warehouses }));
  route('GET', '/api/v1/warehouses/:id', ({ params }) => M.findWarehouse(db.state, params.id) || (() => { throw notFound('Warehouse'); })());
  route('POST', '/api/v1/warehouses', async ({ body }) => [201, await mutate('warehouses', (s) => M.createWarehouse(s, body))]);
  route('PUT', '/api/v1/warehouses/:id', ({ params, body }) => mutate('warehouses', (s) => M.updateWarehouse(s, params.id, body)));
  route('DELETE', '/api/v1/warehouses/:id', ({ params, query }) => mutate('warehouses', (s) => M.deleteWarehouse(s, params.id, { force: force(query) })));
  route('POST', '/api/v1/warehouses/:id/floors', async ({ params, body }) => [201, await mutate('floors', (s) => M.addFloor(s, params.id, body))]);
  route('DELETE', '/api/v1/warehouses/:id/floors/:floorId', ({ params, query }) => mutate('floors', (s) => M.deleteFloor(s, params.id, params.floorId, { force: force(query) })));
  route('GET', '/api/v1/warehouses/:id/inventory', ({ params }) => {
    const w = M.findWarehouse(db.state, params.id);
    if (!w) throw notFound('Warehouse');
    return { warehouseId: w.id, warehouseCode: w.code, revision: db.state.revision, lastSeq: db.state.lastSeq, generatedAt: new Date().toISOString(), data: M.inventory(db.state, { warehouseId: w.id }) };
  });

  /* box areas, doors, settings */
  route('GET', '/api/v1/placements', ({ query }) => {
    const wh = query.get('warehouse') ? M.findWarehouse(db.state, query.get('warehouse')) : null;
    return listOut(db.state.placements.filter((p) => !wh || p.warehouseId === wh.id).map((p) => ({ ...p, code: M.locationCode(db.state, p) })), query, 'locations');
  });
  route('GET', '/api/v1/placements/:id', ({ params }) => {
    const p = M.findPlacement(db.state, params.id);
    if (!p) throw notFound('Box area');
    return { ...p, code: M.locationCode(db.state, p) };
  });
  route('POST', '/api/v1/placements', async ({ body }) => [201, await mutate('placements', (s) => M.createPlacement(s, body))]);
  route('POST', '/api/v1/placements/move', ({ body }) => mutate('placements', (s) => M.movePlacements(s, body)));
  route('PUT', '/api/v1/placements/:id', ({ params, body }) => mutate('placements', (s) => M.updatePlacement(s, params.id, body)));
  route('DELETE', '/api/v1/placements/:id', ({ params, query }) => mutate('placements', (s) => M.deletePlacement(s, params.id, { force: force(query) })));
  route('GET', '/api/v1/doors', ({ query }) => ({ data: M.doorsOf(db.state).filter((d) => !query.get('warehouse') || d.warehouseId === M.findWarehouse(db.state, query.get('warehouse'))?.id) }));
  route('POST', '/api/v1/doors', async ({ body }) => [201, await mutate('doors', (s) => M.createDoor(s, body))]);
  route('PUT', '/api/v1/doors/:id', ({ params, body }) => mutate('doors', (s) => M.updateDoor(s, params.id, body)));
  route('DELETE', '/api/v1/doors/:id', ({ params }) => mutate('doors', (s) => M.deleteDoor(s, params.id)));
  route('PUT', '/api/v1/settings', ({ body }) => mutate('settings', (s) => M.updateSettings(s, body)));

  /* inventory: always derived from the map */
  route('GET', '/api/v1/inventory', ({ query }) => {
    if (query.get('format') === 'csv') return { csv: query.get('by') === 'warehouse' ? 'warehouse-inventory' : 'inventory' };
    const meta = { revision: db.state.revision, lastSeq: db.state.lastSeq, generatedAt: new Date().toISOString() };
    if (query.get('by') === 'warehouse') return { ...meta, data: M.warehouseSummary(db.state) };
    const wh = query.get('warehouse') ? M.findWarehouse(db.state, query.get('warehouse')) : null;
    if (query.get('warehouse') && !wh) throw notFound('Warehouse');
    let data = M.inventory(db.state, { warehouseId: wh?.id });
    if (query.get('belowReorder') === 'true') data = data.filter((i) => i.belowReorder);
    return { ...meta, data };
  });
  route('GET', '/api/v1/inventory/:ref', ({ params }) => {
    const p = M.findProduct(db.state, params.ref);
    const item = p && M.inventory(db.state).find((i) => i.productId === p.id);
    if (!item) throw notFound('Product');
    return item;
  });

  /* movement ledger: incremental sync with ?since=<lastSeq>; posting is all-or-nothing and idempotent */
  route('GET', '/api/v1/movements', ({ query }) => {
    if (query.get('format') === 'csv') return { csv: 'movements' };
    const since = Number(query.get('since') || 0);
    const limit = Math.min(Math.max(Number(query.get('limit') || 500), 1), 5000);
    const prod = query.get('product') ? M.findProduct(db.state, query.get('product')) : null;
    const wh = query.get('warehouse') ? M.findWarehouse(db.state, query.get('warehouse')) : null;
    const all = db.state.movements.filter((m) => m.seq > since && (!prod || m.productId === prod.id) && (!wh || m.fromWarehouseId === wh.id || m.toWarehouseId === wh.id));
    const data = all.slice(0, limit);
    return { data, nextSince: data.length ? data[data.length - 1].seq : since, hasMore: all.length > limit, lastSeq: db.state.lastSeq };
  });
  route('POST', '/api/v1/movements', async ({ body, req, actor }) => {
    const list = Array.isArray(body.movements) ? body.movements : [body];
    if (list.length > 1000) throw new M.ModelError('At most 1000 movements per request', 413, 'too_large');
    const idem = req.headers['idempotency-key'];
    if (idem && list.length === 1 && !list[0].externalId) list[0].externalId = String(idem).slice(0, 100);
    for (const m of list) m.user = actor.user.username; // who made the change, from the session or token
    const created = await mutate('movements', (s) => M.applyMovements(s, list));
    notifyWebhook(created.filter((m) => !m.duplicate));
    return [201, Array.isArray(body.movements) ? { data: created } : created[0]];
  });

  /* export / import */
  route('GET', '/api/v1/export', ({ query }) => ((query.get('format') || 'json') === 'csv' ? { csv: query.get('dataset') || 'inventory' } : { download: M.exportSnapshot(db.state) }));
  const demoGuard = (what) => { if (cfg.demoMode) throw new M.ModelError(`${what} is turned off in the demo`, 403, 'demo_protected'); };
  route('POST', '/api/v1/import', async ({ body }) => {
    demoGuard('Replacing all data');
    const next = await replace('import', () => M.importSnapshot(body));
    return { ok: true, revision: next.revision, products: next.products.length, warehouses: next.warehouses.length, placements: next.placements.length };
  });
  route('POST', '/api/v1/import/stock', async ({ body }) => [201, await mutate('import', (s) => M.importStock(s, body))]);
  route('GET', '/api/v1/import/stock/template', () => ({ csvText: M.stockCsvTemplate() }));
  route('GET', '/api/v1/unmapped', () => ({ data: M.unmappedSummary(db.state).map((w) => ({ ...w, entries: w.entries.map((p) => M.describePlacement(db.state, p)) })) }));

  route('POST', '/api/v1/reset', async ({ body }) => {
    if (body.demo === false) demoGuard('Wiping all data');
    const next = await replace('reset', body.demo === false ? M.emptyState : M.demoState);
    return { ok: true, revision: next.revision };
  });
}
