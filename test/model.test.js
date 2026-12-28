import test from 'node:test';
import assert from 'node:assert/strict';
import * as M from '../public/shared/model.js';
import { snapRect, snapThreshold } from '../public/js/snap.js';

function setup() {
  const s = M.emptyState();
  const bt = M.createBoxType(s, { name: 'Box', width: 0.5, depth: 0.4, height: 0.3 });
  const p = M.createProduct(s, { code: 'UMB-01', description: 'Umbrellas', unitsPerBox: 12 });
  const a = M.createWarehouse(s, { code: 'A', name: 'Alpha' });
  const b = M.createWarehouse(s, { code: 'B', name: 'Beta' });
  return { s, bt, p, a, b };
}

test('products get an app id, a unique user code and a description', () => {
  const { s, p } = setup();
  assert.match(p.id, /^pr_/);
  assert.throws(() => M.createProduct(s, { code: 'umb-01', description: 'dup' }), /already used/);
  assert.throws(() => M.createProduct(s, { code: 'X1' }), /description is required/);
  const up = M.updateProduct(s, 'UMB-01', { description: 'Big umbrellas', id: 'hack' });
  assert.equal(up.id, p.id);
  assert.equal(M.findProduct(s, p.id).description, 'Big umbrellas');
});

test('inventory is derived from box areas and counted per warehouse', () => {
  const { s, bt, p, a, b } = setup();
  const pa = M.createPlacement(s, { warehouseId: a.id, boxTypeId: bt.id, width: 1, depth: 0.8 });
  const pb = M.createPlacement(s, { warehouseId: b.id, boxTypeId: bt.id });
  M.applyMovement(s, { type: 'receipt', to: pa.id, productId: p.id, qty: 10 });
  M.applyMovement(s, { type: 'receipt', to: M.locationCode(s, pb), code: 'UMB-01', qty: 3 });
  const [item] = M.inventory(s);
  assert.equal(item.boxes, 13);
  assert.equal(item.units, 156);
  assert.deepEqual(item.warehouses.map((w) => [w.warehouseCode, w.boxes]), [['A', 10], ['B', 3]]);
  assert.equal(M.inventory(s, { warehouseId: b.id })[0].boxes, 3);
  assert.equal(M.volumeOf(pa), 0.6); // 10 boxes of 0.5 x 0.4 x 0.3
  assert.equal(M.heightOf(pa).toFixed(3), '0.750');
  M.applyMovement(s, { type: 'transfer', from: pa.id, to: pb.id, qty: 4 });
  assert.deepEqual(M.warehouseSummary(s).map((w) => w.boxes), [6, 7]);
  assert.deepEqual(M.checkIntegrity(s), []);
});

test('box counts cannot change outside the ledger, and one product per area', () => {
  const { s, bt, p, a } = setup();
  const other = M.createProduct(s, { code: 'TAPE', description: 'Tape' });
  const pa = M.createPlacement(s, { warehouseId: a.id, boxTypeId: bt.id });
  assert.throws(() => M.updatePlacement(s, pa.id, { boxes: 5 }), /movements/);
  M.applyMovement(s, { type: 'receipt', to: pa.id, productId: p.id, qty: 2 });
  assert.throws(() => M.applyMovement(s, { type: 'receipt', to: pa.id, productId: other.id, qty: 1 }), /one product per area/);
  assert.throws(() => M.applyMovement(s, { type: 'issue', from: pa.id, qty: 3 }), /only has 2/);
  assert.throws(() => M.updatePlacement(s, pa.id, { productId: other.id }), /still holds boxes/);
  assert.throws(() => M.deletePlacement(s, pa.id), /force/);
  M.deletePlacement(s, pa.id, { force: true });
  assert.equal(M.inventory(s)[0].boxes, 0);
  assert.deepEqual(M.checkIntegrity(s), []);
  assert.equal(s.movements.at(-1).type, 'adjustment');
});

test('externalId makes ERP posts idempotent; batches are all-or-nothing', () => {
  const { s, bt, p, a } = setup();
  const pa = M.createPlacement(s, { warehouseId: a.id, boxTypeId: bt.id });
  M.applyMovement(s, { type: 'receipt', to: pa.id, productId: p.id, qty: 5, externalId: 'erp-1' });
  const dup = M.applyMovement(s, { type: 'receipt', to: pa.id, productId: p.id, qty: 5, externalId: 'erp-1' });
  assert.equal(dup.duplicate, true);
  assert.equal(pa.boxes, 5);
  assert.throws(() => M.applyMovements(s, [{ type: 'issue', from: pa.id, qty: 1 }, { type: 'issue', from: pa.id, qty: 99 }]));
  assert.equal(M.findPlacement(s, pa.id).boxes, 5);
});

test('floors: add, and removing one with boxes needs force and is logged', () => {
  const { s, bt, p, a } = setup();
  const f2 = M.addFloor(s, a.id, {});
  assert.equal(f2.level, 2);
  const pl = M.createPlacement(s, { warehouseId: a.id, floorId: f2.id, boxTypeId: bt.id });
  M.applyMovement(s, { type: 'receipt', to: pl.id, productId: p.id, qty: 4 });
  assert.equal(M.locationCode(s, pl), 'A-F2-A1');
  assert.throws(() => M.deleteFloor(s, a.id, f2.id), /force/);
  M.deleteFloor(s, a.id, f2.id, { force: true });
  assert.equal(s.placements.length, 0);
  assert.throws(() => M.deleteFloor(s, a.id, a.floors[0].id), /at least one floor/);
  assert.deepEqual(M.checkIntegrity(s), []);
});

test('search finds products by code or description, ignoring case and accents', () => {
  const s = M.demoState();
  assert.equal(M.search(s, 'umb-01').products[0].code, 'UMB-01');
  assert.equal(M.search(s, 'UMBRELLA').products[0].code, 'UMB-01');
  M.createProduct(s, { code: 'PAR-9', description: 'Paraguas grandes' });
  assert.equal(M.search(s, 'paraguás').products[0].code, 'PAR-9');
  assert.ok(M.search(s, 'umbrellas').products[0].locations.length >= 2);
  assert.equal(M.search(s, 'MAIN-F1-A3').areas[0].label, 'A3');
});

test('snapshot export/import round-trips and CSV escapes values', () => {
  const s = M.demoState();
  M.updateProduct(s, 'UMB-01', { description: 'Umbrellas, "large"' });
  const back = M.importSnapshot(JSON.parse(JSON.stringify(M.exportSnapshot(s))));
  assert.deepEqual(M.checkIntegrity(back), []);
  assert.deepEqual(M.inventory(back).map((i) => i.boxes), M.inventory(s).map((i) => i.boxes));
  assert.match(M.exportCsv(s, 'products'), /"Umbrellas, ""large"""/);
  assert.ok(M.exportCsv(s, 'warehouse-inventory').startsWith('warehouseId,warehouseCode'));
});

test('snap: flush when close, untouched when half a box away', () => {
  const others = [{ x: 0, y: 0, w: 1, d: 1 }];
  const th = snapThreshold(40, 0.5, 0.5); // 14px at 40px/m = 0.35 m, capped to 0.125 m
  assert.equal(th, 0.125);
  const close = snapRect({ x: 1.08, y: 0.03, w: 0.5, d: 0.5 }, others, th);
  assert.deepEqual([close.x, close.y], [1, 0]);
  const far = snapRect({ x: 1.25, y: 0.3, w: 0.5, d: 0.5 }, others, th);
  assert.deepEqual([far.x, far.y], [1.25, 0.3]);
  const wall = snapRect({ x: 9.4, y: 5, w: 0.5, d: 0.5 }, [], th, { w: 10, d: 10 });
  assert.equal(wall.x, 9.5);
});

test('new area with a quantity is sized to the volume and logged as a receipt', () => {
  const { s, bt, p, a } = setup();
  const pl = M.createPlacement(s, { warehouseId: a.id, boxTypeId: bt.id, productId: p.id, quantity: 40 });
  assert.equal(pl.boxes, 40);
  assert.equal(s.movements.at(-1).type, 'receipt');
  assert.ok(M.heightOf(pl) <= 1.6 + 1e-9, `height ${M.heightOf(pl)}`);
  assert.ok(Math.abs(pl.width * pl.depth * M.heightOf(pl) - M.volumeOf(pl)) < 1e-9);
  assert.throws(() => M.createPlacement(s, { warehouseId: a.id, boxTypeId: bt.id, quantity: 3 }), /Choose a product/);
  assert.equal(s.placements.length, 1);
});

test('areas dropped on top of others stack upwards', () => {
  const { s, bt, p, a } = setup();
  const other = M.createProduct(s, { code: 'TAPE', description: 'Tape' });
  const low = M.createPlacement(s, { warehouseId: a.id, boxTypeId: bt.id, productId: p.id, x: 0, y: 0, width: 1, depth: 0.6, quantity: 10 }); // 0.6 m³ -> 1 m
  const high = M.createPlacement(s, { warehouseId: a.id, boxTypeId: bt.id, productId: other.id, x: 0.5, y: 0, width: 1, depth: 0.6, quantity: 5 });
  const apart = M.createPlacement(s, { warehouseId: a.id, boxTypeId: bt.id, x: 5, y: 5, width: 1, depth: 1 });
  const st = M.stackLayout(s.placements);
  assert.equal(st.get(low.id).base, 0);
  assert.equal(st.get(high.id).base.toFixed(3), '1.000');
  assert.deepEqual(st.get(high.id).below, [low.id]);
  assert.deepEqual(st.get(low.id).above, [high.id]);
  assert.equal(st.get(apart.id).base, 0);
  assert.equal(M.overlapRect(low, high).w, 0.5);
  // touching edges is not stacking
  assert.equal(M.overlapRect(low, { x: 1, y: 0, width: 1, depth: 1 }), null);
});

test('several areas move together, all or nothing', () => {
  const { s, bt, a } = setup();
  const mk = (x, y) => M.createPlacement(s, { warehouseId: a.id, boxTypeId: bt.id, x, y, width: 1, depth: 1 });
  const one = mk(0, 0);
  const two = mk(2, 0);
  const rest = mk(5, 5);
  assert.deepEqual(M.movePlacements(s, { moves: [{ id: one.id, x: 1, y: 3 }, { id: two.id, x: 3, y: 3 }] }).moved, [one.id, two.id]);
  assert.deepEqual([one.x, one.y, two.x, two.y, rest.x, rest.y], [1, 3, 3, 3, 5, 5]);
  assert.throws(() => M.movePlacements(s, { moves: [{ id: one.id, x: 9, y: 9 }, { id: 'nope', x: 0, y: 0 }] }), /not found/);
  assert.throws(() => M.movePlacements(s, { moves: [{ id: one.id, x: 9, y: 9 }, { id: two.id, x: 'a', y: 0 }] }));
  assert.throws(() => M.movePlacements(s, { moves: [] }), /1 to 1000/);
  assert.deepEqual([one.x, one.y], [1, 3], 'a rejected move changes nothing');
});

test('CSV import adds not-mapped boxes per warehouse, then they can be placed on the map', () => {
  const s = M.demoState();
  const csv = 'Código;Descripción;Cantidad;Bodega\nUMB-01;Umbrellas;10;MAIN\nNEW-9;"Garden hoses, green";4;Second Warehouse\nUMB-01;Umbrellas;5;MAIN\n';
  const before = M.inventory(s).find((i) => i.code === 'UMB-01').boxes;
  const r = M.importStock(s, { csv });
  assert.deepEqual([r.rows, r.boxes, r.productsCreated], [3, 19, 1]);
  assert.equal(M.inventory(s).find((i) => i.code === 'UMB-01').boxes, before + 15);
  const um = M.unmappedSummary(s);
  assert.deepEqual(um.map((w) => [w.code, w.boxes]), [['MAIN', 15], ['NORTH', 4]]);
  const entry = um[0].entries[0];
  assert.match(M.locationCode(s, entry), /^MAIN-UNMAPPED-/);
  assert.deepEqual(M.checkIntegrity(s), []);
  const wh = M.findWarehouse(s, 'MAIN');
  M.updatePlacement(s, entry.id, { floorId: wh.floors[0].id, x: 8, y: 8 });
  assert.equal(M.unmappedSummary(s).length, 1);
  assert.match(M.locationCode(s, entry), /^MAIN-F1-/);
  assert.throws(() => M.importStock(s, { csv: 'Product Code,Product Description,Quantity,Warehouse\nX,Y,abc,MAIN\nZ,W,2,NOPE' }), /Line 2.*\n.*Line 3/s);
  const back = M.importSnapshot(JSON.parse(JSON.stringify(M.exportSnapshot(s))));
  assert.deepEqual(M.unmappedSummary(back).map((w) => w.boxes), [4]);
});

test('floors can have their own size', () => {
  const s = M.emptyState();
  const wh = M.createWarehouse(s, { code: 'W', name: 'W', width: 20, length: 15, floors: [{}, { width: 10, length: 8 }] });
  assert.deepEqual(M.floorSize(wh, wh.floors[0]), { width: 20, length: 15, height: 4 });
  assert.deepEqual(M.floorSize(wh, wh.floors[1]), { width: 10, length: 8, height: 4 });
  M.updateWarehouse(s, wh.id, { floors: [{ id: wh.floors[0].id, width: 30, height: 6 }, { id: wh.floors[1].id, width: null }] });
  assert.deepEqual(M.floorSize(wh, wh.floors[0]), { width: 30, length: 15, height: 6 });
  assert.equal(M.floorSize(wh, wh.floors[1]).width, 20);
  const fl = M.addFloor(s, wh.id, { width: 12, length: 9 });
  assert.equal(M.floorSize(wh, fl).length, 9);
  assert.throws(() => M.updateWarehouse(s, wh.id, { floors: [{ id: fl.id, width: 1 }] }));
});

test('doors: create, resize, reserved colour, snapshot round trip', () => {
  const s = M.demoState();
  const wh = s.warehouses[0];
  const base = M.doorsOf(s).length;
  const d1 = M.createDoor(s, { warehouseId: wh.id, x: 0, y: 5, width: 3, depth: 0.3 });
  const d2 = M.createDoor(s, { warehouseId: wh.id, x: 10, y: 0 });
  assert.equal(d1.label, `D${base + 1}`);
  assert.equal(d2.label, `D${base + 2}`);
  M.updateDoor(s, d2.id, { width: 4.5, depth: 0.4 });
  assert.equal(M.findDoor(s, d2.id).width, 4.5);
  assert.throws(() => M.createProduct(s, { code: 'X1', description: 'x', color: M.doorColor(s) }), /reserved/);
  assert.throws(() => M.updateSettings(s, { doorColor: s.products[0].color }), /already uses/);
  M.updateSettings(s, { doorColor: '#ff00ff' });
  const back = M.importSnapshot(JSON.parse(JSON.stringify(M.exportSnapshot(s))));
  assert.equal(M.doorsOf(back).length, base + 2);
  assert.equal(M.doorColor(back), '#ff00ff');
  assert.equal(M.inventory(back).length, M.inventory(s).length);
  M.deleteDoor(s, d1.id);
  assert.equal(M.doorsOf(s).length, base + 1);
});

test('an area that reaches 0 boxes is removed; the ledger still imports', () => {
  const s = M.demoState();
  const a = s.placements.find((p) => p.boxes === 3);
  const b = s.placements.find((p) => p.productId === a.productId && p.id !== a.id);
  M.applyMovements(s, [{ type: 'transfer', from: a.id, to: b.id, qty: 1 }]);
  assert.ok(M.findPlacement(s, a.id));
  const [mv] = M.applyMovements(s, [{ type: 'issue', from: a.id, qty: 2 }]);
  assert.equal(M.findPlacement(s, a.id), undefined);
  assert.deepEqual(mv.removedAreas, [a.id]);
  assert.deepEqual(M.checkIntegrity(s), []);
  const back = M.importSnapshot(JSON.parse(JSON.stringify(M.exportSnapshot(s))));
  assert.equal(back.placements.length, s.placements.length);
  assert.equal(M.findPlacement(back, a.id), undefined);
  assert.ok(M.demoState().placements.every((p) => p.boxes > 0));
});
