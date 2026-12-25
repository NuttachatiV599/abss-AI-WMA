// Pick orders: write one with several products, see which wait, cancel, and look back at what was taken from where; and
// combine several into a pick round, split by zone. Picking itself happens on the 3D page (order-panel.js) and the phone.

import { $, ERROR_TH, api, esc, factorOf, findProduct } from './common.js';
import { lotPicker } from './lot-picker.js';
import { settledText } from './rounds.js';
import { openSapImport } from './sap-import.js';
import { can, openPage } from './shell.js';
import { pageUrl } from './warehouses.js';

// `open` holds the orders that wait by themselves; those in a round are shown with the round
const state = { warehouse: null, products: [], open: [], closed: [], rounds: [], free: {}, chosen: new Set() };
const url = (path = '') => `/api/warehouses/${state.warehouse.id}/orders${path}`;
const roundUrl = (path = '') => `/api/warehouses/${state.warehouse.id}/rounds${path}`;
const qty = (n) => Number(n).toLocaleString('th-TH', { maximumFractionDigits: 3 });
const when = (at) => new Date(at).toLocaleString('th-TH', { dateStyle: 'medium', timeStyle: 'short' });
const say = (text, ok = true) => { $('#msg').className = `msg ${ok ? 'ok' : 'err'}`; $('#msg').textContent = text; };
const pickUrl = (id) => `${pageUrl('/', state.warehouse)}&order=${id}#order`;
const productOf = (sku) => state.products.find((p) => p.sku === sku);

// ───────────────────────── the lists ─────────────────────────
const LINES_SHOWN = 4;
const goods = (o) => `${o.lines.slice(0, LINES_SHOWN).map((l) => `<div>${esc(l.sku)} <b>${qty(l.qty)}</b> ${esc(l.uom)}${l.lotNo ? ` <span class="muted small">Lot ${esc(l.lotNo)}</span>` : ''}</div>`).join('')}${o.lines.length > LINES_SHOWN ? `<div class="muted small">และอีก ${o.lines.length - LINES_SHOWN} รายการ</div>` : ''}`;
const doc = (o) => `<b>PICK-${o.no}</b>${o.refDoc ? `<div>${esc(o.refDoc)}</div>` : ''}${o.restOfNo ? `<div class="muted small">ส่วนที่ขาดของ PICK-${o.restOfNo}</div>` : ''}`;

/** How much of each SKU these lines need, in base units. */
function needs(lines) {
  const need = new Map();
  for (const l of lines) {
    const p = productOf(l.sku);
    need.set(l.sku, (need.get(l.sku) ?? 0) + Number(l.qty) * ((p && factorOf(p, l.uom)) ?? NaN));
  }
  return need;
}
const isShort = (sku, need) => need > (state.free[sku] ?? 0) + 1e-6;

function render() {
  const { open, closed } = state;
  $('#open-title').textContent = open.length ? `รอหยิบ ${open.length} ใบ` : 'รอหยิบ';
  $('#none').hidden = open.length > 0;
  $('#open').innerHTML = open.length === 0 ? '' : `<thead><tr><th class="tick" data-need="pick"><input type="checkbox" data-all aria-label="เลือกทุกใบ"></th><th>ใบเบิก</th><th>สินค้า</th><th>หมายเหตุ</th><th>สร้างโดย</th><th></th></tr></thead><tbody>${open.map((o) => {
    const short = [...needs(o.lines)].filter(([sku, need]) => isShort(sku, need)).map(([sku]) => sku);
    return `<tr><td class="tick" data-need="pick"><input type="checkbox" data-choose="${o.id}" ${state.chosen.has(o.id) ? 'checked' : ''} aria-label="เลือก PICK-${o.no}"></td><td class="doc">${doc(o)}</td>
      <td class="goods">${goods(o)}${short.length ? `<span class="chip short-chip">สต็อกไม่พอ: ${esc(short.join(', '))}</span>` : ''}</td>
      <td>${esc(o.note ?? '')}</td><td>${esc(o.createdBy)}<div class="muted small">${when(o.createdAt)}</div></td>
      <td class="do"><a class="button" data-need="pick" href="${pickUrl(o.id)}">หยิบ</a> <button type="button" class="ghost" data-need="orders" data-edit="${o.id}">แก้ไข</button> <button type="button" class="danger" data-need="orders" data-cancel="${o.id}">ยกเลิก</button></td></tr>`;
  }).join('')}</tbody>`;
  $('#rounds').innerHTML = state.rounds.map(roundCard).join('');
  drawChosen();
  $('#closed-section').hidden = closed.length === 0;
  $('#closed').innerHTML = `<thead><tr><th>ใบเบิก</th><th>สินค้า</th><th>ผล</th><th>โดย</th><th></th></tr></thead><tbody>${closed.map((o) => `<tr>
    <td class="doc">${doc(o)}</td><td class="goods">${goods(o)}</td>
    <td><span class="chip ${o.status}">${o.status === 'picked' ? 'เบิกแล้ว' : 'ยกเลิก'}</span>${o.roundNo ? `<div class="muted small">ROUND-${o.roundNo}</div>` : ''}${o.restNo ? `<div class="small warned">ไม่ครบ ที่ขาดอยู่ใน PICK-${o.restNo}</div>` : ''}${o.error ? `<div class="small warned">หยิบผิด: ${ERROR_TH[o.error.kind]}${o.error.note ? ` · ${esc(o.error.note)}` : ''}</div>` : ''}</td>
    <td>${esc(o.closedBy)}<div class="muted small">${when(o.closedAt)}</div></td>
    <td class="do">${o.status === 'picked' ? `<button type="button" class="ghost" data-look="${o.id}">หยิบจากไหน</button> <a class="button ghost" data-need="ship ship_manage" href="${pageUrl('/shipping.html', state.warehouse)}#pack=${o.id}">แพ็ก / ส่ง</a> <button type="button" class="ghost" data-need="pick orders ship" data-wrong="${o.id}">${o.error ? 'แก้ที่แจ้ง' : 'แจ้งหยิบผิด'}</button>` : ''}</td></tr>`).join('')}</tbody>`;
}

async function reload(done = '') {
  const [products, orders, rounds] = await Promise.all([api('/api/products'), api(url()), api(roundUrl())]);
  Object.assign(state, { products, ...orders, rounds, open: orders.open.filter((o) => !o.roundNo) });
  state.chosen = new Set(state.open.map((o) => o.id).filter((id) => state.chosen.has(id)));
  render();
  say(done);
}

// ───────────────────────── pick rounds ─────────────────────────
function drawChosen() {
  const n = state.chosen.size;
  $('#combine').hidden = state.open.length === 0;
  $('#combine').disabled = n === 0;
  $('#combine').textContent = n ? `รวมเป็นรอบหยิบ (${n} ใบ)` : 'รวมเป็นรอบหยิบ';
  const all = document.querySelector('[data-all]');
  if (all) { all.checked = n === state.open.length; all.indeterminate = n > 0 && !all.checked; }
}

function roundCard(r) {
  const at = (page, zone, tab) => `${pageUrl(page, state.warehouse)}&round=${r.id}&zone=${encodeURIComponent(zone)}#${tab}`;
  return `<article class="card round"><div class="round-head"><div><b class="code">ROUND-${r.no}</b>${r.note ? ` ${esc(r.note)}` : ''}<div class="muted small">${esc(r.createdBy)} · ${when(r.createdAt)}</div></div>
      <button type="button" class="danger" data-need="pick" data-cancel-round="${r.id}">ยกเลิกรอบ</button></div>
    <div class="zones">${r.zones.map((z) => `<div class="zone ${z.left ? '' : 'done'}"><b>โซน ${esc(z.zone)}</b>
      <div class="meter full"><i style="width:${((z.cells - z.left) / z.cells) * 100}%"></i></div>
      <div class="small">${z.left ? `เหลือ ${z.left} จาก ${z.cells} ช่อง` : `ครบ ${z.cells} ช่อง`}</div><div class="muted small">${z.picker ? esc(z.picker) : 'ยังไม่มีคนรับ'}</div>
      ${z.left ? `<div class="go" data-need="pick"><a class="button" href="${at('/', z.zone, 'order')}">หยิบบน 3D</a><a class="button ghost" href="${at('/phone.html', z.zone, 'pick')}">มือถือ</a></div>` : ''}</div>`).join('')}</div>
    <ul class="in-round">${r.orders.map((o) => `<li><b>PICK-${o.no}</b>${o.refDoc ? ` ${esc(o.refDoc)}` : ''} <span class="muted small">${o.zonesLeft.length ? `รอโซน ${esc(o.zonesLeft.join(', '))}` : 'ครบแล้ว'}</span></li>`).join('')}</ul></article>`;
}

/** What the chosen orders come to, before the goods are reserved. */
async function openRound() {
  const dialog = document.createElement('dialog');
  dialog.className = 'wide';
  let plan;
  const ask = (more) => api(roundUrl(), { method: 'POST', body: JSON.stringify({ orderIds: plan ? plan.orders.map((o) => o.id) : [...state.chosen], ...more }) });
  const draw = (error = '') => {
    const note = dialog.querySelector('[name="note"]')?.value ?? '';
    const cells = plan.zones.reduce((sum, z) => sum + z.cells, 0);
    const short = [...new Set(plan.short.map((s) => s.no))];
    dialog.innerHTML = `<form class="form"><h2>รวม ${plan.orders.length} ใบเป็นรอบหยิบ</h2>
      <p>${esc(plan.orders.map((o) => `PICK-${o.no}`).join(', '))}</p>
      ${short.length ? `<div class="short" role="alert"><b>สต็อกไม่พอ เปิดรอบไม่ได้</b><ul>${plan.short.map((s) => `<li>PICK-${s.no}: ${esc(s.sku)}${s.lotNo ? ` Lot ${esc(s.lotNo)}` : ''} มี ${qty(s.found)} จาก ${qty(s.wanted)} ${esc(s.uom)}</li>`).join('')}</ul>
        ${short.length < plan.orders.length ? `<button type="button" class="ghost" data-drop>เอา ${esc(short.map((no) => `PICK-${no}`).join(', '))} ออกจากรอบ</button>` : ''}</div>` : ''}
      ${plan.zones.length ? `<p>เดิน <b>${cells} ช่อง</b>${plan.visits > cells ? ` แทน ${plan.visits} ช่องถ้าหยิบทีละใบ` : ''} แบ่งเป็น ${plan.zones.length} โซน</p>
      <div class="rows"><table><thead><tr><th>โซน</th><th class="num">ช่อง</th><th>สินค้า</th><th>ใบเบิก</th></tr></thead><tbody>${plan.zones.map((z) => `<tr><td><b>${esc(z.zone)}</b></td><td class="num">${z.cells}</td>
        <td>${z.goods.map((g) => `<div>${esc(g.sku)} <b>${qty(g.qty)}</b> ${esc(g.uom)}</div>`).join('')}</td><td>${z.orders.map((no) => `PICK-${no}`).join(', ')}</td></tr>`).join('')}</tbody></table></div>` : ''}
      <label>หมายเหตุ <input name="note" maxlength="200" placeholder="ไม่บังคับ เช่น รถเที่ยวบ่าย" value="${esc(note)}"></label>
      <p class="muted">เปิดรอบแล้วของจะถูกจองไว้ให้รอบนี้ ใบเบิกในรอบแก้ไขไม่ได้จนกว่าจะหยิบครบหรือยกเลิกรอบ</p>
      <p class="msg err" role="alert">${esc(error)}</p>
      <div class="dialog-actions"><button type="button" class="ghost" data-close>ปิด</button><button ${short.length ? 'disabled' : ''}>เปิดรอบและจองของ</button></div></form>`;
  };
  plan = await ask();
  draw();
  dialog.addEventListener('close', () => dialog.remove());
  dialog.addEventListener('click', async (e) => {
    if ('close' in e.target.dataset) dialog.close();
    if (!('drop' in e.target.dataset)) return;
    const short = new Set(plan.short.map((s) => s.no));
    for (const o of plan.orders) if (short.has(o.no)) state.chosen.delete(o.id);
    plan.orders = plan.orders.filter((o) => !short.has(o.no));
    render();
    try { plan = await ask(); draw(); } catch (err) { draw(err.message); }
  });
  dialog.addEventListener('submit', async (e) => {
    e.preventDefault();
    e.submitter && (e.submitter.disabled = true);
    try {
      const { no, zones } = await ask({ save: true, plan: plan.key, note: e.target.note.value });
      dialog.close();
      await reload(`เปิด ROUND-${no} แล้ว จองของไว้ ${zones.length} โซน`);
    } catch (err) {
      if (err.details?.key) plan = err.details;
      draw(err.message);
    }
  });
  document.body.append(dialog);
  dialog.showModal();
}

// ───────────────────────── write or edit one ─────────────────────────
function openEditor(order = null) {
  // What was typed lives here, not in the page, so redrawing a line loses nothing.
  const lines = (order?.lines ?? []).map((l) => ({ ...l }));
  const dialog = document.createElement('dialog');
  dialog.className = 'wide';
  dialog.innerHTML = `<form class="form">
    <h2>${order ? `แก้ไข PICK-${order.no}` : 'สร้างใบเบิก'}</h2>
    <div class="row">
      <label>เอกสารอ้างอิง <input name="refDoc" maxlength="60" placeholder="SO-0001 (ไม่บังคับ)" value="${esc(order?.refDoc)}"></label>
      <label>หมายเหตุ <input name="note" maxlength="200" placeholder="ไม่บังคับ" value="${esc(order?.note)}"></label>
    </div>
    <label for="add-sku">สแกนบาร์โค้ด หรือพิมพ์ SKU แล้วกด Enter</label>
    <div class="add-line"><input id="add-sku" list="skus" autocomplete="off" autocapitalize="off" spellcheck="false" enterkeyhint="done"><button type="button" class="ghost" data-add>เพิ่ม</button></div>
    <datalist id="skus">${state.products.map((p) => `<option value="${esc(p.sku)}">${esc(p.name)}</option>`).join('')}</datalist>
    <div id="lines"></div>
    <div id="lots" class="lots" role="listbox" aria-label="Lot เรียงตาม FIFO" popover="manual"></div>
    <p class="msg err" role="alert"></p>
    <div class="dialog-actions"><button type="button" class="ghost" data-close>ปิด</button><button class="ghost" value="save">บันทึก</button><button value="pick">บันทึกและไปหยิบ</button></div>
  </form>`;
  const form = dialog.querySelector('form');
  const scan = dialog.querySelector('#add-sku');
  const list = dialog.querySelector('#lines');
  const complain = (text) => { dialog.querySelector('.msg').textContent = text; };
  const before = () => JSON.stringify([form.refDoc.value, form.note.value, lines, scan.value]);

  const lineRow = (l, i) => {
    const p = productOf(l.sku);
    const units = [...new Set([l.uom, p?.base_uom, ...(p?.uoms ?? [])].filter(Boolean))];
    return `<div class="line" data-i="${i}"><div class="about"><span class="sku">${esc(l.sku)}</span> <span class="small">${esc(p?.name ?? '')}</span><div class="small stock"></div></div>
      <input data-k="qty" type="number" min="0.001" step="any" inputmode="decimal" required value="${esc(l.qty)}" aria-label="จำนวน ${esc(l.sku)}">
      <select data-k="uom" aria-label="หน่วย ${esc(l.sku)}">${units.map((u) => `<option ${u === l.uom ? 'selected' : ''}>${esc(u)}</option>`).join('')}</select>
      <input data-k="lotNo" maxlength="40" placeholder="Lot" title="เว้นว่าง: ระบบเลือก Lot ตาม FIFO" autocomplete="off" role="combobox" aria-expanded="false" aria-controls="lots" value="${esc(l.lotNo)}" aria-label="Lot ของ ${esc(l.sku)}">
      <button type="button" class="remove" aria-label="เอา ${esc(l.sku)} ออก">×</button></div>`;
  };
  // The Lots of each product on the order, fetched once per dialog.
  const lots = new Map();
  function lotsOf(sku) {
    if (!lots.has(sku)) {
      const entry = { lots: null };
      entry.ready = api(`/api/warehouses/${state.warehouse.id}/lots?sku=${encodeURIComponent(sku)}`)
        .then((r) => { entry.lots = r.lots; drawStock(); }, () => lots.delete(sku)); // asked again at the next focus
      lots.set(sku, entry);
    }
    return lots.get(sku);
  }
  const draw = () => { list.innerHTML = lines.map(lineRow).join('') || '<p class="muted">ยังไม่มีรายการ</p>'; drawStock(); };
  /** What this warehouse can give, against everything this order asks of the product. */
  function drawStock() {
    const need = needs(lines);
    for (const row of list.querySelectorAll('.line')) {
      const { sku, lotNo } = lines[row.dataset.i];
      const el = row.querySelector('.stock');
      const unit = productOf(sku)?.base_uom ?? '';
      const known = lotsOf(sku).lots;
      const named = lotNo.trim();
      let short = isShort(sku, need.get(sku));
      let text = `มีให้เบิก ${qty(state.free[sku] ?? 0)} ${unit}`;
      let first = '';
      if (named && known) {
        const free = known.find((l) => l.lotNo === named)?.free ?? 0;
        short ||= needs(lines.filter((l) => l.sku === sku && l.lotNo.trim() === named)).get(sku) > free + 1e-6;
        text = free ? `Lot นี้มีให้เบิก ${qty(free)} ${unit}` : `ไม่มี Lot ${named} ให้เบิก`;
        if (free && known[0].lotNo !== named) first = ` · FIFO ควรออก ${known[0].lotNo} ก่อน`;
      }
      el.className = `small stock ${short || first ? 'warned' : 'muted'}`;
      el.textContent = `${short && !text.startsWith('ไม่มี') ? 'สต็อกไม่พอ ' : ''}${text}${first}`;
    }
  }
  /** Scanning the same thing again counts one more. False when the code names nothing. */
  function add() {
    const code = scan.value.trim();
    if (!code) return true;
    const found = findProduct(state.products, code);
    complain(found ? '' : `ไม่พบบาร์โค้ดหรือ SKU ${code}`);
    if (!found) { scan.select(); return false; }
    const same = lines.find((l) => l.sku === found.product.sku && l.uom === found.uom && !l.lotNo);
    if (same) same.qty = Number(same.qty) + 1; else lines.push({ sku: found.product.sku, qty: 1, uom: found.uom, lotNo: '' });
    scan.value = '';
    draw();
    list.querySelector(`[data-i="${lines.indexOf(same ?? lines.at(-1))}"]`).scrollIntoView({ block: 'nearest' });
    return true;
  }

  lotPicker({
    list, popover: dialog.querySelector('#lots'),
    async lotsFor(row) { const entry = lotsOf(lines[row.dataset.i].sku); await entry.ready; return entry.lots; },
    /** In the line's own unit when that comes out whole. */
    amount(row, free) {
      const line = lines[row.dataset.i], p = productOf(line.sku), packs = free / factorOf(p, line.uom);
      return Number.isInteger(packs) ? `${qty(packs)} ${line.uom}` : `${qty(free)} ${p.base_uom}`;
    },
  });
  scan.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); add(); } });
  dialog.querySelector('[data-add]').addEventListener('click', () => { add(); scan.focus(); });
  list.addEventListener('input', (e) => { lines[e.target.closest('.line').dataset.i][e.target.dataset.k] = e.target.value; complain(''); drawStock(); });
  list.addEventListener('click', (e) => { if (e.target.closest('.remove')) { lines.splice(e.target.closest('.line').dataset.i, 1); draw(); } });
  list.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.defaultPrevented && e.target.matches('input')) { e.preventDefault(); scan.focus(); } });

  const start = before();
  const mayClose = () => before() === start || confirm('ปิดโดยไม่บันทึก?');
  dialog.querySelector('[data-close]').addEventListener('click', () => { if (mayClose()) dialog.close(); });
  dialog.addEventListener('cancel', (e) => { if (!mayClose()) e.preventDefault(); });
  dialog.addEventListener('close', () => dialog.remove());

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const goPick = e.submitter?.value === 'pick';
    if (!add()) return; // something typed but not added yet
    if (lines.length === 0) { complain('ใส่สินค้าอย่างน้อย 1 รายการ'); return scan.focus(); }
    const buttons = dialog.querySelectorAll('.dialog-actions button');
    for (const b of buttons) b.disabled = true;
    try {
      const body = JSON.stringify({ refDoc: form.refDoc.value, note: form.note.value, revision: order?.revision, lines: lines.map(({ sku, qty, uom, lotNo }) => ({ sku, qty, uom, lotNo })) });
      const saved = await api(url(order ? `/${order.id}` : ''), { method: order ? 'PUT' : 'POST', body });
      if (goPick) { location.href = pickUrl(saved.id); return; }
      dialog.close();
      await reload(`บันทึก PICK-${saved.no} แล้ว`);
    } catch (err) {
      complain(err.message);
      for (const b of buttons) b.disabled = false;
    }
  });
  document.body.append(dialog);
  draw();
  dialog.showModal();
  scan.focus();
}

// ───────────────────────── what a closed one took ─────────────────────────
async function openPicked(id) {
  const o = await api(url(`/${id}`));
  const dialog = document.createElement('dialog');
  dialog.className = 'wide';
  dialog.innerHTML = `<h2>PICK-${o.no}${o.refDoc ? ` · ${esc(o.refDoc)}` : ''}</h2>
    <p class="muted">เบิกโดย ${esc(o.closedBy)} เมื่อ ${when(o.closedAt)}</p>${o.note ? `<p>${esc(o.note)}</p>` : ''}
    <div class="rows"><table><thead><tr><th>ช่อง</th><th>SKU</th><th>Lot</th><th class="num">จำนวน</th></tr></thead><tbody>
      ${o.picks.map((p) => `<tr><td>${esc(p.code)}</td><td>${esc(p.sku)}</td><td>${esc(p.lotNo || '–')}</td><td class="num">${qty(p.qty)} ${esc(p.uom)}</td></tr>`).join('')}</tbody></table></div>
    <div class="dialog-actions"><button type="button">ปิด</button></div>`;
  dialog.querySelector('button').addEventListener('click', () => dialog.close());
  dialog.addEventListener('close', () => dialog.remove());
  document.body.append(dialog);
  dialog.showModal();
}

/** Found wrong afterwards, at the packing table or by the customer. It counts against order accuracy on the KPI page. */
function openWrong(o) {
  const dialog = document.createElement('dialog');
  dialog.innerHTML = `<form class="form"><h2>แจ้งหยิบผิด PICK-${o.no}</h2>
    <label>ผิดเรื่องอะไร <select name="kind" required><option value="">เลือก</option>${Object.entries(ERROR_TH).map(([k, name]) => `<option value="${k}" ${k === o.error?.kind ? 'selected' : ''}>${name}</option>`).join('')}</select></label>
    <label>รายละเอียด <input name="note" maxlength="200" value="${esc(o.error?.note)}" placeholder="เช่น ส่งน้ำมันถั่วเหลืองแทนน้ำมันปาล์ม 2 ปี๊บ"></label>
    <p class="muted">ใช้คิดความแม่นยำในหน้า KPI สต็อกไม่เปลี่ยน ถ้ายอดผิดด้วยให้ปรับยอดที่ช่องนั้น</p>
    <p class="msg err" role="alert"></p>
    <div class="dialog-actions">${o.error ? '<button type="button" class="danger" data-clear>ไม่ผิดแล้ว ลบที่แจ้ง</button>' : ''}<button type="button" class="ghost" data-close>ปิด</button><button>บันทึก</button></div></form>`;
  const { kind, note } = dialog.querySelector('form').elements;
  const save = async (body, done) => {
    try {
      await api(url(`/${o.id}/error`), { method: 'PUT', body: JSON.stringify(body) });
      dialog.close();
      await reload(done);
    } catch (e) { dialog.querySelector('.msg').textContent = e.message; }
  };
  kind.addEventListener('change', () => { note.required = kind.value === 'other'; });
  dialog.querySelector('form').addEventListener('submit', (e) => { e.preventDefault(); save({ kind: kind.value, note: note.value }, `แจ้งหยิบผิด PICK-${o.no} แล้ว`); });
  dialog.querySelector('[data-clear]')?.addEventListener('click', () => save({ kind: null }, `ลบที่แจ้งหยิบผิดของ PICK-${o.no} แล้ว`));
  dialog.querySelector('[data-close]').addEventListener('click', () => dialog.close());
  dialog.addEventListener('close', () => dialog.remove());
  document.body.append(dialog);
  dialog.showModal();
}

// ───────────────────────── boot ─────────────────────────
const attempt = (work) => work().catch((e) => say(e.message, false));

document.querySelector('main').addEventListener('click', (e) => {
  const { edit, cancel, look, wrong, cancelRound } = e.target.dataset;
  if (wrong) openWrong(state.closed.find((o) => o.id === wrong));
  if (edit) openEditor(state.open.find((o) => o.id === edit));
  if (look) attempt(() => openPicked(look));
  if (cancelRound) {
    const { no, zones } = state.rounds.find((r) => r.id === cancelRound);
    const begun = zones.some((z) => z.left < z.cells);
    if (confirm(`ยกเลิก ROUND-${no}? ใบที่ยังไม่ได้หยิบกลับไปรอหยิบ${begun ? ' ใบที่หยิบไปบางส่วนปิดเท่าที่หยิบ ส่วนที่เหลือเป็นใบใหม่' : ''}`)) attempt(async () => {
      const done = await api(roundUrl(`/${cancelRound}`), { method: 'DELETE' });
      await reload([`ยกเลิก ROUND-${no} แล้ว`, ...settledText({ ...done, roundClosed: false })].join(' · '));
    });
  }
  if (cancel) {
    const { no } = state.open.find((o) => o.id === cancel);
    if (confirm(`ยกเลิก PICK-${no}? สต็อกไม่เปลี่ยน`)) attempt(async () => { await api(url(`/${cancel}`), { method: 'DELETE' }); await reload(`ยกเลิก PICK-${no} แล้ว`); });
  }
});
document.querySelector('main').addEventListener('change', (e) => {
  const { choose, all } = e.target.dataset;
  if (choose) { if (e.target.checked) state.chosen.add(choose); else state.chosen.delete(choose); }
  if (all !== undefined) {
    state.chosen = new Set(e.target.checked ? state.open.map((o) => o.id) : []);
    for (const box of document.querySelectorAll('[data-choose]')) box.checked = e.target.checked;
  }
  drawChosen();
});
$('#combine').addEventListener('click', () => attempt(openRound));
$('#new').addEventListener('click', () => openEditor());
// Coming back to the page shows how far the pickers are.
document.addEventListener('visibilitychange', () => { if (!document.hidden && state.rounds.length && !document.querySelector('dialog')) attempt(() => reload($('#msg').textContent)); });

/** #new and #edit=<id> come from the 3D page. Used once, so a reload does not open the form again. */
function openFromUrl() {
  const [, what, id] = /^#(new|edit)(?:=(.+))?$/.exec(location.hash) ?? [];
  if (!what || !can('orders')) return;
  history.replaceState(null, '', location.pathname + location.search);
  if (what === 'new') return openEditor();
  const order = state.open.find((o) => o.id === id);
  if (order) openEditor(order); else say('ใบเบิกนี้ปิดไปแล้ว', false);
}

const page = await openPage('orders');
if (page && !page.warehouse) say('บริษัทนี้ยังไม่มีคลังสินค้า เพิ่มคลังในหน้าคลังสินค้าก่อน', false);
else if (page) {
  state.warehouse = page.warehouse;
  $('#import-sap').addEventListener('click', () => openSapImport({ kind: 'orders', ...page, done: reload }));
  attempt(async () => { await reload(); $('#new').disabled = $('#import-sap').disabled = false; openFromUrl(); });
}
