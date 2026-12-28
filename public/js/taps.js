// Double-click / double-tap detection shared by the 2D and 3D maps.
// Works from completed taps rather than the browser's "dblclick" event, which touch browsers do not fire reliably.

export const DOUBLE_TAP_MS = 350;

/**
 * Returns tap(id, x, y, now): call it for every completed tap (id = what was hit, or null).
 * It returns the id when the tap completes a double tap, otherwise null. The first tap decides the id,
 * because selecting an item can open the details panel and shift the map under the pointer.
 */
export function doubleTap({ ms = DOUBLE_TAP_MS, px = 16 } = {}) {
  let last = null;
  return (id, x, y, now = performance.now()) => {
    const prev = last;
    if (prev?.id && now - prev.t <= ms && Math.hypot(x - prev.x, y - prev.y) <= px) {
      last = null; // a third tap starts over
      return prev.id;
    }
    last = { id, x, y, t: now };
    return null;
  };
}
