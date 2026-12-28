// Where name tags go when areas are stacked. Pure functions, shared by the 2D and 3D maps.

/**
 * The part of `rect` not hidden by `covers` that suits a tag best (all { x, y, w, d }), or null if nothing is left.
 * `aspect` is the tag's width / height: the result is the free rectangle that allows the largest tag.
 */
export function freeRect(rect, covers, aspect = 2.5) {
  const x1 = rect.x + rect.w;
  const y1 = rect.y + rect.d;
  const cs = covers.filter((c) => c.x < x1 && c.x + c.w > rect.x && c.y < y1 && c.y + c.d > rect.y).sort((a, b) => a.y - b.y);
  if (!cs.length) return { ...rect };
  const xs = [...new Set([rect.x, x1, ...cs.flatMap((c) => [c.x, c.x + c.w])])].filter((x) => x >= rect.x && x <= x1).sort((a, b) => a - b);
  let best = null;
  let bestSize = 1e-6;
  const consider = (x, y, w, d) => {
    const size = Math.min(w / aspect, d);
    if (size > bestSize + 1e-9 || (best && Math.abs(size - bestSize) <= 1e-9 && w * d > best.w * best.d + 1e-9)) {
      best = { x, y, w, d };
      bestSize = size;
    }
  };
  for (let i = 0; i < xs.length; i++) {
    for (let j = i + 1; j < xs.length; j++) {
      // free vertical gaps in the column between xs[i] and xs[j]
      let y = rect.y;
      for (const c of cs) {
        if (c.x >= xs[j] || c.x + c.w <= xs[i]) continue;
        if (c.y > y) consider(xs[i], y, xs[j] - xs[i], c.y - y);
        y = Math.max(y, c.y + c.d);
      }
      if (y1 > y) consider(xs[i], y, xs[j] - xs[i], y1 - y);
    }
  }
  return best;
}

export const LINE_HEIGHT = 1.25;
export const TAG_PAD = 4;

/**
 * First of `variants` (arrays of lines, most detailed first) that fits in w x h px, at the largest size that fits.
 * `measure(text)` is the width of the text at 1px. Returns { lines, size } or null.
 */
export function fitLines(variants, w, h, measure, { min = 9, max = 14, pad = TAG_PAD } = {}) {
  for (const [i, lines] of variants.entries()) {
    const widest = Math.max(...lines.map(measure));
    const size = Math.min(max, (w - pad * 2) / widest, (h - pad) / (lines.length * LINE_HEIGHT));
    // details only when comfortably readable; the bare code may go smaller
    if (size >= (i === variants.length - 1 ? min : min + 2)) return { lines, size, pad };
  }
  return null;
}

/**
 * Tags for a top-down view. `items` are in stacking order (later = on top): { id, rect (px), code, count }.
 * Each tag goes in the visible part of its area. An area too covered to hold its tag is listed on the area above it.
 * Returns [{ id, rect, lines, size, pad, more }]; `more` counts hidden areas there was no room to list.
 */
export function planTags(items, measure) {
  const under = new Map(); // id -> tags of hidden areas to list on it, nearest first
  const tags = [];
  items.forEach((it, i) => {
    const qty = it.count ? [`Qty: ${it.count}`] : [];
    const own = [[it.code, ...qty], [it.code]];
    const below = under.get(it.id) || [];
    const rows = below.map((t) => `↓ ${t}`);
    const covers = items.slice(i + 1).filter((o) => overlap(o.rect, it.rect) > 0);
    const hidden = covers.map((c) => c.rect);
    let rect = freeRect(it.rect, hidden);
    let fit = rect && fitLines(below.length ? [[it.code, ...qty, ...rows], ...own] : own, rect.w, rect.d, measure);
    if (!fit && rect) {
      // zoomed out, or squeezed in next to a small box: just the code, in the squarest gap
      if (covers.length) rect = freeRect(it.rect, hidden, 1.5);
      fit = fitCode(it.code, rect, measure);
    }
    if (fit) {
      const listed = fit.lines.some((l) => rows.includes(l));
      tags.push({ id: it.id, rect, ...fit, more: listed ? 0 : below.length });
      return;
    }
    if (!covers.length || !fitCode(it.code, it.rect, measure)) return; // simply too small at this zoom
    const host = covers.reduce((a, b) => (overlap(b.rect, it.rect) > overlap(a.rect, it.rect) ? b : a));
    under.set(host.id, [[it.code, ...qty].join(' · '), ...below, ...(under.get(host.id) || [])]);
  });
  return tags;
}

/** The code alone at a small size, on one line or broken after its first hyphen, whichever is larger. */
function fitCode(code, rect, measure) {
  const cut = code.indexOf('-') + 1;
  return [[code], ...(cut > 0 && cut < code.length ? [[code.slice(0, cut), code.slice(cut)]] : [])]
    .map((lines) => fitLines([lines], rect.w, rect.d, measure, { min: 6.5, pad: 2 }))
    .reduce((a, b) => (b && (!a || b.size > a.size) ? b : a), null);
}

function overlap(a, b) {
  const w = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
  const d = Math.min(a.y + a.d, b.y + b.d) - Math.max(a.y, b.y);
  return w > 1e-6 && d > 1e-6 ? w * d : 0;
}

/** Everything stacked at a map point, top first. */
export function stackAt(placements, x, y) {
  return placements.filter((p) => x >= p.x && x <= p.x + p.width && y >= p.y && y <= p.y + p.depth).reverse();
}
