// AWM 3D twin. Draws what /api/warehouses/:id/scene says, nothing more:
// every cell is a wire frame (the virtual grid) with a solid fill whose height is how full the cell is.
// X-Ray search fades every cell that does not match and lights the matches green.

import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { $, fmt, esc, api } from './common.js';
import { gate, markCurrent, openPage } from './shell.js';
import { openForm, pageUrl } from './warehouses.js';

const COLORS = { empty: 0xcfd5df, partial: 0xf0b44c, full: 0x2b59c3, over: 0xc2372f, unknown: 0x9aa3b5, found: 0x16a34a, frame: 0x8a93a6, blocked: 0xc2372f };
const state = { warehouse: null, scene: null, cells: new Map(), matches: null, selected: null, products: [] };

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

function label(text, size = 1.2) {
  const canvas = document.createElement('canvas');
  canvas.width = 256; canvas.height = 128;
  const g = canvas.getContext('2d');
  g.font = '600 72px "IBM Plex Sans Thai", sans-serif';
  g.textAlign = 'center'; g.textBaseline = 'middle';
  g.fillStyle = '#2b59c3';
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
    const ratio = loc.capacity_qty ? Math.min(loc.qty_in_capacity_uom / loc.capacity_qty, 1) : (loc.occupancy === 'empty' ? 0 : 1);
    const fillH = Math.max(ratio, 0.04) * h * 0.9;
    const fill = new THREE.Mesh(
      new THREE.BoxGeometry(w * 0.88, fillH, d * 0.88),
      new THREE.MeshStandardMaterial({ color: COLORS[loc.occupancy] ?? COLORS.unknown, transparent: true, opacity: loc.occupancy === 'empty' ? 0.35 : 0.92 }));
    fill.position.y = -h * 0.48 + fillH / 2;
    fill.userData.locationId = loc.id;
    cell.add(fill);

    // an invisible hit box the size of the whole cell, so empty cells are easy to click
    const hit = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), new THREE.MeshBasicMaterial({ visible: false }));
    hit.userData.locationId = loc.id;
    cell.add(hit);

    world.add(cell);
    state.cells.set(loc.id, { loc, frame, fill, hit });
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

// Floor markings from the published layout: zone tape as a red outline, aisles as a pale strip.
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
    const dim = matches && !found;
    fill.material.color.setHex(found ? COLORS.found : (COLORS[loc.occupancy] ?? COLORS.unknown));
    fill.material.emissive?.setHex(found ? 0x0c6b2c : 0x000000);
    fill.material.opacity = dim ? 0.06 : (loc.occupancy === 'empty' && !found ? 0.35 : 0.92);
    fill.material.depthWrite = !dim;
    frame.material.color.setHex(selected ? 0x1d2433 : found ? COLORS.found : loc.status === 'blocked' ? COLORS.blocked : COLORS.frame);
    frame.material.opacity = dim ? 0.12 : 1;
  }
}

$('#search').addEventListener('submit', async (e) => {
  e.preventDefault();
  const q = $('#q').value.trim();
  if (!q) return clearSearch();
  const rows = await api(`/api/warehouses/${state.warehouse.id}/search?q=${encodeURIComponent(q)}`);
  state.matches = new Set(rows.map((r) => r.location_id));
  const qty = rows.reduce((s, r) => s + (r.qty ?? 0), 0);
  $('#hits').textContent = rows.length ? `พบ ${state.matches.size} ช่อง${qty ? ` · รวม ${fmt(qty)} หน่วย` : ''}` : 'ไม่พบ';
  $('#clear').hidden = false;
  applyHighlight();
  if (state.matches.size === 1) select([...state.matches][0]);
});
$('#clear').addEventListener('click', clearSearch);
function clearSearch() {
  state.matches = null;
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
  tip.textContent = loc.capacity_qty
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
  const used = d.capacity_qty ? Math.min(100, (d.qty_in_capacity_uom / d.capacity_qty) * 100) : 0;
  const el = $('#detail');
  el.hidden = false;
  $('#detail-empty').hidden = true;
  el.innerHTML = `
    <div class="code">${d.code}<span class="chip ${d.status}">${STATUS[d.status] ?? d.status}</span>${d.is_customized ? '<span class="chip">แก้หน้างาน</span>' : ''}</div>
    ${d.capacity_qty ? `
      <div class="meter ${d.occupancy}"><i style="width:${used}%"></i></div>
      <div class="muted">${fmt(d.qty_in_capacity_uom)} / ${fmt(d.capacity_qty)} ${d.capacity_uom}</div>` : ''}
    <dl class="facts">
      <dt>แบบช่อง</dt><dd>${d.profile_name}</dd>
      <dt>ขนาด</dt><dd>${fmt(d.width_mm)} × ${fmt(d.depth_mm)} × ${fmt(d.height_mm)} มม.</dd>
      ${d.max_stack_layers ? `<dt>กองสูงสุด</dt><dd>${d.max_stack_layers} ชั้น</dd>` : ''}
      ${d.max_weight_kg ? `<dt>รับน้ำหนัก</dt><dd>${fmt(d.max_weight_kg)} กก.</dd>` : ''}
    </dl>
    <h3>สินค้าในช่อง</h3>
    ${d.stock.length ? `<table><thead><tr><th>SKU</th><th>Lot</th><th>หมดอายุ</th><th class="num">จำนวน</th></tr></thead><tbody>
      ${d.stock.map((s) => `<tr><td title="${esc(s.name)}">${esc(s.sku)}</td><td>${esc(s.lot_no || '–')}<div class="muted small">รับ ${day(s.received_at)}</div></td><td>${s.expiry_date ?? '–'}</td><td class="num">${fmt(s.qty)} ${s.base_uom}</td></tr>`).join('')}
    </tbody></table>` : '<p class="muted">ว่าง</p>'}
    <div class="actions">
      <button data-act="receive" class="need-operator">รับเข้าช่องนี้</button>
      ${d.stock.length ? '<button data-act="pick" class="need-operator">เบิกจากช่องนี้</button>' : ''}
      <button data-act="capacity" class="need-manager">แก้ความจุ</button>
      <button data-act="block" class="need-manager">${d.status === 'blocked' ? 'เปิดใช้ช่อง' : 'ปิดช่องชั่วคราว'}</button>
      ${!d.stock.length && d.status === 'active' && !d.sub_code ? '<button data-act="split" class="need-manager">แบ่งเป็น 2 ช่อง</button>' : ''}
      <a class="button ghost need-manager" href="${pageUrl('/layout.html', state.warehouse)}&cell=${d.zone_code}.${d.row_no}.${d.bay_no}.${d.level_no}">ย้ายหรือลบช่องนี้ในผัง</a>
    </div>
    <form id="cap-form" class="form row" hidden>
      <input name="cap" type="number" min="0.001" step="any" value="${d.capacity_qty ?? ''}" aria-label="ความจุใหม่ (${d.capacity_uom ?? ''})">
      <button>บันทึกความจุ (${d.capacity_uom ?? 'หน่วย'})</button>
    </form>
    <p class="msg" id="detail-msg" role="status"></p>
    ${d.history.length ? `<h3>ความเคลื่อนไหวล่าสุด</h3><table><tbody>
      ${d.history.map((h) => `<tr><td>${KIND[h.movement_type] ?? h.movement_type}</td><td>${esc(h.sku)}</td><td class="num">${h.direction === 'in' ? '+' : '−'}${fmt(h.qty)} ${h.uom}</td><td class="muted">${new Date(h.created_at).toLocaleString('th-TH', { dateStyle: 'short', timeStyle: 'short' })}</td></tr>`).join('')}
    </tbody></table>` : ''}`;

  el.querySelector('.actions').onclick = async (ev) => {
    const act = ev.target.dataset.act;
    if (!act) return;
    const msg = $('#detail-msg');
    try {
      if (act === 'receive' || act === 'pick') return openMove(act, d);
      if (act === 'capacity') {
        const capForm = el.querySelector('#cap-form');
        capForm.hidden = false;
        capForm.cap.focus();
        capForm.onsubmit = async (e) => {
          e.preventDefault();
          try {
            await api(`/api/locations/${d.id}`, { method: 'PATCH', body: JSON.stringify({ capacityQty: Number(capForm.cap.value) }) });
            await reload();
            select(d.id);
          } catch (err) { msg.className = 'msg err'; msg.textContent = err.message; }
        };
        return;
      }
      if (act === 'block') await api(`/api/locations/${d.id}`, { method: 'PATCH', body: JSON.stringify({ status: d.status === 'blocked' ? 'active' : 'blocked' }) });
      if (act === 'split') {
        const r = await api(`/api/locations/${d.id}/split`, { method: 'POST', body: JSON.stringify({ count: 2 }) });
        await reload();
        return select(r.ids[0]);
      }
      await reload();
      select(d.id);
    } catch (e) {
      msg.className = 'msg err';
      msg.textContent = e.message;
    }
  };
}

// ───────────────────────── receive / pick ─────────────────────────
const moveForm = $('#move');
function syncMoveFields({ keepUnit = false } = {}) {
  const type = moveForm.type.value;
  moveForm.querySelector('[data-for="from"]').hidden = type === 'receive';
  moveForm.querySelector('[data-for="to"]').hidden = type === 'pick';
  const p = state.products.find((x) => x.sku === moveForm.sku.value);
  moveForm.lotNo.required = type === 'receive' && Boolean(p?.lot_control);
  moveForm.expiryDate.required = type === 'receive' && Boolean(p?.expiry_control);
  moveForm.querySelector('[data-for="expiry"]').hidden = type === 'pick';
  if (p && !keepUnit) moveForm.uom.innerHTML = [p.base_uom, ...p.uoms].map((u) => `<option>${u}</option>`).join('');
  const hint = $('#fifo-hint');
  hint.hidden = type !== 'pick';
  hint.textContent = byFifo() ? 'เว้นว่าง: ระบบเลือกช่องที่รับเข้าก่อนให้ (FIFO)' : 'เลือกช่องเอง ไม่ได้เรียงตาม FIFO';
  moveForm.fromCode.required = type === 'transfer';
  submitLabel();
}
moveForm.type.addEventListener('change', () => syncMoveFields());
moveForm.sku.addEventListener('change', () => syncMoveFields());
moveForm.addEventListener('input', () => { dropPlan(); syncMoveFields({ keepUnit: true }); });

// ───────────────────────── FIFO pick ─────────────────────────
// Without a cell, a pick asks the server which cells to take from, shows them here and on the 3D floor, and saves
// exactly that plan on the second press.
let plan = null;
const byFifo = () => moveForm.type.value === 'pick' && !moveForm.fromCode.value.trim();
const pickUrl = () => `/api/warehouses/${state.warehouse.id}/pick`;
const pickInput = () => ({ sku: moveForm.sku.value, qty: moveForm.qty.value, uom: moveForm.uom.value, lotNo: moveForm.lotNo.value, refDoc: moveForm.refDoc.value });

function dropPlan() {
  if (!plan) return;
  plan = null;
  $('#plan').hidden = true;
  clearSearch();
  submitLabel();
}
function submitLabel() {
  moveForm.querySelector('button[type="submit"]').textContent = plan ? 'ยืนยันเบิกตามนี้' : byFifo() ? 'หาช่องตาม FIFO' : 'บันทึก';
}
function showPlan(result) {
  plan = result;
  const el = $('#plan');
  el.hidden = false;
  el.innerHTML = `<h3>หยิบตามลำดับนี้</h3><table><thead><tr><th></th><th>ช่อง</th><th>Lot / รับเมื่อ</th><th class="num">หยิบ</th></tr></thead><tbody>
    ${plan.lines.map((l, i) => `<tr><td>${i + 1}</td><td>${esc(l.code)}</td><td>${esc(l.lotNo || '–')}<div class="muted small">${l.receivedDate}${l.expiryDate ? ` · หมดอายุ ${l.expiryDate}` : ''}</div></td><td class="num">${fmt(l.qty)} ${esc(plan.uom)}<div class="muted small">จาก ${fmt(l.available)}</div></td></tr>`).join('')}
    </tbody></table>
    ${plan.skipped.map((s) => `<p class="small muted">ข้าม ${esc(s.code)} ${fmt(s.qty)} ${esc(plan.uom)}: ${s.reason === 'expired' ? 'หมดอายุแล้ว' : 'ช่องปิดอยู่'}</p>`).join('')}`;
  state.matches = new Set(plan.lines.map((l) => l.locationId));
  $('#hits').textContent = `หยิบจาก ${state.matches.size} ช่อง`;
  $('#clear').hidden = false;
  applyHighlight();
  submitLabel();
}

function openMove(type, loc) {
  showTab('move');
  moveForm.type.value = type;
  if (type === 'receive') moveForm.toCode.value = loc.code;
  else moveForm.fromCode.value = loc.code;
  const first = loc.stock?.[0];
  // an empty cell suggests a product that is counted in the cell's own capacity unit (cans for a can stack)
  const fits = state.products.find((p) => p.base_uom === loc.capacity_uom || p.uoms.includes(loc.capacity_uom));
  if (first) { moveForm.sku.value = first.sku; moveForm.lotNo.value = first.lot_no; }
  else if (fits) moveForm.sku.value = fits.sku;
  syncMoveFields();
  dropPlan();
  moveForm.qty.focus();
}

moveForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = Object.fromEntries(new FormData(moveForm));
  const msg = $('#move-msg');
  const button = moveForm.querySelector('button[type="submit"]');
  button.disabled = true;
  if (byFifo()) {
    try {
      msg.textContent = '';
      if (!plan) return showPlan(await api(pickUrl(), { method: 'POST', body: JSON.stringify(pickInput()) }));
      const done = await api(pickUrl(), { method: 'POST', body: JSON.stringify({ ...pickInput(), save: true, plan: plan.key }) });
      dropPlan();
      await reload();
      msg.className = 'msg ok';
      msg.textContent = `เบิกแล้ว: ${f.sku} ${f.qty} ${f.uom} จาก ${done.lines.length} รายการ`;
    } catch (err) {
      if (err.details?.key) showPlan(err.details); else dropPlan();
      msg.className = 'msg err';
      msg.textContent = err.message;
    } finally { button.disabled = false; }
    return;
  }
  try {
    await api('/api/movements', { method: 'POST', body: JSON.stringify({
      warehouseId: state.warehouse.id, type: f.type, sku: f.sku, qty: Number(f.qty), uom: f.uom,
      fromCode: f.type === 'receive' ? undefined : f.fromCode, toCode: f.type === 'pick' ? undefined : f.toCode,
      lotNo: f.lotNo, expiryDate: f.expiryDate, refDoc: f.refDoc,
    }) });
    msg.className = 'msg ok';
    msg.textContent = `บันทึกแล้ว: ${f.sku} ${f.qty} ${f.uom}`;
    await reload();
    const code = (f.type === 'pick' ? f.fromCode : f.toCode).trim().toUpperCase();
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

// ───────────────────────── tabs + boot ─────────────────────────
// Each tab has its own address (#cell, #move), so the side menu can open either one.
function showTab(name) {
  if (name !== 'move' || !document.body.classList.contains('can-operate')) name = 'cell';
  for (const b of document.querySelectorAll('.tabs button')) b.setAttribute('aria-selected', String(b.dataset.tab === name));
  for (const t of document.querySelectorAll('.tab')) t.hidden = t.id !== `tab-${name}`;
  if (location.hash.slice(1) !== name) history.replaceState(null, '', `#${name}`);
  markCurrent(name === 'move' ? 'move' : 'twin');
}
const tabInUrl = () => location.hash.slice(1);
for (const b of document.querySelectorAll('.tabs button')) b.addEventListener('click', () => showTab(b.dataset.tab));
window.addEventListener('hashchange', () => showTab(tabInUrl()));
for (const b of document.querySelectorAll('.views button')) b.addEventListener('click', () => setView(b.dataset.view));

async function reload() {
  state.scene = await api(`/api/warehouses/${state.warehouse.id}/scene`);
  buildScene(state.scene);
  if (state.scene.locations.length > 0) $('#empty').hidden = true;
  else showEmpty('คลังนี้ยังไม่มีช่องเก็บ', 'วางโครงในหน้าวางผัง 2D แล้วกดเผยแพร่ ช่องจะขึ้นที่นี่ทันที', `<a class="button" href="${pageUrl('/layout.html', state.warehouse)}">วางผัง 2D</a>`);
}

/** What to do next when there is nothing to draw; `action` only shows to people who may do it. */
function showEmpty(title, text, action) {
  const el = $('#empty');
  el.hidden = false;
  el.innerHTML = `<h2>${esc(title)}</h2><p class="need-manager">${esc(text)}</p><div class="need-manager">${action}</div>`;
}

async function boot() {
  const page = await openPage('twin');
  if (!page) return;
  showTab(tabInUrl());
  state.warehouse = page.warehouse;
  state.products = await api('/api/products');
  resize();
  if (!state.warehouse) {
    showEmpty('บริษัทนี้ยังไม่มีคลังสินค้า', 'เริ่มจากสร้างคลังแรก ใส่ชื่อและขนาดพื้นที่ แล้ววางผังต่อได้เลย', '<button type="button">+ เพิ่มคลัง</button>');
    $('#empty button').addEventListener('click', () => openForm());
    return;
  }
  moveForm.sku.innerHTML = state.products.map((p) => `<option value="${esc(p.sku)}">${esc(p.sku)} · ${esc(p.name)}</option>`).join('');
  $('#no-products').hidden = state.products.length > 0;
  syncMoveFields();
  await reload();
  setView('iso');
  const q = new URLSearchParams(location.search).get('q');
  if (q) { $('#q').value = q; $('#search').requestSubmit(); }
}
boot().catch((e) => gate('เชื่อมต่อไม่ได้', e.message));
