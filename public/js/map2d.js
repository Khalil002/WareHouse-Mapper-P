// 2D top-down map: pan / zoom (mouse, wheel, pinch), select, drag with snapping, resize.
import { footprint } from '../shared/model.js';
import { snapRect, snapThreshold } from './snap.js';
import { doubleTap } from './taps.js';
import { LINE_HEIGHT, planTags, stackAt } from './labels.js';

const css = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();

export class Map2D {
  /**
   * @param {HTMLCanvasElement} canvas
   * @param {object} hooks { onSelect(id|null), onHighlight(id), onMove(id, x, y), onResize(id, width, depth), onPlace(x, y), onHover(stack, clientX, clientY),
   *   onGroup(ids), onMoveGroup([{ id, x, y }], undo) }
   */
  constructor(canvas, hooks) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.hooks = hooks;
    this.scale = 30; // px per metre
    this.ox = 20;
    this.oy = 20;
    this.data = null; // { warehouse, placements, products(Map), selectedId, highlightId, highlightBoxId, groupIds(Set), armed }
    this.pointers = new Map();
    this.drag = null;
    this.guides = [];
    this.doubleTap = doubleTap();
    this.needsFit = true;

    new ResizeObserver(() => this.resize()).observe(canvas);
    canvas.addEventListener('pointerdown', (e) => this.down(e));
    canvas.addEventListener('pointermove', (e) => this.moveEv(e));
    canvas.addEventListener('pointerup', (e) => this.up(e));
    canvas.addEventListener('pointercancel', (e) => this.up(e, true));
    canvas.addEventListener('mousedown', (e) => { if (e.shiftKey) e.preventDefault(); }); // no text selection while shift-dragging
    canvas.addEventListener('pointerleave', () => this.hooks.onHover([]));
    canvas.addEventListener('wheel', (e) => {
      e.preventDefault();
      this.hooks.onHover([]);
      this.zoomAt(e.offsetX, e.offsetY, Math.exp(-e.deltaY * 0.0015));
    }, { passive: false });
  }

  set(data) {
    const whChanged = !this.data || this.data.warehouse?.id !== data.warehouse?.id || this.data.floor?.id !== data.floor?.id || this.data.warehouse?.width !== data.warehouse?.width || this.data.warehouse?.length !== data.warehouse?.length;
    this.data = data;
    if (whChanged) this.needsFit = true;
    if (this.drag && this.drag.kind !== 'pan') return; // keep the local drag preview
    this.draw();
  }

  resize() {
    const r = this.canvas.getBoundingClientRect();
    if (!r.width || !r.height) return;
    const dpr = window.devicePixelRatio || 1;
    this.canvas.width = Math.round(r.width * dpr);
    this.canvas.height = Math.round(r.height * dpr);
    this.w = r.width;
    this.h = r.height;
    this.dpr = dpr;
    if (this.needsFit) this.fit();
    else this.draw();
  }

  fit() {
    const wh = this.data?.warehouse;
    if (!wh || !this.w) return;
    const pad = 24;
    this.scale = Math.max(4, Math.min((this.w - pad * 2) / wh.width, (this.h - pad * 2) / wh.length));
    this.ox = (this.w - wh.width * this.scale) / 2;
    this.oy = (this.h - wh.length * this.scale) / 2;
    this.needsFit = false;
    this.draw();
  }

  /** Centre the view on an area, zooming in if it is small. */
  focus(id) {
    const p = this.data?.placements.find((x) => x.id === id);
    if (!p || !this.w) return;
    const fp = footprint(p);
    this.scale = Math.max(this.scale, Math.min(80, Math.min(this.w, this.h) / Math.max(fp.w, fp.d, 2) / 3));
    this.ox = this.w / 2 - (p.x + fp.w / 2) * this.scale;
    this.oy = this.h / 2 - (p.y + fp.d / 2) * this.scale;
    this.draw();
  }

  toWorld(sx, sy) { return { x: (sx - this.ox) / this.scale, y: (sy - this.oy) / this.scale }; }

  zoomAt(sx, sy, f) {
    const s = Math.max(3, Math.min(400, this.scale * f));
    const w = this.toWorld(sx, sy);
    this.scale = s;
    this.ox = sx - w.x * s;
    this.oy = sy - w.y * s;
    this.draw();
  }

  rectOf(p) { const fp = footprint(p); return { x: p.x, y: p.y, w: fp.w, d: fp.d }; }

  hit(sx, sy) {
    const { x, y } = this.toWorld(sx, sy);
    const list = this.data?.placements || [];
    const sel = list.find((p) => p.id === this.data.selectedId);
    if (sel) {
      // resize handle (bottom-right corner) of the selected area
      const r = this.rectOf(sel);
      const hx = this.ox + (r.x + r.w) * this.scale;
      const hy = this.oy + (r.y + r.d) * this.scale;
      if (Math.hypot(sx - hx, sy - hy) < 16) return { p: sel, handle: true };
      if (inside(r, x, y)) return { p: sel };
    }
    for (let i = list.length - 1; i >= 0; i--) if (inside(this.rectOf(list[i]), x, y)) return { p: list[i] };
    return null;
  }

  /** Where a dragged item would land, for drops coming from the sidebar. Returns world coords or null. */
  worldFromClient(cx, cy) {
    const r = this.canvas.getBoundingClientRect();
    if (cx < r.left || cx > r.right || cy < r.top || cy > r.bottom) return null;
    return this.toWorld(cx - r.left, cy - r.top);
  }

  /** Snapped top-left for a new w x d area centred on a world point. */
  snapNew(world, w, d) {
    const rect = { x: world.x - w / 2, y: world.y - d / 2, w, d };
    const others = (this.data?.placements || []).map((p) => this.rectOf(p));
    const th = snapThreshold(this.scale, Math.min(w, d), Math.min(w, d));
    return snapRect(rect, others, th, { w: this.data.warehouse.width, d: this.data.warehouse.length });
  }

  /* ----------------------------- pointer ---------------------------- */
  down(e) {
    this.hooks.onHover([]);
    this.canvas.setPointerCapture(e.pointerId);
    this.pointers.set(e.pointerId, { x: e.offsetX, y: e.offsetY });
    if (this.pointers.size === 2) {
      const [a, b] = [...this.pointers.values()];
      this.cancelDrag();
      this.drag = { kind: 'pinch', dist: Math.hypot(a.x - b.x, a.y - b.y), mid: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 } };
      return;
    }
    if (this.pointers.size > 2) return;
    const h = this.hit(e.offsetX, e.offsetY);
    const start = { sx: e.offsetX, sy: e.offsetY, moved: false };
    const group = this.data?.groupIds;
    if (h && group?.has(h.p.id)) {
      // any area of the group drags all of it
      const items = this.data.placements.filter((p) => group.has(p.id)).map((p) => ({ p, x: p.x, y: p.y }));
      this.drag = { kind: 'group', p: h.p, items, shift: e.shiftKey, ...start };
    } else if (e.shiftKey && !this.data?.armed) {
      this.drag = { kind: 'marquee', p: h && h.p, shift: true, ex: e.offsetX, ey: e.offsetY, ...start };
    } else if (h && h.handle) {
      this.drag = { kind: 'resize', p: h.p, orig: { ...h.p }, ...start };
    } else if (h) {
      this.drag = { kind: 'move', p: h.p, orig: { ...h.p }, ...start };
    } else {
      this.drag = { kind: 'pan', ox: this.ox, oy: this.oy, ...start };
    }
  }

  moveEv(e) {
    if (!this.pointers.has(e.pointerId)) {
      this.canvas.style.cursor = this.hit(e.offsetX, e.offsetY)?.handle ? 'nwse-resize' : this.hit(e.offsetX, e.offsetY) ? 'move' : 'grab';
      if (e.shiftKey && !this.data?.armed) this.canvas.style.cursor = 'crosshair';
      const at = this.toWorld(e.offsetX, e.offsetY);
      if (e.pointerType === 'mouse') this.hooks.onHover(stackAt(this.data?.placements || [], at.x, at.y), e.clientX, e.clientY);
      return;
    }
    this.pointers.set(e.pointerId, { x: e.offsetX, y: e.offsetY });
    const d = this.drag;
    if (!d) return;
    if (d.kind === 'pinch') {
      const [a, b] = [...this.pointers.values()];
      if (!b) return;
      const dist = Math.hypot(a.x - b.x, a.y - b.y);
      const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
      this.ox += mid.x - d.mid.x;
      this.oy += mid.y - d.mid.y;
      this.zoomAt(mid.x, mid.y, dist / d.dist);
      d.dist = dist;
      d.mid = mid;
      return;
    }
    const dx = e.offsetX - d.sx;
    const dy = e.offsetY - d.sy;
    if (!d.moved && Math.hypot(dx, dy) < 5) return;
    d.moved = true;
    if (d.kind === 'pan') {
      this.ox = d.ox + dx;
      this.oy = d.oy + dy;
      this.draw();
    } else if (d.kind === 'marquee') {
      d.ex = e.offsetX;
      d.ey = e.offsetY;
      this.draw();
    } else if (d.kind === 'group') {
      this.moveGroup(d, dx / this.scale, dy / this.scale);
    } else if (d.kind === 'move') {
      const fp = footprint(d.orig);
      const rect = { x: d.orig.x + dx / this.scale, y: d.orig.y + dy / this.scale, w: fp.w, d: fp.d };
      if (d.p.kind === 'door') {
        // doors go exactly where they are dropped, kept inside the floor (no snapping)
        const W = this.data.warehouse.width;
        const L = this.data.warehouse.length;
        d.p.x = Math.round(Math.max(0, Math.min(W - fp.w, rect.x)) * 1000) / 1000;
        d.p.y = Math.round(Math.max(0, Math.min(L - fp.d, rect.y)) * 1000) / 1000;
        this.guides = [];
        this.draw();
        return;
      }
      const others = this.data.placements.filter((p) => p.id !== d.p.id).map((p) => this.rectOf(p));
      const th = snapThreshold(this.scale, d.orig.boxWidth, d.orig.boxDepth);
      const snapped = snapRect(rect, others, th, { w: this.data.warehouse.width, d: this.data.warehouse.length });
      d.p.x = snapped.x;
      d.p.y = snapped.y;
      this.guides = snapped.guides;
      this.draw();
    } else if (d.kind === 'resize') {
      const { x, y } = this.toWorld(e.offsetX, e.offsetY);
      const o = d.orig;
      const step = 0.05;
      d.p.width = Math.max(step, Math.round((x - o.x) / step) * step);
      d.p.depth = Math.max(step, Math.round((y - o.y) / step) * step);
      d.p.width = Math.round(d.p.width * 1000) / 1000;
      d.p.depth = Math.round(d.p.depth * 1000) / 1000;
      if (d.p.kind === 'door') {
        d.p.width = Math.min(d.p.width, Math.round((this.data.warehouse.width - o.x) * 1000) / 1000);
        d.p.depth = Math.min(d.p.depth, Math.round((this.data.warehouse.length - o.y) * 1000) / 1000);
      }
      this.draw();
    }
  }

  up(e, cancelled = false) {
    this.pointers.delete(e.pointerId);
    const d = this.drag;
    if (!d) return;
    if (d.kind === 'pinch') { if (this.pointers.size === 0) this.drag = null; return; }
    this.drag = null;
    this.guides = [];
    if (cancelled) { this.cancelDrag(d); return; }
    if (!d.moved) {
      if (this.data.armed) {
        this.hooks.onPlace(this.toWorld(e.offsetX, e.offsetY));
      } else if (d.shift) {
        this.hooks.onGroup(this.toggled(d.p));
      } else {
        const id = d.p ? d.p.id : null;
        const twice = this.doubleTap(id, e.clientX, e.clientY);
        if (twice) this.hooks.onHighlight(twice);
        else this.hooks.onSelect(id);
      }
      this.draw();
      return;
    }
    if (d.kind === 'marquee') { this.hooks.onGroup(this.inMarquee(d).map((p) => p.id)); return; }
    if (d.kind === 'group') {
      const undo = () => d.items.forEach((i) => Object.assign(i.p, { x: i.x, y: i.y }));
      if (d.items.some((i) => i.p.x !== i.x || i.p.y !== i.y)) this.hooks.onMoveGroup(d.items.map(({ p }) => ({ id: p.id, x: p.x, y: p.y })), undo);
      this.draw();
      return;
    }
    if (d.kind === 'move' && (d.p.x !== d.orig.x || d.p.y !== d.orig.y)) this.hooks.onMove(d.p.id, d.p.x, d.p.y);
    if (d.kind === 'resize' && (d.p.width !== d.orig.width || d.p.depth !== d.orig.depth)) this.hooks.onResize(d.p.id, d.p.width, d.p.depth);
    if (d.kind !== 'pan') this.hooks.onSelect(d.p.id);
    this.draw();
  }

  cancelDrag(d = this.drag) {
    if (d && d.p && d.orig) Object.assign(d.p, { x: d.orig.x, y: d.orig.y, width: d.orig.width, depth: d.orig.depth });
    if (d && d.items) d.items.forEach((i) => Object.assign(i.p, { x: i.x, y: i.y }));
    this.drag = null;
    this.guides = [];
    this.draw();
  }

  /** Moves the group as one block: it snaps by its outer edges and stops at the walls. */
  moveGroup(d, dx, dy) {
    const { width: W, length: L } = this.data.warehouse;
    const x0 = Math.min(...d.items.map((i) => i.x));
    const y0 = Math.min(...d.items.map((i) => i.y));
    const w = Math.max(...d.items.map((i) => i.x + i.p.width)) - x0;
    const h = Math.max(...d.items.map((i) => i.y + i.p.depth)) - y0;
    const moving = new Set(d.items.map((i) => i.p.id));
    const others = this.data.placements.filter((p) => !moving.has(p.id)).map((p) => this.rectOf(p));
    const th = snapThreshold(this.scale, Math.min(...d.items.map((i) => i.p.boxWidth)), Math.min(...d.items.map((i) => i.p.boxDepth)));
    const snapped = snapRect({ x: x0 + dx, y: y0 + dy, w, d: h }, others, th, { w: W, d: L });
    const x = Math.max(0, Math.min(W - w, snapped.x));
    const y = Math.max(0, Math.min(L - h, snapped.y));
    for (const i of d.items) {
      i.p.x = Math.round((i.x + x - x0) * 1000) / 1000;
      i.p.y = Math.round((i.y + y - y0) * 1000) / 1000;
    }
    this.guides = snapped.guides.filter((g) => (g.axis === 'x' ? x === snapped.x : y === snapped.y));
    this.draw();
  }

  /** Box areas touched by the selection rectangle, covered ones included. Doors are fixtures and stay put. */
  inMarquee(d) {
    const a = this.toWorld(Math.min(d.sx, d.ex), Math.min(d.sy, d.ey));
    const b = this.toWorld(Math.max(d.sx, d.ex), Math.max(d.sy, d.ey));
    return this.data.placements.filter((p) => p.kind !== 'door' && p.x < b.x && p.x + p.width > a.x && p.y < b.y && p.y + p.depth > a.y);
  }

  /** Shift-click: adds an area to the group or takes it out; on empty floor it clears the group. */
  toggled(p) {
    if (!p) return [];
    const ids = new Set(this.data.groupIds);
    const sel = this.data.placements.find((x) => x.id === this.data.selectedId);
    if (sel && sel.kind !== 'door') ids.add(sel.id);
    if (p.kind !== 'door' && !ids.delete(p.id)) ids.add(p.id);
    return [...ids];
  }

  /* ------------------------------ draw ------------------------------ */
  draw() {
    const { ctx, data } = this;
    if (!this.w || !data || !data.warehouse) return;
    const dpr = this.dpr;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, this.w, this.h);
    const wh = data.warehouse;
    const S = this.scale;
    const X = (x) => this.ox + x * S;
    const Y = (y) => this.oy + y * S;

    // floor + grid
    ctx.fillStyle = css('--surface');
    ctx.fillRect(X(0), Y(0), wh.width * S, wh.length * S);
    const step = S < 8 ? 5 : 1;
    ctx.lineWidth = 1;
    for (let x = 0; x <= wh.width + 1e-9; x += step) {
      ctx.strokeStyle = x % 5 === 0 ? css('--grid-strong') : css('--grid');
      line(ctx, X(x), Y(0), X(x), Y(wh.length));
    }
    for (let y = 0; y <= wh.length + 1e-9; y += step) {
      ctx.strokeStyle = y % 5 === 0 ? css('--grid-strong') : css('--grid');
      line(ctx, X(0), Y(y), X(wh.width), Y(y));
    }
    ctx.strokeStyle = css('--wall');
    ctx.lineWidth = 3;
    ctx.strokeRect(X(0), Y(0), wh.width * S, wh.length * S);

    // scale label
    ctx.fillStyle = css('--muted');
    ctx.font = '11px system-ui, sans-serif';
    ctx.textBaseline = 'bottom';
    ctx.fillText(`${wh.width} × ${wh.length} m · grid ${step} m`, X(0), Y(0) - 4);

    // highlight: one box (double-click) or every area of a product (search)
    const hl = data.highlightBoxId || data.highlightId;
    const isHl = (p) => (data.highlightBoxId ? p.id === hl : p.productId === hl);
    const ink = css('--text');
    for (const p of data.placements) {
      const r = this.rectOf(p);
      if (p.kind === 'door') { this.drawDoor(ctx, p, r, X, Y, S, hl); continue; }
      const prod = p.productId ? data.products.get(p.productId) : null;
      const dim = hl && !isHl(p);
      const base = prod ? prod.color : '#9aa5b1';
      ctx.globalAlpha = dim ? 0.25 : 1;
      // body; a soft shadow lifts it off whatever it is stacked on
      ctx.fillStyle = p.boxes ? base : hexA(base, 0.18);
      if (p.boxes) { ctx.shadowColor = 'rgba(0,0,0,.55)'; ctx.shadowBlur = 6; }
      ctx.fillRect(X(r.x), Y(r.y), r.w * S, r.d * S);
      ctx.shadowColor = 'transparent';
      ctx.shadowBlur = 0;
      ctx.strokeStyle = p.boxes ? 'rgba(0,0,0,.55)' : base;
      ctx.lineWidth = 1.5;
      if (!p.boxes) ctx.setLineDash([5, 4]);
      ctx.strokeRect(X(r.x) + 0.5, Y(r.y) + 0.5, r.w * S - 1, r.d * S - 1);
      ctx.setLineDash([]);
      ctx.globalAlpha = 1;
    }

    // name tags: after every body, each in the visible part of its area (see labels.js)
    const byId = new Map(data.placements.map((p) => [p.id, p]));
    const items = data.placements.map((p) => {
      const r = this.rectOf(p);
      return { id: p.id, rect: { x: X(r.x), y: Y(r.y), w: r.w * S, d: r.d * S }, count: p.boxes, code: p.kind === 'door' ? p.label : data.products.get(p.productId)?.code || 'Empty' };
    });
    ctx.font = '600 10px system-ui, sans-serif';
    ctx.textBaseline = 'top';
    for (const t of planTags(items, (text) => ctx.measureText(text).width / 10)) {
      const p = byId.get(t.id);
      if (p.kind === 'door') continue; // doors draw their own badge
      ctx.globalAlpha = hl && !isHl(p) ? 0.35 : 1;
      ctx.fillStyle = p.boxes ? textOn(data.products.get(p.productId)?.color || '#9aa5b1') : ink;
      t.lines.forEach((text, n) => {
        ctx.font = `${/^(Qty|↓)/.test(text) ? 400 : 600} ${t.size}px system-ui, sans-serif`;
        ctx.fillText(text, t.rect.x + t.pad, t.rect.y + t.pad * 0.75 + n * t.size * LINE_HEIGHT);
      });
      if (t.more) {
        // no room to list what is underneath: a "+2" badge hanging off the bottom right corner
        const text = `+${t.more}`;
        ctx.font = '700 9px system-ui, sans-serif';
        const w = ctx.measureText(text).width + 6;
        const bx = t.rect.x + t.rect.w - w + 3;
        const by = t.rect.y + t.rect.d - 6;
        ctx.fillStyle = 'rgba(20,28,38,.9)';
        ctx.fillRect(bx, by, w, 11);
        ctx.fillStyle = '#fff';
        ctx.fillText(text, bx + 3, by + 1.5);
      }
    }
    ctx.globalAlpha = 1;

    // highlight frames above everything stacked on the area
    if (hl) {
      ctx.strokeStyle = css('--hl');
      ctx.lineWidth = 3;
      for (const p of data.placements) {
        if (p.kind === 'door' || !isHl(p)) continue;
        const r = this.rectOf(p);
        ctx.strokeRect(X(r.x) - 3, Y(r.y) - 3, r.w * S + 6, r.d * S + 6);
      }
    }

    // selection on top
    const sel = data.placements.find((p) => p.id === data.selectedId);
    if (sel) {
      const r = this.rectOf(sel);
      ctx.strokeStyle = css('--accent');
      ctx.lineWidth = 2.5;
      ctx.strokeRect(X(r.x) - 1.5, Y(r.y) - 1.5, r.w * S + 3, r.d * S + 3);
      ctx.fillStyle = css('--accent');
      ctx.beginPath();
      ctx.arc(X(r.x + r.w), Y(r.y + r.d), 7, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = '#fff';
      ctx.lineWidth = 2;
      ctx.stroke();
    }

    // group: every selected area, or what the selection rectangle would pick up
    const box = this.drag?.kind === 'marquee' && this.drag.moved ? this.drag : null;
    const group = box ? this.inMarquee(box) : data.placements.filter((p) => data.groupIds?.has(p.id));
    ctx.strokeStyle = css('--accent');
    ctx.lineWidth = 2.5;
    for (const p of group) {
      const r = this.rectOf(p);
      ctx.fillStyle = hexA('#2563eb', 0.14);
      ctx.fillRect(X(r.x), Y(r.y), r.w * S, r.d * S);
      ctx.strokeRect(X(r.x) - 1, Y(r.y) - 1, r.w * S + 2, r.d * S + 2);
    }
    if (box) {
      const at = [Math.min(box.sx, box.ex), Math.min(box.sy, box.ey), Math.abs(box.ex - box.sx), Math.abs(box.ey - box.sy)];
      ctx.fillStyle = hexA('#2563eb', 0.12);
      ctx.fillRect(...at);
      ctx.lineWidth = 1.5;
      ctx.setLineDash([5, 4]);
      ctx.strokeRect(...at);
      ctx.setLineDash([]);
    }

    // snap guides
    ctx.strokeStyle = css('--hl');
    ctx.setLineDash([6, 4]);
    ctx.lineWidth = 1.5;
    for (const g of this.guides) {
      if (g.axis === 'x') line(ctx, X(g.at), 0, X(g.at), this.h);
      else line(ctx, 0, Y(g.at), this.w, Y(g.at));
    }
    ctx.setLineDash([]);
  }
}

Map2D.prototype.drawDoor = function drawDoor(ctx, p, r, X, Y, S, hl) {
  const col = this.data.doorColor || '#facc15';
  const x = X(r.x);
  const y = Y(r.y);
  const w = r.w * S;
  const h = r.d * S;
  ctx.globalAlpha = hl ? 0.45 : 1;
  ctx.fillStyle = col;
  ctx.fillRect(x, y, w, h);
  // hazard stripes so a door never looks like a product area
  ctx.save();
  ctx.beginPath();
  ctx.rect(x, y, w, h);
  ctx.clip();
  ctx.fillStyle = 'rgba(0,0,0,.22)';
  const band = 7;
  for (let k = -Math.ceil(h / band) - 1; k * band < w + h; k += 2) {
    ctx.beginPath();
    ctx.moveTo(x + k * band, y);
    ctx.lineTo(x + (k + 1) * band, y);
    ctx.lineTo(x + (k + 1) * band - h, y + h);
    ctx.lineTo(x + k * band - h, y + h);
    ctx.closePath();
    ctx.fill();
  }
  ctx.restore();
  ctx.strokeStyle = 'rgba(0,0,0,.7)';
  ctx.lineWidth = 1.5;
  ctx.strokeRect(x + 0.5, y + 0.5, w - 1, h - 1);
  const text = `🚪 ${p.label}`;
  ctx.font = '600 11px system-ui, sans-serif';
  const tw = ctx.measureText(text).width + 10;
  if (w < tw + 4 || h < 16) {
    // too small for a badge: write the label just above the door
    ctx.fillStyle = getComputedStyle(this.canvas).getPropertyValue('--text') || '#1c2530';
    ctx.textBaseline = 'bottom';
    ctx.fillText(p.label, x, y - 2);
    ctx.globalAlpha = 1;
    return;
  }
  const bx = x + w / 2 - tw / 2;
  const by = y + h / 2 - 9;
  ctx.fillStyle = 'rgba(20,28,38,.85)';
  ctx.beginPath();
  ctx.roundRect ? ctx.roundRect(bx, by, tw, 18, 9) : ctx.rect(bx, by, tw, 18);
  ctx.fill();
  ctx.fillStyle = '#fff';
  ctx.textBaseline = 'middle';
  ctx.fillText(text, bx + 5, by + 9);
  ctx.globalAlpha = 1;
};

function inside(r, x, y) { return x >= r.x && x <= r.x + r.w && y >= r.y && y <= r.y + r.d; }
function line(ctx, x1, y1, x2, y2) { ctx.beginPath(); ctx.moveTo(x1, y1); ctx.lineTo(x2, y2); ctx.stroke(); }
function hexA(hex, a) {
  const n = parseInt(hex.slice(1), 16);
  return `rgba(${n >> 16},${(n >> 8) & 255},${n & 255},${a})`;
}
export function textOn(hex) {
  const n = parseInt(hex.slice(1), 16);
  const l = (0.299 * (n >> 16) + 0.587 * ((n >> 8) & 255) + 0.114 * (n & 255)) / 255;
  return l > 0.6 ? '#1c2530' : '#ffffff';
}
