// Data store for the web app.
// Server mode: talks to the REST API and listens to /api/v1/events so every open
// browser sees changes live. Local mode (no server reachable, e.g. opened as static
// files): the same model runs in the browser and is saved in localStorage.
import * as M from '../shared/model.js';

const LOCAL_KEY = 'warehousemapper.state.v2';

// op name -> REST call. Argument order matches the model functions (minus the state).
const REST = {
  createBoxType: (d) => ['POST', '/box-types', d],
  updateBoxType: (id, d) => ['PUT', `/box-types/${enc(id)}`, d],
  deleteBoxType: (id) => ['DELETE', `/box-types/${enc(id)}`],
  createProduct: (d) => ['POST', '/products', d],
  updateProduct: (id, d) => ['PUT', `/products/${enc(id)}`, d],
  deleteProduct: (id) => ['DELETE', `/products/${enc(id)}`],
  createWarehouse: (d) => ['POST', '/warehouses', d],
  updateWarehouse: (id, d) => ['PUT', `/warehouses/${enc(id)}`, d],
  deleteWarehouse: (id, o = {}) => ['DELETE', `/warehouses/${enc(id)}?force=${!!o.force}`],
  addFloor: (id, d) => ['POST', `/warehouses/${enc(id)}/floors`, d],
  deleteFloor: (id, fid, o = {}) => ['DELETE', `/warehouses/${enc(id)}/floors/${enc(fid)}?force=${!!o.force}`],
  createPlacement: (d) => ['POST', '/placements', d],
  updatePlacement: (id, d) => ['PUT', `/placements/${enc(id)}`, d],
  movePlacements: (d) => ['POST', '/placements/move', d],
  deletePlacement: (id, o = {}) => ['DELETE', `/placements/${enc(id)}?force=${!!o.force}`],
  applyMovements: (list) => ['POST', '/movements', { movements: list }],
  importStock: (payload) => ['POST', '/import/stock', payload],
  createDoor: (d) => ['POST', '/doors', d],
  updateDoor: (id, d) => ['PUT', `/doors/${enc(id)}`, d],
  deleteDoor: (id) => ['DELETE', `/doors/${enc(id)}`],
  updateSettings: (d) => ['PUT', '/settings', d],
};
const enc = encodeURIComponent;

export class Store extends EventTarget {
  constructor() {
    super();
    this.mode = 'local';
    this.state = null;
    this.status = 'connecting';
    this.csrf = '';
    this.user = null;
  }

  async init() {
    try {
      const ctl = new AbortController();
      const t = setTimeout(() => ctl.abort(), 2500);
      const res = await fetch('api/v1/health', { signal: ctl.signal });
      clearTimeout(t);
      if (!res.ok) throw new Error('no api');
      this.mode = 'server';
      const st = await fetch('api/v1/auth/status', { cache: 'no-store' }).then((r) => r.json()).catch(() => ({}));
      if (!st.user || st.user.mustChangePassword) return this.toLogin();
      this.user = st.user;
      this.csrf = st.csrfToken || '';
      this.demo = st.demo || null;
      await this.refresh();
      this.listen();
    } catch (e) {
      if (e && e.code === 'unauthorized') throw e;
      this.mode = 'local';
      this.loadLocal();
    }
  }

  /* ----------------------------- server ----------------------------- */
  async api(method, path, body) {
    const headers = { 'content-type': 'application/json' };
    if (method !== 'GET') headers['x-csrf-token'] = this.csrf; // the session's anti-CSRF token
    const res = await fetch(`api/v1${path}`, { method, headers, credentials: 'same-origin', body: body === undefined ? undefined : JSON.stringify(body) });
    if (res.status === 401) return this.toLogin();
    const isJson = (res.headers.get('content-type') || '').includes('json');
    const data = isJson ? await res.json() : await res.text();
    if (res.status === 403 && data?.error?.code === 'password_change_required') return this.toLogin();
    if (data && data.csrfToken) this.csrf = data.csrfToken; // rotated after a password change
    if (!res.ok) {
      const err = new Error(data?.error?.message || `Request failed (${res.status})`);
      err.code = data?.error?.code;
      throw err;
    }
    return data;
  }

  /** Session missing or expired: go to the sign-in page. */
  async toLogin() {
    location.replace('login.html');
    return new Promise(() => {});
  }

  async logout() {
    await fetch('api/v1/auth/logout', { method: 'POST', headers: { 'x-csrf-token': this.csrf } }).catch(() => {});
    location.replace('login.html');
  }

  async refresh() {
    this.state = await this.api('GET', '/snapshot?movements=300');
    this.setStatus('live');
    this.emit();
  }

  listen() {
    if (!window.EventSource) return;
    const es = new EventSource('api/v1/events');
    es.addEventListener('change', (ev) => {
      const { revision } = JSON.parse(ev.data);
      if (!this.state || revision > this.state.revision) this.refresh().catch(() => {});
    });
    es.addEventListener('reload', () => location.reload());
    es.addEventListener('hello', (ev) => {
      this.setStatus('live');
      const { revision, bootId, liveReload } = JSON.parse(ev.data);
      // In live-reload mode a restarted server (code change) means fresh code: reload the page.
      if (liveReload && this.bootId && bootId !== this.bootId) return location.reload();
      this.bootId = bootId;
      if (this.state && revision !== this.state.revision) this.refresh().catch(() => {});
    });
    es.onerror = () => this.setStatus('down');
  }

  /* ----------------------------- local ------------------------------ */
  loadLocal() {
    let s = null;
    try { s = JSON.parse(localStorage.getItem(LOCAL_KEY)); } catch { s = null; }
    this.state = s && s.schemaVersion === M.SCHEMA_VERSION ? s : M.demoState();
    M.removeEmptyAreas(this.state);
    this.saveLocal();
    this.setStatus('local');
    if (window.BroadcastChannel) {
      this.channel = new BroadcastChannel('warehousemapper');
      this.channel.onmessage = () => { this.loadLocalQuiet(); };
    }
    this.emit();
  }

  loadLocalQuiet() {
    try { this.state = JSON.parse(localStorage.getItem(LOCAL_KEY)); this.emit(); } catch { /* ignore */ }
  }

  saveLocal() {
    localStorage.setItem(LOCAL_KEY, JSON.stringify(this.state));
    this.channel?.postMessage('changed');
  }

  /* ----------------------------- common ----------------------------- */
  setStatus(s) {
    this.status = s;
    this.dispatchEvent(new Event('status'));
  }

  emit() { this.dispatchEvent(new Event('change')); }

  /** Runs a model operation; returns its result. Throws Error with a readable message. */
  async run(op, ...args) {
    if (this.mode === 'server') {
      const [method, path, body] = REST[op](...args);
      const out = await this.api(method, path, body);
      await this.refresh();
      return op === 'applyMovements' ? out.data : out;
    }
    const draft = M.clone(this.state);
    const out = M[op](draft, ...args);
    this.state = draft;
    this.saveLocal();
    this.emit();
    return out;
  }

  move(movement) { return this.run('applyMovements', [movement]).then((r) => r[0]); }

  async exportJson() {
    return this.mode === 'server' ? this.api('GET', '/export') : M.exportSnapshot(this.state);
  }

  async exportCsv(dataset) {
    if (this.mode !== 'server') return M.exportCsv(this.state, dataset);
    const res = await fetch(`api/v1/export?format=csv&dataset=${enc(dataset)}`);
    if (res.status === 401) return this.toLogin();
    if (!res.ok) throw new Error('Export failed');
    return res.text();
  }

  async importSnapshot(snap) {
    if (this.mode === 'server') { await this.api('POST', '/import', snap); return this.refresh(); }
    this.state = M.importSnapshot(snap);
    this.saveLocal();
    this.emit();
  }

  async reset(demo = true) {
    if (this.mode === 'server') { await this.api('POST', '/reset', { demo }); return this.refresh(); }
    this.state = demo ? M.demoState() : M.emptyState();
    this.saveLocal();
    this.emit();
  }
}
