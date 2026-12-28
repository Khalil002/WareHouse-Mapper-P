/**
 * WarehouseMapper core model (shared by the Node server and the browser's offline mode).
 *
 * Concepts
 *  - boxTypes:   reusable box defaults (width x depth x height, metres) shown in the sidebar.
 *  - products:   reusable product list. Each has an app-generated `id`, a user-entered `code`
 *                (box code) and a `description` (e.g. "Umbrellas"). Searchable by code or description.
 *  - warehouses: each with one or more floors.
 *  - placements: rectangular "box areas" placed on a floor. An area stands for the combined
 *                volume of all its boxes (one product): footprint `width` x `depth`, and a
 *                height derived from quantity x box volume / footprint. Areas may overlap.
 *  - movements:  append-only ledger. The ONLY way a box count changes.
 *
 * Sync rule: inventory is never stored separately. On-hand = sum of `placement.boxes` per product
 * (units = boxes x product.unitsPerBox). Each change posts a movement with an increasing `seq`,
 * which an ERP can poll with `?since=<seq>`.
 */

export const SCHEMA_VERSION = 3;
export const MOVEMENT_TYPES = ['receipt', 'issue', 'transfer', 'adjustment'];

export class ModelError extends Error {
  constructor(message, status = 400, code = 'invalid_request') {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const nowIso = () => new Date().toISOString();
const round = (n, d = 3) => Math.round(n * 10 ** d) / 10 ** d;

export function uid(prefix) {
  const rnd = (globalThis.crypto && globalThis.crypto.randomUUID)
    ? globalThis.crypto.randomUUID().replace(/-/g, '').slice(0, 12)
    : Math.random().toString(36).slice(2, 14);
  return `${prefix}_${rnd}`;
}

export function clone(o) {
  return typeof structuredClone === 'function' ? structuredClone(o) : JSON.parse(JSON.stringify(o));
}

/* ------------------------------------------------------------------ */
/* Validation helpers                                                 */
/* ------------------------------------------------------------------ */

function num(v, name, { min = -Infinity, max = Infinity, int = false, def } = {}) {
  if (v === undefined || v === null || v === '') {
    if (def !== undefined) return def;
    throw new ModelError(`${name} is required`);
  }
  const n = Number(v);
  if (!Number.isFinite(n)) throw new ModelError(`${name} must be a number`);
  if (int && !Number.isInteger(n)) throw new ModelError(`${name} must be a whole number`);
  if (n < min || n > max) throw new ModelError(`${name} must be between ${min} and ${max}`);
  return n;
}

function str(v, name, { required = false, max = 200, def = '' } = {}) {
  if (v === undefined || v === null) {
    if (required) throw new ModelError(`${name} is required`);
    return def;
  }
  const s = String(v).trim();
  if (required && !s) throw new ModelError(`${name} is required`);
  if (s.length > max) throw new ModelError(`${name} is too long (max ${max})`);
  return s;
}

function notDoorColor(s, c) {
  if (c.toLowerCase() === doorColor(s).toLowerCase()) throw new ModelError('That colour is reserved for doors. Pick another one.', 400, 'reserved_color');
  return c;
}

function color(v, def) {
  const c = str(v, 'color', { def }) || def;
  if (!/^#[0-9a-fA-F]{6}$/.test(c)) throw new ModelError('color must look like #a1b2c3');
  return c.toLowerCase();
}

const CODE_RE = /^[A-Za-z0-9_]{1,16}$/;
const CODE_TEXT_RE = /^[A-Za-z0-9._\-/ ]{1,64}$/;

const touch = (state) => { state.revision = (state.revision || 0) + 1; };

/* ------------------------------------------------------------------ */
/* State                                                              */
/* ------------------------------------------------------------------ */

export const DEFAULT_DOOR_COLOR = '#facc15';
export const doorColor = (s) => s.settings?.doorColor || DEFAULT_DOOR_COLOR;
export const doorsOf = (s) => s.doors || (s.doors = []);

export function emptyState() {
  return {
    schemaVersion: SCHEMA_VERSION,
    revision: 0,
    lastSeq: 0,
    boxTypes: [],
    products: [],
    warehouses: [],
    placements: [],
    doors: [],
    settings: { doorColor: DEFAULT_DOOR_COLOR },
    movements: [],
  };
}

/** Small demo so the app is not empty on first launch. */
export function demoState() {
  const s = emptyState();
  const small = createBoxType(s, { name: 'Small box', width: 0.4, depth: 0.3, height: 0.3, color: '#c8964f' });
  const medium = createBoxType(s, { name: 'Medium box', width: 0.6, depth: 0.4, height: 0.4, color: '#b07d43' });
  const pallet = createBoxType(s, { name: 'Pallet', width: 1.2, depth: 0.8, height: 1.0, color: '#8a6a45' });

  const tape = createProduct(s, { code: 'TAPE-48', description: 'Packing tape 48mm', unitsPerBox: 36, boxTypeId: small.id, color: '#4f8fc8', reorderPoint: 4, category: 'Packaging', barcode: '7501000000017' });
  const labels = createProduct(s, { code: 'LBL-4X6', description: 'Thermal labels 4x6', unitsPerBox: 10, boxTypeId: small.id, color: '#d9d4c7', reorderPoint: 3, category: 'Labels', barcode: '7501000000024' });
  const gloves = createProduct(s, { code: 'GLV-M', description: 'Work gloves size M', unitsPerBox: 24, boxTypeId: medium.id, color: '#5aa469', reorderPoint: 4, category: 'Safety', barcode: '7501000000031' });
  const umbrellas = createProduct(s, { code: 'UMB-01', description: 'Umbrellas', unitsPerBox: 12, boxTypeId: medium.id, color: '#e07b39', reorderPoint: 6, category: 'Seasonal', barcode: '7501000000048' });
  const water = createProduct(s, { code: 'WTR-24', description: 'Bottled water 24-pack', unitsPerBox: 40, boxTypeId: pallet.id, color: '#3aa0b8', reorderPoint: 2, category: 'Beverages', barcode: '7501000000055' });

  const paper = createProduct(s, { code: 'PAP-A4', description: 'Copy paper A4 (5 reams)', unitsPerBox: 5, boxTypeId: medium.id, color: '#8e9aaf', reorderPoint: 10, category: 'Office', barcode: '7501000000062' });
  const cleaner = createProduct(s, { code: 'CLN-01', description: 'Floor cleaner 4L', unitsPerBox: 4, boxTypeId: medium.id, color: '#9b6fc4', reorderPoint: 5, category: 'Cleaning', barcode: '7501000000079' });
  const batteries = createProduct(s, { code: 'BAT-AA', description: 'AA batteries 24-pack', unitsPerBox: 20, boxTypeId: small.id, color: '#d9534f', reorderPoint: 4, category: 'Electronics', barcode: '7501000000086' });
  const cartons = createProduct(s, { code: 'CTN-M', description: 'Flat cartons, medium', unitsPerBox: 50, boxTypeId: pallet.id, color: '#a1887f', reorderPoint: 2, category: 'Packaging', barcode: '7501000000093' });
  const snacks = createProduct(s, { code: 'SNK-MIX', description: 'Snack mix variety box', unitsPerBox: 30, boxTypeId: medium.id, color: '#2e7d6b', reorderPoint: 6, category: 'Food', barcode: '7501000000109' });

  const wh = createWarehouse(s, { code: 'MAIN', name: 'Store Warehouse', width: 24, length: 16 });
  const f1 = wh.floors[0];
  const f2 = addFloor(s, wh.id, { name: '2nd floor' });
  const place = (w, floor, x, y, type, product, boxes, { cols = 1, rows = 1, ...extra } = {}) => createPlacement(s, {
    warehouseId: w.id, floorId: floor.id, x, y, boxTypeId: type.id, productId: product?.id,
    width: cols * type.width, depth: rows * type.depth, quantity: boxes, reference: 'DEMO', ...extra,
  });

  // Ground floor: four double-sided racks (1.6 m deep) with 1.6 m aisles between them, a cross
  // aisle in the middle and a staging zone by the loading doors along the front wall.
  // Every rack bay is 2.4 m wide: 2 x 2 pallets, 4 x 4 medium boxes or 6 x 5 small boxes.
  const bay = {
    pallet: { type: pallet, cols: 2, rows: 2 },
    medium: { type: medium, cols: 4, rows: 4 },
    small: { type: small, cols: 6, rows: 5 },
  };
  const racks = [
    // [y, left block (4 bays), right block (4 bays)]; each bay: [size, product, boxes]
    [1.0, [['pallet', water, 8], ['pallet', water, 6], ['pallet', cartons, 7], ['pallet', cartons, 4]],
          [['medium', paper, 64], ['medium', paper, 48], ['medium', cleaner, 40], ['medium', cleaner, 56]]],
    [4.2, [['medium', umbrellas, 56], ['medium', umbrellas, 36], ['medium', gloves, 48], ['medium', gloves, 30]],
          [['small', tape, 150], ['small', tape, 110], ['small', labels, 120], ['small', labels, 80]]],
    [7.4, [['medium', snacks, 60], ['medium', snacks, 44], ['medium', paper, 52], ['medium', cleaner, 28]],
          [['small', batteries, 140], ['small', batteries, 90], ['small', tape, 100], ['small', labels, 60]]],
    [10.6, [['pallet', water, 5], ['pallet', cartons, 8], ['pallet', water, 7], ['pallet', cartons, 3]],
           [['medium', gloves, 40], ['medium', umbrellas, 50], ['medium', snacks, 36], ['medium', paper, 24]]],
  ];
  const lefts = [1.0, 3.4, 5.8, 8.2];
  const rights = [13.0, 15.4, 17.8, 20.2];
  for (const [y, left, right] of racks) {
    [[lefts, left], [rights, right]].forEach(([xs, bays]) => bays.forEach(([size, product, boxes], i) => {
      const { type, cols, rows } = bay[size];
      place(wh, f1, xs[i], y, type, product, boxes, { cols, rows });
    }));
  }
  // staging zone by the doors: goods just received or waiting to ship
  place(wh, f1, 2.0, 13.0, pallet, water, 3);
  place(wh, f1, 4.0, 13.0, medium, umbrellas, 12, { cols: 2, rows: 2 });
  place(wh, f1, 14.0, 13.0, small, batteries, 18, { cols: 3, rows: 2 });
  createDoor(s, { warehouseId: wh.id, floorId: f1.id, x: 1.5, y: 15.7, width: 3.5, depth: 0.3, height: 3.5, label: 'D1', note: 'Loading dock 1' });
  createDoor(s, { warehouseId: wh.id, floorId: f1.id, x: 7.0, y: 15.7, width: 3.5, depth: 0.3, height: 3.5, label: 'D2', note: 'Loading dock 2' });
  createDoor(s, { warehouseId: wh.id, floorId: f1.id, x: 19.0, y: 15.7, width: 1.2, depth: 0.3, label: 'D3', note: 'Staff entrance' });

  place(wh, f2, 3, 3, small, tape, 8, { cols: 2, rows: 2 });
  place(wh, f2, 3.8, 3, small, labels, 4, { cols: 2, rows: 1 });

  const wh2 = createWarehouse(s, { code: 'NORTH', name: 'Second Warehouse', width: 14, length: 10 });
  place(wh2, wh2.floors[0], 2, 2, medium, gloves, 6, { cols: 2, rows: 2 });
  place(wh2, wh2.floors[0], 3.2, 2, medium, umbrellas, 5, { cols: 2, rows: 2 });
  return s;
}

/* ------------------------------------------------------------------ */
/* Lookups                                                            */
/* ------------------------------------------------------------------ */

const eqi = (a, b) => String(a).toUpperCase() === String(b).toUpperCase();
/** Accepts the app id or the user code. */
export const findProduct = (s, ref) => (ref ? s.products.find((p) => p.id === ref) || s.products.find((p) => eqi(p.code, ref)) : undefined);
export const findWarehouse = (s, idOrCode) => s.warehouses.find((w) => w.id === idOrCode || eqi(w.code, idOrCode));
export const findBoxType = (s, id) => s.boxTypes.find((b) => b.id === id);

/** Accepts a placement id or its human location code (e.g. MAIN-F1-A3). */
export function findPlacement(s, ref) {
  if (!ref) return undefined;
  return s.placements.find((p) => p.id === ref) || s.placements.find((p) => eqi(locationCode(s, p), ref));
}

export function getFloor(s, placementOrIds) {
  const wh = findWarehouse(s, placementOrIds.warehouseId);
  return { warehouse: wh, floor: wh?.floors.find((f) => f.id === placementOrIds.floorId) };
}

/** Boxes that are in a warehouse's inventory but not yet placed on its map (e.g. CSV imports). */
export const isMapped = (p) => Boolean(p.floorId);

/** Human-readable, stable location code: <WAREHOUSE>-F<level>-<label>, or <WAREHOUSE>-UNMAPPED-<label>. */
export function locationCode(s, p) {
  const { warehouse, floor } = getFloor(s, p);
  const wh = warehouse ? warehouse.code : '?';
  if (!isMapped(p)) return `${wh}-UNMAPPED-${p.label}`;
  return `${wh}-F${floor ? floor.level : '?'}-${p.label}`;
}

/** Footprint in metres. */
export function footprint(p) {
  return { w: p.width, d: p.depth };
}

/** Combined volume of the area's boxes, in m³. */
export function volumeOf(p) {
  return (p.boxes || 0) * p.boxWidth * p.boxDepth * p.boxHeight;
}

/** Height of the volume block: total box volume spread over the footprint. */
export function heightOf(p) {
  return volumeOf(p) / Math.max(1e-9, p.width * p.depth);
}

const EPS = 1e-6;
/** Overlapping floor rectangle of two areas, or null. */
export function overlapRect(a, b) {
  const x0 = Math.max(a.x, b.x);
  const y0 = Math.max(a.y, b.y);
  const x1 = Math.min(a.x + a.width, b.x + b.width);
  const y1 = Math.min(a.y + a.depth, b.y + b.depth);
  return x1 - x0 > EPS && y1 - y0 > EPS ? { x: x0, y: y0, w: x1 - x0, d: y1 - y0 } : null;
}

/**
 * Stacking on one floor: an area that overlaps areas placed before it sits on top of the
 * highest of them. Returns Map id -> { base, top, below: [ids], above: [ids] } (metres).
 */
export function stackLayout(placements) {
  const out = new Map();
  placements.forEach((p, i) => {
    let base = 0;
    const below = [];
    for (let j = 0; j < i; j++) {
      const q = placements[j];
      if (!overlapRect(p, q)) continue;
      below.push(q.id);
      base = Math.max(base, out.get(q.id).top);
    }
    out.set(p.id, { base, top: base + heightOf(p), below, above: [] });
    for (const id of below) out.get(id).above.push(p.id);
  });
  return out;
}

/**
 * A footprint for `qty` boxes that keeps the stack at most `maxHeight` metres high,
 * close to square and made of whole boxes.
 */
export function autoFootprint(box, qty, maxHeight = 1.6) {
  const layers = Math.max(1, Math.floor(maxHeight / box.height + 1e-9));
  const perLayer = Math.max(1, Math.ceil((qty || 1) / layers));
  const cols = Math.max(1, Math.round(Math.sqrt(perLayer * box.depth / box.width)));
  const rows = Math.ceil(perLayer / cols);
  return { width: round(cols * box.width), depth: round(rows * box.depth) };
}

/* ------------------------------------------------------------------ */
/* Box defaults                                                       */
/* ------------------------------------------------------------------ */

function normalizeBoxType(data, base = {}) {
  const pick = (k) => (data[k] !== undefined ? data[k] : base[k]);
  return {
    id: base.id || (data.id ? String(data.id) : uid('bx')),
    name: str(pick('name'), 'name', { required: true, max: 60 }),
    width: num(pick('width'), 'width', { min: 0.05, max: 20 }),
    depth: num(pick('depth'), 'depth', { min: 0.05, max: 20 }),
    height: num(pick('height'), 'height', { min: 0.05, max: 20 }),
    color: color(pick('color'), '#b8925a'),
  };
}

export function createBoxType(s, data) {
  const b = normalizeBoxType(data || {});
  if (findBoxType(s, b.id)) throw new ModelError('Box default id already exists', 409, 'conflict');
  s.boxTypes.push(b);
  touch(s);
  return b;
}

export function updateBoxType(s, id, data) {
  const i = s.boxTypes.findIndex((b) => b.id === id);
  if (i < 0) throw new ModelError('Box default not found', 404, 'not_found');
  s.boxTypes[i] = normalizeBoxType(data || {}, s.boxTypes[i]);
  touch(s);
  return s.boxTypes[i];
}

/** Placed areas keep their own copy of the dimensions, so deleting a default is always safe. */
export function deleteBoxType(s, id) {
  if (!findBoxType(s, id)) throw new ModelError('Box default not found', 404, 'not_found');
  s.boxTypes = s.boxTypes.filter((b) => b.id !== id);
  for (const p of s.products) if (p.boxTypeId === id) p.boxTypeId = '';
  for (const p of s.placements) if (p.boxTypeId === id) p.boxTypeId = '';
  touch(s);
  return { deleted: id };
}

/* ------------------------------------------------------------------ */
/* Products                                                           */
/* ------------------------------------------------------------------ */

function normalizeProduct(s, data, base = {}) {
  const pick = (k) => (data[k] !== undefined ? data[k] : base[k]);
  const code = str(pick('code'), 'code', { required: true, max: 64 });
  if (!CODE_TEXT_RE.test(code)) throw new ModelError('code may only contain letters, digits, spaces and . _ - /');
  const boxTypeId = str(pick('boxTypeId'), 'boxTypeId', { max: 40 });
  if (boxTypeId && !findBoxType(s, boxTypeId)) throw new ModelError('boxTypeId does not exist', 404, 'unknown_box_type');
  return {
    id: base.id || (data.id ? String(data.id) : uid('pr')),
    code,
    description: str(pick('description'), 'description', { required: true, max: 200 }),
    barcode: str(pick('barcode'), 'barcode', { max: 64 }),
    category: str(pick('category'), 'category', { max: 60 }),
    unitsPerBox: num(pick('unitsPerBox'), 'unitsPerBox', { min: 1, max: 1e6, int: true, def: 1 }),
    boxTypeId,
    weightKg: num(pick('weightKg'), 'weightKg', { min: 0, max: 1e5, def: 0 }),
    reorderPoint: num(pick('reorderPoint'), 'reorderPoint', { min: 0, max: 1e9, int: true, def: 0 }),
    color: notDoorColor(s, color(pick('color'), '#7a8ca3')),
    notes: str(pick('notes'), 'notes', { max: 1000 }),
    createdAt: base.createdAt || data.createdAt || nowIso(),
    updatedAt: nowIso(),
  };
}

function assertUniqueCode(s, p) {
  const clash = s.products.find((o) => o.id !== p.id && eqi(o.code, p.code));
  if (clash) throw new ModelError(`Product code ${p.code} is already used by "${clash.description}"`, 409, 'conflict');
}

export function createProduct(s, data) {
  const p = normalizeProduct(s, data || {});
  if (s.products.some((o) => o.id === p.id)) throw new ModelError('Product id already exists', 409, 'conflict');
  assertUniqueCode(s, p);
  s.products.push(p);
  touch(s);
  return p;
}

export function updateProduct(s, ref, data) {
  const old = findProduct(s, ref);
  if (!old) throw new ModelError('Product not found', 404, 'not_found');
  const next = normalizeProduct(s, { ...data, id: undefined }, old); // id is app-owned and never changes
  assertUniqueCode(s, next);
  s.products[s.products.indexOf(old)] = next;
  touch(s);
  return next;
}

export function deleteProduct(s, ref) {
  const p = findProduct(s, ref);
  if (!p) throw new ModelError('Product not found', 404, 'not_found');
  if (s.placements.some((pl) => pl.productId === p.id && pl.boxes > 0)) {
    throw new ModelError(`${p.code} still has boxes on the map. Pick or remove them first.`, 409, 'stock_exists');
  }
  s.products = s.products.filter((x) => x !== p);
  for (const pl of s.placements) if (pl.productId === p.id) pl.productId = null;
  touch(s);
  return { deleted: p.id };
}

/* ------------------------------------------------------------------ */
/* Warehouses and floors                                              */
/* ------------------------------------------------------------------ */

function newFloor(level, name, height = 4) {
  return { id: uid('fl'), level, name: name || (level === 1 ? 'Ground floor' : `Floor ${level}`), height, width: null, length: null };
}

/** A floor's own width/length; null (or missing) means it uses the warehouse's size. */
export function floorSize(wh, fl) {
  return { width: fl?.width || wh.width, length: fl?.length || wh.length, height: fl?.height || 4 };
}

function applyFloorSize(fl, f) {
  for (const k of ['width', 'length']) {
    if (f[k] === undefined) continue;
    fl[k] = f[k] === null || f[k] === '' || f[k] === 0 ? null : num(f[k], `floor ${k}`, { min: 2, max: 1000 });
  }
}

export function createWarehouse(s, data = {}) {
  const code = str(data.code, 'code', { required: true, max: 16 }).toUpperCase();
  if (!CODE_RE.test(code)) throw new ModelError('code may only contain letters, digits and _ (max 16)');
  if (findWarehouse(s, code)) throw new ModelError(`Warehouse ${code} already exists`, 409, 'conflict');
  const wh = {
    id: data.id ? String(data.id) : uid('wh'),
    code,
    name: str(data.name, 'name', { required: true, max: 80 }),
    width: num(data.width, 'width', { min: 2, max: 1000, def: 20 }),
    length: num(data.length, 'length', { min: 2, max: 1000, def: 15 }),
    floors: [],
    createdAt: nowIso(),
  };
  const floors = Array.isArray(data.floors) && data.floors.length ? data.floors : [{}];
  floors.forEach((f, i) => {
    const fl = newFloor(num(f.level, 'level', { int: true, def: i + 1 }), str(f.name, 'floor name', { max: 40 }), num(f.height, 'floor height', { min: 1, max: 50, def: 4 }));
    if (f.id) fl.id = String(f.id);
    applyFloorSize(fl, f);
    wh.floors.push(fl);
  });
  s.warehouses.push(wh);
  touch(s);
  return wh;
}

export function updateWarehouse(s, id, data = {}) {
  const wh = findWarehouse(s, id);
  if (!wh) throw new ModelError('Warehouse not found', 404, 'not_found');
  if (data.code !== undefined) {
    const code = str(data.code, 'code', { required: true, max: 16 }).toUpperCase();
    if (!CODE_RE.test(code)) throw new ModelError('code may only contain letters, digits and _ (max 16)');
    const other = findWarehouse(s, code);
    if (other && other !== wh) throw new ModelError(`Warehouse ${code} already exists`, 409, 'conflict');
    wh.code = code;
  }
  if (data.name !== undefined) wh.name = str(data.name, 'name', { required: true, max: 80 });
  if (data.width !== undefined) wh.width = num(data.width, 'width', { min: 2, max: 1000 });
  if (data.length !== undefined) wh.length = num(data.length, 'length', { min: 2, max: 1000 });
  if (Array.isArray(data.floors)) {
    for (const f of data.floors) {
      const fl = wh.floors.find((x) => x.id === f.id);
      if (!fl) continue;
      if (f.name !== undefined) fl.name = str(f.name, 'floor name', { required: true, max: 40 });
      if (f.height !== undefined) fl.height = num(f.height, 'floor height', { min: 1, max: 50 });
      applyFloorSize(fl, f);
    }
  }
  touch(s);
  return wh;
}

/** Removing boxes from the map always goes through the ledger, so the ERP sees it. */
function clearPlacements(s, placements, note, force) {
  const stocked = placements.filter((p) => p.boxes > 0);
  if (stocked.length && !force) {
    const total = stocked.reduce((n, p) => n + p.boxes, 0);
    throw new ModelError(`${total} boxes are still placed here. Pass force=true to remove them (logged as adjustments).`, 409, 'stock_exists');
  }
  for (const p of stocked) applyMovement(s, { type: 'adjustment', location: p.id, productId: p.productId, qty: -p.boxes, note });
  const ids = new Set(placements.map((p) => p.id));
  s.placements = s.placements.filter((p) => !ids.has(p.id));
}

export function deleteWarehouse(s, id, { force = false } = {}) {
  const wh = findWarehouse(s, id);
  if (!wh) throw new ModelError('Warehouse not found', 404, 'not_found');
  clearPlacements(s, s.placements.filter((p) => p.warehouseId === wh.id), `Warehouse ${wh.code} deleted`, force);
  s.warehouses = s.warehouses.filter((w) => w !== wh);
  s.doors = doorsOf(s).filter((d) => d.warehouseId !== wh.id);
  touch(s);
  return { deleted: wh.id };
}

export function addFloor(s, warehouseId, data = {}) {
  const wh = findWarehouse(s, warehouseId);
  if (!wh) throw new ModelError('Warehouse not found', 404, 'not_found');
  const level = Math.max(0, ...wh.floors.map((f) => f.level)) + 1;
  const fl = newFloor(level, str(data.name, 'name', { max: 40 }), num(data.height, 'height', { min: 1, max: 50, def: 4 }));
  applyFloorSize(fl, data);
  wh.floors.push(fl);
  touch(s);
  return fl;
}

export function deleteFloor(s, warehouseId, floorId, { force = false } = {}) {
  const wh = findWarehouse(s, warehouseId);
  if (!wh) throw new ModelError('Warehouse not found', 404, 'not_found');
  const fl = wh.floors.find((f) => f.id === floorId);
  if (!fl) throw new ModelError('Floor not found', 404, 'not_found');
  if (wh.floors.length === 1) throw new ModelError('A warehouse needs at least one floor');
  clearPlacements(s, s.placements.filter((p) => p.floorId === fl.id), `Floor ${fl.name} of ${wh.code} deleted`, force);
  wh.floors = wh.floors.filter((f) => f !== fl);
  s.doors = doorsOf(s).filter((d) => d.floorId !== fl.id);
  touch(s);
  return { deleted: fl.id };
}

/* ------------------------------------------------------------------ */
/* Placements (box areas on the map)                                  */
/* ------------------------------------------------------------------ */

function nextLabel(s, warehouseId) {
  const used = new Set(s.placements.filter((p) => p.warehouseId === warehouseId).map((p) => p.label.toUpperCase()));
  for (let n = 1; ; n++) if (!used.has(`A${n}`)) return `A${n}`;
}


const LABEL_RE = /^[A-Za-z0-9_.]{1,24}$/;

function applyPlacementFields(s, p, data, creating) {
  const has = (k) => data[k] !== undefined;
  if (has('x')) p.x = round(num(data.x, 'x', { min: -1000, max: 2000 }));
  if (has('y')) p.y = round(num(data.y, 'y', { min: -1000, max: 2000 }));
  if (has('width')) p.width = round(num(data.width, 'width', { min: 0.05, max: 1000 }));
  if (has('depth')) p.depth = round(num(data.depth, 'depth', { min: 0.05, max: 1000 }));
  if (has('boxWidth')) p.boxWidth = num(data.boxWidth, 'boxWidth', { min: 0.05, max: 20 });
  if (has('boxDepth')) p.boxDepth = num(data.boxDepth, 'boxDepth', { min: 0.05, max: 20 });
  if (has('boxHeight')) p.boxHeight = num(data.boxHeight, 'boxHeight', { min: 0.05, max: 20 });
  if (has('note')) p.note = str(data.note, 'note', { max: 300 });
  if (has('label')) {
    const label = str(data.label, 'label', { required: true, max: 24 }).toUpperCase();
    if (!LABEL_RE.test(label)) throw new ModelError('label may only contain letters, digits, _ and .');
    const clash = s.placements.find((o) => o.id !== p.id && o.warehouseId === p.warehouseId && eqi(o.label, label));
    if (clash) throw new ModelError(`Label ${label} is already used in this warehouse`, 409, 'conflict');
    p.label = label;
  }
  if (has('floorId')) {
    if (!data.floorId) throw new ModelError('floorId is required to place an area on the map');
    const { warehouse } = getFloor(s, p);
    if (!warehouse.floors.some((f) => f.id === data.floorId)) throw new ModelError('floorId is not a floor of this warehouse', 404, 'not_found');
    p.floorId = data.floorId;
  }
  const prodRef = data.productId !== undefined ? data.productId : data.product;
  if (prodRef !== undefined) {
    const prod = prodRef ? findProduct(s, prodRef) : null;
    if (prodRef && !prod) throw new ModelError(`Unknown product ${prodRef}`, 404, 'unknown_product');
    const next = prod ? prod.id : null;
    if (!creating && p.boxes > 0 && next !== p.productId) {
      throw new ModelError('This area still holds boxes of another product. Pick or move them before changing the product.', 409, 'stock_exists');
    }
    p.productId = next;
  }
}

export function createPlacement(s, data = {}) {
  const wh = findWarehouse(s, data.warehouseId);
  if (!wh) throw new ModelError('warehouseId does not exist', 404, 'not_found');
  const floorId = data.mapped === false ? null : (data.floorId || wh.floors[0].id);
  if (floorId && !wh.floors.some((f) => f.id === floorId)) throw new ModelError('floorId is not a floor of this warehouse', 404, 'not_found');
  const bt = data.boxTypeId ? findBoxType(s, data.boxTypeId) : null;
  if (data.boxTypeId && !bt) throw new ModelError('boxTypeId does not exist', 404, 'unknown_box_type');
  const p = {
    id: data.id ? String(data.id) : uid('pl'),
    warehouseId: wh.id,
    floorId,
    label: nextLabel(s, wh.id),
    x: 0, y: 0,
    boxTypeId: bt ? bt.id : '',
    boxWidth: bt ? bt.width : 0.4,
    boxDepth: bt ? bt.depth : 0.3,
    boxHeight: bt ? bt.height : 0.3,
    width: 0, depth: 0,
    productId: null,
    boxes: 0,
    note: '',
    createdAt: nowIso(),
    updatedAt: nowIso(),
  };
  if (s.placements.some((o) => o.id === p.id)) throw new ModelError('Placement id already exists', 409, 'conflict');
  const { boxes, quantity, reference, id, warehouseId, floorId: _f, boxTypeId, mapped, ...rest } = data;
  applyPlacementFields(s, p, rest, true);
  const qty = num(quantity, 'quantity', { min: 0, max: 1e9, int: true, def: 0 });
  if (qty > 0 && !p.productId) throw new ModelError('Choose a product to set a quantity');
  if (!p.width || !p.depth) {
    const fp = autoFootprint({ width: p.boxWidth, depth: p.boxDepth, height: p.boxHeight }, qty);
    if (!p.width) p.width = fp.width;
    if (!p.depth) p.depth = fp.depth;
  }
  s.placements.push(p);
  touch(s);
  // The starting quantity goes through the ledger like any other stock change.
  if (qty > 0) {
    applyMovement(s, { type: 'receipt', to: p.id, productId: p.productId, qty, reference: reference || 'NEW AREA' });
  }
  return p;
}

export function updatePlacement(s, id, data = {}) {
  const p = findPlacement(s, id);
  if (!p) throw new ModelError('Box area not found', 404, 'not_found');
  if (data.boxes !== undefined && Number(data.boxes) !== p.boxes) {
    throw new ModelError('Box counts change only through movements (POST /movements), so the inventory stays in sync', 400, 'use_movements');
  }
  const draft = { ...p };
  const { boxes, id: _i, warehouseId, ...rest } = data;
  applyPlacementFields(s, draft, rest, false);
  Object.assign(p, draft, { updatedAt: nowIso() });
  touch(s);
  return p;
}

/** Moves several mapped areas at once, all or nothing: [{ id, x, y }]. */
export function movePlacements(s, { moves } = {}) {
  if (!Array.isArray(moves) || !moves.length || moves.length > 1000) throw new ModelError('moves must list 1 to 1000 areas');
  const drafts = moves.map((m) => {
    const p = findPlacement(s, m?.id);
    if (!p) throw new ModelError('Box area not found', 404, 'not_found');
    if (!isMapped(p)) throw new ModelError(`Area ${p.label} is not on the map yet`);
    if (m.x === undefined || m.y === undefined) throw new ModelError('x and y are required');
    const draft = { ...p };
    applyPlacementFields(s, draft, { x: m.x, y: m.y }, false);
    return [p, draft];
  });
  for (const [p, d] of drafts) Object.assign(p, { x: d.x, y: d.y, updatedAt: nowIso() });
  touch(s);
  return { moved: drafts.map(([p]) => p.id) };
}

export function deletePlacement(s, id, { force = false } = {}) {
  const p = findPlacement(s, id);
  if (!p) throw new ModelError('Box area not found', 404, 'not_found');
  clearPlacements(s, [p], `Area ${locationCode(s, p)} deleted`, force);
  touch(s);
  return { deleted: p.id };
}

/* ------------------------------------------------------------------ */
/* Movements                                                          */
/* ------------------------------------------------------------------ */

function changeBoxes(p, product, delta) {
  if (delta > 0) {
    if (p.productId && p.productId !== product.id) {
      throw new ModelError(`Area ${p.label} holds another product; one product per area`, 409, 'product_mismatch');
    }
    p.productId = product.id;
  } else if (p.productId !== product.id) {
    throw new ModelError(`Area ${p.label} has no ${product.code}`, 409, 'insufficient_stock');
  }
  const next = p.boxes + delta;
  if (next < 0) throw new ModelError(`Area ${p.label} only has ${p.boxes} boxes of ${product.code}`, 409, 'insufficient_stock');
  p.boxes = next;
  p.updatedAt = nowIso();
}

/**
 * Posts one movement. Quantities are whole boxes.
 *   receipt    { productId|code, qty>0, to }
 *   issue      { productId|code, qty>0, from }          (picking / shipping)
 *   transfer   { productId|code, qty>0, from, to }      (also between warehouses)
 *   adjustment { productId|code, qty!=0 (signed), location }   (counts, damage)
 * Product may be omitted when the area already holds one. `to`/`from`/`location` take a
 * placement id or a location code such as MAIN-F1-A3.
 * Optional: reference, externalId (idempotency key; a repeat returns the original), note, user.
 */
export function applyMovement(s, m = {}) {
  const type = str(m.type, 'type', { required: true }).toLowerCase();
  if (!MOVEMENT_TYPES.includes(type)) throw new ModelError(`type must be one of ${MOVEMENT_TYPES.join(', ')}`);
  const externalId = str(m.externalId, 'externalId', { max: 100 });
  if (externalId) {
    const dup = s.movements.find((x) => x.externalId === externalId);
    if (dup) return { ...dup, duplicate: true };
  }
  const where = (ref, name) => {
    const p = findPlacement(s, str(ref, name, { required: true }));
    if (!p) throw new ModelError(`${name}: box area ${ref} not found`, 404, 'unknown_location');
    return p;
  };
  const qty = num(m.qty, 'qty', { min: -1e9, max: 1e9, int: true });
  let from = null;
  let to = null;
  if (type === 'adjustment') {
    if (qty === 0) throw new ModelError('qty must not be 0');
    to = where(m.location ?? m.to, 'location');
  } else {
    if (qty <= 0) throw new ModelError('qty must be greater than 0');
    if (type === 'receipt' || type === 'transfer') to = where(m.to, 'to');
    if (type === 'issue' || type === 'transfer') from = where(m.from, 'from');
    if (from && to && from === to) throw new ModelError('from and to must be different areas');
  }
  const ref = m.productId || m.product || m.code || (from || to).productId;
  if (!ref) throw new ModelError('productId is required (this area has no product yet)');
  const product = findProduct(s, ref);
  if (!product) throw new ModelError(`Unknown product ${ref}`, 404, 'unknown_product');

  if (type === 'adjustment') changeBoxes(to, product, qty);
  else {
    if (from) changeBoxes(from, product, -qty);
    if (to) changeBoxes(to, product, qty);
  }

  s.lastSeq = (s.lastSeq || 0) + 1;
  const mv = {
    seq: s.lastSeq,
    id: uid('mv'),
    ts: nowIso(),
    type,
    productId: product.id,
    productCode: product.code,
    qty,
    units: qty * product.unitsPerBox,
    from: from ? from.id : null,
    fromCode: from ? locationCode(s, from) : null,
    fromWarehouseId: from ? from.warehouseId : null,
    to: to ? to.id : null,
    toCode: to ? locationCode(s, to) : null,
    toWarehouseId: to ? to.warehouseId : null,
    reference: str(m.reference, 'reference', { max: 100 }),
    externalId,
    note: str(m.note, 'note', { max: 500 }),
    user: str(m.user, 'user', { max: 80 }),
  };
  s.movements.push(mv);
  touch(s);
  return mv;
}

/**
 * Removes box areas that hold no boxes. An empty area means nothing is stored there,
 * so it comes off the map. `ids` limits the check to those areas.
 */
export function removeEmptyAreas(s, ids = null) {
  const gone = s.placements.filter((p) => p.boxes === 0 && (!ids || ids.has(p.id)));
  if (!gone.length) return [];
  const drop = new Set(gone.map((p) => p.id));
  s.placements = s.placements.filter((p) => !drop.has(p.id));
  touch(s);
  return gone.map((p) => p.id);
}

/** All-or-nothing batch. Areas left with 0 boxes are removed from the map. */
export function applyMovements(s, list) {
  if (!Array.isArray(list) || !list.length) throw new ModelError('movements must be a non-empty array');
  const draft = clone(s);
  const out = list.map((m, i) => {
    try { return applyMovement(draft, m); } catch (e) {
      if (e instanceof ModelError) e.message = `movements[${i}]: ${e.message}`;
      throw e;
    }
  });
  const touched = new Set(out.flatMap((m) => [m.from, m.to]).filter(Boolean));
  const removed = removeEmptyAreas(draft, touched);
  Object.assign(s, draft);
  if (removed.length) for (const m of out) m.removedAreas = removed;
  return out;
}

/** The movement that sets an area's count to `counted`, or null if nothing changes. */
export function countMovement(s, placementId, counted, productId) {
  const p = findPlacement(s, placementId);
  if (!p) throw new ModelError('Box area not found', 404, 'not_found');
  const target = num(counted, 'counted', { min: 0, max: 1e9, int: true });
  const delta = target - p.boxes;
  if (!delta) return null;
  const prod = p.productId || productId;
  if (!prod) throw new ModelError('Choose a product for this area first');
  if (p.boxes === 0) return { type: 'receipt', to: p.id, productId: prod, qty: delta, note: `Count 0 -> ${target}` };
  return { type: 'adjustment', location: p.id, productId: prod, qty: delta, note: `Count ${p.boxes} -> ${target}` };
}

/* ------------------------------------------------------------------ */
/* Derived views                                                      */
/* ------------------------------------------------------------------ */

export function describePlacement(s, p) {
  const { warehouse, floor } = getFloor(s, p);
  return {
    id: p.id,
    code: locationCode(s, p),
    label: p.label,
    warehouseId: p.warehouseId,
    warehouseCode: warehouse?.code,
    warehouseName: warehouse?.name,
    floorId: p.floorId,
    floorLevel: floor ? floor.level : null,
    floorName: floor ? floor.name : 'Not mapped',
    mapped: isMapped(p),
    productId: p.productId,
    boxes: p.boxes,
    volumeM3: round(volumeOf(p)),
  };
}

/**
 * Inventory per product, always computed from the boxes on the map.
 * Pass { warehouseId } to count one warehouse only.
 */
export function inventory(s, { warehouseId } = {}) {
  const items = new Map(s.products.map((p) => [p.id, {
    productId: p.id, code: p.code, description: p.description, barcode: p.barcode, category: p.category,
    unitsPerBox: p.unitsPerBox, boxes: 0, units: 0, reorderPoint: p.reorderPoint, belowReorder: false,
    warehouses: [], locations: [],
  }]));
  const whOrder = new Map(s.warehouses.map((w, i) => [w.id, i]));
  for (const pl of s.placements) {
    if (!pl.productId || !pl.boxes) continue;
    if (warehouseId && pl.warehouseId !== warehouseId) continue;
    const it = items.get(pl.productId);
    if (!it) continue;
    it.boxes += pl.boxes;
    it.locations.push({ ...describePlacement(s, pl), units: pl.boxes * it.unitsPerBox, updatedAt: pl.updatedAt });
    let w = it.warehouses.find((x) => x.warehouseId === pl.warehouseId);
    if (!w) {
      const wh = findWarehouse(s, pl.warehouseId);
      w = { warehouseId: wh.id, warehouseCode: wh.code, warehouseName: wh.name, boxes: 0, units: 0 };
      it.warehouses.push(w);
    }
    w.boxes += pl.boxes;
    w.units = w.boxes * it.unitsPerBox;
  }
  for (const it of items.values()) {
    it.units = it.boxes * it.unitsPerBox;
    it.belowReorder = it.reorderPoint > 0 && it.boxes <= it.reorderPoint;
    it.locations.sort((a, b) => a.code.localeCompare(b.code, undefined, { numeric: true }));
    it.warehouses.sort((a, b) => whOrder.get(a.warehouseId) - whOrder.get(b.warehouseId));
  }
  let out = [...items.values()];
  if (warehouseId) out = out.filter((i) => i.boxes > 0);
  return out;
}

/** Per-warehouse totals: how much of each product every warehouse holds. */
export function warehouseSummary(s) {
  return s.warehouses.map((w) => {
    const items = inventory(s, { warehouseId: w.id });
    return {
      warehouseId: w.id, code: w.code, name: w.name,
      boxes: items.reduce((n, i) => n + i.boxes, 0),
      units: items.reduce((n, i) => n + i.units, 0),
      products: items.map(({ productId, code, description, boxes, units }) => ({ productId, code, description, boxes, units })),
    };
  });
}

export const normText = (t) => String(t || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');

/**
 * Search products by code, description, barcode or category (accents and case ignored),
 * plus box areas by label or location code. Products come back ranked, each with every
 * warehouse / floor / area holding it.
 */
export function search(s, query, { limit = 20 } = {}) {
  const q = normText(query).trim();
  if (!q) return { products: [], areas: [] };
  const words = q.split(/\s+/);
  const inv = new Map(inventory(s).map((i) => [i.productId, i]));
  const scored = [];
  for (const p of s.products) {
    const code = normText(p.code);
    const desc = normText(p.description);
    const hay = `${code} ${desc} ${normText(p.barcode)} ${normText(p.category)}`;
    if (!words.every((w) => hay.includes(w))) continue;
    let score = 1;
    if (code === q || normText(p.barcode) === q) score = 100;
    else if (code.startsWith(q)) score = 50;
    else if (desc.startsWith(q)) score = 40;
    else if (desc.split(/\s+/).some((w) => w.startsWith(words[0]))) score = 20;
    scored.push({ score, item: inv.get(p.id) });
  }
  scored.sort((a, b) => b.score - a.score || a.item.code.localeCompare(b.item.code));
  const areas = s.placements
    .filter((p) => { const c = normText(locationCode(s, p)); return normText(p.label) === q || c.startsWith(q); })
    .slice(0, limit)
    .map((p) => describePlacement(s, p));
  return { products: scored.slice(0, limit).map((x) => x.item), areas };
}

/** Self-check: replaying the ledger must give exactly the box counts on the map. */
export function checkIntegrity(s) {
  const problems = [];
  const ids = new Set(s.products.map((p) => p.id));
  const replay = new Map();
  const bump = (id, pid, d) => { const k = `${id}|${pid}`; replay.set(k, (replay.get(k) || 0) + d); };
  for (const m of s.movements) {
    if (m.type === 'adjustment') bump(m.to, m.productId, m.qty);
    else { if (m.from) bump(m.from, m.productId, -m.qty); if (m.to) bump(m.to, m.productId, m.qty); }
  }
  for (const p of s.placements) {
    if (!(p.boxes >= 0) || !Number.isInteger(p.boxes)) problems.push(`${p.id}: bad box count ${p.boxes}`);
    if (p.boxes && !p.productId) problems.push(`${p.id}: boxes without product`);
    if (p.productId && !ids.has(p.productId)) problems.push(`${p.id}: unknown product ${p.productId}`);
    const { warehouse, floor } = getFloor(s, p);
    if (!warehouse || (isMapped(p) && !floor)) problems.push(`${p.id}: warehouse or floor missing`);
    if (p.boxes) {
      const k = `${p.id}|${p.productId}`;
      if ((replay.get(k) || 0) !== p.boxes) problems.push(`${p.id}: ${p.boxes} boxes but ledger says ${replay.get(k) || 0}`);
      replay.delete(k);
    }
  }
  for (const [k, v] of replay) if (v !== 0) problems.push(`ledger ${k}: ${v} boxes not on the map`);
  return problems;
}

/* ------------------------------------------------------------------ */
/* Import / export                                                    */
/* ------------------------------------------------------------------ */

/* ------------------------------------------------------------------ */
/* Doors (marked areas on a floor; not inventory)                     */
/* ------------------------------------------------------------------ */

function applyDoorFields(s, d, data) {
  const has = (k) => data[k] !== undefined;
  if (has('x')) d.x = round(num(data.x, 'x', { min: -1000, max: 2000 }));
  if (has('y')) d.y = round(num(data.y, 'y', { min: -1000, max: 2000 }));
  if (has('width')) d.width = round(num(data.width, 'width', { min: 0.1, max: 1000 }));
  if (has('depth')) d.depth = round(num(data.depth, 'depth', { min: 0.1, max: 1000 }));
  if (has('height')) d.height = round(num(data.height, 'height', { min: 0.5, max: 50 }));
  if (has('note')) d.note = str(data.note, 'note', { max: 300 });
  if (has('label')) {
    const label = str(data.label, 'label', { required: true, max: 24 }).toUpperCase();
    if (!LABEL_RE.test(label)) throw new ModelError('label may only contain letters, digits, _ and .');
    const clash = doorsOf(s).find((o) => o.id !== d.id && o.warehouseId === d.warehouseId && eqi(o.label, label));
    if (clash) throw new ModelError(`Door ${label} already exists in this warehouse`, 409, 'conflict');
    d.label = label;
  }
  if (has('floorId')) {
    const wh = findWarehouse(s, d.warehouseId);
    if (!wh.floors.some((f) => f.id === data.floorId)) throw new ModelError('floorId is not a floor of this warehouse', 404, 'not_found');
    d.floorId = data.floorId;
  }
}

export function findDoor(s, ref) {
  return doorsOf(s).find((d) => d.id === ref);
}

export function createDoor(s, data = {}) {
  const wh = findWarehouse(s, data.warehouseId);
  if (!wh) throw new ModelError('warehouseId does not exist', 404, 'not_found');
  const used = new Set(doorsOf(s).filter((d) => d.warehouseId === wh.id).map((d) => d.label));
  let n = 1;
  while (used.has(`D${n}`)) n++;
  const d = { id: data.id ? String(data.id) : uid('dr'), warehouseId: wh.id, floorId: wh.floors[0].id, label: `D${n}`, x: 0, y: 0, width: 1.2, depth: 0.3, height: 2.2, note: '' };
  const { warehouseId, id, ...rest } = data;
  applyDoorFields(s, d, { floorId: data.floorId || wh.floors[0].id, ...rest });
  doorsOf(s).push(d);
  touch(s);
  return d;
}

export function updateDoor(s, id, data = {}) {
  const d = findDoor(s, id);
  if (!d) throw new ModelError('Door not found', 404, 'not_found');
  const { warehouseId, id: _id, ...rest } = data;
  applyDoorFields(s, d, rest);
  touch(s);
  return d;
}

export function deleteDoor(s, id) {
  const d = findDoor(s, id);
  if (!d) throw new ModelError('Door not found', 404, 'not_found');
  s.doors = doorsOf(s).filter((x) => x !== d);
  touch(s);
  return { deleted: d.id };
}

export function updateSettings(s, data = {}) {
  s.settings = { doorColor: doorColor(s), ...(s.settings || {}) };
  if (data.doorColor !== undefined) {
    const c = color(data.doorColor, DEFAULT_DOOR_COLOR);
    const clash = s.products.find((p) => p.color.toLowerCase() === c.toLowerCase());
    if (clash) throw new ModelError(`Product ${clash.code} already uses that colour. Doors need a colour of their own.`, 409, 'reserved_color');
    s.settings.doorColor = c;
  }
  touch(s);
  return s.settings;
}

export function exportSnapshot(s) {
  return {
    format: 'warehousemapper.snapshot',
    schemaVersion: SCHEMA_VERSION,
    exportedAt: nowIso(),
    revision: s.revision,
    lastSeq: s.lastSeq,
    boxTypes: s.boxTypes,
    products: s.products,
    warehouses: s.warehouses,
    placements: s.placements.map((p) => ({ ...p, code: locationCode(s, p) })),
    doors: doorsOf(s),
    settings: { doorColor: doorColor(s) },
    inventory: inventory(s),
    warehouseInventory: warehouseSummary(s),
    movements: s.movements,
  };
}

/** Rebuilds a consistent state from a snapshot by replaying its ledger. */
export function importSnapshot(snap) {
  if (!snap || typeof snap !== 'object') throw new ModelError('Snapshot must be a JSON object');
  if (snap.schemaVersion !== SCHEMA_VERSION) throw new ModelError(`Unsupported schemaVersion ${snap.schemaVersion} (expected ${SCHEMA_VERSION})`);
  const s = emptyState();
  if (snap.settings?.doorColor) s.settings.doorColor = color(snap.settings.doorColor, DEFAULT_DOOR_COLOR);
  for (const b of snap.boxTypes || []) createBoxType(s, b);
  for (const p of snap.products || []) createProduct(s, p);
  for (const w of snap.warehouses || []) createWarehouse(s, w);
  const counts = new Map();
  for (const p of snap.placements || []) {
    const { boxes, productId, code, boxTypeId, ...rest } = p;
    const pl = createPlacement(s, { ...rest, mapped: rest.floorId ? undefined : false, productId: boxes ? null : productId });
    pl.boxTypeId = boxTypeId && findBoxType(s, boxTypeId) ? boxTypeId : '';
    counts.set(pl.id, { boxes: boxes || 0, productId });
  }
  const movements = snap.movements || [];
  // Areas emptied and removed earlier still appear in the ledger: give them a temporary
  // stand-in while replaying, then drop the stand-ins (they end at 0 boxes).
  const standIns = new Set();
  let tmpWh = null;
  for (const m of movements) {
    for (const [id, whId] of [[m.from, m.fromWarehouseId], [m.to, m.toWarehouseId]]) {
      if (!id || findPlacement(s, id)) continue;
      let wh = findWarehouse(s, whId);
      if (!wh) wh = tmpWh || (tmpWh = createWarehouse(s, { code: 'TMPREPLAY', name: 'replay' }));
      createPlacement(s, { id, warehouseId: wh.id, mapped: false });
      standIns.add(id);
    }
  }
  if (movements.length) {
    for (const m of movements) {
      const mv = applyMovement(s, m.type === 'adjustment' ? { ...m, location: m.to } : m);
      if (m.ts) mv.ts = m.ts;
      if (m.id) mv.id = m.id;
    }
  } else {
    for (const [id, c] of counts) if (c.boxes) applyMovement(s, { type: 'receipt', to: id, productId: c.productId, qty: c.boxes, reference: 'IMPORT' });
  }
  for (const [id, c] of counts) {
    const pl = findPlacement(s, id);
    if (pl.boxes !== c.boxes) throw new ModelError(`Area ${pl.label}: snapshot says ${c.boxes} boxes but its ledger gives ${pl.boxes}`);
    if (!pl.productId && c.productId && findProduct(s, c.productId)) pl.productId = c.productId;
  }
  for (const id of standIns) {
    const p = findPlacement(s, id);
    if (p.boxes) throw new ModelError(`The ledger leaves ${p.boxes} boxes in area ${id}, which is not in the snapshot`);
  }
  s.placements = s.placements.filter((p) => !standIns.has(p.id));
  if (tmpWh) s.warehouses = s.warehouses.filter((w) => w !== tmpWh);
  for (const d of snap.doors || []) createDoor(s, d);
  const problems = checkIntegrity(s);
  if (problems.length) throw new ModelError(`Imported data is inconsistent: ${problems.slice(0, 5).join('; ')}`);
  return s;
}

function csvCell(v) {
  if (v === null || v === undefined) return '';
  const t = String(v);
  return /[",\r\n]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t;
}

export function toCsv(rows, cols) {
  return [cols.join(','), ...rows.map((r) => cols.map((c) => csvCell(r[c])).join(','))].join('\r\n') + '\r\n';
}

export const CSV_DATASETS = {
  inventory: {
    columns: ['productId', 'code', 'description', 'barcode', 'category', 'boxes', 'unitsPerBox', 'units', 'reorderPoint', 'belowReorder', 'warehouses', 'locations'],
    rows: (s) => inventory(s).map((i) => ({
      ...i,
      warehouses: i.warehouses.map((w) => `${w.warehouseCode}:${w.boxes}`).join(' '),
      locations: i.locations.map((l) => `${l.code}:${l.boxes}`).join(' '),
    })),
  },
  'warehouse-inventory': {
    columns: ['warehouseId', 'warehouseCode', 'warehouseName', 'productId', 'code', 'description', 'boxes', 'units'],
    rows: (s) => warehouseSummary(s).flatMap((w) => w.products.map((p) => ({ warehouseId: w.warehouseId, warehouseCode: w.code, warehouseName: w.name, ...p }))),
  },
  locations: {
    columns: ['id', 'code', 'warehouseCode', 'floorLevel', 'floorName', 'label', 'productId', 'productCode', 'description', 'boxes', 'units', 'x', 'y', 'width', 'depth', 'height', 'volumeM3'],
    rows: (s) => s.placements.map((p) => {
      const prod = p.productId ? findProduct(s, p.productId) : null;
      const fp = footprint(p);
      return {
        ...describePlacement(s, p), productCode: prod?.code, description: prod?.description,
        units: prod ? p.boxes * prod.unitsPerBox : 0, x: p.x, y: p.y, width: round(fp.w), depth: round(fp.d),
        height: round(heightOf(p)), volumeM3: round(volumeOf(p)),
      };
    }).sort((a, b) => a.code.localeCompare(b.code, undefined, { numeric: true })),
  },
  products: {
    columns: ['id', 'code', 'description', 'barcode', 'category', 'unitsPerBox', 'boxTypeId', 'weightKg', 'reorderPoint', 'color', 'notes'],
    rows: (s) => s.products,
  },
  movements: {
    columns: ['seq', 'id', 'ts', 'type', 'productId', 'productCode', 'qty', 'units', 'fromCode', 'toCode', 'from', 'to', 'fromWarehouseId', 'toWarehouseId', 'reference', 'externalId', 'note', 'user'],
    rows: (s) => s.movements,
  },
};

export function exportCsv(s, dataset) {
  const d = CSV_DATASETS[dataset];
  if (!d) throw new ModelError(`dataset must be one of ${Object.keys(CSV_DATASETS).join(', ')}`);
  return toCsv(d.rows(s), d.columns);
}

/* ------------------------------------------------------------------ */
/* CSV stock import                                                    */
/* ------------------------------------------------------------------ */

/** RFC 4180 parser. Detects ',' ';' or tab as separator (Excel in many locales uses ';'). */
export function parseCsv(text) {
  const src = String(text || '').replace(/^\uFEFF/, '');
  const first = src.split(/\r?\n/, 1)[0] || '';
  const count = (ch) => first.split(ch).length - 1;
  const sep = [',', ';', '\t'].sort((a, b) => count(b) - count(a))[0];
  const rows = [];
  let row = [];
  let cell = '';
  let q = false;
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (q) {
      if (c === '"' && src[i + 1] === '"') { cell += '"'; i++; } else if (c === '"') q = false; else cell += c;
    } else if (c === '"') q = true;
    else if (c === sep) { row.push(cell); cell = ''; } else if (c === '\n' || c === '\r') {
      if (c === '\r' && src[i + 1] === '\n') i++;
      row.push(cell); rows.push(row); row = []; cell = '';
    } else cell += c;
  }
  if (cell !== '' || row.length) { row.push(cell); rows.push(row); }
  return rows.filter((r) => r.some((x) => String(x).trim() !== ''));
}

/** Columns accepted by the stock CSV import. Header names are matched loosely (English or Spanish). */
export const STOCK_CSV_COLUMNS = [
  { key: 'code', label: 'Product Code', required: true, aliases: ['product code', 'code', 'sku', 'codigo', 'código', 'codigo producto', 'código producto', 'box code'] },
  { key: 'description', label: 'Product Description', required: true, aliases: ['product description', 'description', 'descripcion', 'descripción', 'name', 'nombre', 'producto'] },
  { key: 'quantity', label: 'Quantity', required: true, aliases: ['quantity', 'qty', 'boxes', 'cantidad', 'cajas'] },
  { key: 'warehouse', label: 'Warehouse', required: true, aliases: ['warehouse', 'warehouse code', 'bodega', 'almacen', 'almacén'] },
  { key: 'unitsPerBox', label: 'Units per Box', required: false, aliases: ['units per box', 'units/box', 'unidades por caja', 'unidades'] },
  { key: 'box', label: 'Box', required: false, aliases: ['box', 'box type', 'box default', 'caja', 'tipo de caja'] },
];

const headerKey = (h) => {
  const n = normText(h).replace(/[_\-]+/g, ' ').replace(/\s+/g, ' ').trim();
  return STOCK_CSV_COLUMNS.find((c) => c.aliases.some((a) => normText(a) === n))?.key;
};

/** Turns CSV text into row objects. Returns { rows, errors, columns }. */
export function csvToStockRows(text) {
  const table = parseCsv(text);
  if (!table.length) return { rows: [], errors: ['The file is empty'], columns: [] };
  const keys = table[0].map(headerKey);
  const errors = [];
  for (const c of STOCK_CSV_COLUMNS) {
    if (c.required && !keys.includes(c.key)) errors.push(`Missing column "${c.label}"`);
  }
  const rows = table.slice(1).map((r, i) => {
    const o = { line: i + 2 };
    keys.forEach((k, j) => { if (k) o[k] = String(r[j] ?? '').trim(); });
    return o;
  });
  return { rows, errors, columns: keys };
}

/**
 * Adds imported stock to each warehouse's inventory as boxes that are not mapped yet.
 * payload: { csv?: string, rows?: [{ code, description, quantity, warehouse, unitsPerBox?, box? }], defaultWarehouse? }
 * Unknown products are created; quantities for the same warehouse + product are added to one
 * unmapped entry. Every row is posted as a receipt. Validates everything before changing anything.
 */
export function importStock(s, payload = {}) {
  let rows = payload.rows;
  if (typeof payload.csv === 'string') {
    const parsed = csvToStockRows(payload.csv);
    if (parsed.errors.length) throw new ModelError(parsed.errors.join('; '));
    rows = parsed.rows;
  }
  if (!Array.isArray(rows) || !rows.length) throw new ModelError('No rows to import');
  const defWh = payload.defaultWarehouse ? findWarehouse(s, payload.defaultWarehouse) : null;
  const problems = [];
  const plan = rows.map((r, i) => {
    const line = r.line || i + 2;
    const code = str(r.code, 'code').trim();
    const description = str(r.description, 'description').trim();
    const qty = Number(String(r.quantity ?? '').replace(/[\s,]/g, ''));
    const whRef = String(r.warehouse ?? '').trim();
    const wh = whRef
      ? s.warehouses.find((w) => eqi(w.code, whRef) || eqi(w.name, whRef) || w.id === whRef)
      : defWh;
    const bt = r.box ? s.boxTypes.find((b) => eqi(b.name, r.box) || b.id === r.box) : null;
    if (!code) problems.push(`Line ${line}: Product Code is empty`);
    else if (!CODE_TEXT_RE.test(code)) problems.push(`Line ${line}: Product Code "${code}" has characters that are not allowed`);
    if (!description && !findProduct(s, code)) problems.push(`Line ${line}: Product Description is empty`);
    if (!Number.isInteger(qty) || qty <= 0) problems.push(`Line ${line}: Quantity must be a whole number above 0`);
    if (!wh) problems.push(`Line ${line}: warehouse "${whRef || '(empty)'}" not found`);
    if (r.box && !bt) problems.push(`Line ${line}: box default "${r.box}" not found`);
    return { code, description, qty, wh, bt, unitsPerBox: r.unitsPerBox };
  });
  if (problems.length) throw new ModelError(problems.slice(0, 8).join('\n') + (problems.length > 8 ? `\n…and ${problems.length - 8} more` : ''));

  const summary = { rows: plan.length, boxes: 0, productsCreated: 0, entries: [] };
  for (const r of plan) {
    let prod = findProduct(s, r.code);
    if (!prod) {
      prod = createProduct(s, {
        code: r.code, description: r.description, unitsPerBox: r.unitsPerBox || 1, boxTypeId: r.bt?.id || '',
        color: IMPORT_PALETTE[s.products.length % IMPORT_PALETTE.length],
      });
      summary.productsCreated++;
    }
    let entry = s.placements.find((p) => !isMapped(p) && p.warehouseId === r.wh.id && p.productId === prod.id);
    if (!entry) {
      const bt = r.bt || findBoxType(s, prod.boxTypeId) || null;
      entry = createPlacement(s, { warehouseId: r.wh.id, mapped: false, boxTypeId: bt?.id, productId: prod.id });
      summary.entries.push(entry.id);
    }
    applyMovement(s, { type: 'receipt', to: entry.id, productId: prod.id, qty: r.qty, reference: payload.reference || 'CSV IMPORT' });
    summary.boxes += r.qty;
  }
  return summary;
}

const IMPORT_PALETTE = ['#4f8fc8', '#e07b39', '#5aa469', '#c8964f', '#9b6bc7', '#d65a5a', '#3aa0b8', '#c7a63b', '#6b7fd6', '#c76b9b'];

/** Example file for the import dialog. */
export function stockCsvTemplate() {
  return toCsv([
    { 'Product Code': 'UMB-01', 'Product Description': 'Umbrellas', Quantity: 24, Warehouse: 'MAIN', 'Units per Box': 12, Box: 'Medium box' },
    { 'Product Code': 'RAIN-7', 'Product Description': 'Raincoats', Quantity: 10, Warehouse: 'NORTH', 'Units per Box': 10, Box: '' },
  ], STOCK_CSV_COLUMNS.map((c) => c.label));
}

/** Not-mapped boxes per warehouse: [{ warehouseId, code, name, boxes, entries }]. */
export function unmappedSummary(s) {
  return s.warehouses.map((w) => {
    const entries = s.placements.filter((p) => p.warehouseId === w.id && !isMapped(p) && p.boxes > 0);
    return { warehouseId: w.id, code: w.code, name: w.name, boxes: entries.reduce((n, p) => n + p.boxes, 0), entries };
  }).filter((x) => x.boxes > 0);
}
