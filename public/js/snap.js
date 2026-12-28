// Snapping for box areas on the 2D map. Pure functions so they can be unit tested.
//
// A dragged area snaps flush against a neighbour's edge (or a wall) only when it is
// within `threshold` metres of it. The caller derives the threshold from a few screen
// pixels and caps it well below half a box, so an area dropped half a box away stays put.

/**
 * @param {{x:number,y:number,w:number,d:number}} rect   moving rectangle (top-left + size, metres)
 * @param {Array<{x:number,y:number,w:number,d:number}>} others  rectangles on the same floor
 * @param {number} threshold  max distance (metres) that snaps
 * @param {{w:number,d:number}} [bounds]  warehouse walls, snapped like neighbours
 * @returns {{x:number,y:number,guides:Array<{axis:'x'|'y',at:number}>}}
 */
export function snapRect(rect, others, threshold, bounds) {
  let best = { x: null, y: null };
  const consider = (axis, delta, at) => {
    if (Math.abs(delta) > threshold) return;
    const cur = best[axis];
    if (!cur || Math.abs(delta) < Math.abs(cur.delta)) best[axis] = { delta, at };
  };
  const near = (a0, a1, b0, b1) => a0 < b1 + threshold && a1 > b0 - threshold;

  for (const o of others) {
    if (near(rect.y, rect.y + rect.d, o.y, o.y + o.d)) {
      consider('x', o.x + o.w - rect.x, o.x + o.w);          // my left  -> its right
      consider('x', o.x - (rect.x + rect.w), o.x);            // my right -> its left
      consider('x', o.x - rect.x, o.x);                       // align left edges
      consider('x', o.x + o.w - (rect.x + rect.w), o.x + o.w); // align right edges
    }
    if (near(rect.x, rect.x + rect.w, o.x, o.x + o.w)) {
      consider('y', o.y + o.d - rect.y, o.y + o.d);
      consider('y', o.y - (rect.y + rect.d), o.y);
      consider('y', o.y - rect.y, o.y);
      consider('y', o.y + o.d - (rect.y + rect.d), o.y + o.d);
    }
  }
  if (bounds) {
    consider('x', -rect.x, 0);
    consider('x', bounds.w - (rect.x + rect.w), bounds.w);
    consider('y', -rect.y, 0);
    consider('y', bounds.d - (rect.y + rect.d), bounds.d);
  }
  const guides = [];
  let { x, y } = rect;
  if (best.x) { x += best.x.delta; guides.push({ axis: 'x', at: best.x.at }); }
  if (best.y) { y += best.y.delta; guides.push({ axis: 'y', at: best.y.at }); }
  return { x: round(x), y: round(y), guides };
}

/** Threshold in metres: `px` screen pixels, never more than a quarter of the smaller box side. */
export function snapThreshold(pxPerMetre, boxW, boxD, px = 14) {
  return Math.min(px / pxPerMetre, 0.25 * Math.min(boxW, boxD));
}

const round = (n) => Math.round(n * 1000) / 1000;
