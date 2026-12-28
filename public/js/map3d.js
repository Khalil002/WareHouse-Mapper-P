// 3D view of one floor: each area is a solid block holding the combined volume of its boxes.
// Renders on demand (only when something changes) to stay light on phones.
import * as THREE from '../vendor/three.min.js';
import { footprint, heightOf, stackLayout } from '../shared/model.js';
import { doubleTap } from './taps.js';
import { freeRect, stackAt } from './labels.js';

const STICKER = 2.6; // label width / height
const MAX_STICKER = 0.8; // metres high


export class Map3D {
  constructor(host, { onSelect, onHighlight, onPlace, onHover, isArmed }) {
    this.host = host;
    this.onSelect = onSelect;
    this.onHighlight = onHighlight;
    this.doubleTap = doubleTap();
    this.onPlace = onPlace;
    this.onHover = onHover;
    this.tops = [];
    this.turn = 0;
    this.isArmed = isArmed;
    this.ready = false;
  }

  init() {
    if (this.ready) return;
    this.ready = true;
    const dark = isDark();
    this.renderer = new THREE.WebGLRenderer({ antialias: true });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.host.appendChild(this.renderer.domElement);

    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color(dark ? 0x11161c : 0xeef2f6);
    this.camera = new THREE.PerspectiveCamera(45, 1, 0.1, 2000);
    this.hemi = new THREE.HemisphereLight(0xffffff, dark ? 0x222833 : 0xb8c2cc, 1.8);
    this.scene.add(this.hemi);
    const sun = new THREE.DirectionalLight(0xffffff, 1.6);
    sun.position.set(30, 50, 20);
    this.scene.add(sun);

    this.controls = new THREE.OrbitControls(this.camera, this.renderer.domElement);
    this.controls.enableDamping = false;
    this.controls.maxPolarAngle = Math.PI / 2 - 0.03;
    this.controls.addEventListener('change', () => {
      const q = this.quarter();
      if (q !== this.turn) { this.turn = q; this.tops.forEach((t) => this.layoutTop(t)); }
      this.render();
    });

    this.world = new THREE.Group();
    this.scene.add(this.world);
    this.raycaster = new THREE.Raycaster();

    const el = this.renderer.domElement;
    let down = null;
    el.addEventListener('pointerdown', (e) => { down = { x: e.clientX, y: e.clientY }; this.onHover([]); });
    el.addEventListener('pointermove', (e) => { if (e.pointerType === 'mouse' && !e.buttons) this.onHover(this.stackUnder(e), e.clientX, e.clientY); });
    el.addEventListener('pointerleave', () => this.onHover([]));
    el.addEventListener('wheel', () => this.onHover([]), { passive: true });
    el.addEventListener('pointerup', (e) => {
      if (down && Math.hypot(e.clientX - down.x, e.clientY - down.y) < 6) {
        const w = this.isArmed() ? this.worldFromClient(e.clientX, e.clientY) : null;
        if (w) this.onPlace(w); else this.pick(e);
      }
      down = null;
    });
    new ResizeObserver(() => this.resize()).observe(this.host);
    this.resize();
  }

  resize() {
    if (!this.ready) return;
    const w = this.host.clientWidth;
    const h = this.host.clientHeight;
    if (!w || !h) return;
    this.renderer.setSize(w, h);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this.render();
  }

  render() {
    if (this.ready) this.renderer.render(this.scene, this.camera);
  }

  /** data: { warehouse, floor, placements, products(Map), selectedId, highlightId, highlightBoxId, groupIds(Set) } */
  set(data) {
    this.init();
    const whChanged = !this.data || this.data.warehouse?.id !== data.warehouse?.id || this.data.floor?.id !== data.floor?.id;
    this.data = data;
    this.build();
    if (whChanged) this.view('angle');
    else this.render();
  }

  clearWorld() {
    for (const o of [...this.world.children]) {
      this.world.remove(o);
      o.traverse((c) => {
        if (c.geometry) c.geometry.dispose();
        if (c.material) (Array.isArray(c.material) ? c.material : [c.material]).forEach((m) => { m.map?.dispose(); m.dispose(); });
      });
    }
  }

  build() {
    this.clearWorld();
    this.tops = [];
    this.turn = this.quarter();
    const { warehouse: wh, floor, products, selectedId, highlightId, highlightBoxId } = this.data;
    // highlight: one box (double-click) or every area of a product (search)
    const hl = highlightBoxId || highlightId;
    const isHl = (p) => Boolean(hl) && (highlightBoxId ? p.id === hl : p.productId === hl);
    const placements = this.data.placements.filter((p) => p.kind !== 'door');
    if (!wh) return;
    const dark = isDark();
    this.scene.background = new THREE.Color(dark ? 0x11161c : 0xeef2f6);
    this.hemi.color.set(0xffffff); this.hemi.groundColor.set(dark ? 0x222833 : 0xb8c2cc);

    // floor slab + grid + low walls
    const slab = new THREE.Mesh(new THREE.BoxGeometry(wh.width, 0.1, wh.length), new THREE.MeshLambertMaterial({ color: dark ? 0x2a333d : 0xdfe5eb }));
    slab.position.set(wh.width / 2, -0.05, wh.length / 2);
    this.world.add(slab);
    // 1 m grid clipped to the floor
    const pts = [];
    for (let x = 0; x <= wh.width + 1e-9; x += 1) pts.push(x, 0.003, 0, x, 0.003, wh.length);
    for (let z = 0; z <= wh.length + 1e-9; z += 1) pts.push(0, 0.003, z, wh.width, 0.003, z);
    const gridGeo = new THREE.BufferGeometry();
    gridGeo.setAttribute('position', new THREE.Float32BufferAttribute(pts, 3));
    this.world.add(new THREE.LineSegments(gridGeo, new THREE.LineBasicMaterial({ color: dark ? 0x3a4654 : 0xc3ccd6 })));
    // low walls so the outline reads without hiding the boxes
    const wallMat = new THREE.MeshLambertMaterial({ color: dark ? 0x56677a : 0x9aa6b3 });
    const wallH = 0.3;
    const t = 0.08;
    for (const [w, d, x, z] of [[wh.width + t, t, wh.width / 2, -t / 2], [wh.width + t, t, wh.width / 2, wh.length + t / 2], [t, wh.length, -t / 2, wh.length / 2], [t, wh.length, wh.width + t / 2, wh.length / 2]]) {
      const m = new THREE.Mesh(new THREE.BoxGeometry(w, wallH, d), wallMat);
      m.position.set(x, wallH / 2, z);
      this.world.add(m);
    }

    // one solid block per area: the combined volume of its boxes
    const grey = new THREE.Color(dark ? 0x3b4550 : 0xc9d0d8);
    this.pickables = [];
    const emptyMat = new THREE.MeshBasicMaterial({ color: 0x9aa5b1, transparent: true, opacity: 0.25 });
    const maxH = floor?.height || 4;
    const doorCol = new THREE.Color(this.data.doorColor || '#facc15');
    for (const d of this.data.doors || []) {
      const h = d.height || 2.2;
      const geo = new THREE.BoxGeometry(d.width, h, d.depth);
      const door = new THREE.Mesh(geo, new THREE.MeshLambertMaterial({ color: doorCol, transparent: true, opacity: 0.55 }));
      door.position.set(d.x + d.width / 2, h / 2, d.y + d.depth / 2);
      door.userData.placementId = d.id;
      this.world.add(door);
      this.pickables.push(door);
      const edges = new THREE.LineSegments(new THREE.EdgesGeometry(geo), new THREE.LineBasicMaterial({ color: d.id === selectedId ? 0x2563eb : 0x000000, transparent: d.id !== selectedId, opacity: d.id === selectedId ? 1 : 0.5 }));
      edges.position.copy(door.position);
      this.world.add(edges);
      this.sticker({ ...d, kind: 'door' }, null, { base: 0, height: h, top: false });
      if (d.id === selectedId) this.world.add(this.floatingTag({ ...d, kind: 'door' }, null, h));
    }
    const stack = stackLayout(placements);
    for (const [i, p] of placements.entries()) {
      const { base } = stack.get(p.id);
      const fp = footprint(p);
      const prod = p.productId ? products.get(p.productId) : null;
      const h = heightOf(p);
      const cx = p.x + fp.w / 2;
      const cz = p.y + fp.d / 2;
      let top = 0;
      if (p.boxes > 0) {
        const col = new THREE.Color(prod ? prod.color : '#9aa5b1');
        if (hl && !isHl(p)) col.lerp(grey, 0.75);
        const shown = Math.max(0.02, h);
        const geo = new THREE.BoxGeometry(fp.w, shown, fp.d);
        const over = base + shown > maxH;
        const block = new THREE.Mesh(geo, new THREE.MeshLambertMaterial({ color: col, transparent: over, opacity: over ? 0.75 : 1 }));
        block.position.set(cx, base + shown / 2, cz);
        block.userData.placementId = p.id;
        this.world.add(block);
        this.pickables.push(block);
        const edges = new THREE.LineSegments(new THREE.EdgesGeometry(geo), new THREE.LineBasicMaterial({ color: 0x000000, transparent: true, opacity: 0.35 }));
        edges.position.copy(block.position);
        this.world.add(edges);
        top = base + shown;
      } else {
        top = base;
        const pad = new THREE.Mesh(new THREE.PlaneGeometry(fp.w, fp.d), emptyMat.clone());
        pad.rotation.x = -Math.PI / 2;
        pad.position.set(cx, base + 0.01, cz);
        pad.userData.placementId = p.id;
        this.world.add(pad);
        this.pickables.push(pad);
      }
      const hh = Math.max(top - base, 0.05);
      const outline = (grow, color) => {
        const o = new THREE.LineSegments(
          new THREE.EdgesGeometry(new THREE.BoxGeometry(fp.w + grow, hh + grow, fp.d + grow)),
          new THREE.LineBasicMaterial({ color }),
        );
        o.position.set(cx, base + hh / 2, cz);
        this.world.add(o);
      };
      // nested amber frames read as one thick line, and stay visible around the blue selection
      if (isHl(p)) for (const grow of [0.1, 0.14, 0.18]) outline(grow, 0xf59e0b);
      if (p.id === selectedId || this.data.groupIds?.has(p.id)) outline(0.06, 0x2563eb);
      const covers = placements.slice(i + 1).map((q) => ({ x: q.x, y: q.y, w: q.width, d: q.depth }));
      this.sticker(p, prod, { base, height: top - base, covers, sides: p.boxes > 0, faded: Boolean(hl) && !isHl(p) });
      if (p.id === selectedId || p.id === highlightBoxId) this.world.add(this.floatingTag(p, prod, top));
    }
  }

  /** Label texture: a white sticker like on a real box, or a dark tag for the floating label. */
  texture(p, prod, dark = false) {
    const door = p.kind === 'door';
    const title = door ? p.label : prod?.code || 'Empty';
    const sub = door ? 'Door' : p.boxes ? `Qty: ${p.boxes}` : '';
    const c = document.createElement('canvas');
    c.width = 384;
    c.height = 384 / STICKER;
    const g = c.getContext('2d');
    g.fillStyle = dark ? 'rgba(20,28,38,.92)' : '#f8fafc';
    roundRect(g, 3, 3, c.width - 6, c.height - 6, 18);
    g.fill();
    g.textAlign = 'center';
    g.fillStyle = dark ? '#fff' : '#111827';
    g.font = '700 66px system-ui, sans-serif';
    g.fillText(title, c.width / 2, sub ? 68 : 96, c.width - 30);
    g.font = '600 56px system-ui, sans-serif';
    g.fillStyle = dark ? '#cbd5e1' : '#374151';
    g.fillText(sub, c.width / 2, 126, c.width - 30);
    const tex = new THREE.CanvasTexture(c);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.anisotropy = this.renderer.capabilities.getMaxAnisotropy(); // keeps slanted text sharp
    return tex;
  }

  /**
   * Sticks a label on the four sides of a block and on the uncovered part of its top. Labels are part of the scene,
   * so boxes in front or on top hide them instead of the texts piling up.
   */
  sticker(p, prod, { base, height, covers = [], sides = true, top = true, faded = false }) {
    const mat = new THREE.MeshBasicMaterial({ map: this.texture(p, prod), transparent: true, opacity: faded ? 0.35 : 1 });
    const cx = p.x + p.width / 2;
    const cz = p.y + p.depth / 2;
    const gap = 0.012;
    if (sides) {
      const pos = [];
      const uv = [];
      // [face width, outward normal x, z]
      for (const [w, nx, nz] of [[p.width, 0, 1], [p.width, 0, -1], [p.depth, 1, 0], [p.depth, -1, 0]]) {
        const h = Math.min(height * 0.8, (w * 0.9) / STICKER, MAX_STICKER);
        if (h < 0.05) continue;
        const half = (h * STICKER) / 2;
        const ox = nx * (p.width / 2 + gap);
        const oz = nz * (p.depth / 2 + gap);
        // "right" as seen by someone facing this side
        const at = (r, y) => [ox + nz * r, y, oz - nx * r];
        const a = at(-half, -h / 2);
        const b = at(half, -h / 2);
        const c = at(half, h / 2);
        const d = at(-half, h / 2);
        pos.push(...a, ...b, ...c, ...a, ...c, ...d);
        uv.push(0, 0, 1, 0, 1, 1, 0, 0, 1, 1, 0, 1);
      }
      if (pos.length) {
        const geo = new THREE.BufferGeometry();
        geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
        geo.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
        const m = new THREE.Mesh(geo, mat);
        m.position.set(cx, base + height / 2, cz);
        m.renderOrder = 1; // after see-through doors
        this.world.add(m);
      }
    }
    if (top) {
      const m = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), mat);
      m.geometry.rotateX(-Math.PI / 2);
      m.position.y = base + height + gap;
      m.renderOrder = 1;
      this.world.add(m);
      this.tops.push({ mesh: m, rect: { x: p.x, y: p.y, w: p.width, d: p.depth }, covers });
      this.layoutTop(this.tops[this.tops.length - 1]);
    }
  }

  /** Quarter turn (0-3) that makes text on top of the boxes read upright from the camera. */
  quarter() {
    const { x, z } = this.camera.position;
    const t = this.controls.target;
    return ((Math.round(Math.atan2(x - t.x, z - t.z) / (Math.PI / 2)) % 4) + 4) % 4;
  }

  layoutTop({ mesh, rect, covers }) {
    const q = this.turn;
    const r = freeRect(rect, covers, q % 2 ? 1 / STICKER : STICKER);
    const [across, deep] = r ? (q % 2 ? [r.d, r.w] : [r.w, r.d]) : [0, 0];
    const h = Math.min(deep * 0.8, (across * 0.9) / STICKER, MAX_STICKER);
    mesh.visible = h >= 0.05;
    if (!mesh.visible) return;
    mesh.position.x = r.x + r.w / 2;
    mesh.position.z = r.y + r.d / 2;
    mesh.scale.set(h * STICKER, 1, h);
    mesh.rotation.y = (q * Math.PI) / 2;
  }

  /** The one floating tag: marks the selected or highlighted box, always in front and always the same size. */
  floatingTag(p, prod, y) {
    const s = new THREE.Sprite(new THREE.SpriteMaterial({ map: this.texture(p, prod, true), depthTest: false, transparent: true, sizeAttenuation: false }));
    s.scale.set(0.17, 0.17 / STICKER, 1);
    s.center.set(0.5, -0.15);
    s.position.set(p.x + p.width / 2, y, p.y + p.depth / 2);
    s.renderOrder = 10;
    return s;
  }

  /** Areas stacked under the pointer, top first; empty when it is not over a box. */
  stackUnder(e) {
    const hit = this.raycast(e.clientX, e.clientY);
    if (!hit) return [];
    const id = hit.object.userData.placementId;
    const door = (this.data.doors || []).find((d) => d.id === id);
    if (door) return [{ ...door, kind: 'door' }];
    const { direction } = this.raycaster.ray;
    // step just inside the block, so a side shared with a neighbour does not count as both
    const list = stackAt(this.data.placements.filter((p) => p.kind !== 'door'), hit.point.x + direction.x * 0.005, hit.point.z + direction.z * 0.005);
    return list.some((p) => p.id === id) ? list : this.data.placements.filter((p) => p.id === id);
  }

  raycast(cx, cy) {
    const r = this.renderer.domElement.getBoundingClientRect();
    const v = new THREE.Vector2(((cx - r.left) / r.width) * 2 - 1, -((cy - r.top) / r.height) * 2 + 1);
    this.raycaster.setFromCamera(v, this.camera);
    return this.raycaster.intersectObjects(this.pickables || [], false).find((h) => h.object.userData.placementId) || null;
  }

  pick(e) {
    const id = this.raycast(e.clientX, e.clientY)?.object.userData.placementId || null;
    const twice = this.doubleTap(id, e.clientX, e.clientY);
    if (twice) this.onHighlight(twice);
    else this.onSelect(id);
  }

  /** Floor point (metres, y = map y) under a screen point, or null. */
  worldFromClient(cx, cy) {
    if (!this.ready) return null;
    const r = this.renderer.domElement.getBoundingClientRect();
    if (cx < r.left || cx > r.right || cy < r.top || cy > r.bottom) return null;
    const v = new THREE.Vector2(((cx - r.left) / r.width) * 2 - 1, -((cy - r.top) / r.height) * 2 + 1);
    this.raycaster.setFromCamera(v, this.camera);
    const { origin, direction } = this.raycaster.ray;
    if (Math.abs(direction.y) < 1e-6) return null;
    const t = -origin.y / direction.y;
    if (t < 0) return null;
    return { x: origin.x + direction.x * t, y: origin.z + direction.z * t };
  }

  view(kind) {
    if (!this.data?.warehouse) return;
    const wh = this.data.warehouse;
    const cx = wh.width / 2;
    const cz = wh.length / 2;
    const span = Math.max(wh.width, wh.length);
    this.controls.target.set(cx, 0, cz);
    if (kind === 'top') this.camera.position.set(cx, span * 1.25, cz + 0.01);
    else this.camera.position.set(cx + span * 0.25, span * 0.55, cz + span * 0.75);
    this.camera.lookAt(cx, 0, cz);
    this.controls.update();
    this.render();
  }

  focus(id) {
    const p = this.data?.placements.find((x) => x.id === id);
    if (!p) return;
    const fp = footprint(p);
    const cx = p.x + fp.w / 2;
    const cz = p.y + fp.d / 2;
    const dist = Math.max(4, Math.max(fp.w, fp.d) * 3);
    this.controls.target.set(cx, 0.5, cz);
    this.camera.position.set(cx + dist * 0.4, dist * 0.8, cz + dist);
    this.controls.update();
    this.render();
  }
}

function roundRect(g, x, y, w, h, r) {
  g.beginPath();
  g.moveTo(x + r, y);
  g.arcTo(x + w, y, x + w, y + h, r);
  g.arcTo(x + w, y + h, x, y + h, r);
  g.arcTo(x, y + h, x, y, r);
  g.arcTo(x, y, x + w, y, r);
  g.closePath();
}

export function isDark() {
  const t = document.documentElement.dataset.theme;
  return t ? t === 'dark' : matchMedia('(prefers-color-scheme: dark)').matches;
}
