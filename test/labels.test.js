import test from 'node:test';
import assert from 'node:assert/strict';
import { freeRect, planTags, stackAt } from '../public/js/labels.js';

const measure = (t) => t.length * 0.6;
const item = (code, x, y, w, d) => ({ id: code, code, count: 4, rect: { x, y, w, d } });

test('labels: the free rectangle avoids what is stacked on top', () => {
  const r = { x: 0, y: 0, w: 10, d: 4 };
  assert.deepEqual(freeRect(r, []), r);
  assert.deepEqual(freeRect(r, [{ x: 0, y: 0, w: 4, d: 4 }]), { x: 4, y: 0, w: 6, d: 4 });
  assert.deepEqual(freeRect(r, [{ x: 0, y: 0, w: 10, d: 1 }]), { x: 0, y: 1, w: 10, d: 3 });
  assert.equal(freeRect(r, [{ x: -1, y: -1, w: 20, d: 20 }]), null);
});

test('labels: a partly covered area keeps its tag clear of the area on top', () => {
  const [a] = planTags([item('A4', 0, 0, 200, 100), item('A38', 20, 40, 50, 30)], measure);
  assert.equal(a.id, 'A4');
  assert.deepEqual(a.lines, ['A4', 'Qty: 4']);
  const { x, y, w, d } = a.rect;
  assert.ok(x >= 70 || x + w <= 20 || y >= 70 || y + d <= 40);
});

test('labels: zoomed out, a partly covered area still shows its code', () => {
  const tags = planTags([item('A4', 0, 0, 41, 27), item('A38', 10, 10, 10, 7)], measure);
  assert.deepEqual(tags.map((t) => t.lines), [['A4']]);
});

test('labels: a long code breaks after its hyphen when the area is small', () => {
  assert.deepEqual(planTags([item('SNK-MIX', 0, 0, 31, 24)], measure)[0].lines, ['SNK-', 'MIX']);
});

test('labels: fully covered areas are listed on the top one, nearest first', () => {
  const tags = planTags([item('A1', 0, 0, 200, 100), item('A2', 0, 0, 200, 100), item('A3', 0, 0, 200, 100)], measure);
  assert.equal(tags.length, 1);
  assert.deepEqual(tags[0].lines, ['A3', 'Qty: 4', '↓ A2 · Qty: 4', '↓ A1 · Qty: 4']);
  const small = planTags([item('A1', 0, 0, 40, 25), item('A2', 0, 0, 40, 25)], measure);
  assert.deepEqual(small[0].lines, ['A2']);
  assert.equal(small[0].more, 1, 'no room to list it: counted instead');
});

test('labels: the stack at a point is listed top first', () => {
  const ps = [{ id: 'a', x: 0, y: 0, width: 2, depth: 2 }, { id: 'b', x: 1, y: 1, width: 2, depth: 2 }];
  assert.deepEqual(stackAt(ps, 1.5, 1.5).map((p) => p.id), ['b', 'a']);
  assert.deepEqual(stackAt(ps, 0.5, 0.5).map((p) => p.id), ['a']);
});
