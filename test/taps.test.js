import test from 'node:test';
import assert from 'node:assert/strict';
import { doubleTap } from '../public/js/taps.js';

test('double tap: two quick taps in the same place return the first item', () => {
  const tap = doubleTap();
  assert.equal(tap('a', 10, 10, 0), null);
  assert.equal(tap('b', 14, 10, 200), 'a');
  assert.equal(tap('a', 10, 10, 300), null, 'a third tap starts over');
});

test('double tap: slow, distant or empty-floor taps do not count', () => {
  const slow = doubleTap();
  slow('a', 0, 0, 0);
  assert.equal(slow('a', 0, 0, 900), null);
  const far = doubleTap();
  far('a', 0, 0, 0);
  assert.equal(far('a', 60, 0, 100), null);
  const floor = doubleTap();
  floor(null, 0, 0, 0);
  assert.equal(floor('a', 0, 0, 100), null);
});
