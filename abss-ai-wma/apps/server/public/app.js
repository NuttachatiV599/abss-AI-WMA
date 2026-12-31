// AWM 3D twin. Draws what /api/warehouses/:id/scene says, nothing more:
// every cell is a wire frame (the virtual grid) with a solid fill whose height is how full the cell is.
// X-Ray search fades every cell that does not match and lights the matches green.

import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { $, HELD_TH, conditionChip, fmt, esc, api, factorOf, findProduct, fullBySize } from './common.js';
import { REASON_TH, openAdjust } from './adjust-dialog.js';
import { openDecision } from './quality-dialog.js';
import { editsHtml, openCellEditor } from './cell-editor.js';
import { heatmap } from './heat.js';
import { inFrontNote, inFrontTotal, movedEarlier } from './in-front.js';
import { orderPanel } from './order-panel.js';
import { can, gate, markCurrent, openPage } from './shell.js';
import { openForm, pageUrl, sameSite } from './warehouses.js';

const COLORS = { empty: 0xcfd5df, partial: 0xf0b44c, full: 0x2b59c3, over: 0xc2372f, unknown: 0x9aa3b5, found: 0x16a34a, frame: 0x8a93a6, blocked: 0xc2372f, moveFirst: 0x8b3fd9 };
// moveFirst: the cells standing in front of what is wanted
const state = { warehouse: null, neighbours: [], scene: null, cells: new Map(), matches: null, moveFirst: new Set(), selected: null, products: [] };

// ───────────────────────── three.js stage ─────────────────────────
const stage = $('#stage');
const renderer = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true });
renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
stage.appendChild(renderer.domElement);

const scene = new THREE.Scene();
scene.background = new THREE.Color(0xf6f7f9);
const camera = new THREE.PerspectiveCamera(45, 1, 0.1, 500);
const controls = new OrbitControls(camera, renderer.domElement);
controls.enableDamping = true;
scene.add(new THREE.HemisphereLight(0xffffff, 0xb8c0cc, 1.6));
const sun = new THREE.DirectionalLight(0xffffff, 1.4);
sun.position.set(20, 40, 25);
scene.add(sun);

const world = new THREE.Group();
scene.add(world);

function resize() {
  const { clientWidth: w, clientHeight: h } = stage;
  renderer.setSize(w, h);
  camera.aspect = w / h;
  camera.updateProjectionMatrix();
}
new ResizeObserver(resize).observe(stage);

renderer.setAnimationLoop(() => { controls.update(); renderer.render(scene, camera); });

function clearWorld() {
  world.traverse((o) => { o.geometry?.dispose(); o.material?.dispose?.(); o.material?.map?.dispose(); });
  world.clear();
  state.cells.clear();
}

function label(text, size = 1.2, badge = null) {
  const canvas = document.createElement('canvas');
  canvas.width = 256; canvas.height = 128;
  const g = canvas.getContext('2d');
  g.font = '600 72px "IBM Plex Sans Thai", sans-serif';
  g.textAlign = 'center'; g.textBaseline = 'middle';
  if (badge) {
    const w = Math.min(256, Math.max(120, g.measureText(text).width + 56));
    g.fillStyle = badge;
    g.beginPath(); g.roundRect(128 - w / 2, 4, w, 120, 60); g.fill();
  }
  g.fillStyle = badge ? '#fff' : '#2b59c3';
  g.fillText(text, 128, 64);
  const sprite = new THREE.Sprite(new THREE.SpriteMaterial({ map: new THREE.CanvasTexture(canvas), depthWrite: false }));
  sprite.scale.set(size * 2, size, 1);
  return sprite;
}

function buildScene(data) {
  clearWorld();
  const wh = data.warehouse;
  const W = wh.width_mm / 1000, L = wh.length_mm / 1000;

  // the warehouse floor with a 1 m grid, exactly its own size
  const floor = new THREE.Mesh(new THREE.PlaneGeometry(W, L), new THREE.MeshStandardMaterial({ color: 0xe9ecf1 }));
  floor.rotation.x = -Math.PI / 2;
  floor.position.set(W / 2, 0, -L / 2);
  world.add(floor);
  const lines = [];
  for (let x = 0; x <= W + 1e-6; x += 1) lines.push(x, 0.002, 0, x, 0.002, -L);
  for (let z = 0; z <= L + 1e-6; z += 1) lines.push(0, 0.002, -z, W, 0.002, -z);
  const gridGeo = new THREE.BufferGeometry();
  gridGeo.setAttribute('position', new THREE.Float32BufferAttribute(lines, 3));
  world.add(new THREE.LineSegments(gridGeo, new THREE.LineBasicMaterial({ color: 0xd6dbe3 })));

  for (const area of data.areas) drawArea(area);
  $('#legend-antenna').hidden = !data.areas.some((a) => a.kind === 'antenna');

  for (const loc of data.locations) {
    const w = loc.width_mm / 1000, d = loc.depth_mm / 1000, h = loc.height_mm / 1000;
    const cell = new THREE.Group();
    cell.position.set(loc.center.x, loc.center.y, loc.center.z);
    cell.rotation.y = (loc.rotation_deg * Math.PI) / 180;

    const frame = new THREE.LineSegments(
      new THREE.EdgesGeometry(new THREE.BoxGeometry(w * 0.96, h * 0.96, d * 0.96)),
      new THREE.LineBasicMaterial({ color: loc.status === 'blocked' ? COLORS.blocked : COLORS.frame, transparent: true }));
    cell.add(frame);

    // fill: height = share of capacity used, sitting on the cell floor
    const ratio = loc.fill_share !== undefined ? Math.min(loc.fill_share, 1) : loc.capacity_qty ? Math.min(loc.qty_in_capacity_uom / loc.capacity_qty, 1) : (loc.occupancy === 'empty' ? 0 : 1);
    const fill = new THREE.Mesh(
      new THREE.BoxGeometry(w * 0.88, 1, d * 0.88),
      new THREE.MeshStandardMaterial({ color: COLORS[loc.occupancy] ?? COLORS.unknown, transparent: true, opacity: loc.occupancy === 'empty' ? 0.35 : 0.92 }));
    setFill(fill, h, ratio);
    fill.userData.locationId = loc.id;
    cell.add(fill);

    // an invisible hit box the size of the whole cell, so empty cells are easy to click
    const hit = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), new THREE.MeshBasicMaterial({ visible: false }));
    hit.userData.locationId = loc.id;
    cell.add(hit);

    world.add(cell);
    state.cells.set(loc.id, { loc, frame, fill, hit, ratio });
  }

  // one label per rack row: zone + row, above its first cell
  const firstOfRow = new Map();
  for (const loc of data.locations) {
    const key = `${loc.rack_id} ${loc.row_no}`;
    if (!(firstOfRow.get(key)?.local_x_mm <= loc.local_x_mm)) firstOfRow.set(key, loc);
  }
  for (const loc of firstOfRow.values()) {
    const s = label(`${loc.zone_code}-${String(loc.row_no).padStart(2, '0')}`, 1.4);
    // before the first bay, along the rack's own direction
    const a = (loc.rotation_deg * Math.PI) / 180, off = loc.width_mm / 2000 + 1.4;
    s.position.set(loc.center.x - Math.cos(a) * off, 0.7, loc.center.z + Math.sin(a) * off);
    world.add(s);
  }
  camera.far = Math.max(500, 4 * Math.max(W, L));
  camera.updateProjectionMatrix();
  applyHighlight();
}

/** How high the fill of a cell stands: as full as it is, or all of it when its colour tells something else. */
const restingRatio = ({ ratio }) => (heat.tall ? 1 : ratio);
function setFill(fill, cellHeight, ratio) {
  fill.scale.y = Math.max(Math.min(ratio, 1), 0.04) * cellHeight * 0.9;
  fill.position.y = -cellHeight * 0.48 + fill.scale.y / 2;
}

// From the published layout: zone tape as a red outline, aisles as a pale strip, structures as pale blocks to look
// through, and RFID antennas as red plates at the height they hang.
const TAPE_M = 0.08;
function drawArea(area) {
  const w = area.width_mm / 1000, l = area.length_mm / 1000;
  const cx = area.pos_x_mm / 1000 + w / 2, cz = -(area.pos_y_mm / 1000 + l / 2);
  const strip = (sw, sl, x, z, color, y) => {
    const m = new THREE.Mesh(new THREE.PlaneGeometry(sw, sl), new THREE.MeshBasicMaterial({ color }));
    m.rotation.x = -Math.PI / 2;
    m.position.set(x, y, z);
    world.add(m);
  };
  const block = (h, y, material) => {
    const m = new THREE.Mesh(new THREE.BoxGeometry(w, h, l), material);
    m.position.set(cx, y, cz);
    world.add(m);
  };
  const height = area.height_mm / 1000;
  if (area.kind === 'structure') return block(Math.max(height, 0.02), Math.max(height, 0.02) / 2, new THREE.MeshStandardMaterial({ color: 0x9aa3b5, transparent: true, opacity: 0.3, depthWrite: false }));
  if (area.kind === 'antenna') return block(0.04, height, new THREE.MeshBasicMaterial({ color: 0xe11d1d }));
  if (area.kind === 'aisle') return strip(w, l, cx, cz, 0xf7e7b4, 0.004);
  for (const side of [-1, 1]) {
    strip(w, TAPE_M, cx, cz + side * (l - TAPE_M) / 2, 0xd0342c, 0.008);
    strip(TAPE_M, l, cx + side * (w - TAPE_M) / 2, cz, 0xd0342c, 0.008);
  }
}

// Frame the racks, not the empty floor around them.
function setView(kind) {
  world.updateMatrixWorld(true);
  const box = new THREE.Box3();
  for (const { hit } of state.cells.values()) box.expandByObject(hit);
  if (box.isEmpty()) box.setFromObject(world); // nothing placed yet: the whole floor
  const c = box.getCenter(new THREE.Vector3());
  const size = box.getSize(new THREE.Vector3());
  const r = Math.max(size.x, size.z, 6);
  const dist = r / (2 * Math.tan((camera.fov * Math.PI) / 360)) * 1.15 / Math.min(1, camera.aspect / 1.3); // a narrow screen steps back
  const dir = { iso: [0.55, 0.62, 0.56], top: [0, 1, 0.001], front: [0, 0.28, 1] }[kind];
  const v = new THREE.Vector3(...dir).normalize().multiplyScalar(dist);
  camera.position.copy(c).add(v);
  controls.target.copy(c);
}

// ───────────────────────── X-Ray ─────────────────────────
function applyHighlight() {
  const matches = state.matches;
  for (const [id, { loc, frame, fill }] of state.cells) {
    const found = matches?.has(id);
    const selected = state.selected === id;
    const tint = found ? null : heat.bandOf(id);
    // on a heatmap a colour means one thing, unless a search or a plan is being shown
    const first = !found && state.moveFirst.has(id) && (matches || !tint);
    const dim = matches ? !found && !first : tint?.faded;
    if (tint && !first) {
      fill.material.color.setHex(0x000000); // the light may not change the shade: it has to match the legend
      fill.material.emissive.set(tint.band.color);
    } else {
      fill.material.color.setHex(found ? COLORS.found : first ? COLORS.moveFirst : (COLORS[loc.occupancy] ?? COLORS.unknown));
      fill.material.emissive.setHex(found ? 0x0c6b2c : 0x000000);
    }
    const nothing = tint ? !tint.value : loc.occupancy === 'empty';
    fill.material.opacity = dim ? 0.06 : (nothing && !found ? 0.35 : 0.92);
    fill.material.depthWrite = !dim;
    frame.material.color.setHex(selected ? 0x1d2433 : found ? COLORS.found : first ? COLORS.moveFirst : loc.status === 'blocked' ? COLORS.blocked : COLORS.frame);
    frame.material.opacity = dim ? 0.12 : 1;
  }
}

$('#search').addEventListener('submit', async (e) => {
  e.preventDefault();
  const q = $('#q').value.trim();
  if (!q) return clearSearch();
  if (!plan) unmark(); // a pick order's cells make way for what is searched
  const ask = (what) => api(`/api/warehouses/${state.warehouse.id}/${what}?q=${encodeURIComponent(q)}`);
  const [rows, elsewhere] = await Promise.all([ask('search'), state.neighbours.length ? ask('elsewhere') : []]);
  state.matches = new Set(rows.map((r) => r.location_id));
  state.moveFirst = new Set();
  const qty = rows.reduce((s, r) => s + (r.qty ?? 0), 0);
  const here = rows.length ? `พบ ${state.matches.size} ช่อง${qty ? ` · รวม ${fmt(qty)} หน่วย` : ''}` : elsewhere.length ? 'ไม่พบในคลังนี้' : 'ไม่พบ';
  $('#hits').innerHTML = `${here}${elsewhere.length ? ` · คลังอื่นในไซต์: ${elsewhere.map((w) =>
    `<a href="${pageUrl('/', w)}&q=${encodeURIComponent(q)}" title="${esc(w.name)}">${esc(w.code)} ${fmt(w.cells)} ช่อง${w.qty ? ` ${fmt(w.qty)} ${esc(w.uom)}` : ''}</a>`).join(', ')}` : ''}`;
  $('#clear').hidden = false;
  applyHighlight();
  if (state.matches.size === 1) select([...state.matches][0]);
});
$('#clear').addEventListener('click', () => {
  if (plan) return dropPlan();
  unmark();
  clearSearch();
});
function clearSearch() {
  state.matches = null;
  state.moveFirst = new Set();
  $('#q').value = '';
  $('#hits').textContent = '';
  $('#clear').hidden = true;
  applyHighlight();
}

// ───────────────────────── hover + click ─────────────────────────
const ray = new THREE.Raycaster();
const pointer = new THREE.Vector2();
function pick(ev) {
  const r = renderer.domElement.getBoundingClientRect();
  pointer.set(((ev.clientX - r.left) / r.width) * 2 - 1, -((ev.clientY - r.top) / r.height) * 2 + 1);
  ray.setFromCamera(pointer, camera);
  const targets = [...state.cells.values()]
    .filter(({ fill }) => !(state.matches && fill.material.opacity < 0.1))
    .map((c) => c.hit);
  return ray.intersectObjects(targets, false)[0]?.object.userData.locationId ?? null;
}
renderer.domElement.addEventListener('pointermove', (ev) => {
  const id = pick(ev);
  const tip = $('#tip');
  if (!id) { tip.hidden = true; return; }
  const { loc } = state.cells.get(id);
  tip.hidden = false;
  const says = heat.textOf(id);
  tip.textContent = says ? `${loc.code} · ${says}` : loc.fill_share !== undefined ? `${loc.code} · ${fullBySize(loc)}` : loc.capacity_qty
    ? `${loc.code} · ${fmt(loc.qty_in_capacity_uom)}/${fmt(loc.capacity_qty)} ${loc.capacity_uom}`
    : loc.code;
  const r = stage.getBoundingClientRect();
  tip.style.left = `${ev.clientX - r.left + 14}px`;
  tip.style.top = `${ev.clientY - r.top + 14}px`;
});
let downAt = null;
renderer.domElement.addEventListener('pointerdown', (ev) => { downAt = [ev.clientX, ev.clientY]; });
renderer.domElement.addEventListener('pointerup', (ev) => {
  if (!downAt || Math.hypot(ev.clientX - downAt[0], ev.clientY - downAt[1]) > 4) return; // a drag, not a click
  const id = pick(ev);
  if (id) select(id);
});

// ───────────────────────── detail panel ─────────────────────────
const STATUS = { active: 'ใช้งาน', blocked: 'ปิดชั่วคราว', damaged: 'ชำรุด' };
const KIND = { receive: 'รับเข้า', pick: 'เบิก', transfer: 'โอน', adjust: 'ปรับยอด', count: 'นับ', putaway: 'จัดเก็บ', status: 'สถานะ' };

const day = (at) => new Date(at).toLocaleDateString('sv-SE'); // YYYY-MM-DD, like expiry dates

async function select(id) {
  state.selected = id;
  applyHighlight();
  showTab('cell');
  const d = await api(`/api/locations/${id}`);
  if (state.selected === id && !plan && !orders.walking()) {
    state.moveFirst = new Set(d.inFront.map((c) => c.locationId));
    applyHighlight();
  }
  const used = d.fill_share !== undefined ? Math.min(100, d.fill_share * 100) : d.capacity_qty ? Math.min(100, (d.qty_in_capacity_uom / d.capacity_qty) * 100) : 0;
  const el = $('#detail');
  el.hidden = false;
  $('#detail-empty').hidden = true;
  el.innerHTML = `
    <div class="code">${d.code}<span class="chip ${d.status}">${STATUS[d.status] ?? d.status}</span>${d.is_customized ? '<span class="chip">แก้หน้างาน</span>' : ''}</div>
    ${heat.textOf(id) ? `<p class="plain">${esc(heat.textOf(id))}</p>` : ''}
    ${d.capacity_qty ? `
      <div class="meter ${d.occupancy}"><i style="width:${used}%"></i></div>
      <div class="muted">${d.fill_share !== undefined ? fullBySize(d) : `${fmt(d.qty_in_capacity_uom)} / ${fmt(d.capacity_qty)} ${esc(d.capacity_uom)}`}</div>` : ''}
    ${inFrontNote(d)}
    <dl class="facts">
      <dt>แบบช่อง</dt><dd>${d.profile_name}</dd>
      <dt>ขนาด</dt><dd>${fmt(d.width_mm)} × ${fmt(d.depth_mm)} × ${fmt(d.height_mm)} มม.</dd>
      ${d.max_stack_layers ? `<dt>กองสูงสุด</dt><dd>${d.max_stack_layers} ชั้น</dd>` : ''}
      ${d.max_weight_kg ? `<dt>รับน้ำหนัก</dt><dd>${fmt(d.max_weight_kg)} กก.</dd>` : ''}
    </dl>
    <h3>สินค้าในช่อง</h3>
    ${d.stock.length ? `<table><thead><tr><th>SKU</th><th>Lot</th><th>หมดอายุ</th><th class="num">จำนวน</th></tr></thead><tbody>
      ${d.stock.map((s) => `<tr><td title="${esc(s.name)}">${esc(s.sku)}${s.stock_status === 'good' ? '' : `<div>${conditionChip(s.stock_status)}</div>`}</td><td>${esc(s.lot_no || '–')}<div class="muted small">รับ ${day(s.received_at)}</div></td><td>${s.expiry_date ?? '–'}</td><td class="num">${fmt(s.qty)} ${s.base_uom}${s.qty_reserved > 0 ? `<div class="muted small">จองให้รอบหยิบ ${fmt(s.qty_reserved)}</div>` : ''}<div><button type="button" class="link small" data-need="adjust" data-adjust="${s.id}">ปรับยอด</button></div><div><button type="button" class="link small" data-need="quality" data-decide="${s.id}">${s.stock_status === 'good' ? 'กักของ' : 'ผลตรวจ'}</button></div></td></tr>`).join('')}
    </tbody></table>` : '<p class="muted">ว่าง</p>'}
    <div class="actions">
      <button data-act="receive" data-need="receive">รับเข้าช่องนี้</button>
      ${d.stock.some((s) => s.stock_status === 'good') ? '<button data-act="pick" data-need="pick">เบิกจากช่องนี้</button><button data-act="transfer" data-need="transfer">โอนจากช่องนี้</button>' : ''}
      ${['active', 'blocked'].includes(d.status) ? '<button data-act="edit" data-need="layout">แก้ขนาด แบ่ง รวม</button>' : ''}
      <button data-act="block" data-need="layout">${d.status === 'blocked' ? 'เปิดใช้ช่อง' : 'ปิดช่องชั่วคราว'}</button>
      <a class="button ghost" data-need="receive pick transfer count layout" href="${pageUrl('/labels.html', state.warehouse)}&cell=${encodeURIComponent(d.code)}">พิมพ์ป้าย</a>
      <a class="button ghost" data-need="layout" href="${pageUrl('/layout.html', state.warehouse)}&cell=${d.zone_code}.${d.row_no}.${d.bay_no}.${d.level_no}">ย้ายหรือลบช่องนี้ในผัง</a>
    </div>
    <p class="msg" id="detail-msg" role="status"></p>
    ${d.history.length ? `<h3>ความเคลื่อนไหวล่าสุด</h3><table><tbody>
      ${d.history.map((h) => `<tr><td>${KIND[h.movement_type] ?? h.movement_type}${h.from_status && h.to_status && h.from_status !== h.to_status ? `<div class="muted small">${HELD_TH[h.from_status] ?? 'ใช้ได้'} → ${HELD_TH[h.to_status] ?? 'ใช้ได้'}</div>` : ''}${h.reason ? `<div class="muted small">${esc([REASON_TH[h.reason], h.note].filter(Boolean).join(': '))}</div>` : ''}${h.other_warehouse ? `<div class="muted small">${h.direction === 'in' ? 'จาก' : 'ไป'} ${esc(h.other_warehouse)} ${esc(h.other_code)}</div>` : ''}</td><td>${esc(h.sku)}</td><td class="num">${h.movement_type === 'status' ? '' : h.direction === 'in' ? '+' : '−'}${fmt(h.qty)} ${h.uom}</td><td class="muted">${new Date(h.created_at).toLocaleString('th-TH', { dateStyle: 'short', timeStyle: 'short' })}</td></tr>`).join('')}
    </tbody></table>` : ''}
    ${editsHtml(d.edits)}
    <p data-need="history"><a href="/history.html?q=${encodeURIComponent(d.code)}&warehouseId=${state.warehouse.id}">ดูประวัติทั้งหมดของช่องนี้</a></p>`;

  const changed = async (text) => {
    await reload();
    await select(d.id);
    $('#detail-msg').className = 'msg ok';
    $('#detail-msg').textContent = text;
  };
  for (const b of el.querySelectorAll('[data-adjust]')) b.onclick = () => openAdjust(state.warehouse, d, d.stock.find((s) => s.id === b.dataset.adjust), changed);
  for (const b of el.querySelectorAll('[data-decide]')) {
    const s = d.stock.find((x) => x.id === b.dataset.decide);
    b.onclick = () => openDecision(state.warehouse, { id: s.id, version: s.version, code: d.code, sku: s.sku, lotNo: s.lot_no, uom: s.base_uom, qty: s.qty, free: s.qty - s.qty_reserved, condition: s.stock_status }, changed);
  }
  el.querySelector('.actions').onclick = async (ev) => {
    const act = ev.target.dataset.act;
    if (!act) return;
    const msg = $('#detail-msg');
    try {
      if (['receive', 'pick', 'transfer'].includes(act)) return openMove(act, d);
      if (act === 'edit') return await editCell(d);
      if (act === 'block') await api(`/api/locations/${d.id}`, { method: 'PATCH', body: JSON.stringify({ status: d.status === 'blocked' ? 'active' : 'blocked' }) });
      await reload();
      select(d.id);
    } catch (e) {
      msg.className = 'msg err';
      msg.textContent = e.message;
    }
  };
}

/** The form that changes the cell itself, in place of its details. */
const editCell = (cell) => openCellEditor($('#detail'), cell, {
  products: state.products,
  run: async (task) => {
    const el = $('#detail'), msg = el.querySelector('.editor-msg');
    msg.textContent = '';
    el.inert = true;
    try { await task(); } catch (e) { msg.textContent = e.message; } finally { el.inert = false; }
  },
  close: () => select(cell.id),
  done: async ({ text, cells }) => {
    await reload();
    await select(cells[0].id);
    $('#detail-msg').className = 'msg ok';
    $('#detail-msg').textContent = text;
  },
});

// ───────────────────────── receive / pick ─────────────────────────
const moveForm = $('#move');
function syncMoveFields({ keepUnit = false } = {}) {
  const type = moveForm.type.value;
  moveForm.querySelector('[data-for="from"]').hidden = type === 'receive';
  moveForm.querySelector('[data-for="to"]').hidden = type === 'pick';
  const p = state.products.find((x) => x.sku === moveForm.sku.value);
  moveForm.lotNo.required = type === 'receive' && Boolean(p?.lot_control);
  moveForm.expiryDate.required = type === 'receive' && Boolean(p?.expiry_control);
  moveForm.querySelector('[data-for="expiry"]').hidden = type !== 'receive'; // goods already here keep their own date
  if (p && !keepUnit) moveForm.uom.innerHTML = [p.base_uom, ...p.uoms].map((u) => `<option>${u}</option>`).join('');
  const hint = $('#fifo-hint');
  hint.hidden = type !== 'pick';
  hint.textContent = planner() ? 'เว้นว่าง: ระบบเลือกช่องที่รับเข้าก่อนให้ (FIFO)' : 'เลือกช่องเอง ไม่ได้เรียงตาม FIFO';
  $('#putaway-hint').hidden = type !== 'receive';
  moveForm.fromCode.required = moveForm.toCode.required = type === 'transfer';
  moveForm.querySelector('[data-for="warehouse"]').hidden = type !== 'transfer' || state.neighbours.length === 0;
  offerCells();
  submitLabel();
  showSource();
}

/** The other warehouse a transfer goes to, or undefined. */
const destination = () => (moveForm.type.value === 'transfer' ? state.neighbours.find((w) => w.id === moveForm.toWarehouseId.value) : undefined);
// Its cells are not on this 3D floor, so the Location box lists the ones with room, empty ones first.
let offered;
async function offerCells() {
  const to = destination();
  if (to?.id === offered) return;
  offered = to?.id;
  const [list, hint] = [$('#to-cells'), $('#to-hint')];
  list.innerHTML = '';
  hint.hidden = !to;
  if (!to) return;
  hint.textContent = `กำลังดูช่องว่างใน ${to.code}`;
  const scene = await api(`/api/warehouses/${to.id}/scene`).catch(() => null);
  if (offered !== to.id) return; // another warehouse was chosen meanwhile
  const free = (scene?.locations ?? []).filter((l) => l.status === 'active' && ['empty', 'partial'].includes(l.occupancy))
    .sort((a, b) => (b.occupancy === 'empty') - (a.occupancy === 'empty'));
  list.innerHTML = free.map((l) => `<option value="${esc(l.code)}">${l.occupancy === 'empty' ? 'ว่าง' : 'มีของบางส่วน'}</option>`).join('');
  hint.textContent = !scene ? `ดูช่องใน ${to.code} ไม่ได้ พิมพ์รหัสช่องเองได้` : free.length ? `${to.code} มี ${fmt(free.length)} ช่องที่ยังมีที่ เลือกจากรายการหรือพิมพ์รหัส` : `${to.code} ไม่มีช่องที่ยังมีที่`;
}

// A transfer shows what is in the source cell; a click fills in the product and its Lot.
let sourceShown = '';
async function showSource({ fresh = false } = {}) {
  const code = moveForm.type.value === 'transfer' ? moveForm.fromCode.value.trim().toUpperCase() : '';
  if (code === sourceShown && !fresh) return;
  sourceShown = code;
  const el = $('#source');
  const cell = [...state.cells.values()].find((c) => c.loc.code === code);
  const stock = cell ? (await api(`/api/locations/${cell.loc.id}`).catch(() => null))?.stock : null;
  if (sourceShown !== code) return; // another cell was typed meanwhile
  el.hidden = !stock;
  if (!stock) return;
  const goods = stock.filter((s) => s.stock_status === 'good');
  el.innerHTML = goods.length ? `<span class="muted small">ในช่องนี้มี แตะเพื่อเลือก</span>${goods.map((s) => `<button type="button" class="ghost" data-sku="${esc(s.sku)}" data-lot="${esc(s.lot_no)}">${esc(s.sku)} · ${s.lot_no ? `Lot ${esc(s.lot_no)}` : 'ไม่มี Lot'} · ${fmt(s.qty)} ${esc(s.base_uom)}</button>`).join('')}`
    : `<span class="muted small">${stock.length ? 'ของในช่องนี้รอตรวจหรือชำรุด ย้ายได้ในหน้าตรวจ QC' : 'ช่องนี้ว่าง'}</span>`;
}
$('#source').addEventListener('click', (e) => {
  const { sku, lot } = e.target.dataset;
  if (sku === undefined) return;
  moveForm.sku.value = sku;
  moveForm.lotNo.value = lot;
  syncMoveFields();
  moveForm.qty.focus();
});

moveForm.type.addEventListener('change', () => syncMoveFields());
moveForm.sku.addEventListener('change', () => syncMoveFields());
moveForm.addEventListener('input', () => { avoid.clear(); dropPlan(); syncMoveFields({ keepUnit: true }); });

// A hand scanner types the code and presses Enter; so can a person. A pack's barcode also sets the unit.
$('#scan').addEventListener('keydown', (e) => {
  if (e.key !== 'Enter') return;
  e.preventDefault();
  const code = e.target.value.trim();
  if (!code) return;
  const msg = $('#move-msg');
  const found = findProduct(state.products, code);
  msg.className = 'msg err';
  msg.textContent = found ? '' : `ไม่พบบาร์โค้ดหรือ SKU ${code}`;
  if (!found) return e.target.select();
  e.target.value = '';
  moveForm.sku.value = found.product.sku;
  syncMoveFields();
  moveForm.uom.value = found.uom;
  moveForm.qty.focus();
});

// ───────────────────────── plans: where to pick from, where to put ─────────────────────────
// Without a cell, a pick or a receipt asks the server for a plan, shows it here and on the 3D floor, and saves
// exactly that plan on the second press.
let plan = null;
const avoid = new Set(); // cells the person says cannot take the goods
const marks = new THREE.Group();
scene.add(marks);

const PLANNERS = {
  pick: {
    path: 'pick', cell: 'fromCode', ask: 'หาช่องตาม FIFO', confirm: 'ยืนยันเบิกตามนี้', hits: (n) => `หยิบจาก ${n} ช่อง`,
    done: (f, r) => `เบิกแล้ว: ${f.sku} ${f.qty} ${f.uom} จาก ${r.lines.length} รายการ`,
    html: (p) => `<h3>หยิบตามลำดับนี้</h3><table><thead><tr><th></th><th>ช่อง</th><th>Lot</th><th class="num">หยิบ</th></tr></thead><tbody>
      ${p.lines.map((l, i) => `<tr><td>${i + 1}</td><td>${esc(l.code)}</td><td>${esc(l.lotNo || '–')}<div class="muted small">รับ ${l.receivedDate}${l.expiryDate ? `<br>หมดอายุ ${l.expiryDate}` : ''}</div></td><td class="num">${fmt(l.qty)} ${esc(p.uom)}<div class="muted small">จาก ${fmt(l.available)}</div></td></tr>`).join('')}
      </tbody></table>
      ${reachList(p)}
      ${p.skipped.map((s) => `<p class="small muted">ข้าม ${esc(s.code)} ${fmt(s.qty)} ${esc(p.uom)}: ${s.reason === 'expired' ? 'หมดอายุแล้ว' : 'ช่องปิดอยู่'}</p>`).join('')}`,
  },
  receive: {
    path: 'putaway', cell: 'toCode', ask: 'แนะนำช่องวาง', confirm: 'ยืนยันวางตามนี้', hits: (n) => `วางใน ${n} ช่อง`,
    done: (f, r) => `รับเข้าแล้ว: ${f.sku} ${f.qty} ${f.uom} ที่ ${r.lines.map((l) => l.code).join(', ')}`,
    html: (p) => `<h3>วางตามนี้</h3><table><thead><tr><th></th><th>ช่อง</th><th class="num">วาง</th><th></th></tr></thead><tbody>
      ${p.lines.map((l, i) => `<tr><td>${i + 1}</td><td>${esc(l.code)}<div class="muted small">${l.reason === 'same-lot' ? 'เติมของล็อตเดียวกัน' : 'ช่องว่าง'}</div></td><td class="num">${fmt(l.qty)} ${esc(p.uom)}<div class="muted small">หลังวาง ${fmt(l.after)}/${fmt(l.capacity)} ${esc(l.capacityUom)}${l.bySize ? '<br>คิดจากขนาดสินค้า' : ''}</div></td>
        <td class="num"><button type="button" class="ghost skip" data-skip="${l.locationId}" aria-label="ข้าม ${esc(l.code)} หาช่องอื่น">ข้าม</button></td></tr>`).join('')}
      </tbody></table>
      ${p.expired ? '<p class="small msg err">วันหมดอายุผ่านไปแล้ว ของนี้จะไม่ถูกเลือกตอนเบิก FIFO</p>' : ''}
      ${avoid.size ? `<p class="small muted">ข้ามไป ${avoid.size} ช่อง</p>` : ''}`,
  },
};
/** What stands in front of the cells of a FIFO pick, by the number its cell has in the list. */
function reachList(p) {
  const moved = movedEarlier(p.reach, (r) => p.lines.findIndex((l) => l.locationId === r.locationId) + 1);
  const notes = p.reach.map((r, i) => [r, inFrontNote(r, moved[i])]).filter(([, note]) => note.trim());
  return inFrontTotal(p.reach) + notes.map(([r, note]) => `<div class="reach"><b>ก่อนหยิบ ${esc(p.lines.find((l) => l.locationId === r.locationId).code)}</b>${note}</div>`).join('');
}
/** How to plan what the form asks for, or null when the person names the cell. */
function planner() {
  const p = PLANNERS[moveForm.type.value];
  return p && !moveForm[p.cell].value.trim() ? p : null;
}
const askPlan = (p, more) => api(`/api/warehouses/${state.warehouse.id}/${p.path}`, { method: 'POST', body: JSON.stringify({
  ...Object.fromEntries(['sku', 'qty', 'uom', 'lotNo', 'expiryDate', 'refDoc'].map((k) => [k, moveForm[k].value])), avoid: [...avoid], ...more }) });

function dropPlan() {
  if (!plan) return;
  plan = null;
  $('#plan').hidden = true;
  unmark();
  clearSearch();
  submitLabel();
}
function submitLabel() {
  const p = planner();
  moveForm.querySelector('button[type="submit"]').textContent = !p ? 'บันทึก' : plan ? p.confirm : p.ask;
}
function showPlan(p, result) {
  plan = result;
  const el = $('#plan');
  el.hidden = false;
  el.innerHTML = p.html(plan);
  state.matches = new Set(plan.lines.map((l) => l.locationId));
  $('#hits').textContent = p.hits(state.matches.size);
  $('#clear').hidden = false;
  mark(plan.lines);
  showInFront(plan.reach ?? []);
  applyHighlight();
  submitLabel();
  moveForm.querySelector('button[type="submit"]').scrollIntoView({ block: 'nearest' });
}
/** Numbers the plan's cells on the 3D floor like the list does, and fills them to where they will be after a receipt. */
function mark(lines) {
  unmark();
  lines.forEach((l, i) => {
    const cell = state.cells.get(l.locationId);
    if (!cell) return;
    if (l.capacity) setFill(cell.fill, cell.loc.height_mm / 1000, l.after / l.capacity);
    addNumber(cell, i + 1);
  });
}
function addNumber(cell, n, color = '#1d2433') {
  const number = label(String(n), 0.9, color);
  number.material.depthTest = false;
  number.renderOrder = 1;
  number.position.copy(cell.hit.getWorldPosition(new THREE.Vector3()));
  marks.add(number);
}

/** The stacks to move before these cells: violet, and marked unless they have a number of their own. */
function showInFront(cells, numbered = new Set(cells.map((c) => c.locationId))) {
  state.moveFirst = new Set(cells.flatMap((c) => c.inFront.map((f) => f.locationId)));
  for (const id of state.moveFirst) {
    const cell = state.cells.get(id);
    if (cell && !numbered.has(id)) addNumber(cell, 'ย้าย', '#8b3fd9');
  }
}

/**
 * Lights the stops of a pick order that are still to do: what stays keeps its colour, what is taken is green, on top.
 * A stack shows single cans. The system knows how many there are, not which ones, so the green ones are the easiest to reach.
 */
function showStops(stops) {
  unmark();
  const todo = stops.filter((s) => !s.done);
  state.matches = new Set(todo.map((s) => s.locationId));
  $('#hits').textContent = todo.length ? `เหลือหยิบ ${todo.length} ช่อง` : 'หยิบครบทุกช่อง';
  $('#clear').hidden = false;
  // moved for a stop that is ticked = out of the way for the others too
  const away = new Set(stops.filter((s) => s.done).flatMap((s) => s.inFront.map((c) => c.locationId)));
  showInFront(todo.map((s) => ({ inFront: s.inFront.filter((c) => !away.has(c.locationId)) })), state.matches);
  applyHighlight();
  stops.forEach((s, i) => {
    const cell = state.cells.get(s.locationId);
    if (!cell || s.done) return;
    drawTaken(cell, s.picks);
    addNumber(cell, i + 1);
  });
}
const MAX_CANS = 1000;
const perCapacityUnit = (sku, loc) => {
  const product = state.products.find((p) => p.sku === sku); // unknown when it was added after this page opened
  return (product && factorOf(product, loc.capacity_uom)) ?? NaN;
};
function drawTaken({ loc, fill }, picks) {
  const held = loc.qty_in_capacity_uom, cap = loc.capacity_qty;
  const taken = picks.reduce((sum, p) => sum + p.qty / perCapacityUnit(p.sku, loc), 0);
  if (!cap || !(taken > 0)) return; // no way to say how much of the cell that is: the whole cell is green
  const [w, h, d] = [loc.width_mm * 0.88 / 1000, loc.height_mm * 0.9 / 1000, loc.depth_mm * 0.88 / 1000];
  const floor = -loc.height_mm / 1000 * 0.48;
  const [stays, goes] = [new THREE.Color(state.moveFirst.has(loc.id) ? COLORS.moveFirst : COLORS[loc.occupancy] ?? COLORS.unknown), new THREE.Color(COLORS.found)];
  const group = new THREE.Group();
  group.position.copy(fill.parent.position);
  group.rotation.copy(fill.parent.rotation);
  const box = (bw, bh, bd, color) => new THREE.Mesh(new THREE.BoxGeometry(bw, bh, bd), new THREE.MeshStandardMaterial({ color }));

  const layers = loc.max_stack_layers;
  if (layers > 1 && held <= cap && cap <= MAX_CANS) {
    const perLayer = Math.ceil(cap / layers);
    const cols = Math.max(1, Math.round(Math.sqrt(perLayer * w / d))), rows = Math.ceil(perLayer / cols);
    const size = [w / cols, h / layers, d / rows];
    const count = Math.ceil(held), stay = count - Math.ceil(taken);
    const cans = new THREE.InstancedMesh(new THREE.BoxGeometry(size[0] * 0.92, size[1] * 0.94, size[2] * 0.92), new THREE.MeshStandardMaterial(), count);
    const at = new THREE.Matrix4();
    for (let i = 0; i < count; i++) {
      const spot = i % perLayer;
      at.setPosition(-w / 2 + (spot % cols + 0.5) * size[0], floor + (Math.floor(i / perLayer) + 0.5) * size[1], -d / 2 + (Math.floor(spot / cols) + 0.5) * size[2]);
      cans.setMatrixAt(i, at);
      cans.setColorAt(i, i < stay ? stays : goes);
    }
    group.add(cans);
  } else {
    const full = Math.max(Math.min(held / cap, 1), 0.04) * h;
    const green = full * Math.min(taken / held, 1);
    const top = box(w, green, d, goes);
    top.position.y = floor + full - green / 2;
    group.add(top);
    if (full - green > 1e-3) {
      const rest = box(w, full - green, d, stays);
      rest.position.y = floor + (full - green) / 2;
      group.add(rest);
    }
  }
  fill.visible = false;
  marks.add(group);
}
const CLOSE_M = 16;
/** Brings the camera to a cell from the same angle, and outlines it. */
function lookAt(id) {
  const cell = state.cells.get(id);
  if (!cell) return;
  state.selected = id;
  applyHighlight();
  const move = cell.hit.getWorldPosition(new THREE.Vector3()).sub(controls.target);
  controls.target.add(move);
  camera.position.add(move);
  const away = camera.position.clone().sub(controls.target);
  camera.position.copy(controls.target).add(away.setLength(Math.min(away.length(), CLOSE_M)));
}
function unmark() {
  marks.traverse((o) => {
    if (!o.isSprite) o.geometry?.dispose(); // sprites share one geometry
    o.material?.map?.dispose();
    o.material?.dispose();
    if (o.isInstancedMesh) o.dispose();
  });
  marks.clear();
  for (const { fill } of state.cells.values()) fill.visible = true;
  settle();
}
function settle() {
  for (const cell of state.cells.values()) setFill(cell.fill, cell.loc.height_mm / 1000, restingRatio(cell));
}
for (const el of [$('#plan'), $('#detail')]) el.addEventListener('click', (e) => { if (e.target.dataset.look) lookAt(e.target.dataset.look); });
$('#plan').addEventListener('click', async (e) => {
  const id = e.target.dataset.skip;
  if (!id) return;
  const p = planner(), msg = $('#move-msg');
  avoid.add(id);
  try {
    msg.textContent = '';
    showPlan(p, await askPlan(p));
  } catch (err) {
    avoid.delete(id); // the plan on the screen still stands
    msg.className = 'msg err';
    msg.textContent = err.message;
  }
});

function openMove(type, loc) {
  showTab('move');
  moveForm.type.value = type;
  if (type === 'receive') moveForm.toCode.value = loc.code;
  else moveForm.fromCode.value = loc.code;
  if (type === 'transfer') { moveForm.toCode.value = ''; moveForm.toWarehouseId.value = state.warehouse.id; }
  const first = loc.stock?.[0];
  // an empty cell suggests a product that is counted in the cell's own capacity unit (cans for a can stack)
  const fits = state.products.find((p) => p.base_uom === loc.capacity_uom || p.uoms.includes(loc.capacity_uom));
  if (first) { moveForm.sku.value = first.sku; moveForm.lotNo.value = first.lot_no; }
  else if (fits) moveForm.sku.value = fits.sku;
  syncMoveFields();
  avoid.clear();
  dropPlan();
  moveForm.qty.focus();
}

moveForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = Object.fromEntries(new FormData(moveForm));
  const msg = $('#move-msg');
  const button = moveForm.querySelector('button[type="submit"]');
  button.disabled = true;
  const p = planner(), to = destination();
  if (p) {
    try {
      msg.textContent = '';
      if (!plan) return showPlan(p, await askPlan(p));
      const done = await askPlan(p, { save: true, plan: plan.key });
      avoid.clear();
      dropPlan();
      await reload();
      msg.className = 'msg ok';
      msg.textContent = p.done(f, done);
    } catch (err) {
      if (err.details?.key) showPlan(p, err.details); else dropPlan();
      msg.className = 'msg err';
      msg.textContent = err.message;
    } finally { button.disabled = false; }
    return;
  }
  try {
    const saved = await api('/api/movements', { method: 'POST', body: JSON.stringify({
      warehouseId: state.warehouse.id, type: f.type, sku: f.sku, qty: Number(f.qty), uom: f.uom,
      fromCode: f.type === 'receive' ? undefined : f.fromCode, toCode: f.type === 'pick' ? undefined : f.toCode, toWarehouseId: to?.id,
      lotNo: f.lotNo, expiryDate: f.type === 'receive' ? f.expiryDate : undefined, refDoc: f.refDoc,
    }) });
    msg.className = 'msg ok';
    msg.textContent = f.type === 'transfer'
      ? `โอนแล้ว: ${f.sku} ${f.qty} ${f.uom}${saved.lotNo ? ` Lot ${saved.lotNo}` : ''} จาก ${saved.fromCode} ไป ${saved.toWarehouse ? `คลัง ${saved.toWarehouse} ช่อง ` : ''}${saved.toCode}`
      : `บันทึกแล้ว: ${f.sku} ${f.qty} ${f.uom}`;
    await reload();
    showSource({ fresh: true });
    if (to) { offered = undefined; offerCells(); } // one of its cells is fuller now
    const code = (f.type === 'pick' || to ? f.fromCode : f.toCode).trim().toUpperCase();
    const target = [...state.cells.values()].find((c) => c.loc.code === code);
    if (target) state.selected = target.loc.id;
    applyHighlight();
  } catch (err) {
    msg.className = 'msg err';
    msg.textContent = err.message;
  } finally {
    button.disabled = false;
  }
});

// ───────────────────────── pick orders ─────────────────────────
const orders = orderPanel({
  show: showStops,
  clear() { unmark(); clearSearch(); },
  lookAt,
  reload,
});

// ───────────────────────── heatmap ─────────────────────────
const heat = heatmap({
  repaint() {
    if (!plan && !orders.walking()) settle(); // a plan on the floor keeps the heights it drew
    applyHighlight();
  },
  open(id) { lookAt(id); select(id); },
});

// ───────────────────────── tabs + boot ─────────────────────────
// Each tab has its own address (#cell, #move, #order), so links can open any of them.
const MOVES = ['receive', 'pick', 'transfer'];
function showTab(name) {
  if (!(name === 'move' && can(...MOVES)) && !(name === 'order' && can('pick'))) name = 'cell';
  for (const b of document.querySelectorAll('.tabs button')) b.setAttribute('aria-selected', String(b.dataset.tab === name));
  for (const t of document.querySelectorAll('.tab')) t.hidden = t.id !== `tab-${name}`;
  if (location.hash.slice(1) !== name) history.replaceState(null, '', `#${name}`);
  markCurrent({ move: 'move', order: 'orders' }[name] ?? 'twin');
  if (name === 'order') { dropPlan(); orders.open(); }
  if (name === 'move') orders.leave();
}
const tabInUrl = () => location.hash.slice(1);
for (const b of document.querySelectorAll('.tabs button')) b.addEventListener('click', () => showTab(b.dataset.tab));
window.addEventListener('hashchange', () => showTab(tabInUrl()));
for (const b of document.querySelectorAll('.views button')) b.addEventListener('click', () => setView(b.dataset.view));

async function reload() {
  state.moveFirst = new Set();
  state.scene = await api(`/api/warehouses/${state.warehouse.id}/scene`);
  buildScene(state.scene);
  await heat.draw(state.scene);
  if (state.scene.locations.length > 0) $('#empty').hidden = true;
  else showEmpty('คลังนี้ยังไม่มีช่องเก็บ', 'วางโครงในหน้าวางผัง 2D แล้วกดเผยแพร่ ช่องจะขึ้นที่นี่ทันที', `<a class="button" href="${pageUrl('/layout.html', state.warehouse)}">วางผัง 2D</a>`);
}

/** What to do next when there is nothing to draw; `action` only shows to people who may do it. */
function showEmpty(title, text, action) {
  const el = $('#empty');
  el.hidden = false;
  el.innerHTML = `<h2>${esc(title)}</h2><p data-need="layout">${esc(text)}</p><div data-need="layout">${action}</div>`;
}

async function boot() {
  const page = await openPage('twin');
  if (!page) return;
  for (const o of [...moveForm.type.options]) if (!can(o.value)) o.remove(); // before the form is first drawn
  showTab(tabInUrl());
  state.warehouse = page.warehouse;
  state.products = await api('/api/products');
  resize();
  if (!state.warehouse) {
    showEmpty('บริษัทนี้ยังไม่มีคลังสินค้า', 'เริ่มจากสร้างคลังแรก ใส่ชื่อและขนาดพื้นที่ แล้ววางผังต่อได้เลย', '<button type="button">+ เพิ่มคลัง</button>');
    $('#empty button').addEventListener('click', () => openForm());
    return;
  }
  state.neighbours = sameSite(page.warehouses, state.warehouse);
  moveForm.toWarehouseId.innerHTML = [state.warehouse, ...state.neighbours].map((w, i) => `<option value="${w.id}">${esc(w.code)} · ${esc(w.name)}${i === 0 ? ' (คลังนี้)' : ''}</option>`).join('');
  moveForm.sku.innerHTML = state.products.map((p) => `<option value="${esc(p.sku)}">${esc(p.sku)} · ${esc(p.name)}</option>`).join('');
  $('#no-products').hidden = state.products.length > 0;
  syncMoveFields();
  await reload();
  setView('iso');
  orders.start(state.warehouse);
  const q = new URLSearchParams(location.search).get('q');
  if (q) { $('#q').value = q; $('#search').requestSubmit(); }
}
boot().catch((e) => gate('เชื่อมต่อไม่ได้', e.message));
