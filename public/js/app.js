// WarehouseMapper web app: sidebar, 2D/3D map, panels, inventory, products, ledger, search.
import * as M from '../shared/model.js';
import { Store } from './store.js';
import { Map2D } from './map2d.js';
import { Map3D, isDark } from './map3d.js';
import { DOUBLE_TAP_MS } from './taps.js';

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmt = (n) => Number(n || 0).toLocaleString();
const cm = (m) => Math.round(m * 1000) / 10; // metres -> cm for box sizes
const isMobile = () => matchMedia('(max-width: 820px)').matches;

const store = new Store();
const saved = JSON.parse(localStorage.getItem('warehousemapper.ui') || '{}');
const ui = {
  view: 'map',
  whId: saved.whId || null,
  floorId: saved.floorId || null,
  mode: saved.mode || '2d',
  selectedId: null,
  highlightId: null, // product whose areas are highlighted (search)
  highlightBoxId: null, // single box highlighted by a double-click; use setHighlight() to change either
  groupIds: new Set(), // areas picked with shift on the 2D map; never together with selectedId
  armed: null, // { kind: 'box' | 'stock', id, name } waiting for a tap on the map
  panelOpen: !isMobile(),
  invWh: '',
};
const saveUi = () => localStorage.setItem('warehousemapper.ui', JSON.stringify({ whId: ui.whId, floorId: ui.floorId, mode: ui.mode }));

const S = () => store.state;
const productsById = () => new Map(S().products.map((p) => [p.id, p]));
const currentWh = () => S().warehouses.find((w) => w.id === ui.whId) || null;
const currentFloor = () => currentWh()?.floors.find((f) => f.id === ui.floorId) || null;
const floorPlacements = () => S().placements.filter((p) => p.warehouseId === ui.whId && p.floorId === ui.floorId);
const floorDoors = () => M.doorsOf(S()).filter((d) => d.warehouseId === ui.whId && d.floorId === ui.floorId);
const isDoorId = (id) => Boolean(id && M.findDoor(S(), id));

/* ------------------------------------------------------------------ */
/* Small UI helpers                                                   */
/* ------------------------------------------------------------------ */

let toastTimer;
function toast(msg, err = false) {
  const t = $('#toast');
  t.textContent = msg;
  t.className = `toast show${err ? ' err' : ''}`;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.className = 'toast'; }, err ? 4500 : 2200);
}

async function attempt(fn, okMsg) {
  try {
    const r = await fn();
    if (okMsg) toast(okMsg);
    return r;
  } catch (e) {
    toast(e.message || String(e), true);
    return undefined;
  }
}

function download(name, text, type) {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = Object.assign(document.createElement('a'), { href: url, download: name });
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/**
 * Generic form dialog. fields: [{ name, label, type, value, options:[[v,l]], full, step, min, help, html, mount }]
 * onSubmit(values) may throw to show an error. extra: [{ label, cls, onClick }] buttons on the left.
 */
function openForm({ title, fields, submit = 'Save', onSubmit, extra = [], cancel = 'Cancel' }) {
  const dlg = $('#dlg');
  $('#dlg-title').textContent = title;
  $('#dlg-error').textContent = '';
  const body = $('#dlg-body');
  body.innerHTML = fields.map((f) => {
    if (f.type === 'html') return `<div class="${f.full !== false ? 'dlg-text' : ''}" data-html="${esc(f.name || '')}">${f.html}</div>`;
    const id = `f-${f.name}`;
    const common = `id="${id}" name="${esc(f.name)}" ${f.required ? 'required' : ''} ${f.placeholder ? `placeholder="${esc(f.placeholder)}"` : ''}`;
    let input;
    if (f.type === 'select') {
      input = `<select ${common}>${f.options.map(([v, l]) => `<option value="${esc(v)}" ${String(v) === String(f.value ?? '') ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select>`;
    } else if (f.type === 'textarea') {
      input = `<textarea ${common}>${esc(f.value ?? '')}</textarea>`;
    } else {
      input = `<input ${common} type="${f.type || 'text'}" value="${esc(f.value ?? '')}" ${f.step ? `step="${f.step}"` : ''} ${f.min !== undefined ? `min="${f.min}"` : ''} ${f.type === 'number' ? 'inputmode="decimal"' : ''} ${f.autocap === false ? 'autocapitalize="off"' : ''}>`;
    }
    return `<label class="field ${f.full ? 'full' : ''}" for="${id}">${esc(f.label)}${input}${f.help ? `<span class="help">${esc(f.help)}</span>` : ''}</label>`;
  }).join('');
  for (const f of fields) if (f.mount) f.mount($(`[data-html="${f.name}"]`, body) || body, dlg);

  const actions = $('#dlg-actions');
  actions.innerHTML = '';
  extra.forEach((x, i) => {
    const b = Object.assign(document.createElement('button'), { type: 'button', className: `btn ${x.cls || 'ghost'} ${i === 0 ? 'left' : ''}`, textContent: x.label });
    b.addEventListener('click', async () => {
      try { if ((await x.onClick()) !== false) dlg.close(); } catch (e) { $('#dlg-error').textContent = e.message; }
    });
    actions.appendChild(b);
  });
  const c = Object.assign(document.createElement('button'), { type: 'button', className: 'btn ghost', textContent: cancel });
  c.addEventListener('click', () => dlg.close());
  actions.appendChild(c);
  if (onSubmit) {
    const s = Object.assign(document.createElement('button'), { type: 'submit', className: 'btn', textContent: submit });
    actions.appendChild(s);
  }
  const form = $('#dlg-form');
  form.onsubmit = async (e) => {
    e.preventDefault();
    if (!onSubmit) return dlg.close();
    const values = {};
    for (const f of fields) if (f.name && f.type !== 'html') values[f.name] = form.elements[f.name].value;
    const btn = form.querySelector('button[type=submit]');
    btn.disabled = true;
    try {
      await onSubmit(values);
      dlg.close();
    } catch (err) {
      $('#dlg-error').textContent = err.message || String(err);
    } finally {
      btn.disabled = false;
    }
  };
  dlg.showModal();
  const first = body.querySelector('input:not([type=color]), select, textarea');
  if (first && !isMobile()) first.focus();
}

function confirmDialog(title, text, okLabel = 'Delete') {
  return new Promise((resolve) => {
    let ok = false;
    openForm({
      title,
      fields: [{ type: 'html', name: 'msg', html: `<p>${esc(text)}</p>` }],
      submit: okLabel,
      onSubmit: () => { ok = true; },
    });
    $('#dlg').addEventListener('close', () => resolve(ok), { once: true });
  });
}

/* ------------------------------------------------------------------ */
/* Navigation                                                         */
/* ------------------------------------------------------------------ */

const NAV = [
  ['map', 'Map', '<path d="M3 6l6-3 6 3 6-3v15l-6 3-6-3-6 3z"/><path d="M9 3v15M15 6v15"/>'],
  ['inventory', 'Inventory', '<path d="M4 5h16M4 10h16M4 15h16M4 20h10"/>'],
  ['products', 'Products', '<rect x="4" y="7" width="16" height="13" rx="1"/><path d="M4 7l3-4h10l3 4M10 11h4"/>'],
  ['moves', 'Moves', '<path d="M7 4h10l3 3v13H4V4z"/><path d="M8 10h8M8 14h8M8 18h5"/>'],
];
for (const navEl of [$('#nav-side'), $('#nav-bottom')]) {
  navEl.innerHTML = NAV.map(([id, label, icon]) => `<a href="#${id}" data-view="${id}"><svg viewBox="0 0 24 24">${icon}</svg><span>${label}</span></a>`).join('');
}

function setView(v) {
  ui.view = NAV.some((n) => n[0] === v) ? v : 'map';
  if (location.hash !== `#${ui.view}`) history.replaceState(null, '', `#${ui.view}`);
  $$('[data-view]').forEach((a) => a.classList.toggle('active', a.dataset.view === ui.view));
  const ids = { map: 'view-map', inventory: 'view-inventory', products: 'view-products', moves: 'view-ledger' };
  $$('.view').forEach((el) => el.classList.toggle('active', el.id === ids[ui.view]));
  closeSidebar();
  render();
}
window.addEventListener('hashchange', () => setView(location.hash.slice(1)));

function openSidebar() { document.body.classList.add('side-open'); }
function closeSidebar() { document.body.classList.remove('side-open'); }
$('#btn-menu').addEventListener('click', () => (document.body.classList.contains('side-open') ? closeSidebar() : openSidebar()));
$('#scrim').addEventListener('click', closeSidebar);

function openWarehouse(id, floorId) {
  const wh = S().warehouses.find((w) => w.id === id);
  if (!wh) return;
  ui.whId = wh.id;
  ui.floorId = floorId && wh.floors.some((f) => f.id === floorId) ? floorId : (wh.floors.find((f) => f.id === ui.floorId) ? ui.floorId : wh.floors[0].id);
  ui.selectedId = null;
  saveUi();
  if (ui.view !== 'map') setView('map'); else { closeSidebar(); render(); }
}

/* ------------------------------------------------------------------ */
/* Maps                                                               */
/* ------------------------------------------------------------------ */

const map2d = new Map2D($('#map2d'), {
  onSelect: (id) => selectOnMap(id),
  onHighlight: (id) => toggleBoxHighlight(id),
  onMove: (id, x, y) => attempt(() => store.run(isDoorId(id) ? 'updateDoor' : 'updatePlacement', id, { x, y })),
  onGroup: (ids) => selectGroup(ids),
  onMoveGroup: async (moves, undo) => {
    if (!(await attempt(() => store.run('movePlacements', { moves })))) { undo(); render(); }
  },
  onResize: (id, width, depth) => attempt(() => store.run(isDoorId(id) ? 'updateDoor' : 'updatePlacement', id, { width, depth })),
  onPlace: (world) => placeArmed(world),
  onHover: showMapTip,
});
const map3d = new Map3D($('#map3d'), {
  onSelect: (id) => selectOnMap(id),
  onHighlight: (id) => toggleBoxHighlight(id),
  onPlace: (world) => placeArmed(world),
  onHover: showMapTip,
  isArmed: () => Boolean(ui.armed),
});

/**
 * Selects what was tapped on the map. On phones the details panel slides up over the map, so it waits until
 * a second tap can no longer come: otherwise that tap would land on the panel's buttons.
 */
let selectTimer = 0;
function selectOnMap(id) {
  clearTimeout(selectTimer);
  if (!id || !isMobile() || panel.classList.contains('open')) { select(id); return; }
  selectTimer = setTimeout(() => {
    if ([...floorPlacements(), ...floorDoors()].some((p) => p.id === id)) select(id);
  }, DOUBLE_TAP_MS);
}

/** Mouse hover on either map: lists what is stacked there, top first. */
function showMapTip(stack, x, y) {
  const tip = $('#map-tip');
  tip.hidden = !stack.length || Boolean(ui.armed);
  if (tip.hidden) return;
  tip.innerHTML = stackRows(stack);
  const wrap = $('#map-wrap').getBoundingClientRect();
  const left = x - wrap.left + 14;
  tip.style.left = `${Math.max(4, left + tip.offsetWidth > wrap.width ? left - tip.offsetWidth - 28 : left)}px`;
  tip.style.top = `${Math.max(4, Math.min(y - wrap.top + 14, wrap.height - tip.offsetHeight - 4))}px`;
}

const stackRows = (stack) => stack.map((p) => {
  const prod = productsById().get(p.productId);
  return `<div data-area="${esc(p.id)}"><span class="swatch" style="background:${esc(p.kind === 'door' ? M.doorColor(S()) : prod?.color || '#9aa5b1')}"></span><b>${esc(p.kind === 'door' ? p.label : prod?.code || 'Empty')}</b> <span class="muted">${p.kind === 'door' ? 'Door' : p.boxes ? `Qty: ${fmt(p.boxes)}` : ''}</span></div>`;
}).join('');

/** Shift-drag or shift-click on the 2D map. One area is a normal selection, so its details open. */
function selectGroup(ids) {
  if (ids.length === 1) { select(ids[0]); return; }
  ui.selectedId = null;
  ui.groupIds = new Set(ids);
  render();
}

document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape' || !ui.groupIds.size || $('#dlg').open || e.target.closest?.('input, select, textarea')) return;
  selectGroup([]);
});

function select(id) {
  clearTimeout(selectTimer);
  ui.groupIds = new Set();
  ui.selectedId = id || null;
  if (id) ui.panelOpen = true;
  else if (isMobile()) ui.panelOpen = false;
  render();
}

/** Highlights a product's areas or one box; setting one replaces the other. */
function setHighlight({ productId = null, boxId = null } = {}) {
  ui.highlightId = productId;
  ui.highlightBoxId = boxId;
}

/** Double-click on a box: highlight it, or clear the highlight if it already has it. */
function toggleBoxHighlight(id) {
  if (isDoorId(id)) { select(id); return; }
  setHighlight({ boxId: ui.highlightBoxId === id ? null : id });
  select(isMobile() ? null : id); // on phones the panel would cover the highlighted box
}

function setMode(mode) {
  ui.mode = mode;
  saveUi();
  render();
}
$('#mode-2d').addEventListener('click', () => setMode('2d'));
$('#mode-3d').addEventListener('click', () => setMode('3d'));
$('#map-fit').addEventListener('click', () => (ui.mode === '2d' ? map2d.fit() : map3d.view('angle')));

/** Dropping a box default asks for the product and how many boxes the area holds. */
function createAreaAt(boxTypeId, world) {
  const bt = M.findBoxType(S(), boxTypeId);
  const wh = currentWh();
  if (!bt || !wh) return;
  let chosen = null; // product id
  let creating = false;
  openForm({
    title: `New area · ${bt.name}`,
    submit: 'Place on map',
    fields: [
      {
        type: 'html', name: 'prodpick',
        html: `<label class="field full">Product
          <div class="picker"><input id="na-q" placeholder="Search code or description, or type a new one" autocomplete="off"><ul id="na-list"></ul></div></label>
          <div id="na-new" class="mini-grid" hidden style="margin-top:8px;grid-template-columns:1fr 2fr 1fr">
            <label>Code<input id="na-code" autocapitalize="characters"></label>
            <label>Description<input id="na-desc"></label>
            <label>Units/box<input id="na-upb" type="number" min="1" step="1" value="1"></label>
          </div>`,
        mount: (el) => {
          const q = $('#na-q', el);
          const list = $('#na-list', el);
          const draw = () => {
            const text = q.value.trim();
            const res = text ? M.search(S(), text, { limit: 6 }).products : M.inventory(S()).slice(0, 6);
            const prods = productsById();
            list.innerHTML = res.map((i) => `<li data-pid="${esc(i.productId)}" class="${i.productId === chosen ? 'sel' : ''}"><span class="swatch" style="background:${esc(prods.get(i.productId)?.color)}"></span><b class="mono">${esc(i.code)}</b><span class="muted">${esc(i.description)}</span></li>`).join('')
              + `<li class="create ${creating ? 'sel' : ''}" data-create="1">+ New product${text ? ` “${esc(text)}”` : ''}</li>`;
            $$('[data-pid]', list).forEach((li) => li.addEventListener('click', () => {
              chosen = li.dataset.pid;
              creating = false;
              $('#na-new', el).hidden = true;
              const pr = productsById().get(chosen);
              q.value = `${pr.code} · ${pr.description}`;
              draw();
              $('#f-quantity')?.focus();
            }));
            $('[data-create]', list).addEventListener('click', () => {
              chosen = null;
              creating = true;
              const looksLikeCode = /^[A-Za-z0-9._\-/]+$/.test(text) && /\d|-/.test(text);
              $('#na-new', el).hidden = false;
              $('#na-code', el).value = looksLikeCode ? text.toUpperCase() : '';
              $('#na-desc', el).value = looksLikeCode ? '' : text;
              draw();
              (looksLikeCode ? $('#na-desc', el) : $('#na-code', el)).focus();
            });
          };
          q.addEventListener('input', () => { chosen = null; draw(); });
          q.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); list.querySelector('li')?.click(); } });
          draw();
          if (!isMobile()) setTimeout(() => q.focus(), 30);
        },
      },
      { name: 'quantity', label: 'Quantity (boxes)', type: 'number', value: 1, min: 1, step: 1, required: true },
      { type: 'html', name: 'boxinfo', html: `<p class="muted small">Box ${cm(bt.width)} × ${cm(bt.depth)} × ${cm(bt.height)} cm. The area is sized to hold the whole volume; you can resize it afterwards.</p>` },
    ],
    onSubmit: async (v) => {
      const qty = Math.floor(Number(v.quantity));
      if (!(qty >= 0)) throw new Error('Quantity must be 0 or more');
      let productId = chosen;
      if (creating) {
        const code = $('#na-code').value.trim();
        const description = $('#na-desc').value.trim();
        if (!code || !description) throw new Error('Enter a code and a description for the new product');
        const np = await store.run('createProduct', {
          code, description, unitsPerBox: Number($('#na-upb').value) || 1, boxTypeId: bt.id,
          color: PALETTE[S().products.length % PALETTE.length],
        });
        productId = np.id;
        creating = false;
        chosen = np.id;
      }
      if (!(qty >= 1)) throw new Error('Enter at least 1 box. Empty areas are not kept on the map.');
      if (!productId) throw new Error('Choose or create a product');
      const maxH = Math.min(1.6, currentFloor()?.height || 4);
      const fp = M.autoFootprint(bt, qty, maxH);
      let pos = { x: world.x - fp.width / 2, y: world.y - fp.depth / 2 };
      if (ui.mode === '2d') pos = map2d.snapNew(world, fp.width, fp.depth);
      const fs = M.floorSize(wh, currentFloor());
      pos.x = Math.max(0, Math.min(fs.width - fp.width, pos.x));
      pos.y = Math.max(0, Math.min(fs.length - fp.depth, pos.y));
      const p = await store.run('createPlacement', {
        warehouseId: wh.id, floorId: ui.floorId, boxTypeId: bt.id, x: pos.x, y: pos.y,
        width: fp.width, depth: fp.depth, productId, quantity: qty,
      });
      ui.selectedId = p.id;
      ui.panelOpen = true;
      render();
    },
  });
}

function placeArmed(world) {
  const item = ui.armed;
  ui.armed = null;
  renderSidebar();
  if (item) dropItem(item, world);
}

function dropItem(item, world) {
  if (item.kind === 'box') return createAreaAt(item.id, world);
  if (item.kind === 'door') return createDoorAt(world);
  return mapStockEntry(item.id, world);
}

async function createDoorAt(world) {
  const wh = currentWh();
  if (!wh) return;
  const w = 1.2;
  const d = 0.3;
  // a door lands exactly where it is dropped (centred on the pointer), kept inside the floor
  const pos = { x: world.x - w / 2, y: world.y - d / 2 };
  const fs = M.floorSize(wh, currentFloor());
  pos.x = Math.round(Math.max(0, Math.min(fs.width - w, pos.x)) * 1000) / 1000;
  pos.y = Math.round(Math.max(0, Math.min(fs.length - d, pos.y)) * 1000) / 1000;
  const door = await attempt(() => store.run('createDoor', { warehouseId: wh.id, floorId: ui.floorId, x: pos.x, y: pos.y, width: w, depth: d }));
  if (door) { toast(`Door ${door.label} added. Drag its corner to resize it.`); select(door.id); }
}

/** Places a not-mapped stock entry (from a CSV import) on the current floor. */
async function mapStockEntry(id, world) {
  const p = S().placements.find((x) => x.id === id);
  const wh = currentWh();
  if (!p || !wh) return;
  if (p.warehouseId !== wh.id) return toast('These boxes belong to another warehouse', true);
  const fp = M.autoFootprint({ width: p.boxWidth, depth: p.boxDepth, height: p.boxHeight }, p.boxes, Math.min(1.6, currentFloor()?.height || 4));
  let pos = { x: world.x - fp.width / 2, y: world.y - fp.depth / 2 };
  if (ui.mode === '2d') pos = map2d.snapNew(world, fp.width, fp.depth);
  const fs = M.floorSize(wh, currentFloor());
  pos.x = Math.max(0, Math.min(fs.width - fp.width, pos.x));
  pos.y = Math.max(0, Math.min(fs.length - fp.depth, pos.y));
  const r = await attempt(() => store.run('updatePlacement', id, { floorId: ui.floorId, x: pos.x, y: pos.y, width: fp.width, depth: fp.depth }));
  if (r) {
    ui.selectedId = id;
    ui.panelOpen = true;
    render();
    const left = M.unmappedSummary(S()).reduce((n, w) => n + w.boxes, 0);
    toast(left ? `Placed. ${fmt(left)} boxes still not mapped.` : 'Placed. Everything is on the map now.');
  }
}

/* drag (or tap-to-arm) box defaults and not-mapped stock from the sidebar.
   item: { kind: 'box' | 'stock', id, name, width, depth } (width/depth only size the drag ghost) */
function bindBoxDrag(li, item) {
  const bt = item;
  let start = null;
  let ghost = null;
  li.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || e.target.closest('button')) return;
    start = { x: e.clientX, y: e.clientY, id: e.pointerId };
    li.setPointerCapture(e.pointerId);
  });
  li.addEventListener('pointermove', (e) => {
    if (!start || e.pointerId !== start.id) return;
    if (!ghost && Math.hypot(e.clientX - start.x, e.clientY - start.y) > 8) {
      if (!currentWh() || ui.view !== 'map') { start = null; return; }
      ghost = $('#drag-ghost');
      const scale = ui.mode === '2d' ? map2d.scale : 40;
      ghost.style.width = `${Math.max(16, bt.width * scale)}px`;
      ghost.style.height = `${Math.max(16, bt.depth * scale)}px`;
      ghost.hidden = false;
      document.body.classList.add('dragging');
    }
    if (ghost) {
      ghost.style.left = `${e.clientX}px`;
      ghost.style.top = `${e.clientY}px`;
      const over = mapWorld(e.clientX, e.clientY);
      $('#view-map').classList.toggle('drag-over', Boolean(over));
    }
  });
  const end = (e, cancelled) => {
    if (!start || e.pointerId !== start.id) return;
    start = null;
    if (ghost) {
      ghost.hidden = true;
      ghost = null;
      document.body.classList.remove('dragging');
      $('#view-map').classList.remove('drag-over');
      const world = !cancelled && mapWorld(e.clientX, e.clientY);
      closeSidebar();
      if (world) dropItem(item, world);
      return;
    }
    if (cancelled) return;
    // a tap: arm the box, then the next tap on the map places it
    ui.armed = ui.armed?.id === item.id ? null : { kind: item.kind, id: item.id, name: item.name };
    if (ui.armed) {
      if (!currentWh()) { ui.armed = null; toast('Create a warehouse first', true); return; }
      if (ui.view !== 'map') setView('map');
      closeSidebar();
    }
    render();
  };
  li.addEventListener('pointerup', (e) => end(e, false));
  li.addEventListener('pointercancel', (e) => end(e, true));
}

function mapWorld(cx, cy) {
  if (ui.view !== 'map' || !currentWh()) return null;
  return ui.mode === '2d' ? map2d.worldFromClient(cx, cy) : map3d.worldFromClient(cx, cy);
}

/* ------------------------------------------------------------------ */
/* Sidebar                                                            */
/* ------------------------------------------------------------------ */

function renderSidebar() {
  const s = S();
  const totals = new Map();
  for (const p of s.placements) totals.set(p.warehouseId, (totals.get(p.warehouseId) || 0) + p.boxes);
  $('#wh-list').innerHTML = s.warehouses.length ? s.warehouses.map((w) => `
    <li data-id="${esc(w.id)}" class="${w.id === ui.whId ? 'active' : ''}">
      <span class="wh-name">${esc(w.name)}</span>
      <span class="wh-meta">${esc(w.code)} · ${fmt(totals.get(w.id) || 0)} boxes</span>
    </li>`).join('') : '<li class="muted small">No warehouses yet</li>';
  $$('#wh-list li[data-id]').forEach((li) => li.addEventListener('click', () => openWarehouse(li.dataset.id)));

  const dl = $('#door-list');
  dl.innerHTML = '';
  const dli = document.createElement('li');
  const dcol = M.doorColor(s);
  dli.className = ui.armed?.kind === 'door' ? 'armed' : '';
  const nDoors = M.doorsOf(s).filter((d) => d.warehouseId === ui.whId).length;
  dli.innerHTML = `<span class="bt-icon"><i style="width:26px;height:8px;background:${esc(dcol)};outline:1px solid rgba(0,0,0,.5)"></i></span>
    <span class="bt-text"><b>Door</b><span>1.2 m wide · ${nDoors} in this warehouse</span></span>`;
  bindBoxDrag(dli, { kind: 'door', id: '__door__', name: 'Door', width: 1.2, depth: 0.3 });
  dl.appendChild(dli);

  const list = $('#bt-list');
  list.innerHTML = s.boxTypes.length ? '' : '<li class="muted small" style="cursor:default">No box defaults yet</li>';
  for (const bt of s.boxTypes) {
    const li = document.createElement('li');
    li.className = ui.armed?.id === bt.id ? 'armed' : '';
    const k = 24 / Math.max(bt.width, bt.depth);
    li.innerHTML = `
      <span class="bt-icon"><i style="width:${Math.max(6, bt.width * k)}px;height:${Math.max(6, bt.depth * k)}px;background:${esc(bt.color)}"></i></span>
      <span class="bt-text"><b>${esc(bt.name)}</b><span>${cm(bt.width)} × ${cm(bt.depth)} × ${cm(bt.height)} cm</span></span>
      <button class="icon-btn sm" title="Edit" aria-label="Edit ${esc(bt.name)}"><svg viewBox="0 0 24 24"><path d="M4 20h4L19 9l-4-4L4 16z" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"/></svg></button>`;
    li.querySelector('button').addEventListener('click', (e) => { e.stopPropagation(); boxTypeForm(bt); });
    bindBoxDrag(li, { kind: 'box', id: bt.id, name: bt.name, width: bt.width, depth: bt.depth });
    list.appendChild(li);
  }
  renderUnmapped();
}

function renderUnmapped() {
  const s = S();
  const wh = currentWh();
  const sec = $('#um-sec');
  const entries = wh ? s.placements.filter((p) => p.warehouseId === wh.id && !M.isMapped(p) && p.boxes > 0) : [];
  sec.hidden = !entries.length;
  const list = $('#um-list');
  list.innerHTML = '';
  $('#um-count').textContent = entries.length ? `${fmt(entries.reduce((n, p) => n + p.boxes, 0))} boxes` : '';
  const prods = productsById();
  for (const p of entries) {
    const pr = prods.get(p.productId);
    const li = document.createElement('li');
    li.dataset.id = p.id;
    li.className = ui.armed?.id === p.id ? 'armed' : '';
    li.innerHTML = `
      <span class="bt-icon"><i style="width:22px;height:16px;background:${esc(pr?.color || '#9aa5b1')}"></i></span>
      <span class="bt-text"><b>${esc(pr?.code || '?')} · ${fmt(p.boxes)}</b><span>${esc(pr?.description || '')}</span></span>`;
    bindBoxDrag(li, { kind: 'stock', id: p.id, name: `${pr?.code || ''} (${p.boxes} boxes)`, width: p.boxWidth * 2, depth: p.boxDepth * 2 });
    list.appendChild(li);
  }
}

function renderUnmappedBanner() {
  const um = M.unmappedSummary(S());
  const total = um.reduce((n, w) => n + w.boxes, 0);
  const el = $('#um-banner');
  el.hidden = !total;
  if (!total) return;
  el.innerHTML = `<span>⚠ ${fmt(total)} box${total === 1 ? '' : 'es'} in the inventory ${total === 1 ? 'is' : 'are'} not on the map yet${um.length > 1 || um[0].warehouseId !== ui.whId ? `<span class="um-detail"> (${um.map((w) => `${esc(w.code)}: ${fmt(w.boxes)}`).join(', ')})</span>` : ''}</span><button type="button">Map them</button>`;
  el.querySelector('button').addEventListener('click', () => {
    const target = um.find((w) => w.warehouseId === ui.whId) || um[0];
    if (target.warehouseId !== ui.whId) openWarehouse(target.warehouseId);
    if (ui.view !== 'map') setView('map');
    openSidebar();
    const sec = $('#um-sec');
    sec.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    sec.classList.remove('flash');
    void sec.offsetWidth;
    sec.classList.add('flash');
  });
}

function boxTypeForm(bt) {
  openForm({
    title: bt ? 'Edit box default' : 'New box default',
    fields: [
      { name: 'name', label: 'Name', value: bt?.name || '', full: true, required: true, placeholder: 'e.g. Umbrella box' },
      { name: 'width', label: 'Width (cm)', type: 'number', value: bt ? cm(bt.width) : 40, step: 'any', min: 1 },
      { name: 'depth', label: 'Depth (cm)', type: 'number', value: bt ? cm(bt.depth) : 30, step: 'any', min: 1 },
      { name: 'height', label: 'Height (cm)', type: 'number', value: bt ? cm(bt.height) : 30, step: 'any', min: 1 },
      { name: 'color', label: 'Colour', type: 'color', value: bt?.color || '#b8925a' },
    ],
    onSubmit: async (v) => {
      const data = { name: v.name, width: Number(v.width) / 100, depth: Number(v.depth) / 100, height: Number(v.height) / 100, color: v.color };
      if (!(data.width > 0 && data.depth > 0 && data.height > 0)) throw new Error('Width, depth and height must be greater than 0');
      if (bt) await store.run('updateBoxType', bt.id, data); else await store.run('createBoxType', data);
    },
    extra: bt ? [{
      label: 'Delete', cls: 'danger',
      onClick: async () => {
        if (!(await confirmDialog('Delete box default?', `"${bt.name}" will be removed from the sidebar. Areas already on the map keep their size.`))) return false;
        await attempt(() => store.run('deleteBoxType', bt.id), 'Box default deleted');
        return false;
      },
    }] : [],
  });
}
$('#bt-new').addEventListener('click', () => boxTypeForm(null));

function suggestCode(name) {
  const base = (name || 'WH').normalize('NFD').replace(/[^A-Za-z0-9 ]/g, '').trim().split(/\s+/).map((w) => w.slice(0, 4)).join('').toUpperCase().slice(0, 10) || 'WH';
  let code = base;
  for (let n = 2; S().warehouses.some((w) => w.code === code); n++) code = `${base}${n}`;
  return code;
}

function warehouseForm(wh) {
  const floorsHtml = wh ? `<div class="menu-group"><h5>Floors</h5>
      <p class="muted small" style="margin:0 0 6px">Leave width or length empty to use the warehouse size.</p>${wh.floors.map((f) => `
      <div class="floor-row" data-floor-row="${esc(f.id)}">
        <input class="input fr-name" data-floor="${esc(f.id)}" value="${esc(f.name)}" aria-label="Floor name">
        <label>W (m)<input class="input" type="number" min="2" step="any" data-fw value="${f.width ?? ''}" placeholder="${wh.width}"></label>
        <label>L (m)<input class="input" type="number" min="2" step="any" data-fl value="${f.length ?? ''}" placeholder="${wh.length}"></label>
        <label>H (m)<input class="input" type="number" min="1" step="any" data-fh value="${f.height ?? 4}"></label>
        <button type="button" class="btn danger small" data-del-floor="${esc(f.id)}" ${wh.floors.length === 1 ? 'disabled' : ''}>Remove</button>
      </div>`).join('')}
      <button type="button" class="btn ghost small" id="dlg-add-floor">+ Add floor</button></div>` : '';
  openForm({
    title: wh ? 'Warehouse settings' : 'New warehouse',
    fields: [
      { name: 'name', label: 'Name', value: wh?.name || '', full: true, required: true, placeholder: 'e.g. Store Warehouse' },
      { name: 'code', label: 'Code (used in location codes)', value: wh?.code || '', placeholder: 'auto', autocap: false },
      { name: 'floors', label: 'Floors', type: 'number', value: 1, min: 1, step: 1, hidden: Boolean(wh) },
      { name: 'width', label: wh ? 'Default width (m)' : 'Width (m)', type: 'number', value: wh?.width ?? 20, step: 'any', min: 2 },
      { name: 'length', label: wh ? 'Default length (m)' : 'Length (m)', type: 'number', value: wh?.length ?? 15, step: 'any', min: 2 },
      ...(wh ? [{
        type: 'html', name: 'floorlist', html: floorsHtml,
        mount: (el, dlg) => {
          el.querySelectorAll('[data-del-floor]').forEach((b) => b.addEventListener('click', async () => {
            dlg.close();
            await removeFloor(wh.id, b.dataset.delFloor);
          }));
          el.querySelector('#dlg-add-floor')?.addEventListener('click', async () => {
            dlg.close();
            await addFloor(wh.id);
          });
        },
      }] : []),
    ].filter((f) => !f.hidden),
    onSubmit: async (v) => {
      if (wh) {
        const floors = $$('[data-floor-row]').map((r) => ({
          id: r.dataset.floorRow, name: $('[data-floor]', r).value,
          width: $('[data-fw]', r).value === '' ? null : Number($('[data-fw]', r).value),
          length: $('[data-fl]', r).value === '' ? null : Number($('[data-fl]', r).value),
          height: Number($('[data-fh]', r).value) || 4,
        }));
        await store.run('updateWarehouse', wh.id, { name: v.name, code: v.code || wh.code, width: v.width, length: v.length, floors });
      } else {
        const n = Math.max(1, Math.min(20, Number(v.floors) || 1));
        const created = await store.run('createWarehouse', {
          name: v.name, code: v.code || suggestCode(v.name), width: v.width, length: v.length,
          floors: Array.from({ length: n }, (_, i) => ({ level: i + 1 })),
        });
        openWarehouse(created.id);
      }
    },
    extra: wh ? [{
      label: 'Delete warehouse', cls: 'danger',
      onClick: async () => {
        const boxes = S().placements.filter((p) => p.warehouseId === wh.id).reduce((n, p) => n + p.boxes, 0);
        const ok = await confirmDialog(`Delete ${wh.name}?`, boxes
          ? `It still holds ${boxes} boxes. They will be removed from the inventory (logged as adjustments).`
          : 'This warehouse and its floors will be deleted.');
        if (!ok) return false;
        await attempt(() => store.run('deleteWarehouse', wh.id, { force: true }), 'Warehouse deleted');
        ui.whId = S().warehouses[0]?.id || null;
        ui.floorId = S().warehouses[0]?.floors[0]?.id || null;
        saveUi();
        render();
        return false;
      },
    }] : [],
  });
}
$('#wh-new').addEventListener('click', () => warehouseForm(null));
$('#wh-settings').addEventListener('click', () => currentWh() && warehouseForm(currentWh()));

async function addFloor(whId) {
  const fl = await attempt(() => store.run('addFloor', whId, {}));
  if (fl) { ui.floorId = fl.id; ui.selectedId = null; saveUi(); render(); toast(`${fl.name} added`); }
}

async function removeFloor(whId, floorId) {
  const wh = S().warehouses.find((w) => w.id === whId);
  const fl = wh?.floors.find((f) => f.id === floorId);
  if (!fl) return;
  const boxes = S().placements.filter((p) => p.floorId === floorId).reduce((n, p) => n + p.boxes, 0);
  const ok = await confirmDialog(`Remove ${fl.name}?`, boxes
    ? `This floor holds ${boxes} boxes. They will be removed from the inventory (logged as adjustments).`
    : 'This floor and its empty areas will be removed.', 'Remove');
  if (!ok) return;
  const r = await attempt(() => store.run('deleteFloor', whId, floorId, { force: true }), 'Floor removed');
  if (r && ui.floorId === floorId) { ui.floorId = wh.floors.find((f) => f.id !== floorId)?.id; ui.selectedId = null; saveUi(); render(); }
}

/* ------------------------------------------------------------------ */
/* Map view                                                           */
/* ------------------------------------------------------------------ */

function renderMap() {
  const wh = currentWh();
  $('#map-title').textContent = wh ? wh.name : 'No warehouse';
  $('#wh-settings').hidden = !wh;
  $('#mode-2d').setAttribute('aria-pressed', String(ui.mode === '2d'));
  $('#mode-3d').setAttribute('aria-pressed', String(ui.mode === '3d'));
  const floors = $('#floors');
  floors.innerHTML = wh ? [...wh.floors].sort((a, b) => a.level - b.level).map((f) => `<button data-floor="${esc(f.id)}" class="${f.id === ui.floorId ? 'active' : ''}" title="Level ${f.level}">${esc(f.name)}</button>`).join('')
    + '<button class="add" id="floor-add" title="Add floor" aria-label="Add floor">+ Floor</button>' : '';
  $$('[data-floor]', floors).forEach((b) => b.addEventListener('click', () => { ui.floorId = b.dataset.floor; ui.selectedId = null; saveUi(); render(); }));
  $('#floor-add')?.addEventListener('click', () => addFloor(wh.id));

  const hlProd = ui.highlightId && productsById().get(ui.highlightId);
  const hlBox = ui.highlightBoxId && floorPlacements().find((p) => p.id === ui.highlightBoxId);
  const swatch = hlBox ? productsById().get(hlBox.productId)?.color || '#9aa5b1' : hlProd?.color;
  const chip = $('#hl-chip');
  chip.hidden = !hlProd && !hlBox;
  if (!chip.hidden) {
    chip.innerHTML = `<span class="swatch" style="background:${esc(swatch)}"></span>Showing ${esc(hlBox ? `${productsById().get(hlBox.productId)?.code || 'Empty'} · Qty: ${fmt(hlBox.boxes)}` : hlProd.code)}<button aria-label="Clear highlight">×</button>`;
    chip.querySelector('button').addEventListener('click', () => { setHighlight(); render(); });
  }

  const grp = $('#grp-chip');
  grp.hidden = !ui.groupIds.size;
  if (!grp.hidden) {
    const boxes = floorPlacements().filter((p) => ui.groupIds.has(p.id)).reduce((n, p) => n + p.boxes, 0);
    grp.innerHTML = `${ui.groupIds.size} areas · ${fmt(boxes)} boxes selected<button aria-label="Clear selection">×</button>`;
    grp.title = ui.mode === '2d' ? 'Drag any of them to move them all' : 'Switch to 2D to move them';
    grp.querySelector('button').addEventListener('click', () => selectGroup([]));
  }

  const armedBt = ui.armed;
  const armed = $('#armed');
  armed.hidden = !armedBt;
  if (armedBt) {
    armed.innerHTML = `Tap the map to place “${esc(armedBt.name)}” <button>Cancel</button>`;
    armed.querySelector('button').addEventListener('click', () => { ui.armed = null; render(); });
  }

  const empty = $('#map-empty');
  empty.hidden = Boolean(wh);
  if (!wh) {
    empty.innerHTML = '<div><p>Create your first warehouse to start mapping boxes.</p><button class="btn" id="empty-new">+ New warehouse</button></div>';
    $('#empty-new').addEventListener('click', () => warehouseForm(null));
  }
  $('#map2d').hidden = !wh || ui.mode !== '2d';
  $('#map3d').hidden = !wh || ui.mode !== '3d';
  if (!wh) return;
  const data = {
    warehouse: { ...wh, ...M.floorSize(wh, currentFloor()) }, floor: currentFloor(), products: productsById(),
    placements: [...floorPlacements(), ...floorDoors().map((d) => ({ ...d, kind: 'door' }))],
    doors: floorDoors(), doorColor: M.doorColor(S()),
    selectedId: ui.selectedId, highlightId: ui.highlightId, highlightBoxId: hlBox ? hlBox.id : null, groupIds: ui.groupIds, armed: Boolean(ui.armed),
  };
  if (ui.mode === '2d') map2d.set(data);
  else requestAnimationFrame(() => map3d.set(data));
}

/* ------------------------------------------------------------------ */
/* Details panel                                                      */
/* ------------------------------------------------------------------ */

const panel = $('#panel');
$('#panel-close').addEventListener('click', () => {
  if (ui.selectedId && !isMobile()) ui.selectedId = null;
  else { ui.selectedId = null; ui.panelOpen = false; }
  render();
});
$('#panel-grip').addEventListener('click', () => panel.classList.toggle('expanded'));

function renderPanel() {
  const body = $('#panel-body');
  const door = ui.selectedId && M.findDoor(S(), ui.selectedId);
  const sel = door || (ui.selectedId && S().placements.find((p) => p.id === ui.selectedId && M.isMapped(p)));
  if (ui.selectedId && !sel) ui.selectedId = null;
  const show = ui.view === 'map' && currentWh() && (sel || ui.panelOpen);
  panel.classList.toggle('open', Boolean(show));
  if (!show) { panel.classList.remove('expanded'); return; }
  if (door) renderDoorPanel(body, door);
  else if (sel) renderAreaPanel(body, sel);
  else renderWarehousePanel(body, currentWh());
}

function renderDoorPanel(body, d) {
  const wh = currentWh();
  const col = M.doorColor(S());
  const floorsOpts = wh.floors.map((f) => `<option value="${esc(f.id)}" ${f.id === d.floorId ? 'selected' : ''}>${esc(f.name)}</option>`).join('');
  body.innerHTML = `
    <h3><span class="swatch" style="background:${esc(col)};display:inline-block;width:14px;height:14px;border-radius:3px;margin-right:6px"></span>Door ${esc(d.label)}</h3>
    <div class="sub">${esc(wh.name)} · ${esc(wh.floors.find((f) => f.id === d.floorId)?.name || '')}</div>
    <p class="muted small" style="margin:10px 0 0">Doors are marked areas, not stock. Drag to move, drag the corner to resize.</p>
    <h4>Size and position</h4>
    <div class="mini-grid">
      <label>Width (m)<input id="dr-w" type="number" min="0.1" step="any" value="${d.width}"></label>
      <label>Depth (m)<input id="dr-d" type="number" min="0.1" step="any" value="${d.depth}"></label>
      <label>Height (m)<input id="dr-h" type="number" min="0.5" step="any" value="${d.height}"></label>
      <label>X (m)<input id="dr-x" type="number" step="any" value="${d.x}"></label>
      <label>Y (m)<input id="dr-y" type="number" step="any" value="${d.y}"></label>
      <label>Label<input id="dr-label" value="${esc(d.label)}" autocapitalize="characters"></label>
      <label>Floor<select id="dr-floor">${floorsOpts}</select></label>
      <label>Door colour<input id="dr-color" type="color" value="${esc(col)}"></label>
    </div>
    <p class="muted small" style="margin:6px 0 0">The door colour is shared by every door and can't be used by products.</p>
    <div class="row" style="margin-top:8px"><button class="btn ghost small" id="dr-rot">Rotate 90°</button></div>
    <div class="row" style="margin-top:18px"><button class="btn danger small" id="dr-del">Delete door</button></div>`;
  const upd = (data) => attempt(() => store.run('updateDoor', d.id, data));
  const bindNum = (id, key) => $(id).addEventListener('change', (e) => upd({ [key]: Number(e.target.value) }));
  bindNum('#dr-w', 'width');
  bindNum('#dr-d', 'depth');
  bindNum('#dr-h', 'height');
  bindNum('#dr-x', 'x');
  bindNum('#dr-y', 'y');
  $('#dr-label').addEventListener('change', (e) => upd({ label: e.target.value }));
  $('#dr-floor').addEventListener('change', async (e) => {
    const r = await upd({ floorId: e.target.value });
    if (r) { ui.floorId = e.target.value; saveUi(); render(); }
  });
  $('#dr-color').addEventListener('change', (e) => attempt(() => store.run('updateSettings', { doorColor: e.target.value })));
  $('#dr-rot').addEventListener('click', () => upd({ width: d.depth, depth: d.width }));
  $('#dr-del').addEventListener('click', async () => {
    const r = await attempt(() => store.run('deleteDoor', d.id), `Door ${d.label} deleted`);
    if (r) select(null);
  });
}

function renderWarehousePanel(body, wh) {
  const items = M.inventory(S(), { warehouseId: wh.id });
  const boxes = items.reduce((n, i) => n + i.boxes, 0);
  const units = items.reduce((n, i) => n + i.units, 0);
  const areas = S().placements.filter((p) => p.warehouseId === wh.id);
  const mappedAreas = areas.filter((p) => M.isMapped(p));
  body.innerHTML = `
    <h3>${esc(wh.name)}</h3>
    <div class="sub">${esc(wh.code)} · ${(() => { const fs = M.floorSize(wh, currentFloor()); return `${fs.width} × ${fs.length} m`; })()} · ${wh.floors.length} floor${wh.floors.length === 1 ? '' : 's'} · ${mappedAreas.length} areas</div>
    <div class="summary" style="padding:12px 0 0">
      <div class="stat"><b>${fmt(boxes)}</b><span>boxes</span></div>
      <div class="stat"><b>${fmt(units)}</b><span>units</span></div>
      <div class="stat"><b>${items.length}</b><span>products</span></div>
    </div>
    ${(() => { const n = areas.filter((p) => !M.isMapped(p)).reduce((k, p) => k + p.boxes, 0); return n ? `<p class="error" style="margin:10px 0 0">${fmt(n)} of these boxes are not on the map yet. Drag them from “Not mapped yet” in the sidebar.</p>` : ''; })()}
    <h4>Products in this warehouse</h4>
    ${items.length ? `<ul class="count-list">${items.map((i) => `
      <li data-pid="${esc(i.productId)}" title="Show on map">
        <span class="swatch" style="background:${esc(productsById().get(i.productId)?.color)}"></span>
        <span class="d"><b class="mono">${esc(i.code)}</b> ${esc(i.description)}</span>
        <span class="n">${fmt(i.boxes)} <span class="muted small">boxes</span></span>
      </li>`).join('')}</ul>` : '<p class="muted small">No boxes yet. Drag a box default from the sidebar onto the map and enter the quantity.</p>'}
    <p class="muted small" style="margin-top:14px">Tip: tap an area to change its quantity or size. In 2D, hold Shift and drag to select several areas, then drag them together. Drop an area close to another and it snaps flush.</p>`;
  $$('[data-pid]', body).forEach((li) => li.addEventListener('click', () => goToProduct(li.dataset.pid, { stayInWarehouse: true })));
}

function renderAreaPanel(body, p) {
  const s = S();
  const prod = p.productId ? productsById().get(p.productId) : null;
  const { warehouse, floor } = M.getFloor(s, p);
  const code = M.locationCode(s, p);
  const fp = M.footprint(p);
  const height = M.heightOf(p);
  const stack = M.stackLayout(S().placements.filter((x) => x.warehouseId === p.warehouseId && x.floorId === p.floorId)).get(p.id);
  const tooTall = stack.top > floor.height;
  const moves = s.movements.filter((m) => m.from === p.id || m.to === p.id).slice(-6).reverse();
  const floorsOpts = warehouse.floors.map((f) => `<option value="${esc(f.id)}" ${f.id === p.floorId ? 'selected' : ''}>${esc(f.name)}</option>`).join('');

  body.innerHTML = `
    <h3>Area ${esc(p.label)}</h3>
    <div class="sub mono">${esc(code)}</div>
    <div class="sub">${esc(warehouse.name)} · ${esc(floor.name)}</div>

    <h4>Product</h4>
    <div id="prod-slot"></div>

    <h4>Quantity (boxes)</h4>
    <div class="counter">
      <button type="button" id="cnt-minus" aria-label="One box less">−</button>
      <input id="cnt" type="number" inputmode="numeric" min="0" step="1" value="${p.boxes}" aria-label="Number of boxes">
      <button type="button" id="cnt-plus" aria-label="One box more">+</button>
    </div>
    <p class="sub" style="margin:6px 0 0">${prod ? `= ${fmt(p.boxes * prod.unitsPerBox)} units (${prod.unitsPerBox}/box) · ` : ''}${M.volumeOf(p).toFixed(2)} m³ · ${height.toFixed(2)} m high</p>
    ${stack.below.length || stack.above.length ? `<h4>Stacked here (top first)</h4><div class="stack-list">${stackRows([...stack.above].reverse().concat(p.id, [...stack.below].reverse()).map((id) => s.placements.find((x) => x.id === id)))}</div>
    ${stack.below.length ? `<p class="sub" style="margin:4px 0 0">Starts at ${stack.base.toFixed(2)} m</p>` : ''}` : ''}
    ${tooTall ? `<p class="error" style="margin-top:4px">Reaches ${stack.top.toFixed(2)} m, taller than the floor (${floor.height} m). Make the area bigger or use Fit to quantity.</p>` : ''}
    <div class="row" style="margin-top:10px">
      <button class="btn ghost small" id="act-move" ${p.boxes ? '' : 'disabled'}>Move boxes…</button>
      <button class="btn ghost small" id="act-pick" ${p.boxes ? '' : 'disabled'}>Take out…</button>
    </div>

    <h4>Layout</h4>
    <div class="mini-grid">
      <label>Width (m)<input id="lay-w" type="number" min="0.05" step="any" value="${p.width}"></label>
      <label>Depth (m)<input id="lay-d" type="number" min="0.05" step="any" value="${p.depth}"></label>
      <label>Label<input id="lay-label" value="${esc(p.label)}" autocapitalize="characters"></label>
      <label>Box W (cm)<input id="lay-bw" type="number" min="1" step="any" value="${cm(p.boxWidth)}"></label>
      <label>Box D (cm)<input id="lay-bd" type="number" min="1" step="any" value="${cm(p.boxDepth)}"></label>
      <label>Box H (cm)<input id="lay-bh" type="number" min="1" step="any" value="${cm(p.boxHeight)}"></label>
      <label>X (m)<input id="lay-x" type="number" step="any" value="${p.x}"></label>
      <label>Y (m)<input id="lay-y" type="number" step="any" value="${p.y}"></label>
      <label>Floor<select id="lay-floor">${floorsOpts}</select></label>
    </div>
    <div class="row" style="margin-top:8px">
      <button class="btn ghost small" id="lay-rot">Rotate 90°</button>
      <button class="btn ghost small" id="lay-fit">Fit to quantity</button>
      <span class="sub">${(fp.w * fp.d).toFixed(2)} m² floor space</span>
    </div>

    ${moves.length ? `<h4>Recent changes</h4><ul class="count-list">${moves.map((m) => `
      <li style="cursor:default"><span class="badge t-${esc(m.type)}">${esc(m.type)}</span>
      <span class="d small">${esc(new Date(m.ts).toLocaleString())}</span>
      <span class="n">${m.to === p.id && m.type !== 'adjustment' ? '+' : m.type === 'adjustment' && m.qty > 0 ? '+' : '−'}${Math.abs(m.qty)}</span></li>`).join('')}</ul>` : ''}

    <div class="row" style="margin-top:18px"><button class="btn danger small" id="act-del">Delete area</button></div>`;

  renderProductSlot($('#prod-slot', body), p, prod);
  $$('.stack-list [data-area]', body).forEach((el) => {
    el.classList.toggle('current', el.dataset.area === p.id);
    el.addEventListener('click', () => select(el.dataset.area));
  });

  const setCount = async (n) => {
    const target = Math.max(0, Math.floor(Number(n)));
    if (!Number.isFinite(target)) return;
    const mv = M.countMovement(S(), p.id, target);
    if (!mv) return;
    if (!p.productId) { toast('Choose a product for this area first', true); $('#cnt').value = p.boxes; return; }
    const r = await attempt(() => store.move(mv));
    if (r && target === 0) toast(`${p.label} is empty and has been removed from the map`);
  };
  $('#cnt-plus').addEventListener('click', () => (p.productId ? attempt(() => store.move({ type: 'receipt', to: p.id, qty: 1 })) : toast('Choose a product for this area first', true)));
  $('#cnt-minus').addEventListener('click', async () => {
    if (!(p.boxes > 0)) return;
    const r = await attempt(() => store.move({ type: 'issue', from: p.id, qty: 1 }));
    if (r && p.boxes === 1) toast(`${p.label} is empty and has been removed from the map`);
  });
  $('#cnt').addEventListener('change', (e) => setCount(e.target.value));
  $('#cnt').addEventListener('keydown', (e) => { if (e.key === 'Enter') e.target.blur(); });

  const upd = (data) => attempt(() => store.run('updatePlacement', p.id, data));
  const bindNum = (id, key, f = (v) => v) => $(id).addEventListener('change', (e) => upd({ [key]: f(Number(e.target.value)) }));
  bindNum('#lay-w', 'width');
  bindNum('#lay-d', 'depth');
  bindNum('#lay-bw', 'boxWidth', (v) => v / 100);
  bindNum('#lay-bd', 'boxDepth', (v) => v / 100);
  bindNum('#lay-bh', 'boxHeight', (v) => v / 100);
  bindNum('#lay-x', 'x');
  bindNum('#lay-y', 'y');
  $('#lay-label').addEventListener('change', (e) => upd({ label: e.target.value }));
  $('#lay-floor').addEventListener('change', async (e) => {
    const r = await upd({ floorId: e.target.value });
    if (r) { ui.floorId = e.target.value; saveUi(); render(); }
  });
  $('#lay-rot').addEventListener('click', () => upd({ width: p.depth, depth: p.width }));
  $('#lay-fit').addEventListener('click', () => upd(M.autoFootprint({ width: p.boxWidth, depth: p.boxDepth, height: p.boxHeight }, p.boxes, Math.min(1.6, floor.height))));
  $('#act-move').addEventListener('click', () => moveForm(p));
  $('#act-pick').addEventListener('click', () => pickForm(p));
  $('#act-del').addEventListener('click', async () => {
    const ok = await confirmDialog(`Delete area ${p.label}?`, p.boxes
      ? `It holds ${p.boxes} boxes${prod ? ` of ${prod.code}` : ''}. They will be removed from the inventory (logged as an adjustment).`
      : 'This empty area will be removed from the map.');
    if (!ok) return;
    const r = await attempt(() => store.run('deletePlacement', p.id, { force: true }), 'Area deleted');
    if (r) { ui.selectedId = null; render(); }
  });
}

/** Shows the area's product, or a search-or-create picker when it has none (or is being changed). */
function renderProductSlot(slot, p, prod, changing = false) {
  if (prod && !changing) {
    slot.innerHTML = `
      <div class="prod-card">
        <span class="swatch" style="background:${esc(prod.color)}"></span>
        <div class="t"><b>${esc(prod.code)}</b><div>${esc(prod.description)}</div></div>
        <button class="btn ghost small" id="prod-change" ${p.boxes ? 'disabled title="Empty the area before changing its product"' : ''}>Change</button>
      </div>
      <div class="row" style="margin-top:6px"><button class="btn ghost small" id="prod-edit">Edit product</button><button class="btn ghost small" id="prod-find">Find all</button></div>`;
    $('#prod-change', slot).addEventListener('click', () => renderProductSlot(slot, p, prod, true));
    $('#prod-edit', slot).addEventListener('click', () => productForm(prod));
    $('#prod-find', slot).addEventListener('click', () => goToProduct(prod.id));
    return;
  }
  slot.innerHTML = `
    <div class="picker">
      <input id="picker-q" placeholder="Search a product or type a new one" autocomplete="off" aria-label="Search products">
      <ul id="picker-list"></ul>
    </div>
    ${changing ? '<button class="btn ghost small" id="picker-cancel" style="margin-top:6px">Cancel</button>' : ''}`;
  const input = $('#picker-q', slot);
  const list = $('#picker-list', slot);
  const draw = () => {
    const q = input.value.trim();
    const res = q ? M.search(S(), q, { limit: 8 }).products : S().products.slice(0, 8).map((x) => M.inventory(S()).find((i) => i.productId === x.id));
    list.innerHTML = res.map((i) => `<li data-pid="${esc(i.productId)}"><span class="swatch" style="background:${esc(productsById().get(i.productId)?.color)}"></span><b class="mono">${esc(i.code)}</b><span class="muted">${esc(i.description)}</span></li>`).join('')
      + `<li class="create" data-create="1">+ Create new product${q ? ` “${esc(q)}”` : ''}</li>`;
    $$('[data-pid]', list).forEach((li) => li.addEventListener('click', () => assign(li.dataset.pid)));
    $('[data-create]', list).addEventListener('click', () => {
      const looksLikeCode = /^[A-Za-z0-9._\-/]+$/.test(q) && /\d|-/.test(q);
      productForm(null, {
        prefill: looksLikeCode ? { code: q.toUpperCase() } : { description: q },
        defaultBox: p.boxTypeId,
        onCreated: (np) => assign(np.id),
      });
    });
  };
  const assign = (pid) => attempt(() => store.run('updatePlacement', p.id, { productId: pid }));
  input.addEventListener('input', draw);
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); list.querySelector('li')?.click(); }
  });
  $('#picker-cancel', slot)?.addEventListener('click', () => renderProductSlot(slot, p, prod));
  draw();
}

/** A free top-left spot for a w x d area on a floor (no overlap with areas or doors), or null. */
function freeSpot(wh, floorId, w, d) {
  const s = S();
  const fs = M.floorSize(wh, wh.floors.find((f) => f.id === floorId));
  const taken = [
    ...s.placements.filter((x) => x.warehouseId === wh.id && x.floorId === floorId),
    ...M.doorsOf(s).filter((x) => x.warehouseId === wh.id && x.floorId === floorId),
  ];
  const gap = 0.2;
  for (let y = gap; y + d <= fs.length - gap + 1e-9; y += 0.5) {
    for (let x = gap; x + w <= fs.width - gap + 1e-9; x += 0.5) {
      const r = { x: x - gap, y: y - gap, width: w + gap * 2, depth: d + gap * 2 };
      if (!taken.some((t) => M.overlapRect(r, t))) return { x, y };
    }
  }
  return null;
}

/** Move boxes to another area, floor or warehouse. "New area" places one automatically. */
function moveForm(p) {
  const s = S();
  const NEW = '__new__';
  const destOptions = (whId, floorId) => [
    [NEW, 'New area on this floor (placed in a free spot)'],
    ...s.placements
      .filter((x) => x.id !== p.id && x.warehouseId === whId && x.floorId === floorId && x.productId === p.productId)
      .map((x) => [x.id, `${M.locationCode(s, x)} (${x.boxes} boxes)`])
      .sort((a, b) => a[1].localeCompare(b[1], undefined, { numeric: true })),
  ];
  const floorOptions = (whId) => (M.findWarehouse(s, whId)?.floors || []).map((f) => [f.id, f.name]);
  const optHtml = (opts, sel) => opts.map(([v, l]) => `<option value="${esc(v)}" ${v === sel ? 'selected' : ''}>${esc(l)}</option>`).join('');
  openForm({
    title: `Move boxes from ${p.label}`,
    fields: [
      { name: 'qty', label: `Boxes to move (max ${p.boxes})`, type: 'number', value: p.boxes, min: 1, step: 1, full: true },
      { name: 'wh', label: 'To warehouse', type: 'select', options: s.warehouses.map((w) => [w.id, `${w.name} (${w.code})`]), value: p.warehouseId },
      { name: 'floor', label: 'Floor', type: 'select', options: floorOptions(p.warehouseId), value: p.floorId },
      { name: 'to', label: 'To area', type: 'select', options: destOptions(p.warehouseId, p.floorId), full: true },
      { name: 'reference', label: 'Reference (optional)', full: true },
      {
        type: 'html', name: 'wire', html: '',
        mount: (el, dlg) => {
          const whSel = dlg.querySelector('#f-wh');
          const flSel = dlg.querySelector('#f-floor');
          const toSel = dlg.querySelector('#f-to');
          const refreshTo = () => { toSel.innerHTML = optHtml(destOptions(whSel.value, flSel.value), NEW); };
          whSel.addEventListener('change', () => {
            const fl = floorOptions(whSel.value);
            flSel.innerHTML = optHtml(fl, fl[0]?.[0]);
            refreshTo();
          });
          flSel.addEventListener('change', refreshTo);
        },
      },
    ],
    submit: 'Move',
    onSubmit: async (v) => {
      const qty = Math.floor(Number(v.qty));
      if (!(qty >= 1 && qty <= p.boxes)) throw new Error(`Enter between 1 and ${p.boxes} boxes`);
      let to = v.to;
      let created = null;
      if (to === NEW) {
        const wh = M.findWarehouse(S(), v.wh);
        const fl = wh.floors.find((f) => f.id === v.floor);
        const fp = M.autoFootprint({ width: p.boxWidth, depth: p.boxDepth, height: p.boxHeight }, qty, Math.min(1.6, fl?.height || 4));
        const spot = freeSpot(wh, v.floor, fp.width, fp.depth);
        created = await store.run('createPlacement', {
          warehouseId: wh.id, floorId: v.floor, mapped: spot ? undefined : false,
          x: spot?.x || 0, y: spot?.y || 0, width: fp.width, depth: fp.depth,
          boxWidth: p.boxWidth, boxDepth: p.boxDepth, boxHeight: p.boxHeight, productId: p.productId,
        });
        to = created.id;
      }
      try {
        await store.move({ type: 'transfer', from: p.id, to, qty, reference: v.reference });
      } catch (e) {
        if (created) await store.run('deletePlacement', created.id).catch(() => {});
        throw e;
      }
      const dest = S().placements.find((x) => x.id === to);
      const left = S().placements.some((x) => x.id === p.id);
      if (dest && M.isMapped(dest)) {
        if (dest.warehouseId !== ui.whId) openWarehouse(dest.warehouseId);
        ui.floorId = dest.floorId;
        ui.selectedId = dest.id;
        saveUi();
        render();
        if (ui.mode === '2d') requestAnimationFrame(() => map2d.focus(dest.id));
      }
      toast(`Moved ${qty} box${qty === 1 ? '' : 'es'} to ${dest ? M.locationCode(S(), dest) : 'the new area'}${created && dest && !M.isMapped(dest) ? ' (no free spot, find it under Not mapped yet)' : ''}${left ? '' : `. ${p.label} was empty and has been removed`}`);
    },
  });
}

function pickForm(p) {
  openForm({
    title: `Take boxes out of ${p.label}`,
    fields: [
      { name: 'qty', label: `Boxes (max ${p.boxes})`, type: 'number', value: 1, min: 1, step: 1 },
      { name: 'reference', label: 'Order / reference (optional)' },
      { name: 'note', label: 'Note (optional)', full: true },
    ],
    submit: 'Take out',
    onSubmit: async (v) => {
      await store.move({ type: 'issue', from: p.id, qty: Number(v.qty), reference: v.reference, note: v.note });
      if (!S().placements.some((x) => x.id === p.id)) toast(`${p.label} is empty and has been removed from the map`);
    },
  });
}

/* ------------------------------------------------------------------ */
/* Products                                                           */
/* ------------------------------------------------------------------ */

const PALETTE = ['#4f8fc8', '#e07b39', '#5aa469', '#c8964f', '#9b6bc7', '#d65a5a', '#3aa0b8', '#c7a63b', '#6b7fd6', '#c76b9b'];

function productForm(prod, { prefill = {}, defaultBox = '', onCreated } = {}) {
  const v0 = { ...prod, ...prefill };
  const boxOpts = [['', '— none —'], ...S().boxTypes.map((b) => [b.id, `${b.name} (${cm(b.width)}×${cm(b.depth)}×${cm(b.height)} cm)`])];
  openForm({
    title: prod ? `Edit ${prod.code}` : 'New product',
    fields: [
      { name: 'code', label: 'Code (box code)', value: v0.code || '', required: true, placeholder: 'e.g. UMB-01', autocap: false },
      { name: 'description', label: 'Description', value: v0.description || '', required: true, placeholder: 'e.g. Umbrellas' },
      { name: 'unitsPerBox', label: 'Units per box', type: 'number', value: v0.unitsPerBox ?? 1, min: 1, step: 1 },
      { name: 'boxTypeId', label: 'Default box', type: 'select', options: boxOpts, value: v0.boxTypeId ?? defaultBox },
      { name: 'category', label: 'Category (optional)', value: v0.category || '' },
      { name: 'barcode', label: 'Barcode (optional)', value: v0.barcode || '', autocap: false },
      { name: 'reorderPoint', label: 'Low stock alert at (boxes)', type: 'number', value: v0.reorderPoint ?? 0, min: 0, step: 1 },
      { name: 'color', label: 'Colour on the map', type: 'color', value: v0.color || PALETTE[S().products.length % PALETTE.length] },
      { name: 'notes', label: 'Notes (optional)', type: 'textarea', value: v0.notes || '', full: true },
      ...(prod ? [{ type: 'html', name: 'pid', html: `<p class="muted small">App ID: <code>${esc(prod.id)}</code></p>` }] : []),
    ],
    onSubmit: async (v) => {
      const data = { ...v, unitsPerBox: Number(v.unitsPerBox), reorderPoint: Number(v.reorderPoint) };
      if (prod) await store.run('updateProduct', prod.id, data);
      else {
        const np = await store.run('createProduct', data);
        toast(`${np.code} created`);
        onCreated?.(np);
      }
    },
    extra: prod ? [{
      label: 'Delete', cls: 'danger',
      onClick: async () => {
        if (!(await confirmDialog(`Delete ${prod.code}?`, `"${prod.description}" will be removed from the product list.`))) return false;
        await attempt(() => store.run('deleteProduct', prod.id), 'Product deleted');
        return false;
      },
    }] : [],
  });
}
$('#prod-new').addEventListener('click', () => productForm(null));

function renderProducts() {
  const q = M.normText($('#prod-filter').value);
  const inv = new Map(M.inventory(S()).map((i) => [i.productId, i]));
  const rows = S().products.filter((p) => !q || M.normText(`${p.code} ${p.description} ${p.category} ${p.barcode}`).includes(q));
  const bt = new Map(S().boxTypes.map((b) => [b.id, b]));
  $('#prod-list').innerHTML = rows.length ? `<div class="table-wrap"><table class="grid"><thead><tr>
      <th>Code</th><th>Description</th><th>Category</th><th class="num">Units/box</th><th>Default box</th><th class="num">Boxes on hand</th></tr></thead><tbody>
      ${rows.map((p) => `<tr class="click" data-pid="${esc(p.id)}">
        <td><span class="swatch" style="background:${esc(p.color)}"></span><b class="mono">${esc(p.code)}</b></td>
        <td class="wide">${esc(p.description)}</td>
        <td class="hide-m">${esc(p.category)}</td>
        <td class="num" data-l="Units/box">${fmt(p.unitsPerBox)}</td>
        <td class="hide-m">${esc(bt.get(p.boxTypeId)?.name || '')}</td>
        <td class="num right"><b>${fmt(inv.get(p.id)?.boxes)}</b></td></tr>`).join('')}
      </tbody></table></div>` : `<div class="empty">${S().products.length ? 'No products match.' : 'No products yet. Create one here, or right from a box area on the map.'}</div>`;
  $$('#prod-list tr[data-pid]').forEach((tr) => tr.addEventListener('click', () => productForm(productsById().get(tr.dataset.pid))));
}
$('#prod-filter').addEventListener('input', renderProducts);
$('#prod-csv').addEventListener('click', () => exportCsv('products'));

/* ------------------------------------------------------------------ */
/* Inventory                                                          */
/* ------------------------------------------------------------------ */

function renderInventory() {
  const s = S();
  const sel = $('#inv-wh');
  if (ui.invWh && !s.warehouses.some((w) => w.id === ui.invWh)) ui.invWh = '';
  sel.innerHTML = `<option value="">All warehouses</option>${s.warehouses.map((w) => `<option value="${esc(w.id)}" ${w.id === ui.invWh ? 'selected' : ''}>${esc(w.name)}</option>`).join('')}`;
  const q = M.normText($('#inv-filter').value);
  const low = $('#inv-low').checked;
  let items = M.inventory(s, { warehouseId: ui.invWh || undefined });
  const allBoxes = items.reduce((n, i) => n + i.boxes, 0);
  const allUnits = items.reduce((n, i) => n + i.units, 0);
  const lowCount = items.filter((i) => i.belowReorder).length;
  items = items.filter((i) => (!q || M.normText(`${i.code} ${i.description} ${i.barcode} ${i.category}`).includes(q)) && (!low || i.belowReorder));
  $('#inv-summary').innerHTML = `
    <div class="stat"><b>${fmt(allBoxes)}</b><span>boxes</span></div>
    <div class="stat"><b>${fmt(allUnits)}</b><span>units</span></div>
    <div class="stat"><b>${items.length}</b><span>products shown</span></div>
    <div class="stat"><b style="color:${lowCount ? 'var(--danger)' : 'inherit'}">${lowCount}</b><span>low stock</span></div>`;
  const whs = ui.invWh ? [] : s.warehouses;
  const prods = productsById();
  $('#inv-list').innerHTML = items.length ? `<div class="table-wrap"><table class="grid"><thead><tr>
      <th>Product</th><th class="num">Boxes</th><th class="num">Units</th>
      ${whs.map((w) => `<th class="num" title="${esc(w.name)}">${esc(w.code)}</th>`).join('')}
      <th>Where</th></tr></thead><tbody>
      ${items.map((i) => `<tr class="click" data-pid="${esc(i.productId)}">
        <td class="wide"><span class="swatch" style="background:${esc(prods.get(i.productId)?.color)}"></span><b class="mono">${esc(i.code)}</b> ${esc(i.description)} ${i.belowReorder ? '<span class="badge low">Low</span>' : ''}</td>
        <td class="num" data-l="Boxes"><b>${fmt(i.boxes)}</b></td>
        <td class="num" data-l="Units">${fmt(i.units)}</td>
        ${whs.map((w) => `<td class="num" data-l="${esc(w.code)}">${fmt(i.warehouses.find((x) => x.warehouseId === w.id)?.boxes || 0)}</td>`).join('')}
        <td class="wide">${i.locations.map((l) => `<span class="chip" data-area="${esc(l.id)}" title="${esc(l.warehouseName)} · ${esc(l.floorName)}">${esc(l.code)} · ${fmt(l.boxes)}</span>`).join(' ') || '<span class="muted small">not on the map</span>'}</td>
      </tr>`).join('')}
      </tbody></table></div>` : `<div class="empty">${s.products.length ? 'Nothing matches.' : 'No products yet.'}</div>`;
  $$('#inv-list tr[data-pid]').forEach((tr) => tr.addEventListener('click', (e) => {
    const chip = e.target.closest('[data-area]');
    if (chip) goToArea(chip.dataset.area, tr.dataset.pid);
    else goToProduct(tr.dataset.pid);
  }));
}
$('#inv-filter').addEventListener('input', renderInventory);
$('#inv-low').addEventListener('change', renderInventory);
$('#inv-wh').addEventListener('change', (e) => { ui.invWh = e.target.value; renderInventory(); });
$('#inv-csv').addEventListener('click', () => exportCsv(ui.invWh ? 'warehouse-inventory' : 'inventory'));

/* ------------------------------------------------------------------ */
/* Ledger                                                             */
/* ------------------------------------------------------------------ */

function renderLedger() {
  const list = [...S().movements].reverse().slice(0, 300);
  $('#mv-list').innerHTML = list.length ? `<div class="table-wrap"><table class="grid"><thead><tr>
    <th class="num">#</th><th>When</th><th>Type</th><th>Product</th><th class="num">Boxes</th><th>From</th><th>To</th><th>Reference / note</th></tr></thead><tbody>
    ${list.map((m) => `<tr>
      <td class="num hide-m">${m.seq}</td>
      <td class="small">${esc(new Date(m.ts).toLocaleString())}</td>
      <td class="right"><span class="badge t-${esc(m.type)}">${esc(m.type)}</span></td>
      <td><b class="mono">${esc(m.productCode)}</b></td>
      <td class="num" data-l="Boxes">${m.type === 'adjustment' && m.qty > 0 ? '+' : ''}${fmt(m.qty)}</td>
      <td class="mono small" data-l="From">${esc(m.fromCode || '—')}</td>
      <td class="mono small" data-l="To">${esc(m.toCode || '—')}</td>
      <td class="small wide">${esc([m.reference, m.note].filter(Boolean).join(' · '))}</td></tr>`).join('')}
    </tbody></table></div>` : '<div class="empty">No movements yet.</div>';
}
$('#mv-csv').addEventListener('click', () => exportCsv('movements'));

/* ------------------------------------------------------------------ */
/* Search                                                             */
/* ------------------------------------------------------------------ */

const searchInput = $('#search');
const results = $('#search-results');

function renderSearch() {
  const q = searchInput.value.trim();
  if (!q) { results.hidden = true; return; }
  const { products, areas } = M.search(S(), q, { limit: 12 });
  const prods = productsById();
  results.hidden = false;
  if (!products.length && !areas.length) {
    results.innerHTML = `<div class="sr-empty">No product matches “${esc(q)}”.</div>`;
    return;
  }
  results.innerHTML = products.map((i, idx) => `
    <div class="sr-item ${idx === 0 ? 'active' : ''}" data-pid="${esc(i.productId)}">
      <div class="sr-top"><span class="swatch" style="background:${esc(prods.get(i.productId)?.color)}"></span><b>${esc(i.code)}</b><span>${esc(i.description)}</span></div>
      ${i.locations.length ? `<div class="sr-whs">${i.warehouses.map((w) => `
        <div class="sr-wh" data-wh="${esc(w.warehouseId)}">
          <div class="sr-wh-head"><span>${esc(w.warehouseName)} <span class="muted small">${esc(w.warehouseCode)}</span></span><span class="n">${fmt(w.boxes)} boxes · ${fmt(w.units)} units</span></div>
          <div class="sr-locs">${i.locations.filter((l) => l.warehouseId === w.warehouseId).map((l) => `<span class="chip" data-area="${esc(l.id)}">${esc(l.floorName)} · ${esc(l.label)} — ${fmt(l.boxes)}</span>`).join('')}</div>
        </div>`).join('')}
        <div class="sr-total"><span>Total in ${i.warehouses.length} warehouse${i.warehouses.length === 1 ? '' : 's'}</span><span class="n">${fmt(i.boxes)} boxes · ${fmt(i.units)} units</span></div>
      </div>` : '<div class="sr-locs"><span class="muted small">Not placed in any warehouse</span></div>'}
    </div>`).join('') + areas.map((a) => `
    <div class="sr-item" data-area-item="${esc(a.id)}"><div class="sr-top"><span class="muted small">Area</span><b>${esc(a.code)}</b><span class="muted">${esc(a.warehouseName)} · ${esc(a.floorName)}</span></div></div>`).join('');
  $$('.sr-item', results).forEach((el) => el.addEventListener('click', (e) => {
    const chip = e.target.closest('[data-area]');
    const whRow = e.target.closest('[data-wh]');
    if (chip) goToArea(chip.dataset.area, el.dataset.pid);
    else if (whRow) goToProductIn(el.dataset.pid, whRow.dataset.wh);
    else if (el.dataset.pid) goToProduct(el.dataset.pid);
    else goToArea(el.dataset.areaItem);
    closeSearch();
  }));
}

function closeSearch() { results.hidden = true; searchInput.blur(); }
searchInput.addEventListener('input', renderSearch);
searchInput.addEventListener('focus', renderSearch);
searchInput.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') { searchInput.value = ''; closeSearch(); }
  if (e.key === 'Enter') { results.querySelector('.sr-item')?.click(); }
});
document.addEventListener('pointerdown', (e) => { if (!e.target.closest('#search-box')) results.hidden = true; });

/** Highlights a product and jumps to where its boxes are (current warehouse first). */
function goToProduct(pid, { stayInWarehouse = false } = {}) {
  const item = M.inventory(S()).find((i) => i.productId === pid);
  if (!item) return;
  setHighlight({ productId: pid });
  const locs = item.locations;
  const here = locs.find((l) => l.warehouseId === ui.whId && l.floorId === ui.floorId) || locs.find((l) => l.warehouseId === ui.whId);
  const target = here || (!stayInWarehouse && locs[0]);
  if (target) return goToArea(target.id, pid);
  if (!locs.length) toast(`${item.code} is not placed in any warehouse yet`);
  setView('map');
}

function goToProductIn(pid, whId) {
  const item = M.inventory(S(), { warehouseId: whId }).find((i) => i.productId === pid);
  if (item?.locations[0]) goToArea(item.locations[0].id, pid);
}

function goToArea(id, pid) {
  const p = S().placements.find((x) => x.id === id);
  if (!p) return;
  if (!M.isMapped(p)) {
    setHighlight({ productId: pid || p.productId });
    openWarehouse(p.warehouseId);
    if (ui.view !== 'map') setView('map');
    openSidebar();
    requestAnimationFrame(() => $(`#um-list li[data-id="${CSS.escape(id)}"]`)?.scrollIntoView({ block: 'nearest' }));
    toast('Not on the map yet: drag it from "Not mapped yet" in the sidebar');
    return;
  }
  ui.whId = p.warehouseId;
  ui.floorId = p.floorId;
  ui.selectedId = p.id;
  setHighlight({ productId: pid || p.productId || ui.highlightId });
  ui.panelOpen = true;
  saveUi();
  if (ui.view !== 'map') setView('map'); else render();
  requestAnimationFrame(() => requestAnimationFrame(() => (ui.mode === '2d' ? map2d.focus(id) : map3d.focus(id))));
}

/* ------------------------------------------------------------------ */
/* Export / import menu                                               */
/* ------------------------------------------------------------------ */

function importCsvForm() {
  const s = S();
  if (!s.warehouses.length) return toast('Create a warehouse first', true);
  let csvText = '';
  const cols = M.STOCK_CSV_COLUMNS;
  openForm({
    title: 'Import stock from CSV',
    submit: 'Import',
    fields: [
      {
        type: 'html', name: 'fmt',
        html: `<p class="muted small" style="margin:0 0 8px">Each row adds boxes of a product to a warehouse. Imported boxes go into that warehouse's inventory right away and wait in <b>Not mapped yet</b> in the sidebar until you drag them onto the map. Products that don't exist yet are created. Comma or semicolon separated; the first row must be the column names.</p>
          <div class="table-wrap" style="margin:0 0 8px"><table class="grid"><thead><tr>${cols.map((c) => `<th>${esc(c.label)}${c.required ? '' : ' <span class="muted">(optional)</span>'}</th>`).join('')}</tr></thead>
          <tbody><tr><td>UMB-01</td><td>Umbrellas</td><td>24</td><td>MAIN</td><td>12</td><td>Medium box</td></tr>
          <tr><td>RAIN-7</td><td>Raincoats</td><td>10</td><td>Second Warehouse</td><td>10</td><td></td></tr></tbody></table></div>
          <p class="muted small" style="margin:0 0 8px">Quantity is in boxes. Warehouse is its code or name. Spanish headers (Código, Descripción, Cantidad, Bodega) also work.</p>
          <button type="button" class="btn ghost small" id="csv-tpl">Download template</button>`,
        mount: (el) => el.querySelector('#csv-tpl').addEventListener('click', () => download('stock-import-template.csv', M.stockCsvTemplate(), 'text/csv')),
      },
      { name: 'defaultWarehouse', label: 'Warehouse for rows without one', type: 'select', options: s.warehouses.map((w) => [w.id, `${w.name} (${w.code})`]), value: ui.whId || s.warehouses[0].id, full: true },
      {
        type: 'html', name: 'file',
        html: `<label class="field full">CSV file<input type="file" id="csv-file" accept=".csv,text/csv,text/plain"></label><div id="csv-preview"></div>`,
        mount: (el) => {
          el.querySelector('#csv-file').addEventListener('change', async (e) => {
            const f = e.target.files[0];
            const box = el.querySelector('#csv-preview');
            csvText = f ? await f.text() : '';
            if (!f) { box.innerHTML = ''; return; }
            const { rows, errors } = M.csvToStockRows(csvText);
            const total = rows.reduce((n, r) => n + (Number(r.quantity) || 0), 0);
            box.innerHTML = errors.length
              ? `<p class="error">${errors.map(esc).join('<br>')}</p>`
              : `<p class="small" style="margin:8px 0 4px"><b>${rows.length}</b> rows · <b>${fmt(total)}</b> boxes</p>
                 <div class="table-wrap" style="margin:0;max-height:180px;overflow:auto"><table class="grid"><tbody>${rows.slice(0, 8).map((r) => `<tr><td class="mono">${esc(r.code)}</td><td>${esc(r.description)}</td><td class="num">${esc(r.quantity)}</td><td>${esc(r.warehouse || '(default)')}</td></tr>`).join('')}${rows.length > 8 ? `<tr><td colspan="4" class="muted small">…and ${rows.length - 8} more</td></tr>` : ''}</tbody></table></div>`;
          });
        },
      },
    ],
    onSubmit: async (v) => {
      if (!csvText) throw new Error('Choose a CSV file first');
      const r = await store.run('importStock', { csv: csvText, defaultWarehouse: v.defaultWarehouse });
      toast(`Imported ${fmt(r.boxes)} boxes from ${r.rows} rows${r.productsCreated ? `, ${r.productsCreated} new products` : ''}. Drag them onto the map.`);
      const um = M.unmappedSummary(S());
      if (um.length) openWarehouse((um.find((w) => w.warehouseId === ui.whId) || um[0]).warehouseId);
      if (ui.view !== 'map') setView('map');
      openSidebar();
    },
  });
}
$('#inv-import').addEventListener('click', importCsvForm);

/* ------------------------------------------------------------------ */
/* Accounts                                                           */
/* ------------------------------------------------------------------ */

function passwordForm() {
  openForm({
    title: 'Change your password',
    submit: 'Change password',
    fields: [
      { name: 'current', label: 'Current password', type: 'password', full: true, required: true },
      { name: 'password', label: 'New password (at least 10 characters)', type: 'password', full: true, required: true },
      { name: 'confirm', label: 'Repeat new password', type: 'password', full: true, required: true },
    ],
    onSubmit: async (v) => {
      if (v.password !== v.confirm) throw new Error('The new passwords don’t match');
      await store.api('POST', '/auth/password', { current: v.current, password: v.password });
      toast('Password changed');
    },
  });
}

async function usersForm() {
  const { data: users } = await store.api('GET', '/users');
  const me = store.user;
  openForm({
    title: 'Users',
    submit: 'Add user',
    fields: [
      {
        type: 'html', name: 'list',
        html: `<p class="muted small" style="margin:0 0 6px">Everyone here can sign in and use the app. Workers can do everything except manage users and wipe all data.</p>
          <div>${users.map((u) => `<div class="user-row" data-uid="${esc(u.id)}">
            <span><b>${esc(u.name || u.username)}</b><span class="muted small">${esc(u.username)} · ${esc(u.role)}${u.id === me.id ? ' · you' : ''}${u.demo ? ' · demo (protected)' : ''}${u.mustChangePassword ? ' · must change password' : ''}${u.lastLoginAt ? ` · last sign-in ${esc(new Date(u.lastLoginAt).toLocaleString())}` : ' · never signed in'}</span></span>
            <button type="button" class="btn ghost small" data-act="reset" ${u.demo ? 'disabled' : ''}>Reset password</button>
            <button type="button" class="btn danger small" data-act="del" ${u.id === me.id || u.demo ? 'disabled' : ''}>Remove</button>
          </div>`).join('')}</div>
          <h4 style="margin:14px 0 4px">Add a user</h4>`,
        mount: (el, dlg) => {
          el.querySelectorAll('[data-uid] button').forEach((b) => b.addEventListener('click', async () => {
            const u = users.find((x) => x.id === b.closest('[data-uid]').dataset.uid);
            dlg.close();
            if (b.dataset.act === 'del') {
              const ok = await confirmDialog(`Remove ${u.name || u.username}?`, 'They will be signed out and can no longer sign in.', 'Remove');
              if (ok) await attempt(() => store.api('DELETE', `/users/${encodeURIComponent(u.id)}`), 'User removed');
              setTimeout(usersForm, 0);
            } else {
              openForm({
                title: `Temporary password for ${u.name || u.username}`,
                submit: 'Set password',
                fields: [{ name: 'password', label: 'Temporary password (at least 10 characters)', type: 'password', full: true, required: true, help: 'They are signed out everywhere and must choose their own password at their next sign-in.' }],
                onSubmit: async (v) => { await store.api('PUT', `/users/${encodeURIComponent(u.id)}`, { password: v.password }); toast('Password reset. They have been signed out.'); },
              });
            }
          }));
        },
      },
      { name: 'name', label: 'Name', full: true, placeholder: 'e.g. Ana Pérez' },
      { name: 'username', label: 'Username', required: true, autocap: false, placeholder: 'e.g. ana' },
      { name: 'role', label: 'Role', type: 'select', options: [['worker', 'Worker'], ['admin', 'Admin']], value: 'worker' },
      { name: 'password', label: 'Temporary password (at least 10 characters)', type: 'password', full: true, required: true, help: 'Share it with them privately. They must replace it at their first sign-in.' },
    ],
    onSubmit: async (v) => {
      const u = await store.api('POST', '/users', { name: v.name, username: v.username, role: v.role, password: v.password });
      toast(`${u.username} can now sign in`);
      setTimeout(usersForm, 0);
    },
  });
}

/** API tokens let an ERP or a script call the REST API without a user account. */
async function tokensForm() {
  const { data: tokens } = await store.api('GET', '/tokens');
  openForm({
    title: 'API tokens',
    submit: 'Create token',
    fields: [
      {
        type: 'html', name: 'list',
        html: `<p class="muted small" style="margin:0 0 6px">Send a token as <code>Authorization: Bearer wmp_…</code>. Read tokens can only read; read-write tokens can also post stock movements and edit data. Tokens never manage users.</p>
          <div>${tokens.length ? tokens.map((t) => `<div class="user-row" data-tid="${esc(t.id)}">
            <span><b>${esc(t.name)}</b><span class="muted small"><code>${esc(t.prefix)}…</code> · ${esc(t.scope)} · by ${esc(t.createdBy)} · ${t.lastUsedAt ? `used ${esc(new Date(t.lastUsedAt).toLocaleString())}` : 'never used'}</span></span>
            <span></span><button type="button" class="btn danger small">Revoke</button></div>`).join('') : '<p class="muted small">No tokens yet.</p>'}</div>
          <h4 style="margin:14px 0 4px">New token</h4>`,
        mount: (el, dlg) => el.querySelectorAll('[data-tid] button').forEach((b) => b.addEventListener('click', async () => {
          const t = tokens.find((x) => x.id === b.closest('[data-tid]').dataset.tid);
          dlg.close();
          if (await confirmDialog(`Revoke "${t.name}"?`, 'Anything using this token stops working at once.', 'Revoke')) {
            await attempt(() => store.api('DELETE', `/tokens/${encodeURIComponent(t.id)}`), 'Token revoked');
          }
          setTimeout(tokensForm, 0);
        })),
      },
      { name: 'name', label: 'Name', required: true, placeholder: 'e.g. ERP' },
      { name: 'scope', label: 'Access', type: 'select', options: [['read', 'Read only'], ['read-write', 'Read and write']], value: 'read' },
    ],
    onSubmit: async (v) => {
      const t = await store.api('POST', '/tokens', { name: v.name, scope: v.scope });
      setTimeout(() => openForm({
        title: `Token "${t.name}" created`,
        cancel: 'Done',
        fields: [{ type: 'html', name: 'secret', html: `<p>Copy it now. It is stored hashed and <b>won't be shown again</b>.</p><code class="token-secret">${esc(t.token)}</code>` }],
      }), 0);
    },
  });
}

async function auditForm() {
  const { data } = await store.api('GET', '/audit?limit=200');
  const describe = (e) => [e.username, e.by && `by ${e.by}`, e.role, e.name, e.scope, e.ip].filter(Boolean).map(esc).join(' · ');
  openForm({
    title: 'Security log',
    cancel: 'Close',
    fields: [{
      type: 'html', name: 'log',
      html: data.length ? `<div class="audit-list">${data.map((e) => `<div><span class="muted">${esc(new Date(e.ts).toLocaleString())}</span><b>${esc(e.event)}</b><span>${describe(e)}</span></div>`).join('')}</div>` : '<p class="muted small">Nothing logged yet.</p>',
    }],
  });
}

async function exportCsv(dataset) {
  const csv = await attempt(() => store.exportCsv(dataset));
  if (csv) download(`${dataset}-${new Date().toISOString().slice(0, 10)}.csv`, csv, 'text/csv');
}

$('#btn-data').addEventListener('click', () => {
  const server = store.mode === 'server';
  openForm({
    title: 'Data, export and ERP',
    cancel: 'Close',
    fields: [{
      type: 'html', name: 'menu', html: `
      <div class="menu-group"><h5>Export</h5>
        <p>The JSON snapshot holds everything (products, warehouses, areas, inventory and the full movement log) and can be imported back.</p>
        <div class="btns">
          <button type="button" class="btn small" data-x="json">Snapshot (JSON)</button>
          <button type="button" class="btn ghost small" data-x="inventory">Inventory CSV</button>
          <button type="button" class="btn ghost small" data-x="warehouse-inventory">Per warehouse CSV</button>
          <button type="button" class="btn ghost small" data-x="locations">Areas CSV</button>
          <button type="button" class="btn ghost small" data-x="products">Products CSV</button>
          <button type="button" class="btn ghost small" data-x="movements">Movements CSV</button>
        </div></div>
      <div class="menu-group"><h5>Import</h5><p>Add stock from a CSV file (it lands as “not mapped yet”), or replace all data with a snapshot exported from this app.</p>
        <div class="btns"><button type="button" class="btn small" data-x="csv">Import stock from CSV…</button><button type="button" class="btn ghost small" data-x="import">Import snapshot…</button></div></div>
      <div class="menu-group"><h5>ERP connection</h5>
        <p>${server
          ? 'Connected to the server, so changes are shared live with everyone who has the app open. Your ERP can read and post through the REST API at <code>/api/v1</code> with an API token (admins: Account → API tokens).'
          : 'Running offline: data is saved in this browser only. Start the server (<code>npm start</code>) to share data between devices and enable the ERP API.'}</p>
        <div class="btns">${server ? '<a class="btn ghost small" href="docs/API.md" target="_blank" rel="noopener" style="display:inline-flex;align-items:center;text-decoration:none">API reference</a>' : ''}</div></div>
      ${store.user ? `<div class="menu-group"><h5>Account</h5>
        <p>Signed in as <b>${esc(store.user.name || store.user.username)}</b> (${esc(store.user.username)}, ${store.user.role === 'admin' ? 'admin' : 'worker'}).</p>
        <div class="btns">${store.user.role === 'admin' ? '<button type="button" class="btn small" data-x="users">Manage users…</button><button type="button" class="btn ghost small" data-x="tokens">API tokens…</button><button type="button" class="btn ghost small" data-x="audit">Security log…</button>' : ''}${store.user.demo ? '' : '<button type="button" class="btn ghost small" data-x="password">Change password…</button>'}<button type="button" class="btn ghost small" data-x="logout">Sign out</button></div></div>` : ''}
      ${!store.user || store.user.role === 'admin' ? `<div class="menu-group"><h5>Start over</h5>
        <div class="btns"><button type="button" class="btn ghost small" data-x="demo">Load demo data</button>${store.demo ? '' : '<button type="button" class="btn danger small" data-x="empty">Start empty</button>'}</div></div>` : ''}`,
      mount: (el, dlg) => {
        el.querySelectorAll('[data-x]').forEach((b) => b.addEventListener('click', async () => {
          const x = b.dataset.x;
          if (x === 'json') {
            const snap = await attempt(() => store.exportJson());
            if (snap) download(`warehouse-snapshot-${new Date().toISOString().slice(0, 10)}.json`, JSON.stringify(snap, null, 2), 'application/json');
          } else if (x === 'csv') {
            dlg.close();
            setTimeout(importCsvForm, 0);
          } else if (x === 'users') {
            dlg.close();
            setTimeout(usersForm, 0);
          } else if (x === 'tokens') {
            dlg.close();
            setTimeout(tokensForm, 0);
          } else if (x === 'audit') {
            dlg.close();
            setTimeout(auditForm, 0);
          } else if (x === 'password') {
            dlg.close();
            setTimeout(passwordForm, 0);
          } else if (x === 'logout') {
            await store.logout();
          } else if (x === 'import') {
            dlg.close();
            $('#file-import').click();
          } else if (x === 'demo' || x === 'empty') {
            dlg.close();
            const ok = await confirmDialog(x === 'demo' ? 'Load demo data?' : 'Start empty?', 'This replaces all current data. Export a snapshot first if you want to keep it.', 'Replace');
            if (ok) {
              await attempt(() => store.reset(x === 'demo'), 'Done');
              ui.whId = S().warehouses[0]?.id || null;
              ui.floorId = S().warehouses[0]?.floors[0]?.id || null;
              ui.selectedId = null;
              setHighlight();
              saveUi();
              render();
            }
          } else {
            exportCsv(x);
          }
        }));
      },
    }],
  });
});

$('#file-import').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  e.target.value = '';
  if (!file) return;
  try {
    const snap = JSON.parse(await file.text());
    if (!(await confirmDialog('Import snapshot?', `This replaces all current data with ${file.name}.`, 'Import'))) return;
    await store.importSnapshot(snap);
    ui.whId = S().warehouses[0]?.id || null;
    ui.floorId = S().warehouses[0]?.floors[0]?.id || null;
    ui.selectedId = null;
    saveUi();
    render();
    toast('Snapshot imported');
  } catch (err) {
    toast(err.message || 'Import failed', true);
  }
});

/* ------------------------------------------------------------------ */
/* Render loop                                                        */
/* ------------------------------------------------------------------ */

function fixSelection() {
  const s = S();
  if (!s.warehouses.some((w) => w.id === ui.whId)) ui.whId = s.warehouses[0]?.id || null;
  const wh = currentWh();
  if (wh && !wh.floors.some((f) => f.id === ui.floorId)) ui.floorId = wh.floors[0].id;
  if (ui.highlightId && !s.products.some((p) => p.id === ui.highlightId)) ui.highlightId = null;
  if (ui.highlightBoxId && !s.placements.some((p) => p.id === ui.highlightBoxId && M.isMapped(p))) ui.highlightBoxId = null;
  if (ui.groupIds.size) {
    const here = new Set(floorPlacements().map((p) => p.id));
    ui.groupIds = new Set(ui.selectedId ? [] : [...ui.groupIds].filter((id) => here.has(id)));
  }
  if (ui.armed && !(ui.armed.kind === 'door' ? true : ui.armed.kind === 'box' ? M.findBoxType(s, ui.armed.id) : s.placements.some((p) => p.id === ui.armed.id && !M.isMapped(p)))) ui.armed = null;
}

function render() {
  if (!S()) return;
  fixSelection();
  renderSidebar();
  if (ui.view === 'map') renderMap();
  if (ui.view === 'inventory') renderInventory();
  if (ui.view === 'products') renderProducts();
  if (ui.view === 'moves') renderLedger();
  renderPanel();
  renderUnmappedBanner();
  if (!results.hidden) renderSearch();
}

store.addEventListener('change', render);
store.addEventListener('status', () => {
  const el = $('#sync');
  const map = { live: ['live', 'Live'], local: ['local', 'Offline · this browser'], down: ['down', 'Reconnecting…'], connecting: ['', '…'] };
  const [cls, label] = map[store.status] || map.connecting;
  el.className = `sync ${cls}`;
  el.querySelector('span').textContent = label;
  el.title = store.status === 'local' ? 'No server found: data is stored in this browser' : 'Synced with the server';
});

window.addEventListener('resize', () => { if (!isMobile() && ui.view === 'map') { ui.panelOpen = true; renderPanel(); } });

/* light / dark mode: follows the system until the person picks one */
function applyTheme() {
  const dark = isDark();
  document.documentElement.classList.toggle('is-dark', dark);
  const b = $('#btn-theme');
  const label = dark ? 'Switch to light mode' : 'Switch to dark mode';
  b.title = label;
  b.setAttribute('aria-label', label);
  document.querySelector('meta[name=theme-color]').content = '#1f2a37';
}
$('#btn-theme').addEventListener('click', () => {
  const next = isDark() ? 'light' : 'dark';
  document.documentElement.dataset.theme = next;
  localStorage.setItem('warehousemapper.theme', next);
  applyTheme();
  render();
});
matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => { applyTheme(); render(); });
applyTheme();

await store.init();
setView(location.hash.slice(1) || 'map');
