// AWM 2D Layout Editor: place racks on a grid, turn them, tape zones and aisles on the floor, and mark what else is
// on site: machines, rooms and walls (structures), and the RFID antennas above the goods.
//
// The page edits one document { racks, areas } in warehouse millimetres (x right, y up, origin at the floor
// corner, as in the database). Every change is a new document: undo is the previous one, and the whole
// document is saved to the warehouse's draft. The server checks it on every save; nothing touches the live
// cells until "เผยแพร่ผัง". Starting from a published layout works the same way: its copy becomes the draft.
//
// A rack is a grid of cells, rows × bays × levels, named "row.bay.level". Its cellFilter says which of them it has:
// that is how single cells are deleted, brought back, or taken out and placed elsewhere under their old code.

import { calculate, goodsFields } from './capacity.js';
import { $, api, esc, factorOf, fmt } from './common.js';
import { gate, openPage } from './shell.js';
import { openForm, pageUrl } from './warehouses.js';

const SAVE_DELAY = 600;
const RETRY_DELAY = 5000;
const MIN_AREA = 200;
const HISTORY = 100;
const ANTENNA_MM = 300;
const HEIGHT_MM = { structure: 2500, antenna: 2000 }; // what a new one starts with

const state = {
  warehouse: null, zones: [], templates: new Map(), uoms: [],
  draft: null, published: null, revision: null, check: null,
  doc: { racks: [], areas: [] }, past: [], future: [],
  selected: null,
  picked: new Set(),               // cells of the selected rack
  stock: new Map(),                // "zone.row.bay.level" → quantity in the live cell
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
const rowPitch = (t) => t.depthMm + t.rowGapMm;
const templateSize = (t) => ({ w: sum(t.bayWidthsMm), d: t.rows * rowPitch(t) - t.rowGapMm });

/** Every cell of the template, bottom-left first; `present` says whether this rack has it. Same rule as rackCells() in location-core. */
function gridOf(t, filter = null) {
  const listed = new Set(filter?.cells);
  const cells = [];
  for (let row = 1; row <= t.rows; row++) {
    for (let bay = 1, x = 0; bay <= t.bays; x += t.bayWidthsMm[bay - 1], bay++) {
      for (let level = 1; level <= t.levels; level++) {
        const key = `${row}.${bay}.${level}`;
        cells.push({ key, row, bay, level, x, y: (row - 1) * rowPitch(t), w: t.bayWidthsMm[bay - 1], d: t.depthMm, present: !filter || listed.has(key) === (filter.mode === 'only') });
      }
    }
  }
  return cells;
}
const cellsOf = (rack) => gridOf(state.templates.get(rack.templateId), rack.cellFilter).filter((c) => c.present);

/** The part of the rack's own frame that its cells cover. */
function spanOf(rack) {
  const { w, d } = templateSize(state.templates.get(rack.templateId));
  const cells = rack.cellFilter ? cellsOf(rack) : [];
  if (cells.length === 0) return { x: 0, y: 0, w, d };
  const x = Math.min(...cells.map((c) => c.x)), y = Math.min(...cells.map((c) => c.y));
  return { x, y, w: Math.max(...cells.map((c) => c.x + c.w)) - x, d: Math.max(...cells.map((c) => c.y + c.d)) - y };
}

/** The floor box of a rack or an area: lower-left corner and size. Same maths as rackBox() in location-core. */
function boxOf(item) {
  if (!item.templateId) return { x: item.posXMm, y: item.posYMm, w: item.widthMm, h: item.lengthMm };
  return onFloor(item, spanOf(item));
}
/** A box in the rack's own frame, turned around the rack's corner (its pivot) and put on the floor. */
function onFloor(rack, { x, y, w, d }) {
  const [cx, cy] = { 0: [x, y], 90: [-y - d, x], 180: [-x - w, -y - d], 270: [y, -x - w] }[rack.rotationDeg];
  const upright = rack.rotationDeg % 180 === 0;
  return { x: rack.posXMm + cx, y: rack.posYMm + cy, w: upright ? w : d, h: upright ? d : w };
}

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
  if (!find(state.selected)) select(null);
  changed();
}
function changed() {
  saver.touch();
  renderPalette();
  render();
}
const change = (item) => commit(replaceItem(state.doc, item));
function select(id) {
  if (id !== state.selected) state.picked = new Set();
  state.selected = id;
}

const rowsOf = (rack) => state.templates.get(rack.templateId).rows;
/** The first free row number with room for the whole block after it. */
function nextRow(zoneId, templateId) {
  const used = new Set(state.doc.racks.filter((r) => r.zoneId === zoneId).flatMap((r) => Array.from({ length: rowsOf(r) }, (_, i) => r.rowNo + i)));
  const { rows } = state.templates.get(templateId);
  for (let n = 1, free = 0; n <= 99; n++) {
    free = used.has(n) ? 0 : free + 1;
    if (free === rows) return n - rows + 1;
  }
  return 99;
}
function newRack(templateId, center) {
  const taped = state.doc.areas.find((a) => {
    const b = boxOf(a);
    return a.kind === 'zone' && center.x >= b.x && center.x <= b.x + b.w && center.y >= b.y && center.y <= b.y + b.h;
  });
  const zoneId = taped?.zoneId ?? $('#zone').value;
  const rack = { id: crypto.randomUUID(), zoneId, templateId, rowNo: nextRow(zoneId, templateId), bayStart: 1, posXMm: 0, posYMm: 0, posZMm: 0, rotationDeg: 0, cellFilter: null };
  const b = boxOf(rack);
  const at = snapBox({ ...b, x: center.x - b.w / 2, y: center.y - b.h / 2 });
  return moveTo(rack, at.x, at.y);
}
function duplicate(item) {
  const b = boxOf(item);
  const copy = { ...item, id: crypto.randomUUID(), ...(item.templateId ? { rowNo: nextRow(item.zoneId, item.templateId) } : {}) };
  // the next row goes beside the long side
  const next = b.w >= b.h ? moveTo(copy, b.x, b.y + b.h) : moveTo(copy, b.x + b.w, b.y);
  select(next.id);
  change(next);
}
function remove(id) {
  select(null);
  commit(removeItem(state.doc, id));
}


// ───────────────────────── single cells ─────────────────────────
/** The same rack with these cells there or gone; null when none would be left. */
function withCells(rack, keys, present) {
  const filter = rack.cellFilter ?? { mode: 'except', cells: [] };
  const list = new Set(filter.cells);
  for (const key of keys) if (present === (filter.mode === 'only')) list.add(key); else list.delete(key);
  const next = { ...rack, cellFilter: list.size === 0 && filter.mode === 'except' ? null : { mode: filter.mode, cells: [...list].sort() } };
  return cellsOf(next).length > 0 ? next : null;
}
function setCells(rack, keys, present) {
  const next = withCells(rack, keys, present);
  if (!next) return remove(rack.id);
  state.picked = new Set();
  change(next);
}
/** Racks move whole uprights: picking one level takes the levels above and below it along. */
function detachable(rack) {
  const bays = new Set([...state.picked].map((key) => key.split('.', 2).join('.')));
  return cellsOf(rack).filter((c) => bays.has(`${c.row}.${c.bay}`)).map((c) => c.key);
}
/** Takes the picked cells out as a piece of their own. Row and bay numbers stay, so codes and stock stay too. */
function detach(rack) {
  const keys = detachable(rack);
  const rest = withCells(rack, keys, false);
  if (keys.length === 0 || !rest) return;
  const piece = { ...rack, id: crypto.randomUUID(), cellFilter: { mode: 'only', cells: keys } };
  const placed = besides(piece, boxOf(rack));
  select(placed.id);
  commit(replaceItem(replaceItem(state.doc, rest), placed));
}
/** Beside the box, on the first side with free floor; above it when there is none, for the person to move. */
function besides(piece, box) {
  const b = boxOf(piece), gap = 500;
  const { width_mm: W, length_mm: L } = state.warehouse;
  const spots = [[b.x, box.y + box.h + gap], [b.x, box.y - gap - b.h], [box.x + box.w + gap, b.y], [box.x - gap - b.w, b.y]];
  const taken = state.doc.racks.map(boxOf);
  const free = ([x, y]) => x >= 0 && y >= 0 && x + b.w <= W && y + b.h <= L
    && !taken.some((o) => x < o.x + o.w && o.x < x + b.w && y < o.y + o.h && o.y < y + b.h);
  return moveTo(piece, ...(spots.find(free) ?? spots[0]));
}
const slotKey = (rack, c) => `${zoneOf(rack.zoneId)?.code}.${rack.rowNo + c.row - 1}.${rack.bayStart + c.bay - 1}.${c.level}`;
const stockIn = (rack, c) => state.stock.get(slotKey(rack, c)) ?? 0;
function cellCode(rack, c) {
  const parts = [zoneOf(rack.zoneId)?.code ?? '?', two(rack.rowNo + c.row - 1), two(rack.bayStart + c.bay - 1)];
  if (state.templates.get(rack.templateId).rackType !== 'floor_bulk') parts.push(two(c.level));
  return parts.join('-');
}

const rowName = (r, row) => `${zoneOf(r.zoneId)?.code ?? '?'}-${two(r.rowNo + row - 1)}`;
function rackName(r) {
  const rows = r.cellFilter ? cellsOf(r).map((c) => c.row) : [1, rowsOf(r)];
  const [first, last] = [Math.min(...rows), Math.max(...rows)];
  return Number.isFinite(first) ? rowName(r, first) + (last > first ? ` ถึง ${two(r.rowNo + last - 1)}` : '') : rowName(r, 1);
}
const nameOf = (i) => (i.templateId ? `แถว ${rackName(i)}` : i.kind === 'zone' ? `เส้นโซน ${zoneOf(i.zoneId)?.code}` : i.name || KIND_TH[i.kind]);
const KIND_TH = { zone: 'เส้นโซน', aisle: 'ทางเดิน', structure: 'สิ่งกีดขวาง', antenna: 'เสาอากาศ RFID' };
const cellCount = (t, filter) => sum(gridOf(t, filter).filter((c) => c.present)
  .map((c) => t.cellOverrides.find((o) => o.bay === c.bay && o.level === c.level)?.positions ?? t.positionsPerCell));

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
      : state.published ? `ผังที่ใช้อยู่ เวอร์ชัน ${state.published.version} · แก้ได้เลย ระบบจะเก็บเป็นร่าง` : 'ยังไม่มีผัง');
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
    ...['structure', 'aisle'].flatMap((kind) => doc.areas.filter((a) => a.kind === kind)).map((a) => drawArea(a, cls(a), px)),
    ...doc.areas.filter((a) => a.kind === 'zone').map((a) => drawArea(a, cls(a), px)),
    ...doc.racks.map((r) => drawRack(r, cls(r), px)),
    ...antennaSpots(doc).map((spot) => drawAntennas(spot, cls, px)),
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
  const text = zone ? `${zone.code} · ${zone.name}` : a.name || KIND_TH[a.kind];
  // A zone is grabbed by its tape, so dragging inside it still moves racks or the view.
  return zone
    ? `<g class="${cls}" data-id="${a.id}">
        <rect class="zone-shape" ${rect} stroke-width="3" pointer-events="none"/>
        <rect ${rect} fill="none" stroke="transparent" stroke-width="14" pointer-events="stroke"/>
        <text class="zone-label" x="${b.x + 6 * px}" y="${sy(b.y + b.h) - 6 * px}" font-size="${12 * px}">${esc(text)}</text></g>`
    : `<g class="${cls}" data-id="${a.id}"><rect class="${a.kind}-shape" ${rect}/>${boxText(`${a.kind}-label`, text, b, 12 * px)}</g>`;
}

/** Antennas over the same point, one above the other on a shelf, are one mark on the plan. */
function antennaSpots(doc) {
  const spots = new Map();
  for (const a of doc.areas.filter((x) => x.kind === 'antenna')) {
    const key = `${a.posXMm + a.widthMm / 2},${a.posYMm + a.lengthMm / 2}`;
    spots.set(key, [...(spots.get(key) ?? []), a]);
  }
  return [...spots.values()].map((spot) => spot.sort((a, b) => a.heightMm - b.heightMm));
}
/** The one selected is on top, so it is the one that moves; clicking again goes to the next one up. */
function drawAntennas(spot, cls, px) {
  const top = spot.find((a) => a.id === state.selected) ?? spot[0];
  const next = spot[(spot.indexOf(top) + 1) % spot.length];
  const b = boxOf(top);
  const size = Math.max(b.w, 9 * px); // still visible when the whole warehouse is
  const x = b.x + b.w / 2, y = sy(b.y + b.h / 2);
  return `<g class="${cls(top)}" data-id="${top.id}" data-next="${next.id}">
    <title>${esc(spot.map((a) => `${nameOf(a)} สูง ${fmt(a.heightMm / 1000)} ม.`).join('\n'))}</title>
    <rect class="antenna-shape" x="${x - size / 2}" y="${y - size / 2}" width="${size}" height="${size}"/>
    ${spot.length > 1 ? `<text class="antenna-label" x="${x}" y="${y}" font-size="${size * 0.8}" text-anchor="middle" dominant-baseline="central">${spot.length}</text>` : ''}</g>`;
}

function drawRack(r, cls, px) {
  // seen from above, the levels of one bay are one box
  const tops = new Map();
  for (const c of gridOf(state.templates.get(r.templateId), r.cellFilter)) {
    const top = tops.get(`${c.row}.${c.bay}`) ?? { ...c, present: false, picked: false };
    top.present ||= c.present;
    top.picked ||= r.id === state.selected && state.picked.has(c.key);
    tops.set(`${c.row}.${c.bay}`, top);
  }
  const span = spanOf(r);
  const box = (c, cls) => `<rect class="${cls}" data-bay="${c.row}.${c.bay}" x="${c.x}" y="${-c.y - c.d}" width="${c.w}" height="${c.d}"/>`;
  const cells = [...tops.values()].map((c) => (c.present ? box(c, `rack-cell ${c.picked ? 'picked' : ''}`)
    : cls.includes('selected') && r.cellFilter?.mode === 'except' ? box(c, `rack-hole ${c.picked ? 'picked' : ''}`) : ''));
  const rows = [...new Set([...tops.values()].filter((c) => c.present).map((c) => c.row))];
  const strip = (row) => {
    const own = [...tops.values()].filter((c) => c.present && c.row === row);
    const x = Math.min(...own.map((c) => c.x));
    return { x, y: own[0].y, w: Math.max(...own.map((c) => c.x + c.w)) - x, d: own[0].d };
  };
  // Drawn unrotated at the rack's own corner, then turned: exactly how location-core places its cells.
  // The solid edge is where bay numbering starts.
  return `<g class="${cls}" data-id="${r.id}">
    <g transform="translate(${r.posXMm} ${sy(r.posYMm)}) rotate(${-r.rotationDeg})">
      <rect class="rack-grab" x="${span.x}" y="${-span.y - span.d}" width="${span.w}" height="${span.d}"/>
      ${cells.join('')}
      ${rows.map((row) => { const s = strip(row); return `<rect class="rack-first" x="${s.x}" y="${-s.y - s.d}" width="${Math.min(5 * px, s.w / 8)}" height="${s.d}"/>`; }).join('')}
      <rect class="rack-outline" x="${span.x}" y="${-span.y - span.d}" width="${span.w}" height="${span.d}" stroke-width="${cls.includes('selected') ? 3 : 1.5}"/>
    </g>${rows.map((row) => boxText('rack-label', rowName(r, row), onFloor(r, strip(row)), 13 * px)).join('')}</g>`;
}

function boxText(cls, text, b, size) {
  const x = b.x + b.w / 2, y = sy(b.y + b.h / 2);
  const fit = Math.min(size, Math.min(b.w, b.h) * 0.75);
  return `<text class="${cls}" x="${x}" y="${y}" font-size="${fit}" text-anchor="middle" dominant-baseline="central"
    ${b.h > b.w ? `transform="rotate(-90 ${x} ${y})"` : ''}>${esc(text)}</text>`;
}

function drawHandles(px) {
  const a = find(state.selected);
  if (!a || a.templateId || a.kind === 'antenna' || state.mode.kind !== 'select') return '';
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
  const bay = ev.target.dataset.bay;
  svg.setPointerCapture(ev.pointerId);
  if (ev.button === 1) state.drag = { ...start, kind: 'pan', view: state.view };
  else if (ev.button !== 0) return;
  else if (state.mode.kind === 'draw') state.drag = { ...start, kind: 'draw', id: crypto.randomUUID() };
  else if (handle) state.drag = { ...start, kind: 'resize', item: find(state.selected), handle };
  else if (id) {
    // the second click on a rack picks a cell in it; so does Ctrl + click
    const again = state.selected === id;
    select(id);
    const next = ev.target.closest('[data-next]')?.dataset.next;
    state.drag = { ...start, kind: 'move', item: find(id), next: again && next !== id ? next : undefined, bay: again || ev.ctrlKey || ev.metaKey ? bay : undefined, more: ev.ctrlKey || ev.metaKey || ev.shiftKey };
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
  if (d.kind === 'draw') d.preview = replaceItem(state.doc, state.mode.area === 'antenna' ? antennaAt(p, d.id) : areaBetween(d.from, p, d.id));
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
    select(rack.id);
    state.ghost = null;
    if (!ev.shiftKey) setMode({ kind: 'select' });
    return change(rack);
  }
  const d = state.drag;
  if (!d || d.pointerId !== ev.pointerId) return;
  state.drag = null;
  if (d.deselect && !d.moved) select(null);
  if (d.next && !d.moved) select(d.next);
  if (d.bay && !d.moved) pickBay(d.item, d.bay, d.more);
  if (d.kind === 'draw' && state.mode.area === 'antenna') {
    // a click is enough; Shift keeps the tool for the next one
    if (!d.moved) d.preview = replaceItem(state.doc, antennaAt(d.from, d.id));
    if (!ev.shiftKey) setMode({ kind: 'select' });
    const placed = find(d.id, d.preview);
    // every level here has one already: show it instead of hanging a second in the same place
    if (placed.heightMm === null) { d.preview = null; select(antennasAt(middle(placed)).at(-1).id); } else select(d.id);
  } else if (d.kind === 'draw') {
    setMode({ kind: 'select' });
    const area = d.preview && find(d.id, d.preview);
    if (!area || area.widthMm < MIN_AREA || area.lengthMm < MIN_AREA) return render();
    select(d.id);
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
  return { id, kind: state.mode.area, zoneId: zone ? $('#zone').value : null, name: '', heightMm: HEIGHT_MM[state.mode.area] ?? 0, ...cornerBox(on(a), on(b)) };
}
/** Centred on the grid point and inside the walls, at the height that suits what is below. */
function antennaAt(p, id) {
  const on = (v, max) => clamp(toGrid(v) - ANTENNA_MM / 2, 0, max - ANTENNA_MM);
  const antenna = {
    id, kind: 'antenna', zoneId: null, name: '', heightMm: HEIGHT_MM.antenna,
    posXMm: on(p.x, state.warehouse.width_mm), posYMm: on(p.y, state.warehouse.length_mm), widthMm: ANTENNA_MM, lengthMm: ANTENNA_MM,
  };
  return { ...antenna, heightMm: freeHeight(antenna) };
}

// ───────────────────────── antennas on the levels of a rack ─────────────────────────
const UNDER_BOARD_MM = 30; // an antenna for a level hangs this far below the level's top
const middle = (a) => ({ x: a.posXMm + a.widthMm / 2, y: a.posYMm + a.lengthMm / 2 });
const antennas = () => state.doc.areas.filter((a) => a.kind === 'antenna');
/** Where an antenna for each level hangs, bottom level first. */
const levelHeights = (rack) => {
  let top = rack.posZMm;
  return state.templates.get(rack.templateId).levelHeightsMm.map((h) => (top += h) - UNDER_BOARD_MM);
};
/** The bay below an antenna and the level it hangs over, or null. Above the rack counts as its top level. */
function slotUnder(rack, antenna) {
  const p = middle(antenna);
  const bay = cellsOf(rack).find((c) => {
    const b = onFloor(rack, c);
    return p.x >= b.x && p.x <= b.x + b.w && p.y >= b.y && p.y <= b.y + b.h;
  });
  if (!bay) return null;
  const level = levelHeights(rack).findIndex((h) => antenna.heightMm <= h + UNDER_BOARD_MM) + 1;
  return { bay: bay.bay, level: level || state.templates.get(rack.templateId).levels };
}
const hasLevels = (rack) => state.templates.get(rack.templateId).rackType !== 'floor_bulk';
const rackUnder = (antenna) => state.doc.racks.find((r) => hasLevels(r) && slotUnder(r, antenna));

const antennasAt = (p) => antennas().filter((a) => Math.hypot(middle(a).x - p.x, middle(a).y - p.y) < ANTENNA_MM / 2);
/** Over a rack: the level used last if it is free at this spot, else the lowest free one, null when every level has one.
 *  Elsewhere: as the last one there, above any other. */
function freeHeight(antenna) {
  const at = middle(antenna);
  const here = antennasAt(at);
  const last = antennas().at(-1);
  const rack = rackUnder(antenna);
  if (rack) {
    const taken = new Set(here.map((a) => slotUnder(rack, a)?.level));
    const free = levelHeights(rack).filter((_, i) => !taken.has(i + 1));
    return free.includes(last?.heightMm) ? last.heightMm : free[0] ?? null;
  }
  if (here.length > 0) return Math.max(...here.map((a) => a.heightMm)) + 500;
  return antennas().findLast((a) => !rackUnder(a))?.heightMm ?? HEIGHT_MM.antenna;
}

/** A new antenna in the middle of a bay, over one of its levels, named after the zone: S1-A9. */
function addAntenna(rack, bay, level) {
  const b = onFloor(rack, cellsOf(rack).find((c) => c.bay === bay && c.level === level));
  const prefix = `${zoneOf(rack.zoneId)?.code}-A`;
  const names = new Set(antennas().map((a) => a.name));
  let n = 1;
  while (names.has(prefix + n)) n++;
  const antenna = {
    id: crypto.randomUUID(), kind: 'antenna', zoneId: null, name: prefix + n, heightMm: levelHeights(rack)[level - 1],
    posXMm: Math.round(b.x + (b.w - ANTENNA_MM) / 2), posYMm: Math.round(b.y + (b.h - ANTENNA_MM) / 2), widthMm: ANTENNA_MM, lengthMm: ANTENNA_MM,
  };
  change(antenna);
}

/** The rack from the front: which bays have an antenna over which level. */
function antennaPicker(rack) {
  const cells = cellsOf(rack);
  const inSlot = new Map();
  for (const a of antennas()) {
    const slot = slotUnder(rack, a);
    if (slot) inSlot.set(`${slot.bay}.${slot.level}`, [...(inSlot.get(`${slot.bay}.${slot.level}`) ?? []), a]);
  }
  const button = (c) => {
    const own = inSlot.get(`${c.bay}.${c.level}`) ?? [];
    const where = `ช่อง ${two(rack.bayStart + c.bay - 1)} ชั้น ${two(c.level)}`;
    const hint = own.length ? `${where}: ${own.map((a) => `${a.name || 'เสาอากาศ'} สูง ${fmt(a.heightMm / 1000)} ม.`).join(', ')} คลิกเพื่อแก้` : `${where}: คลิกเพื่อติดเสาอากาศ`;
    // several in one slot: each click goes to the next
    const next = own[(own.findIndex((a) => a.id === state.selected) + 1) % own.length];
    return `<button type="button" class="cell slot ${own.length ? 'has' : ''}" ${next ? `data-antenna="${next.id}"` : `data-add-antenna="${c.bay}.${c.level}"`}
      aria-pressed="${own.some((a) => a.id === state.selected)}" aria-label="${esc(hint)}" title="${esc(hint)}">${own.length > 1 ? own.length : own.length ? '' : '+'}</button>`;
  };
  const levels = [...new Set(cells.map((c) => c.level))].sort((a, b) => b - a);
  return `<h4>เสาอากาศ RFID แต่ละชั้น · แถว ${esc(rackName(rack))}</h4>
    <div class="cells antennas">${levels.map((n) => `<div class="cell-line"><span>ชั้น ${two(n)}</span>${cells.filter((c) => c.level === n).map(button).join('')}</div>`).join('')}</div>
    <p class="muted small">มองจากด้านหน้า ชั้นบนอยู่บน กด + เพื่อติดเหนือสินค้าในชั้นนั้น กดจุดแดงเพื่อแก้หรือลบ</p>`;
}
/** Which level an antenna over a rack belongs to; its exact height stays open to typing. */
function levelSelect(rack, antenna) {
  const heights = levelHeights(rack);
  return `<label>ติดเหนือชั้น <select name="level">${heights.includes(antenna.heightMm) ? '' : '<option value="">กำหนดความสูงเอง</option>'}
    ${heights.map((h, i) => `<option value="${h}" ${h === antenna.heightMm ? 'selected' : ''}>ชั้น ${two(i + 1)} (สูง ${fmt(h / 1000)} ม.)</option>`).join('')}</select></label>`;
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
  if (ev.code === 'Escape') return run(() => { if (state.picked.size > 0) state.picked = new Set(); else select(null); setMode({ kind: 'select' }); render(); });
  if (!item) return;
  if (command && ev.code === 'KeyD') return run(() => duplicate(item));
  if (command) return;
  if (ev.code === 'Delete' || ev.code === 'Backspace') return run(() => (state.picked.size > 0 ? setCells(item, state.picked, false) : remove(item.id)));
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

/** A template seen from above, row 1 at the bottom as on the plan. */
const topView = (t) => gridOf({ ...t, levels: 1 }).map((c) =>
  `<rect class="rack-shape" x="${c.x}" y="${templateSize(t).d - c.y - c.d}" width="${c.w}" height="${c.d}" vector-effect="non-scaling-stroke"/>`).join('');

function renderPalette() {
  const zone = $('#zone').value;
  $('#zone').innerHTML = zoneOptions(zone);
  const noZone = state.zones.length === 0;
  $('#racks').innerHTML = [...state.templates.values()].map((t) => {
    const { w, d } = templateSize(t);
    const unused = t.deletable && !state.doc.racks.some((r) => r.templateId === t.id);
    return `<div class="card-slot"><button class="card-rack" data-template="${t.id}" ${noZone ? 'disabled' : ''}>
      <b>${esc(t.code)}</b><span class="muted small">${fmt(w / 1000)} × ${fmt(d / 1000)} ม. · ${t.rows > 1 ? `${t.rows} แถว` : `${t.levels} ชั้น`} · ${cellCount(t)} ช่อง</span>
      <svg viewBox="0 0 ${w} ${d}">${topView(t)}</svg></button>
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
  select(rack.id);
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
  delete templateForm.maxStackLayers.dataset.worked;
  drawGoods([]);
  api('/api/products').then((products) => drawGoods(products, { sku: templateForm.fitSku.value, on: templateForm.fitOn.value }), () => {}); // only for the suggestions: a typed SKU works without
  syncTemplateForm();
  $('#template-dialog').showModal();
  templateForm.code.focus();
});

// ── capacity from a product's size ──
let goods = [];
function drawGoods(products, { sku = '', on } = {}) {
  goods = products;
  $('#template-goods').innerHTML = `${goodsFields(products, { sku, on })}
    <div class="fit-line"><button type="button" class="ghost" id="fit-now">คำนวณความจุ</button><p class="small muted" id="fit-text" role="status"></p></div>`;
}
/** Fills in capacity, unit and layers for the smallest cell of the template: every cell must hold what it says. */
async function fillCapacity() {
  const f = templateForm;
  const t = readTemplate();
  const say = (text) => { $('#fit-text').textContent = text; };
  const product = goods.find((p) => p.sku === f.fitSku.value.trim().toUpperCase());
  const typed = t.capacityUom.trim().toUpperCase();
  const uom = product && !factorOf(product, typed) ? product.base_uom : typed;
  try {
    const answer = await calculate({
      sku: f.fitSku.value, on: f.fitOn.value, uom, maxStackLayers: f.maxStackLayers.dataset.worked ? null : t.maxStackLayers,
      cells: [{ widthMm: Math.min(...t.bayWidthsMm), depthMm: t.depthMm, heightMm: Math.min(...t.levelHeightsMm), maxWeightKg: t.maxWeightKg }],
    });
    const [fit] = answer.cells;
    say(fit.text);
    if (fit.qty === 0) return;
    f.capacityQty.value = fit.qty;
    f.capacityUom.value = answer.uom;
    if (t.rackType === 'floor_bulk' && !f.maxStackLayers.value) f.maxStackLayers.dataset.worked = 'yes'; // ours, so the next sum may change it
    if (f.maxStackLayers.dataset.worked) f.maxStackLayers.value = fit.layers;
    previewTemplate();
  } catch (e) { say(e.message); }
}
$('#template-goods').addEventListener('click', (ev) => { if (ev.target.id === 'fit-now') fillCapacity(); });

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
    depthMm: Number(f.depth.value), rows: floor ? Number(f.rows.value) : 1, rowGapMm: floor && Number(f.rows.value) > 1 ? Number(f.rowGap.value) : 0,
    capacityQty: Number(f.capacityQty.value), capacityUom: f.capacityUom.value,
    maxStackLayers: floor ? optional(f.maxStackLayers) : null, maxWeightKg: floor ? null : optional(f.maxWeightKg),
  };
}

function syncTemplateForm(ev) {
  const f = templateForm;
  const floor = f.rackType.value === 'floor_bulk';
  if (ev?.target === f.maxStackLayers) delete f.maxStackLayers.dataset.worked;
  const sizes = [...f.rackType, f.bayWidth, f.depth, f.levelHeight, f.uneven, f.bayWidths, f.levelHeights, f.maxWeightKg, f.maxStackLayers, f.fitSku, f.fitOn];
  if (ev && $('#fit-text').textContent && sizes.some((i) => i === ev.target)) $('#fit-text').textContent = 'ขนาดเปลี่ยนแล้ว กดคำนวณใหม่';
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
  show(f.rows, floor);
  show(f.rowGap, floor && Number(f.rows.value) > 1);
  $('#depth-label').textContent = floor ? 'ลึกต่อแถว (มม.)' : 'ลึก (มม.)';
  show(f.maxStackLayers, floor);
  show(f.maxWeightKg, !floor);
  $('#height-label').textContent = floor ? 'กองสูงสุด (มม.)' : 'สูงต่อชั้น (มม.)';
  previewTemplate();
}

function previewTemplate() {
  const t = readTemplate();
  const valid = [...t.bayWidthsMm, ...t.levelHeightsMm, t.depthMm, t.rows].every((n) => Number.isInteger(n) && n > 0) && t.rows <= 50 && Number.isInteger(t.rowGapMm) && t.rowGapMm >= 0;
  if (!valid || !t.bayWidthsMm.length || !t.levelHeightsMm.length) { $('#template-preview').innerHTML = '<p class="muted small">ใส่ขนาดให้ครบเพื่อดูตัวอย่าง</p>'; return; }
  t.bays = t.bayWidthsMm.length;
  const { w, d } = templateSize(t);
  const h = sum(t.levelHeightsMm);
  const cells = t.rows * t.bays * t.levelHeightsMm.length;
  // one drawing per side, each filling its own frame
  const figure = (title, height, shapes) => `<figure><svg viewBox="0 0 ${w} ${height}" preserveAspectRatio="xMidYMax meet">${shapes}</svg><figcaption>${title}</figcaption></figure>`;
  const front = (rows, height) => {
    let y = height;
    const boxes = rows.map((rh) => {
      y -= rh;
      let x = 0;
      return t.bayWidthsMm.map((bw) => { x += bw; return `<rect class="rack-shape" x="${x - bw}" y="${y}" width="${bw}" height="${rh}" vector-effect="non-scaling-stroke"/>`; }).join('');
    });
    return boxes.join('');
  };
  $('#template-preview').innerHTML = `${figure(t.rows > 1 ? 'มุมบน (แถวแรกอยู่ล่าง)' : 'มุมบน', d, topView(t))}${figure('ด้านหน้า', h, front(t.levelHeightsMm, h))}
    <p class="small">รวม ${fmt(w / 1000)} × ${fmt(d / 1000)} ม. สูง ${fmt(h / 1000)} ม. · ${t.rows > 1 ? `${t.rows} แถว × ${t.bays} ช่อง = ` : ''}${fmt(cells)} ช่อง${t.capacityQty > 0 && t.capacityUom ? ` · เก็บได้ ${fmt(cells * t.capacityQty)} ${esc(t.capacityUom.toUpperCase())}` : ''}</p>`;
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
  // drawn afresh on every click: a long row keeps its scroll, and the keyboard its place
  const { scrollLeft = 0, scrollTop = 0 } = $('.cells') ?? {};
  const focused = document.activeElement?.dataset?.cell;
  $('#inspector').innerHTML = !item ? HELP : item.templateId ? rackForm(item) : areaForm(item);
  $('.cells')?.scrollTo(scrollLeft, scrollTop);
  if (focused) $(`[data-cell="${focused}"]`)?.focus({ preventScroll: true });
  $('#check').innerHTML = checkList();
}

const HELP = `<h3>วิธีใช้</h3><dl class="keys">
  <dt>ลากพื้นว่าง</dt><dd>เลื่อนผัง</dd><dt>ล้อเมาส์</dt><dd>ย่อ / ขยาย</dd>
  <dt>คลิกโครงซ้ำ</dt><dd>เลือกช่องในโครง (<kbd>Ctrl</kbd> เลือกหลายช่อง)</dd>
  <dt><kbd>R</kbd></dt><dd>หมุนโครงที่เลือก 90°</dd><dt><kbd>Ctrl</kbd> <kbd>D</kbd></dt><dd>ทำสำเนาเป็นแถวถัดไป</dd>
  <dt><kbd>←</kbd> <kbd>→</kbd> <kbd>↑</kbd> <kbd>↓</kbd></dt><dd>ขยับทีละกริด</dd><dt><kbd>Delete</kbd></dt><dd>ลบโครง หรือเฉพาะช่องที่เลือก</dd>
  <dt><kbd>Alt</kbd> + ลาก</dt><dd>วางอิสระ ไม่เกาะกริด</dd></dl>`;

const number = (name, label, value, min) => `<label>${label} <input name="${name}" type="number" step="1" ${min === undefined ? '' : `min="${min}"`} value="${value}" required></label>`;

function rackForm(r) {
  const t = state.templates.get(r.templateId);
  const b = boxOf(r);
  const cells = cellsOf(r);
  return `<h3>แถว ${esc(rackName(r))}</h3><form class="form" data-item="${r.id}">
    <label>Template <select name="templateId">${[...state.templates.values()].map((x) => `<option value="${x.id}" ${x.id === t.id ? 'selected' : ''}>${esc(x.code)}</option>`).join('')}</select></label>
    <label>โซน <select name="zoneId">${zoneOptions(r.zoneId)}</select></label>
    <div class="row">${number('rowNo', 'เลขแถว', r.rowNo, 1)}${number('bayStart', 'เลขช่องเริ่มต้น', r.bayStart, 1)}</div>
    <div class="rotate" role="group" aria-label="หมุน">${[0, 90, 180, 270].map((deg) =>
      `<button type="button" data-rotate="${deg}" aria-pressed="${r.rotationDeg === deg}">${deg}°</button>`).join('')}</div>
    <div class="row">${number('boxX', 'ระยะจากซ้าย (มม.)', b.x)}${number('boxY', 'ระยะจากล่าง (มม.)', b.y)}</div>
    <p class="muted small">กินพื้นที่ ${fmt(b.w)} × ${fmt(b.h)} มม. · ${cells.length ? `รหัส ${esc(cellCode(r, cells[0]))} ถึง ${esc(cellCode(r, cells.at(-1)))} · ` : ''}${cellCount(t, r.cellFilter)} ช่อง<br>แถบสีเข้มที่ปลายโครงคือฝั่งช่องแรก</p>
    ${cellPicker(r, t)}
    ${hasLevels(r) ? antennaPicker(r) : ''}
    <div class="actions"><button type="button" data-do="duplicate">ทำสำเนา</button><button type="button" data-do="remove">ลบทั้งโครง</button></div></form>`;
}

/** The rack's cells as buttons: a floor block from above, a rack from the front. */
function cellPicker(r, t) {
  const floor = t.rackType === 'floor_bulk';
  const line = floor ? 'row' : 'level';
  // a piece taken out of a rack shows only its own cells; the rest belong to the rack it came from
  const cells = gridOf(t, r.cellFilter).filter((c) => c.present || r.cellFilter?.mode === 'except');
  const lines = [...new Set(cells.map((c) => c[line]))].reverse(); // first one at the bottom, as on the plan
  const button = (c) => {
    const qty = c.present ? stockIn(r, c) : 0;
    const code = cellCode(r, c);
    const hint = !c.present ? `${code} ไม่อยู่ในโครงนี้` : qty ? `${code} มีสินค้า ${fmt(qty)}` : code;
    return `<button type="button" data-cell="${c.key}" class="cell ${c.present ? '' : 'gone'} ${qty ? 'stocked' : ''}" aria-pressed="${state.picked.has(c.key)}" aria-label="${esc(hint)}" title="${esc(hint)}">${two(r.bayStart + c.bay - 1)}</button>`;
  };
  const picked = cells.filter((c) => state.picked.has(c.key));
  const here = picked.filter((c) => c.present), gone = picked.filter((c) => !c.present);
  const qty = sum(here.map((c) => stockIn(r, c)));
  const moving = detachable(r).length;
  const total = cells.filter((c) => c.present).length;
  return `<h4>ช่องในโครงนี้</h4>
    <div class="cells">${lines.map((n) => `<div class="cell-line"><span>${floor ? `แถว ${two(r.rowNo + n - 1)}` : `ชั้น ${two(n)}`}</span>${cells.filter((c) => c[line] === n).map(button).join('')}</div>`).join('')}</div>
    ${picked.length === 0 ? '<p class="muted small">คลิกช่องที่ต้องการลบ หรือย้ายไปวางที่อื่น <span class="dot"></span> = มีสินค้า</p>'
      : `<p class="small">เลือก ${picked.length} ช่อง${qty ? ` · <b>มีสินค้า ${fmt(qty)}</b> ต้องย้ายสินค้าออกก่อนจึงเผยแพร่การลบได้` : ''}</p>
    <div class="actions">
      ${here.length ? `<button type="button" data-do="remove-cells">ลบ ${here.length} ช่อง</button>` : ''}
      ${moving > 0 && moving < total ? `<button type="button" data-do="detach" title="รหัสช่องและสินค้าในระบบคงเดิม">แยก ${moving} ช่องไปวางที่อื่น</button>` : ''}
      ${gone.length ? `<button type="button" data-do="restore-cells">คืน ${gone.length} ช่อง</button>` : ''}
    </div>${moving > here.length && moving < total ? '<p class="muted small">ชั้นวางต้องย้ายทั้งช่องตั้งแต่พื้นถึงชั้นบน จึงรวมทุกชั้นของช่องนั้น</p>' : ''}`}`;
}
/** A click on the plan sees a bay from above, so it picks all its levels. */
function pickBay(rack, bay, more) {
  const keys = gridOf(state.templates.get(rack.templateId), rack.cellFilter).filter((c) => `${c.row}.${c.bay}` === bay).map((c) => c.key);
  const was = keys.every((k) => state.picked.has(k));
  const next = new Set(more ? state.picked : []);
  for (const k of keys) if (was) next.delete(k); else next.add(k);
  state.picked = next;
}

const NAME_HINT = { aisle: 'ทางเดินหลัก', structure: 'เครื่องจักร 1', antenna: 'F1-A1' };
const AREA_HINT = {
  aisle: 'ทางเดินที่ชิดกองพื้น (ห่างไม่เกิน 60 ซม.) คือด้านที่เข้าหยิบ ระบบใช้บอกว่าต้องย้ายกองไหนก่อน',
  structure: 'เครื่องจักร ห้อง หรือผนัง ระบบจะเตือนถ้าวางโครงทับ',
  antenna: 'แสดงตำแหน่งติดตั้งเท่านั้น ยังไม่ได้รับข้อมูลจากเครื่องอ่าน RFID ติดซ้อนกันคนละความสูงที่จุดเดียวกันได้ บนผังเห็นเป็นจุดเดียวพร้อมจำนวน คลิกซ้ำเพื่อเลือกตัวถัดไป',
};
function areaForm(a) {
  const solid = a.kind === 'structure' || a.kind === 'antenna';
  const rack = a.kind === 'antenna' ? rackUnder(a) : null;
  return `<h3>${KIND_TH[a.kind]}</h3><form class="form" data-item="${a.id}">
    ${a.kind === 'zone' ? `<label>โซน <select name="zoneId">${zoneOptions(a.zoneId)}</select></label>`
      : `<label>ชื่อ <input name="name" maxlength="80" value="${esc(a.name)}" placeholder="${NAME_HINT[a.kind]}"></label>
        <p class="muted small">${AREA_HINT[a.kind]}</p>`}
    <div class="row">${number('boxX', 'ระยะจากซ้าย (มม.)', a.posXMm)}${number('boxY', 'ระยะจากล่าง (มม.)', a.posYMm)}</div>
    <div class="row">${number('widthMm', 'กว้าง (มม.)', a.widthMm, 1)}${number('lengthMm', 'ยาว (มม.)', a.lengthMm, 1)}</div>
    ${rack ? levelSelect(rack, a) : ''}
    ${solid ? number('heightMm', a.kind === 'antenna' ? 'ติดสูงจากพื้น (มม.)' : 'สูง (มม.)', a.heightMm, 0) : ''}
    <div class="actions"><button type="button" data-do="duplicate">ทำสำเนา</button><button type="button" data-do="remove">ลบ</button></div>
    ${rack ? antennaPicker(rack) : ''}</form>`;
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
  if (name === 'level') return change({ ...item, heightMm: Number(value) });
  if (name === 'templateId') {
    // keep the covered corner where it is, whatever the new size
    const b = boxOf(item);
    // cells taken out of the old template mean nothing in the new one
    state.picked = new Set();
    return change(moveTo({ ...item, templateId: value, cellFilter: null }, b.x, b.y));
  }
  change({ ...item, [name]: ev.target.type === 'number' ? Number(value) : value });
});
$('#inspector').addEventListener('click', (ev) => {
  const item = find(ev.target.closest('form')?.dataset.item, state.doc);
  if (!item) return;
  const { rotate, do: action, cell, antenna, addAntenna: slot } = ev.target.dataset;
  if (antenna) { select(antenna); return render(); }
  if (slot) return addAntenna(item.templateId ? item : rackUnder(item), ...slot.split('.').map(Number));
  if (cell) {
    if (!state.picked.delete(cell)) state.picked.add(cell);
    return render();
  }
  if (action === 'remove-cells') setCells(item, state.picked, false);
  if (action === 'restore-cells') setCells(item, state.picked, true);
  if (action === 'detach') detach(item);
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
    ? `<p class="msg err">มีสินค้าอยู่ใน ${c.changes.conflictCount} ช่องที่จะหายไป ย้ายสินค้าออกก่อน: ${codes(c.changes.conflicts.map((x) => `${x.code} (${fmt(x.stockQty)})`), c.changes.conflictCount)}</p>
      <button type="button" data-empty>ย้ายสินค้าออกจากช่องเหล่านี้…</button>` : '';
  return `<h3>ตรวจผัง</h3>${list.length ? `<ul class="issues">${list.join('')}</ul>` : ''}${conflicts}
    ${!list.length && !conflicts ? '<p class="msg ok">ไม่พบปัญหา เผยแพร่ได้</p>' : ''}
    ${c.changes ? `<p class="muted small">ผังนี้มี ${fmt(c.changes.cells)} ช่อง</p>` : ''}`;
}
const codes = (list, count) => esc(list.slice(0, 8).join(', ')) + (count > 8 ? ` และอีก ${count - 8} ช่อง` : '');

$('#check').addEventListener('click', (ev) => {
  if (ev.target.closest('[data-empty]')) return emptyCells().catch((e) => showStatus(e.message, 'blocked'));
  const id = ev.target.closest('[data-focus]')?.dataset.focus;
  if (!id || !find(id)) return;
  focusOn(id);
});
function focusOn(id) {
  select(id);
  const b = boxOf(find(id));
  setView(b.x + b.w / 2 - state.view.w / 2, sy(b.y + b.h / 2) - state.view.h / 2, state.view.w);
  render();
}

/**
 * Deleting a cell that holds goods starts with the goods: pick where each cell's go, and they are transferred now.
 * Offers live cells that stay in this plan, empty ones first, each big enough and used once.
 */
async function emptyCells() {
  await saver.flush();
  const { conflicts } = state.check.changes;
  const live = await api(`/api/warehouses/${state.warehouse.id}/scene`);
  const kept = new Set(state.doc.racks.flatMap((r) => cellsOf(r).map((c) => slotKey(r, c))));
  const leaving = new Set(conflicts.map((c) => c.code));
  const targets = live.locations
    .filter((l) => l.status === 'active' && !leaving.has(l.code) && kept.has(`${l.zone_code}.${l.row_no}.${l.bay_no}.${l.level_no}`))
    .map((l) => ({ ...l, free: (l.capacity_qty ?? 0) - (l.qty_in_capacity_uom ?? 0) }));
  const from = new Map(live.locations.map((l) => [l.code, l]));
  const used = new Set();
  const suggest = (code) => {
    const source = from.get(code);
    const fit = source && targets.find((l) => l.occupancy === 'empty' && !used.has(l.code) && l.capacity_uom === source.capacity_uom && l.free >= source.qty_in_capacity_uom);
    if (fit) used.add(fit.code);
    return fit?.code ?? '';
  };
  const amount = (l) => (l?.qty_in_capacity_uom != null ? `${fmt(l.qty_in_capacity_uom)} ${l.capacity_uom ?? ''}` : '');
  ask({
    title: 'ย้ายสินค้าออกก่อนลบช่อง',
    body: `<p>ระบบจะบันทึกการโอนสินค้า<b>ทันที</b> แยกจากร่างผัง และต้องย้ายของจริงตามนี้</p>
      <div class="empty-cells">${conflicts.map((c) => `<label><span><b>${esc(c.code)}</b> <span class="muted">${esc(amount(from.get(c.code)))}</span></span>
        <input data-from="${esc(c.code)}" list="targets" value="${esc(suggest(c.code))}" placeholder="ช่องปลายทาง" autocomplete="off"></label>`).join('')}</div>
      <datalist id="targets">${targets.filter((l) => l.free > 0).map((l) => `<option value="${esc(l.code)}">ว่าง ${fmt(l.free)} ${esc(l.capacity_uom ?? '')}</option>`).join('')}</datalist>
      <p class="muted small">เว้นว่างไว้ได้ถ้ายังไม่ย้ายช่องนั้น</p>`,
    ok: 'โอนสินค้า',
    action: async () => {
      const moves = [...document.querySelectorAll('#confirm [data-from]')].filter((i) => i.value.trim()).map((i) => ({ fromCode: i.dataset.from, toCode: i.value.trim().toUpperCase() }));
      if (moves.length === 0) throw new Error('เลือกช่องปลายทางอย่างน้อย 1 ช่อง');
      const known = new Set(targets.map((l) => l.code));
      const bad = moves.find((m) => !known.has(m.toCode));
      if (bad) throw new Error(`${bad.toCode} รับสินค้าไม่ได้ เลือกช่องที่ใช้งานอยู่และยังอยู่ในผังนี้`);
      // several cells may go into one, but not more than fits
      for (const code of new Set(moves.map((m) => m.toCode))) {
        const target = targets.find((l) => l.code === code);
        const sources = moves.filter((m) => m.toCode === code).map((m) => from.get(m.fromCode));
        if (target.capacity_qty && sources.every((s) => s?.capacity_uom === target.capacity_uom && s.qty_in_capacity_uom != null)
          && sum(sources.map((s) => s.qty_in_capacity_uom)) > target.free) throw new Error(`${code} ว่างแค่ ${fmt(target.free)} ${target.capacity_uom} ไม่พอ`);
      }
      await api(`/api/warehouses/${state.warehouse.id}/empty-cells`, { method: 'POST', body: JSON.stringify({ moves }) });
      state.stock = stockMap((await api(base())).stock);
      $('#confirm').close();
      saver.dirty = true; // same plan, checked again against the new stock
      await saver.flush();
      render();
    },
  });
}
const stockMap = (rows) => new Map(rows.map((s) => [`${s.zone}.${s.row}.${s.bay}.${s.level}`, s.qty]));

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
    `สร้างช่องใหม่ ${fmt(c.create)} ช่อง`, `ปลดช่องที่ไม่มีในผัง ${fmt(c.retire)} ช่อง (ไม่มีสินค้า)${c.retire ? `: ${codes(c.retired, c.retire)}` : ''}`, `ย้ายตำแหน่ง ${fmt(c.moved)} ช่อง`,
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
    stock: stockMap(data.stock), picked: new Set(),
    draft: data.draft, published: data.published, revision: data.draft?.revision ?? null, check: data.check,
    doc: { racks: data.racks.map(fresh), areas: data.areas.map(fresh) }, past: [], future: [], selected: null, drag: null,
  });
  setMode({ kind: 'select' });
  renderPalette();
  render();
}

/** ?cell=F1.2.3.1 (zone.row.bay.level), the link from the 3D page: that cell, picked. */
function openCell(slot) {
  if (!slot) return;
  for (const rack of state.doc.racks) {
    const cell = cellsOf(rack).find((c) => slotKey(rack, c) === slot);
    if (!cell) continue;
    focusOn(rack.id);
    state.picked = new Set([cell.key]);
    return render();
  }
}

async function boot() {
  // Leaving saves first. A stale draft cannot be saved any more: beforeunload asks instead.
  const page = await openPage('layout', { beforeLeave: async () => { if (!saver.stale) await saver.flush(); } });
  if (!page) return;
  if (!page.warehouse) return openForm();
  state.warehouse = page.warehouse;
  await load();
  fit();
  openCell(new URLSearchParams(location.search).get('cell'));
  new ResizeObserver(() => setView(state.view.x, state.view.y, state.view.w)).observe(svg);
}
boot().catch((e) => gate('โหลดผังไม่สำเร็จ', e.message));
