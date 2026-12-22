// AWM 3D twin. Draws what /api/warehouses/:id/scene says, nothing more:
// every cell is a wire frame (the virtual grid) with a solid fill whose height is how full the cell is.
// X-Ray search fades every cell that does not match and lights the matches green.

import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { $, fmt, esc, api, signIn, COMPANY_KEY, ROLES, ROLE_TH } from './common.js';
import { chooseWarehouse, openForm, pageUrl, showSwitcher } from './warehouses.js';

const COLORS = { empty: 0xcfd5df, partial: 0xf0b44c, full: 0x2b59c3, over: 0xc2372f, unknown: 0x9aa3b5, found: 0x16a34a, frame: 0x8a93a6, blocked: 0xc2372f };
const state = { warehouse: null, scene: null, cells: new Map(), matches: null, selected: null, products: [], me: null };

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
  g.font = '600 72px Sarabun, sans-serif';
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
  const firstOfRack = new Map();
  for (const loc of data.locations) if (!firstOfRack.has(loc.rack_id)) firstOfRack.set(loc.rack_id, loc);
  for (const rack of data.racks) {
    const loc = firstOfRack.get(rack.id);
    if (!loc) continue;
    const s = label(`${rack.zone_code}-${String(rack.row_no).padStart(2, '0')}`, 1.4);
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
  const dist = r / (2 * Math.tan((camera.fov * Math.PI) / 360)) * 1.15;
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

async function select(id) {
  state.selected = id;
  applyHighlight();
  showTab('detail');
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
      ${d.stock.map((s) => `<tr><td title="${s.name}">${s.sku}</td><td>${s.lot_no || '–'}</td><td>${s.expiry_date ?? '–'}</td><td class="num">${fmt(s.qty)} ${s.base_uom}</td></tr>`).join('')}
    </tbody></table>` : '<p class="muted">ว่าง</p>'}
    <div class="actions">
      <button data-act="receive" class="need-operator">รับเข้าช่องนี้</button>
      ${d.stock.length ? '<button data-act="pick" class="need-operator">เบิกจากช่องนี้</button>' : ''}
      <button data-act="capacity" class="need-manager">แก้ความจุ</button>
      <button data-act="block" class="need-manager">${d.status === 'blocked' ? 'เปิดใช้ช่อง' : 'ปิดช่องชั่วคราว'}</button>
      ${!d.stock.length && d.status === 'active' && !d.sub_code ? '<button data-act="split" class="need-manager">แบ่งเป็น 2 ช่อง</button>' : ''}
    </div>
    <form id="cap-form" class="form row" hidden>
      <input name="cap" type="number" min="0.001" step="any" value="${d.capacity_qty ?? ''}" aria-label="ความจุใหม่ (${d.capacity_uom ?? ''})">
      <button>บันทึกความจุ (${d.capacity_uom ?? 'หน่วย'})</button>
    </form>
    <p class="msg" id="detail-msg" role="status"></p>
    ${d.history.length ? `<h3>ความเคลื่อนไหวล่าสุด</h3><table><tbody>
      ${d.history.map((h) => `<tr><td>${KIND[h.movement_type] ?? h.movement_type}</td><td>${h.sku}</td><td class="num">${h.direction === 'in' ? '+' : '−'}${fmt(h.qty)} ${h.uom}</td><td class="muted">${new Date(h.created_at).toLocaleString('th-TH', { dateStyle: 'short', timeStyle: 'short' })}</td></tr>`).join('')}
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
function syncMoveFields() {
  const type = moveForm.type.value;
  moveForm.querySelector('[data-for="from"]').hidden = type === 'receive';
  moveForm.querySelector('[data-for="to"]').hidden = type === 'pick';
  const p = state.products.find((x) => x.sku === moveForm.sku.value);
  if (p) moveForm.uom.innerHTML = [p.base_uom, ...p.uoms].map((u) => `<option>${u}</option>`).join('');
}
moveForm.type.addEventListener('change', syncMoveFields);
moveForm.sku.addEventListener('change', syncMoveFields);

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
  moveForm.qty.focus();
}

moveForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = Object.fromEntries(new FormData(moveForm));
  const msg = $('#move-msg');
  const button = moveForm.querySelector('button[type="submit"]');
  button.disabled = true;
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

// ───────────────────────── templates ─────────────────────────
async function loadTemplates() {
  const list = await api('/api/templates');
  $('#templates').innerHTML = list.map((t) => `
    <form class="tpl form" data-id="${t.id}">
      <header><b>${t.code}</b><span class="muted">${t.rack_type} · ใช้อยู่ ${t.rack_count} แถว (รวมทุกคลัง) · v${t.version}</span></header>
      <label>ความกว้างแต่ละ bay (มม.) <input name="bays" value="${t.bay_widths_mm.join(', ')}"></label>
      <label>ความสูงแต่ละชั้น (มม.) <input name="levels" value="${t.level_heights_mm.join(', ')}"></label>
      <div class="row">
        <label>ความลึก (มม.) <input name="depth" type="number" value="${t.depth_mm}"></label>
        <label>ตำแหน่งต่อช่อง <select name="positions">${[1, 2].map((n) => `<option ${n === t.positions_per_cell ? 'selected' : ''}>${n}</option>`).join('')}</select></label>
      </div>
      <button class="need-manager" ${t.tenant_id ? '' : 'disabled'}>บันทึก และอัปเดต Rack ที่ใช้อยู่ทันที</button>
      <p class="msg" role="status"></p>
    </form>`).join('');
  for (const form of document.querySelectorAll('.tpl')) {
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const nums = (s) => s.split(/[\s,]+/).filter(Boolean).map(Number);
      const msg = form.querySelector('.msg');
      try {
        const r = await api(`/api/templates/${form.dataset.id}`, { method: 'PUT', body: JSON.stringify({
          bayWidthsMm: nums(form.bays.value), levelHeightsMm: nums(form.levels.value),
          depthMm: Number(form.depth.value), positionsPerCell: Number(form.positions.value),
        }) });
        msg.className = 'msg ok';
        msg.textContent = `อัปเดต ${r.racks} แถว: สร้าง ${r.created} · แก้ ${r.updated} · ปลด ${r.retired} · คงเดิม ${r.unchanged}`;
        await reload();
        loadTemplates();
      } catch (err) {
        msg.className = 'msg err';
        msg.textContent = err.details?.length ? `${err.message}: ${err.details.map((c) => `${c.code} (${fmt(c.stockQty)})`).join(', ')}` : err.message;
      }
    });
  }
}

// ───────────────────────── people (company admin) ─────────────────────────
const roleOptions = (current) => ROLES.map((r) => `<option value="${r}" ${r === current ? 'selected' : ''}>${ROLE_TH[r]}</option>`).join('');
const when = (t) => (t ? new Date(t).toLocaleString('th-TH', { dateStyle: 'short', timeStyle: 'short' }) : 'ยังไม่เคย');

async function loadPeople() {
  const msg = $('#members-msg');
  $('#people-company').textContent = state.me.company.name;
  $('#member-form').role.innerHTML = roleOptions('operator');
  try {
    const members = await api('/api/members');
    $('#members').innerHTML = `<thead><tr><th>อีเมล</th><th>บทบาท</th><th></th></tr></thead><tbody>
      ${members.map((m) => `<tr data-email="${esc(m.email)}" data-id="${m.user_id}">
        <td>${esc(m.email)}${m.email === state.me.email ? ' <span class="muted">(คุณ)</span>' : ''}
          <div class="muted small">${m.display_name ? `${esc(m.display_name)} · ` : ''}เข้าล่าสุด ${when(m.last_seen_at)}</div></td>
        <td><select aria-label="บทบาท">${roleOptions(m.role)}</select></td>
        <td><button type="button" title="นำออกจากบริษัท">นำออก</button></td></tr>`).join('')}</tbody>`;
  } catch (e) { msg.className = 'msg err'; msg.textContent = e.message; }
  $('#companies').hidden = !state.me.isPlatformAdmin;
  if (state.me.isPlatformAdmin) loadCompanies();
}

$('#members').addEventListener('change', async (e) => {
  const tr = e.target.closest('tr');
  await memberAction(() => api('/api/members', { method: 'PUT', body: JSON.stringify({ email: tr.dataset.email, role: e.target.value }) }),
    `เปลี่ยน ${tr.dataset.email} เป็น ${ROLE_TH[e.target.value]} แล้ว`);
});
$('#members').addEventListener('click', async (e) => {
  if (e.target.tagName !== 'BUTTON') return;
  const tr = e.target.closest('tr');
  if (!confirm(`นำ ${tr.dataset.email} ออกจากบริษัท?`)) return;
  await memberAction(() => api(`/api/members/${tr.dataset.id}`, { method: 'DELETE' }), `นำ ${tr.dataset.email} ออกแล้ว`);
});
$('#member-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = Object.fromEntries(new FormData(e.target));
  const ok = await memberAction(() => api('/api/members', { method: 'PUT', body: JSON.stringify(f) }), `บันทึก ${f.email} เป็น ${ROLE_TH[f.role]} แล้ว`);
  if (ok) e.target.reset();
});
async function memberAction(call, done) {
  const msg = $('#members-msg');
  try {
    await call();
    await loadPeople();
    msg.className = 'msg ok'; msg.textContent = done;
    return true;
  } catch (err) {
    msg.className = 'msg err'; msg.textContent = err.message;
    await loadPeople();
    return false;
  }
}

async function loadCompanies() {
  const list = await api('/api/companies');
  $('#company-list').innerHTML = `<thead><tr><th>รหัส</th><th>ชื่อ</th><th class="num">ผู้ใช้</th></tr></thead><tbody>
    ${list.map((t) => `<tr><td>${esc(t.code)}</td><td>${esc(t.name)}</td><td class="num">${t.members}</td></tr>`).join('')}</tbody>`;
}
$('#company-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const msg = $('#company-msg');
  const f = Object.fromEntries(new FormData(e.target));
  try {
    await api('/api/companies', { method: 'POST', body: JSON.stringify(f) });
    msg.className = 'msg ok'; msg.textContent = `สร้าง ${f.code.toUpperCase()} แล้ว: สลับบริษัทได้ที่มุมขวาบน`;
    e.target.reset();
    await loadCompanies();
    await showMe(await api('/api/me'));
  } catch (err) { msg.className = 'msg err'; msg.textContent = err.message; }
});

// ───────────────────────── who is signed in ─────────────────────────
async function showMe(me) {
  state.me = me;
  const role = me.company.role;
  const rank = ROLES.indexOf(role);
  document.body.classList.toggle('can-operate', rank >= 1);
  document.body.classList.toggle('can-manage', rank >= 2);
  document.body.classList.toggle('can-admin', rank >= 3);
  localStorage.setItem(COMPANY_KEY, me.company.id);
  const el = $('#me');
  el.hidden = false;
  el.innerHTML = `
    ${me.companies.length > 1
      ? `<select id="company" aria-label="บริษัท">${me.companies.map((c) => `<option value="${c.id}" ${c.id === me.company.id ? 'selected' : ''}>${esc(c.name)}</option>`).join('')}</select>`
      : `<span>${esc(me.company.name)}</span>`}
    <span class="role">${ROLE_TH[role]}</span>
    <span class="muted" title="${esc(me.displayName)}">${esc(me.email)}</span>
    <a href="${esc(me.logoutUrl)}">ออกจากระบบ</a>`;
  el.querySelector('#company')?.addEventListener('change', (e) => {
    localStorage.setItem(COMPANY_KEY, e.target.value);
    location.reload();
  });
}

// ───────────────────────── tabs + boot ─────────────────────────
function showTab(name) {
  for (const b of document.querySelectorAll('.tabs button')) b.setAttribute('aria-selected', String(b.dataset.tab === name));
  for (const t of document.querySelectorAll('.tab')) t.hidden = t.id !== `tab-${name}`;
  if (name === 'templates') loadTemplates();
  if (name === 'people') loadPeople();
}
for (const b of document.querySelectorAll('.tabs button')) b.addEventListener('click', () => showTab(b.dataset.tab));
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
  const me = await signIn();
  if (!me) return;
  await showMe(me);
  const [warehouses, products] = await Promise.all([api('/api/warehouses'), api('/api/products')]);
  state.warehouse = chooseWarehouse(warehouses, me);
  state.products = products;
  showSwitcher({ warehouses, current: state.warehouse, me });
  resize();
  if (!state.warehouse) {
    showEmpty('บริษัทนี้ยังไม่มีคลังสินค้า', 'เริ่มจากสร้างคลังแรก ใส่ชื่อและขนาดพื้นที่ แล้ววางผังต่อได้เลย', '<button type="button">+ เพิ่มคลัง</button>');
    $('#empty button').addEventListener('click', () => openForm());
    return;
  }
  $('#edit-layout').hidden = false;
  $('#edit-layout').href = pageUrl('/layout.html', state.warehouse);
  moveForm.sku.innerHTML = products.map((p) => `<option value="${p.sku}">${p.sku} · ${p.name}</option>`).join('');
  syncMoveFields();
  await reload();
  setView('iso');
  const q = new URLSearchParams(location.search).get('q');
  if (q) { $('#q').value = q; $('#search').requestSubmit(); }
}
boot().catch((e) => { $('#warehouse').textContent = `เชื่อมต่อไม่ได้: ${e.message}`; });
