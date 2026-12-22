// AWM 2D Layout Editor: place racks on a grid, turn them, tape zones and aisles on the floor.
//
// The page edits one document { racks, areas } in warehouse millimetres (x right, y up, origin at the floor
// corner, as in the database). Every change is a new document: undo is the previous one, and the whole
// document is saved to the warehouse's draft. The server checks it on every save; nothing touches the live
// cells until "เผยแพร่ผัง".

import { $, api, esc, fmt, gate, signIn, ROLES } from './common.js';
import { chooseWarehouse, openForm, pageUrl, showSwitcher } from './warehouses.js';

const SAVE_DELAY = 600;
const RETRY_DELAY = 5000;
const MIN_AREA = 200;
const HISTORY = 100;

const state = {
  warehouse: null, zones: [], templates: new Map(), uoms: [],
  draft: null, published: null, revision: null, check: null,
  doc: { racks: [], areas: [] }, past: [], future: [],
  selected: null,
  mode: { kind: 'select' },        // select · draw (area) · place (templateId)
  ghost: null,                     // the rack about to be placed
  drag: null,                      // { kind, preview, … } while the pointer is down
  view: { x: 0, y: 0, w: 1, h: 1 },
};
const svg = $('#plan');

// ───────────────────────── geometry ─────────────────────────
const sum = (list) => list.reduce((a, b) => a + b, 0);
const two = (n) => String(n).padStart(2, '0');
const clamp = (n, lo, hi) => Math.min(Math.max(n, lo), hi);
const templateSize = (t) => ({ w: sum(t.bayWidthsMm), d: t.depthMm });

/** The floor box of a rack or an area: lower-left corner and size. Same maths as rackBox() in location-core. */
function boxOf(item) {
  if (!item.templateId) return { x: item.posXMm, y: item.posYMm, w: item.widthMm, h: item.lengthMm };
  const { w, d } = templateSize(state.templates.get(item.templateId));
  const [dx, dy] = cornerOffset(item.rotationDeg, w, d);
  const upright = item.rotationDeg % 180 === 0;
  return { x: item.posXMm + dx, y: item.posYMm + dy, w: upright ? w : d, h: upright ? d : w };
}
/** From the rack's own corner (its pivot) to the lower-left corner of the floor it covers. */
const cornerOffset = (deg, w, d) => ({ 0: [0, 0], 90: [-d, 0], 180: [-w, -d], 270: [0, -w] })[deg];

/** The same item with the lower-left corner of its box at (x, y). */
function moveTo(item, x, y) {
  const b = boxOf(item);
  return { ...item, posXMm: Math.round(item.posXMm + x - b.x), posYMm: Math.round(item.posYMm + y - b.y) };
}
/** Turned around its middle, by whole grid steps, the same both ways: four quarter turns end where they began. */
function rotated(rack, deg) {
  const b = boxOf(rack);
  const next = { ...rack, rotationDeg: deg };
  const n = boxOf(next);
  const shift = (d) => Math.sign(d) * toGrid(Math.abs(d) / 2);
  return moveTo(next, b.x + shift(b.w - n.w), b.y + shift(b.h - n.h));
}

const step = () => Number($('#snap').value);
const toGrid = (v) => Math.round(v / step()) * step();
/** On the grid, unless an edge lines up with a neighbour or a wall more closely. */
function snapBox(box, ignoreId) {
  const others = items().filter((i) => i.id !== ignoreId).map(boxOf);
  others.push({ x: 0, y: 0, w: state.warehouse.width_mm, h: state.warehouse.length_mm });
  const along = (pos, size, a, b) => {
    const edges = others.flatMap((o) => [o[a], o[a] + o[b]]).flatMap((e) => [e, e - size]);
    const near = edges.reduce((best, e) => (Math.abs(e - pos) < Math.abs(best - pos) ? e : best), Infinity);
    return Math.abs(near - pos) < step() * 0.6 ? near : toGrid(pos);
  };
  return { x: along(box.x, box.w, 'x', 'w'), y: along(box.y, box.h, 'y', 'h') };
}

// ───────────────────────── document ─────────────────────────
const shown = () => state.drag?.preview ?? state.doc;
const items = (doc = state.doc) => [...doc.areas, ...doc.racks];
const find = (id, doc = shown()) => items(doc).find((i) => i.id === id);
const zoneOf = (id) => state.zones.find((z) => z.id === id);

function replaceItem(doc, item) {
  const list = item.templateId ? 'racks' : 'areas';
  const known = doc[list].some((i) => i.id === item.id);
  return { ...doc, [list]: known ? doc[list].map((i) => (i.id === item.id ? item : i)) : [...doc[list], item] };
}
const removeItem = (doc, id) => ({ racks: doc.racks.filter((r) => r.id !== id), areas: doc.areas.filter((a) => a.id !== id) });

function commit(doc) {
  if (JSON.stringify(doc) === JSON.stringify(state.doc)) return render();
  state.past.push(state.doc);
  if (state.past.length > HISTORY) state.past.shift();
  state.future = [];
  state.doc = doc;
  changed();
}
function travel(from, to) {
  if (state[from].length === 0) return;
  state[to].push(state.doc);
  state.doc = state[from].pop();
  if (!find(state.selected)) state.selected = null;
  changed();
}
function changed() {
  saver.touch();
  renderPalette();
  render();
}
const change = (item) => commit(replaceItem(state.doc, item));

function nextRow(zoneId) {
  const used = new Set(state.doc.racks.filter((r) => r.zoneId === zoneId).map((r) => r.rowNo));
  for (let n = 1; n <= 99; n++) if (!used.has(n)) return n;
  return 99;
}
function newRack(templateId, center) {
  const taped = state.doc.areas.find((a) => {
    const b = boxOf(a);
    return a.kind === 'zone' && center.x >= b.x && center.x <= b.x + b.w && center.y >= b.y && center.y <= b.y + b.h;
  });
  const zoneId = taped?.zoneId ?? $('#zone').value;
  const rack = { id: crypto.randomUUID(), zoneId, templateId, rowNo: nextRow(zoneId), bayStart: 1, posXMm: 0, posYMm: 0, posZMm: 0, rotationDeg: 0 };
  const b = boxOf(rack);
  const at = snapBox({ ...b, x: center.x - b.w / 2, y: center.y - b.h / 2 });
  return moveTo(rack, at.x, at.y);
}
function duplicate(item) {
  const b = boxOf(item);
  const copy = { ...item, id: crypto.randomUUID(), ...(item.templateId ? { rowNo: nextRow(item.zoneId) } : {}) };
  // the next row goes beside the long side
  const next = b.w >= b.h ? moveTo(copy, b.x, b.y + b.h) : moveTo(copy, b.x + b.w, b.y);
  state.selected = next.id;
  change(next);
}
function remove(id) {
  state.selected = null;
  commit(removeItem(state.doc, id));
}

const rackName = (r) => `${zoneOf(r.zoneId)?.code ?? '?'}-${two(r.rowNo)}`;
const nameOf = (i) => (i.templateId ? `แถว ${rackName(i)}` : i.kind === 'zone' ? `เส้นโซน ${zoneOf(i.zoneId)?.code}` : i.name || 'ทางเดิน');
function cellCount(t) {
  let n = 0;
  for (let bay = 1; bay <= t.bays; bay++) for (let level = 1; level <= t.levels; level++) {
    n += t.cellOverrides.find((o) => o.bay === bay && o.level === level)?.positions ?? t.positionsPerCell;
  }
  return n;
}

// ───────────────────────── saving ─────────────────────────
const saver = {
  timer: null, running: null, dirty: false, stale: false,
  touch() {
    this.dirty = true;
    this.schedule(SAVE_DELAY);
  },
  schedule(delay) {
    if (this.stale) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.flush().catch(() => {}), delay);
    showStatus();
  },
  /** Resolves when everything on screen is in the draft. */
  async flush() {
    clearTimeout(this.timer);
    if (this.running) await this.running.catch(() => {});
    if (!this.dirty) return;
    this.running = this.save();
    try { await this.running; } finally { this.running = null; }
    if (this.dirty) await this.flush();
  },
  async save() {
    this.dirty = false;
    showStatus('กำลังบันทึก…');
    try {
      const r = await api(`${base()}/draft`, { method: 'PUT', body: JSON.stringify({ revision: state.revision, ...state.doc }) });
      state.revision = r.revision;
      state.draft = { version: r.version };
      state.check = r.check;
      renderPanel();
      renderPlan();
      showStatus();
    } catch (e) {
      this.dirty = true;
      this.stale = e.status === 409;
      showStatus(e.message, 'blocked');
      if (!e.status || e.status >= 500) this.retry();
      throw e;
    }
  },
  retry() {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.flush().catch(() => {}), RETRY_DELAY);
  },
  reset() {
    clearTimeout(this.timer);
    Object.assign(this, { dirty: false, stale: false });
  },
};
const base = () => `/api/warehouses/${state.warehouse.id}/layout`;
window.addEventListener('beforeunload', (e) => { if (saver.dirty || saver.running) e.preventDefault(); });

function showStatus(text, kind = '') {
  const el = $('#status');
  el.className = `chip ${kind}`;
  el.textContent = text ?? (saver.dirty ? 'มีการแก้ไขที่ยังไม่บันทึก'
    : state.draft ? `ร่างเวอร์ชัน ${state.draft.version} · บันทึกแล้ว`
      : state.published ? `ผังที่ใช้อยู่ เวอร์ชัน ${state.published.version}` : 'ยังไม่มีผัง');
  const hasDraft = Boolean(state.draft) || saver.dirty;
  $('#undo').disabled = state.past.length === 0;
  $('#redo').disabled = state.future.length === 0;
  $('#discard').disabled = !hasDraft;
  $('#publish').disabled = !hasDraft || saver.stale;
}

// ───────────────────────── drawing ─────────────────────────
// Screen y runs down, warehouse y runs up: sy() is the only place that turns one into the other.
const sy = (y) => state.warehouse.length_mm - y;
const mmPerPx = () => state.view.w / (svg.clientWidth || 1);

let frame = 0;
function render() {
  renderPanel();
  showStatus(saver.stale ? $('#status').textContent : undefined, saver.stale ? 'blocked' : '');
  renderPlan();
}
function renderPlan() {
  cancelAnimationFrame(frame);
  frame = requestAnimationFrame(drawPlan);
}

function drawPlan() {
  const { view } = state;
  const px = mmPerPx();
  svg.setAttribute('viewBox', `${view.x} ${view.y} ${view.w} ${view.h}`);
  svg.classList.toggle('drawing', state.mode.kind !== 'select');
  const doc = shown();
  const level = issueLevels();
  const cls = (i) => `item ${level.get(i.id) ?? ''} ${i.id === state.selected ? 'selected' : ''}`;
  svg.innerHTML = [
    drawFloor(px),
    ...doc.areas.filter((a) => a.kind === 'aisle').map((a) => drawArea(a, cls(a), px)),
    ...doc.areas.filter((a) => a.kind === 'zone').map((a) => drawArea(a, cls(a), px)),
    ...doc.racks.map((r) => drawRack(r, cls(r), px)),
    state.ghost ? drawRack(state.ghost, 'ghost-shape', px) : '',
    drawHandles(px),
  ].join('');
}

/** Problems found by the last save, by item. */
function issueLevels() {
  const map = new Map();
  for (const { level, ids } of state.check?.issues ?? []) for (const id of ids) if (map.get(id) !== 'error') map.set(id, level);
  return map;
}

function drawFloor(px) {
  const { width_mm: W, length_mm: L } = state.warehouse;
  const lines = [];
  const gap = 1000 / px >= 8 ? 1000 : 5000; // zoomed far out, 1 m lines are too dense to read
  for (let x = 0; x <= W; x += gap) lines.push(`<line class="grid-line ${x % 5000 ? '' : 'major'}" x1="${x}" x2="${x}" y1="0" y2="${L}"/>`);
  for (let y = 0; y <= L; y += gap) lines.push(`<line class="grid-line ${y % 5000 ? '' : 'major'}" x1="0" x2="${W}" y1="${sy(y)}" y2="${sy(y)}"/>`);
  const axis = [];
  for (let x = 0; x <= W; x += 5000) axis.push(`<text class="axis" x="${x}" y="${L + 16 * px}" font-size="${11 * px}" text-anchor="middle">${x / 1000} ม.</text>`);
  for (let y = 5000; y <= L; y += 5000) axis.push(`<text class="axis" x="${-6 * px}" y="${sy(y) + 4 * px}" font-size="${11 * px}" text-anchor="end">${y / 1000} ม.</text>`);
  return `<rect class="floor" width="${W}" height="${L}" stroke-width="2"/>${lines.join('')}${axis.join('')}`;
}

function drawArea(a, cls, px) {
  const b = boxOf(a);
  const rect = `x="${b.x}" y="${sy(b.y + b.h)}" width="${b.w}" height="${b.h}"`;
  const zone = a.kind === 'zone' ? zoneOf(a.zoneId) : null;
  const text = zone ? `${zone.code} · ${zone.name}` : a.name || 'ทางเดิน';
  // A zone is grabbed by its tape, so dragging inside it still moves racks or the view.
  return zone
    ? `<g class="${cls}" data-id="${a.id}">
        <rect class="zone-shape" ${rect} stroke-width="3" pointer-events="none"/>
        <rect ${rect} fill="none" stroke="transparent" stroke-width="14" pointer-events="stroke"/>
        <text class="zone-label" x="${b.x + 6 * px}" y="${sy(b.y + b.h) - 6 * px}" font-size="${12 * px}">${esc(text)}</text></g>`
    : `<g class="${cls}" data-id="${a.id}"><rect class="aisle-shape" ${rect}/>${boxText('aisle-label', text, b, 12 * px)}</g>`;
}

function drawRack(r, cls, px) {
  const t = state.templates.get(r.templateId);
  const { w, d } = templateSize(t);
  let x = 0;
  const bays = t.bayWidthsMm.slice(0, -1).map((bw) => { x += bw; return `<line class="rack-bay" x1="${x}" x2="${x}" y1="${-d}" y2="0"/>`; });
  // Drawn unrotated at the rack's own corner, then turned: exactly how location-core places its cells.
  // The solid edge is where bay numbering starts.
  return `<g class="${cls}" data-id="${r.id}">
    <g transform="translate(${r.posXMm} ${sy(r.posYMm)}) rotate(${-r.rotationDeg})">
      <rect class="rack-shape" x="0" y="${-d}" width="${w}" height="${d}" stroke-width="${cls.includes('selected') ? 3 : 1.5}"/>
      ${bays.join('')}<rect class="rack-first" x="0" y="${-d}" width="${Math.min(5 * px, w / 8)}" height="${d}"/>
    </g>${boxText('rack-label', rackName(r), boxOf(r), 13 * px)}</g>`;
}

function boxText(cls, text, b, size) {
  const x = b.x + b.w / 2, y = sy(b.y + b.h / 2);
  const fit = Math.min(size, Math.min(b.w, b.h) * 0.75);
  return `<text class="${cls}" x="${x}" y="${y}" font-size="${fit}" text-anchor="middle" dominant-baseline="central"
    ${b.h > b.w ? `transform="rotate(-90 ${x} ${y})"` : ''}>${esc(text)}</text>`;
}

function drawHandles(px) {
  const a = find(state.selected);
  if (!a || a.templateId || state.mode.kind !== 'select') return '';
  const b = boxOf(a), s = 10 * px;
  return [[0, 0], [1, 0], [0, 1], [1, 1]].map(([i, j]) =>
    `<rect class="handle" data-handle="${i}${j}" x="${b.x + i * b.w - s / 2}" y="${sy(b.y + j * b.h) - s / 2}" width="${s}" height="${s}"
      style="cursor:${i === j ? 'nesw' : 'nwse'}-resize"/>`).join('');
}

// ───────────────────────── view ─────────────────────────
function fit() {
  const { width_mm: W, length_mm: L } = state.warehouse;
  const { clientWidth: cw, clientHeight: ch } = svg;
  const px = Math.max(W / Math.max(cw - 90, 100), L / Math.max(ch - 130, 100));
  setView(W / 2 - (cw * px) / 2, L / 2 - (ch * px) / 2, cw * px);
}
function setView(x, y, w) {
  state.view = { x, y, w, h: (w * svg.clientHeight) / (svg.clientWidth || 1) };
  renderPlan();
}
function zoom(factor, at) {
  const { x, y, w, h } = state.view;
  const { width_mm: W, length_mm: L } = state.warehouse;
  const p = at ?? { sx: x + w / 2, sy: y + h / 2 };
  const nw = clamp(w * factor, 1000, Math.max(W, L) * 6);
  const f = nw / w;
  setView(p.sx - (p.sx - x) * f, p.sy - (p.sy - y) * f, nw);
}
/** Pointer → svg units (sx, sy) and warehouse millimetres (x, y). */
function pointAt(ev) {
  const r = svg.getBoundingClientRect();
  const px = mmPerPx();
  const p = { sx: state.view.x + (ev.clientX - r.left) * px, sy: state.view.y + (ev.clientY - r.top) * px };
  return { ...p, x: p.sx, y: sy(p.sy) };
}

// ───────────────────────── pointer ─────────────────────────
const overBoard = (ev) => svg.contains(document.elementFromPoint(ev.clientX, ev.clientY));

svg.addEventListener('pointerdown', (ev) => {
  svg.focus({ preventScroll: true });
  if (state.drag || state.mode.kind === 'place') return;
  const p = pointAt(ev);
  const start = { from: p, client: [ev.clientX, ev.clientY], pointerId: ev.pointerId };
  const handle = ev.target.dataset.handle;
  const id = ev.target.closest('[data-id]')?.dataset.id;
  svg.setPointerCapture(ev.pointerId);
  if (ev.button === 1) state.drag = { ...start, kind: 'pan', view: state.view };
  else if (ev.button !== 0) return;
  else if (state.mode.kind === 'draw') state.drag = { ...start, kind: 'draw', id: crypto.randomUUID() };
  else if (handle) state.drag = { ...start, kind: 'resize', item: find(state.selected), handle };
  else if (id) {
    state.selected = id;
    state.drag = { ...start, kind: 'move', item: find(id) };
    render();
  } else state.drag = { ...start, kind: 'pan', view: state.view, deselect: true };
});

window.addEventListener('pointermove', (ev) => {
  if (!state.warehouse) return;
  const p = pointAt(ev);
  follow(ev, p);
  showCursor(ev, p); // last, so it reads where things are now
});
function follow(ev, p) {
  if (state.mode.kind === 'place') {
    state.ghost = overBoard(ev) ? newRack(state.mode.templateId, p) : null;
    return renderPlan();
  }
  const d = state.drag;
  if (!d || d.pointerId !== ev.pointerId) return;
  if (!d.moved && Math.hypot(ev.clientX - d.client[0], ev.clientY - d.client[1]) < 4) return;
  d.moved = true;
  const dx = p.x - d.from.x, dy = p.y - d.from.y;
  if (d.kind === 'pan') {
    const px = mmPerPx();
    return setView(d.view.x - (ev.clientX - d.client[0]) * px, d.view.y - (ev.clientY - d.client[1]) * px, d.view.w);
  }
  if (d.kind === 'move') {
    const b = boxOf(d.item);
    const at = ev.altKey ? { x: b.x + dx, y: b.y + dy } : snapBox({ ...b, x: b.x + dx, y: b.y + dy }, d.item.id);
    d.preview = replaceItem(state.doc, moveTo(d.item, at.x, at.y));
  }
  if (d.kind === 'draw') d.preview = replaceItem(state.doc, areaBetween(d.from, p, d.id));
  if (d.kind === 'resize') {
    const b = boxOf(d.item);
    const [i, j] = [...d.handle].map(Number);
    // the opposite corner stays where it is
    d.preview = replaceItem(state.doc, { ...d.item, ...cornerBox({ x: b.x + (1 - i) * b.w, y: b.y + (1 - j) * b.h }, { x: toGrid(p.x), y: toGrid(p.y) }) });
  }
  renderPlan();
}

window.addEventListener('pointerup', (ev) => {
  if (state.mode.kind === 'place') {
    if (!state.ghost || !overBoard(ev)) return; // released on the card: stay armed, the next click places it
    const rack = state.ghost;
    state.selected = rack.id;
    state.ghost = null;
    if (!ev.shiftKey) setMode({ kind: 'select' });
    return change(rack);
  }
  const d = state.drag;
  if (!d || d.pointerId !== ev.pointerId) return;
  state.drag = null;
  if (d.deselect && !d.moved) state.selected = null;
  if (d.kind === 'draw') {
    setMode({ kind: 'select' });
    const area = d.preview && find(d.id, d.preview);
    if (!area || area.widthMm < MIN_AREA || area.lengthMm < MIN_AREA) return render();
    state.selected = d.id;
  }
  if (d.preview) commit(d.preview);
  else render();
});
window.addEventListener('pointercancel', () => { state.drag = null; if (state.warehouse) render(); });

const cornerBox = (a, b) => ({
  posXMm: Math.min(a.x, b.x), posYMm: Math.min(a.y, b.y),
  widthMm: Math.max(Math.abs(a.x - b.x), 1), lengthMm: Math.max(Math.abs(a.y - b.y), 1),
});
function areaBetween(a, b, id) {
  const on = (p) => ({ x: clamp(toGrid(p.x), 0, state.warehouse.width_mm), y: clamp(toGrid(p.y), 0, state.warehouse.length_mm) });
  const zone = state.mode.area === 'zone';
  return { id, kind: state.mode.area, zoneId: zone ? $('#zone').value : null, name: '', ...cornerBox(on(a), on(b)) };
}

function showCursor(ev, p) {
  const el = $('#cursor');
  el.hidden = !overBoard(ev);
  if (el.hidden) return;
  const active = state.ghost ?? (state.drag?.preview && find(state.drag.id ?? state.drag.item?.id));
  const b = active && boxOf(active);
  const m = (v) => (v / 1000).toFixed(2);
  el.textContent = b ? `มุมล่างซ้าย ${m(b.x)}, ${m(b.y)} ม. · ขนาด ${m(b.w)} × ${m(b.h)} ม.` : `${m(p.x)}, ${m(p.y)} ม.`;
}

svg.addEventListener('wheel', (ev) => {
  ev.preventDefault();
  zoom(Math.exp(clamp(ev.deltaY, -100, 100) * 0.0025), pointAt(ev));
}, { passive: false });

// ───────────────────────── keyboard ─────────────────────────
const NUDGE = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, 1], ArrowDown: [0, -1] };
document.addEventListener('keydown', (ev) => {
  if (!state.warehouse || state.drag || document.querySelector('dialog[open]') || ev.target.matches('input, select, textarea')) return;
  // ev.code, not ev.key: the shortcuts must work with a Thai keyboard layout
  const item = find(state.selected);
  const command = ev.ctrlKey || ev.metaKey;
  const run = (action) => { ev.preventDefault(); action(); };
  if (command && ev.code === 'KeyZ') return run(() => (ev.shiftKey ? travel('future', 'past') : travel('past', 'future')));
  if (command && ev.code === 'KeyY') return run(() => travel('future', 'past'));
  if (ev.code === 'Escape') return run(() => { state.selected = null; setMode({ kind: 'select' }); render(); });
  if (!item) return;
  if (command && ev.code === 'KeyD') return run(() => duplicate(item));
  if (command) return;
  if (ev.code === 'Delete' || ev.code === 'Backspace') return run(() => remove(item.id));
  if (ev.code === 'KeyR' && item.templateId) return run(() => change(rotated(item, (item.rotationDeg + 90) % 360)));
  const n = NUDGE[ev.code];
  if (n && (ev.target === svg || ev.target === document.body)) run(() => change({ ...item, posXMm: item.posXMm + n[0] * step(), posYMm: item.posYMm + n[1] * step() }));
});

// ───────────────────────── palette ─────────────────────────
function setMode(mode) {
  state.mode = mode;
  state.ghost = null;
  for (const b of document.querySelectorAll('[data-draw]')) b.setAttribute('aria-pressed', String(mode.area === b.dataset.draw));
  for (const b of document.querySelectorAll('.card-rack')) b.setAttribute('aria-pressed', String(mode.templateId === b.dataset.template));
  renderPlan();
}
const zoneOptions = (current) => state.zones.map((z) => `<option value="${z.id}" ${z.id === current ? 'selected' : ''}>${esc(z.code)} · ${esc(z.name)}</option>`).join('');

function renderPalette() {
  const zone = $('#zone').value;
  $('#zone').innerHTML = zoneOptions(zone);
  const noZone = state.zones.length === 0;
  $('#racks').innerHTML = [...state.templates.values()].map((t) => {
    const { w, d } = templateSize(t);
    let x = 0;
    const lines = t.bayWidthsMm.slice(0, -1).map((bw) => { x += bw; return `<line class="rack-bay" x1="${x}" x2="${x}" y1="0" y2="${d}" vector-effect="non-scaling-stroke"/>`; });
    const unused = t.deletable && !state.doc.racks.some((r) => r.templateId === t.id);
    return `<div class="card-slot"><button class="card-rack" data-template="${t.id}" ${noZone ? 'disabled' : ''}>
      <b>${esc(t.code)}</b><span class="muted small">${fmt(w / 1000)} × ${fmt(d / 1000)} ม. · ${t.levels} ชั้น · ${cellCount(t)} ช่อง</span>
      <svg viewBox="0 0 ${w} ${d}"><rect class="rack-shape" width="${w}" height="${d}" vector-effect="non-scaling-stroke"/>${lines.join('')}</svg></button>
      ${unused ? `<button class="card-remove" data-remove="${t.id}" aria-label="ลบแบบ ${esc(t.code)}" title="ลบแบบนี้ (ยังไม่ถูกใช้)">×</button>` : ''}</div>`;
  }).join('') || '<p class="muted">ยังไม่มี Template</p>';
  $('[data-draw="zone"]').disabled = noZone;
  $('#no-zone').hidden = !noZone;
}
$('#racks').addEventListener('pointerdown', (ev) => {
  const card = ev.target.closest('.card-rack');
  if (!card || card.disabled) return;
  card.releasePointerCapture?.(ev.pointerId); // touch captures by itself; the drag must reach the plan
  setMode(state.mode.templateId === card.dataset.template ? { kind: 'select' } : { kind: 'place', templateId: card.dataset.template });
});
// Keyboard users: Enter puts the rack in the middle of what is on screen.
$('#racks').addEventListener('click', (ev) => {
  const card = ev.target.closest('.card-rack');
  if (!card || ev.detail !== 0) return;
  const rack = newRack(card.dataset.template, { x: state.view.x + state.view.w / 2, y: sy(state.view.y + state.view.h / 2) });
  state.selected = rack.id;
  change(rack);
});
for (const b of document.querySelectorAll('[data-draw]')) {
  b.addEventListener('click', () => setMode(state.mode.area === b.dataset.draw ? { kind: 'select' } : { kind: 'draw', area: b.dataset.draw }));
}

$('#add-zone').addEventListener('click', () => {
  $('#zone-form').reset();
  $('#zone-form .msg').textContent = '';
  $('#zone-dialog').showModal();
});
$('#zone-form').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  try {
    const zone = await api(`/api/warehouses/${state.warehouse.id}/zones`, { method: 'POST', body: JSON.stringify(Object.fromEntries(new FormData(ev.target))) });
    state.zones = [...state.zones, zone].sort((a, b) => a.code.localeCompare(b.code));
    renderPalette();
    $('#zone').value = zone.id;
    $('#zone-dialog').close();
    render();
  } catch (e) { $('#zone-form .msg').textContent = e.message; }
});
// ───────────────────────── new template ─────────────────────────
const templateForm = $('#template-form');
$('#add-template').addEventListener('click', () => {
  templateForm.reset();
  templateForm.querySelector('.msg').textContent = '';
  $('#uoms').innerHTML = state.uoms.map((u) => `<option value="${esc(u)}">`).join('');
  syncTemplateForm();
  $('#template-dialog').showModal();
  templateForm.code.focus();
});

const wholeNumbers = (text) => text.split(/[\s,]+/).filter(Boolean).map(Number);
/** The form as the API wants it. A floor stack always has one level. */
function readTemplate() {
  const f = templateForm;
  const floor = f.rackType.value === 'floor_bulk';
  const uneven = f.uneven.checked;
  const optional = (input) => (input.value === '' ? null : Number(input.value));
  const same = (n, size) => Array(clamp(Math.floor(Number(n.value)) || 1, 1, 99)).fill(Number(size.value));
  return {
    rackType: f.rackType.value, code: f.code.value, name: f.name.value,
    bayWidthsMm: uneven ? wholeNumbers(f.bayWidths.value) : same(f.bays, f.bayWidth),
    levelHeightsMm: floor ? [Number(f.levelHeight.value)] : uneven ? wholeNumbers(f.levelHeights.value) : same(f.levels, f.levelHeight),
    depthMm: Number(f.depth.value), capacityQty: Number(f.capacityQty.value), capacityUom: f.capacityUom.value,
    maxStackLayers: floor ? optional(f.maxStackLayers) : null, maxWeightKg: floor ? null : optional(f.maxWeightKg),
  };
}

function syncTemplateForm(ev) {
  const f = templateForm;
  const floor = f.rackType.value === 'floor_bulk';
  if (ev?.target === f.uneven && f.uneven.checked) {
    // start the lists from the even sizes, so only the odd one out needs typing
    f.uneven.checked = false;
    const t = readTemplate();
    f.uneven.checked = true;
    f.bayWidths.value = t.bayWidthsMm.join(', ');
    f.levelHeights.value = t.levelHeightsMm.join(', ');
  }
  const uneven = f.uneven.checked;
  const show = (input, on) => { input.closest('label').hidden = !on; input.disabled = !on; };
  for (const input of [f.bays, f.bayWidth]) show(input, !uneven);
  show(f.levels, !floor && !uneven);
  show(f.levelHeight, floor || !uneven);
  show(f.bayWidths, uneven);
  show(f.levelHeights, uneven && !floor);
  show(f.maxStackLayers, floor);
  show(f.maxWeightKg, !floor);
  $('#height-label').textContent = floor ? 'กองสูงสุด (มม.)' : 'สูงต่อชั้น (มม.)';
  previewTemplate();
}

function previewTemplate() {
  const t = readTemplate();
  const valid = [...t.bayWidthsMm, ...t.levelHeightsMm, t.depthMm].every((n) => Number.isInteger(n) && n > 0);
  if (!valid || !t.bayWidthsMm.length || !t.levelHeightsMm.length) { $('#template-preview').innerHTML = '<p class="muted small">ใส่ขนาดให้ครบเพื่อดูตัวอย่าง</p>'; return; }
  const w = sum(t.bayWidthsMm), h = sum(t.levelHeightsMm);
  const cells = t.bayWidthsMm.length * t.levelHeightsMm.length;
  // one drawing per side, each filling its own frame
  const side = (title, rows, height) => {
    let y = height;
    const boxes = rows.map((rh) => {
      y -= rh;
      let x = 0;
      return t.bayWidthsMm.map((bw) => { x += bw; return `<rect class="rack-shape" x="${x - bw}" y="${y}" width="${bw}" height="${rh}" vector-effect="non-scaling-stroke"/>`; }).join('');
    });
    return `<figure><svg viewBox="0 0 ${w} ${height}" preserveAspectRatio="xMidYMax meet">${boxes.join('')}</svg><figcaption>${title}</figcaption></figure>`;
  };
  $('#template-preview').innerHTML = `${side('มุมบน', [t.depthMm], t.depthMm)}${side('ด้านหน้า', t.levelHeightsMm, h)}
    <p class="small">รวม ${fmt(w / 1000)} × ${fmt(t.depthMm / 1000)} ม. สูง ${fmt(h / 1000)} ม. · ${fmt(cells)} ช่อง${t.capacityQty > 0 && t.capacityUom ? ` · เก็บได้ ${fmt(cells * t.capacityQty)} ${esc(t.capacityUom.toUpperCase())}` : ''}</p>`;
}
templateForm.addEventListener('input', syncTemplateForm);
templateForm.addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const button = templateForm.querySelector('.dialog-actions button:last-child');
  button.disabled = true;
  try {
    const t = await api('/api/templates', { method: 'POST', body: JSON.stringify(readTemplate()) });
    state.templates.set(t.id, t);
    renderPalette();
    $('#template-dialog').close();
    if (state.zones.length > 0) setMode({ kind: 'place', templateId: t.id }); // ready to place: the next click on the plan puts it there
    document.querySelector(`[data-template="${t.id}"]`).scrollIntoView({ block: 'nearest' });
  } catch (e) { templateForm.querySelector('.msg').textContent = e.message; } finally { button.disabled = false; }
});
$('#racks').addEventListener('click', (ev) => {
  const t = state.templates.get(ev.target.dataset.remove);
  if (!t) return;
  ask({
    title: `ลบแบบ ${t.code}?`, body: '<p>แบบนี้ยังไม่ถูกใช้ในผังใด</p>', ok: 'ลบแบบ',
    action: async () => {
      await api(`/api/templates/${t.id}`, { method: 'DELETE' });
      state.templates.delete(t.id);
      // undo must not bring back a rack whose template is gone
      state.past = []; state.future = [];
      setMode({ kind: 'select' });
      renderPalette();
      render();
      $('#confirm').close();
    },
  });
});

for (const b of document.querySelectorAll('[data-close]')) b.addEventListener('click', () => b.closest('dialog').close());

// ───────────────────────── right panel ─────────────────────────
function renderPanel() {
  const item = find(state.selected, state.doc);
  $('#inspector').innerHTML = !item ? HELP : item.templateId ? rackForm(item) : areaForm(item);
  $('#check').innerHTML = checkList();
}

const HELP = `<h3>วิธีใช้</h3><dl class="keys">
  <dt>ลากพื้นว่าง</dt><dd>เลื่อนผัง</dd><dt>ล้อเมาส์</dt><dd>ย่อ / ขยาย</dd>
  <dt><kbd>R</kbd></dt><dd>หมุนโครงที่เลือก 90°</dd><dt><kbd>Ctrl</kbd> <kbd>D</kbd></dt><dd>ทำสำเนาเป็นแถวถัดไป</dd>
  <dt><kbd>←</kbd> <kbd>→</kbd> <kbd>↑</kbd> <kbd>↓</kbd></dt><dd>ขยับทีละกริด</dd><dt><kbd>Delete</kbd></dt><dd>ลบ</dd>
  <dt><kbd>Alt</kbd> + ลาก</dt><dd>วางอิสระ ไม่เกาะกริด</dd></dl>`;

const number = (name, label, value, min) => `<label>${label} <input name="${name}" type="number" step="1" ${min === undefined ? '' : `min="${min}"`} value="${value}" required></label>`;

function rackForm(r) {
  const t = state.templates.get(r.templateId);
  const b = boxOf(r);
  const z = zoneOf(r.zoneId)?.code ?? '?';
  const bay = (n) => `${z}-${two(r.rowNo)}-${two(n)}`;
  return `<h3>แถว ${esc(rackName(r))}</h3><form class="form" data-item="${r.id}">
    <label>Template <select name="templateId">${[...state.templates.values()].map((x) => `<option value="${x.id}" ${x.id === t.id ? 'selected' : ''}>${esc(x.code)}</option>`).join('')}</select></label>
    <label>โซน <select name="zoneId">${zoneOptions(r.zoneId)}</select></label>
    <div class="row">${number('rowNo', 'เลขแถว', r.rowNo, 1)}${number('bayStart', 'เลขช่องเริ่มต้น', r.bayStart, 1)}</div>
    <div class="rotate" role="group" aria-label="หมุน">${[0, 90, 180, 270].map((deg) =>
      `<button type="button" data-rotate="${deg}" aria-pressed="${r.rotationDeg === deg}">${deg}°</button>`).join('')}</div>
    <div class="row">${number('boxX', 'ระยะจากซ้าย (มม.)', b.x)}${number('boxY', 'ระยะจากล่าง (มม.)', b.y)}</div>
    <p class="muted small">กินพื้นที่ ${fmt(b.w)} × ${fmt(b.h)} มม. · รหัส ${esc(bay(r.bayStart))} ถึง ${esc(bay(r.bayStart + t.bays - 1))} · ${cellCount(t)} ช่อง<br>แถบสีเข้มที่ปลายโครงคือฝั่งช่องแรก</p>
    <div class="actions"><button type="button" data-do="duplicate">ทำสำเนา</button><button type="button" data-do="remove">ลบ</button></div></form>`;
}

function areaForm(a) {
  return `<h3>${a.kind === 'zone' ? 'เส้นโซน' : 'ทางเดิน'}</h3><form class="form" data-item="${a.id}">
    ${a.kind === 'zone' ? `<label>โซน <select name="zoneId">${zoneOptions(a.zoneId)}</select></label>`
      : `<label>ชื่อ <input name="name" maxlength="80" value="${esc(a.name)}" placeholder="ทางเดินหลัก"></label>`}
    <div class="row">${number('boxX', 'ระยะจากซ้าย (มม.)', a.posXMm)}${number('boxY', 'ระยะจากล่าง (มม.)', a.posYMm)}</div>
    <div class="row">${number('widthMm', 'กว้าง (มม.)', a.widthMm, 1)}${number('lengthMm', 'ยาว (มม.)', a.lengthMm, 1)}</div>
    <div class="actions"><button type="button" data-do="duplicate">ทำสำเนา</button><button type="button" data-do="remove">ลบ</button></div></form>`;
}

$('#inspector').addEventListener('submit', (ev) => ev.preventDefault());
$('#inspector').addEventListener('change', (ev) => {
  const { form, name, value } = ev.target;
  const item = find(form?.dataset.item, state.doc);
  if (!item) return;
  if (!ev.target.reportValidity()) return;
  if (name === 'boxX' || name === 'boxY') {
    const b = boxOf(item);
    return change(moveTo(item, name === 'boxX' ? Number(value) : b.x, name === 'boxY' ? Number(value) : b.y));
  }
  if (name === 'templateId') {
    // keep the covered corner where it is, whatever the new size
    const b = boxOf(item);
    return change(moveTo({ ...item, templateId: value }, b.x, b.y));
  }
  change({ ...item, [name]: ev.target.type === 'number' ? Number(value) : value });
});
$('#inspector').addEventListener('click', (ev) => {
  const item = find(ev.target.closest('form')?.dataset.item, state.doc);
  if (!item) return;
  const { rotate, do: action } = ev.target.dataset;
  if (rotate !== undefined) change(rotated(item, Number(rotate)));
  if (action === 'duplicate') duplicate(item);
  if (action === 'remove') remove(item.id);
});

function checkList() {
  const c = state.check;
  if (!c) return '';
  const issues = [...c.issues].sort((a, b) => a.level.localeCompare(b.level)).filter((i) => i.ids.some((id) => find(id, state.doc)));
  const list = issues.map((i) => `<li class="${i.level}"><button data-focus="${i.ids[0]}">
    <b>${esc(i.ids.map((id) => find(id, state.doc)).filter(Boolean).map(nameOf).join(' และ '))}</b> ${esc(i.message)}</button></li>`);
  const conflicts = c.changes?.conflictCount
    ? `<p class="msg err">มีสินค้าอยู่ใน ${c.changes.conflictCount} ช่องที่จะหายไป ย้ายสินค้าออกก่อน: ${codes(c.changes.conflicts.map((x) => `${x.code} (${fmt(x.stockQty)})`), c.changes.conflictCount)}</p>` : '';
  return `<h3>ตรวจผัง</h3>${list.length ? `<ul class="issues">${list.join('')}</ul>` : ''}${conflicts}
    ${!list.length && !conflicts ? '<p class="msg ok">ไม่พบปัญหา เผยแพร่ได้</p>' : ''}
    ${c.changes ? `<p class="muted small">ผังนี้มี ${fmt(c.changes.cells)} ช่อง</p>` : ''}`;
}
const codes = (list, count) => esc(list.slice(0, 8).join(', ')) + (count > 8 ? ` และอีก ${count - 8} ช่อง` : '');

$('#check').addEventListener('click', (ev) => {
  const id = ev.target.closest('[data-focus]')?.dataset.focus;
  if (!id || !find(id)) return;
  state.selected = id;
  const b = boxOf(find(id));
  setView(b.x + b.w / 2 - state.view.w / 2, sy(b.y + b.h / 2) - state.view.h / 2, state.view.w);
  render();
});

// ───────────────────────── top bar ─────────────────────────
$('#undo').addEventListener('click', () => travel('past', 'future'));
$('#redo').addEventListener('click', () => travel('future', 'past'));
$('#fit').addEventListener('click', fit);
$('#zoom-in').addEventListener('click', () => zoom(0.8));
$('#zoom-out').addEventListener('click', () => zoom(1.25));

/** Shows a question; `action` runs on confirm, and its error stays in the dialog. */
function ask({ title, body, ok, action }) {
  const d = $('#confirm');
  d.innerHTML = `<h2>${esc(title)}</h2>${body}<p class="msg err" role="alert"></p>
    <div class="dialog-actions"><button class="ghost" value="cancel">${ok ? 'ยกเลิก' : 'ปิด'}</button>${ok ? `<button value="ok">${esc(ok)}</button>` : ''}</div>`;
  d.querySelector('[value="cancel"]').onclick = () => d.close();
  const button = d.querySelector('[value="ok"]');
  if (button) button.onclick = async () => {
    button.disabled = true;
    try { await action(); } catch (e) {
      button.disabled = false;
      d.querySelector('.msg').textContent = e.message;
    }
  };
  if (!d.open) d.showModal();
}

$('#discard').addEventListener('click', () => ask({
  title: 'ทิ้งร่างนี้?', body: '<p>การแก้ไขที่ยังไม่เผยแพร่จะหายทั้งหมด ผังที่ใช้งานอยู่ไม่เปลี่ยน</p>', ok: 'ทิ้งร่าง',
  action: async () => {
    clearTimeout(saver.timer);
    if (saver.running) await saver.running.catch(() => {});
    await api(`${base()}/draft`, { method: 'DELETE' });
    await load();
    $('#confirm').close();
  },
}));

$('#publish').addEventListener('click', async () => {
  try { await saver.flush(); } catch { return; } // the status already says why
  const { check } = state;
  const c = check.changes;
  if (!check.canPublish) {
    return ask({ title: 'ยังเผยแพร่ไม่ได้', body: '<p>แก้รายการสีแดงใน “ตรวจผัง” ด้านขวาก่อน</p>' });
  }
  const lines = [
    `สร้างช่องใหม่ ${fmt(c.create)} ช่อง`, `ปลดช่องที่ไม่มีในผัง ${fmt(c.retire)} ช่อง (ไม่มีสินค้า)`, `ย้ายตำแหน่ง ${fmt(c.moved)} ช่อง`,
  ];
  ask({
    title: `เผยแพร่ผังเวอร์ชัน ${state.draft.version}?`,
    body: `<p>ผังที่ใช้งานอยู่และหน้า 3D จะเปลี่ยนทันที รวม ${fmt(c.cells)} ช่อง</p><ul>${lines.map((l) => `<li>${l}</li>`).join('')}</ul>
      ${c.movedWithStockCount ? `<p><b>${c.movedWithStockCount} ช่องที่ย้ายมีสินค้าอยู่</b> ต้องย้ายของจริงตามผัง: ${codes(c.movedWithStock, c.movedWithStockCount)}</p>` : ''}
      ${check.issues.length ? `<p class="muted">มีคำเตือน ${check.issues.length} รายการที่ไม่ห้ามเผยแพร่</p>` : ''}`,
    ok: 'เผยแพร่',
    action: async () => {
      const r = await api(`${base()}/publish`, { method: 'POST', body: JSON.stringify({ revision: state.revision }) });
      await load();
      ask({ title: `เผยแพร่เวอร์ชัน ${r.version} แล้ว`, body: `<p><a href="${pageUrl('/', state.warehouse)}">ดูผังใหม่ในหน้า 3D</a></p>` });
    },
  });
});

// ───────────────────────── boot ─────────────────────────
async function load() {
  const data = await api(base());
  saver.reset();
  const fresh = data.draft ? (i) => i : (i) => ({ ...i, id: crypto.randomUUID() }); // a draft is a copy, never the live rows
  Object.assign(state, {
    warehouse: data.warehouse, zones: data.zones, uoms: data.uoms, templates: new Map(data.templates.map((t) => [t.id, t])),
    draft: data.draft, published: data.published, revision: data.draft?.revision ?? null, check: data.check,
    doc: { racks: data.racks.map(fresh), areas: data.areas.map(fresh) }, past: [], future: [], selected: null, drag: null,
  });
  setMode({ kind: 'select' });
  renderPalette();
  render();
}

async function boot() {
  const me = await signIn();
  if (!me) return;
  if (ROLES.indexOf(me.company.role) < ROLES.indexOf('manager')) return gate('วางผังไม่ได้', 'ต้องเป็นหัวหน้าคลังขึ้นไป', me);
  const warehouses = await api('/api/warehouses');
  const warehouse = chooseWarehouse(warehouses, me);
  // Leaving saves first. A stale draft cannot be saved any more: beforeunload asks instead.
  showSwitcher({ warehouses, current: warehouse, me, beforeLeave: async () => { if (!saver.stale) await saver.flush(); } });
  if (!warehouse) return openForm();
  state.warehouse = warehouse;
  for (const a of document.querySelectorAll('[data-home]')) a.href = pageUrl('/', warehouse);
  await load();
  fit();
  new ResizeObserver(() => setView(state.view.x, state.view.y, state.view.w)).observe(svg);
}
boot().catch((e) => gate('โหลดผังไม่สำเร็จ', e.message));
