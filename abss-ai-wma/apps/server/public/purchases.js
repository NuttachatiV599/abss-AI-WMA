// Purchase orders: write what should arrive, receive it one delivery at a time, and see what is still to come.

import { $, HELD_TH, api, conditionChip, esc, factorOf, findProduct, fmt } from './common.js';
import { scanCode } from './scanner.js';
import { openSapImport } from './sap-import.js';
import { can, openPage } from './shell.js';
import { pageUrl } from './warehouses.js';

const state = { warehouse: null, manager: false, products: [], open: [], closed: [], order: null };
const url = (path = '') => `/api/warehouses/${state.warehouse.id}/purchases${path}`;
const send = (method, path, body) => api(url(path), { method, body: JSON.stringify(body ?? {}) });
const qty = (n) => Number(n).toLocaleString('th-TH', { maximumFractionDigits: 3 });
const round = (n) => Math.round(n * 1000) / 1000;
const when = (at) => new Date(at).toLocaleString('th-TH', { dateStyle: 'medium', timeStyle: 'short' });
const day = (date) => new Date(`${date}T00:00`).toLocaleDateString('th-TH', { dateStyle: 'medium' });
const say = (text = '', ok = true) => { $('#msg').className = `msg ${ok ? 'ok' : 'err'}`; $('#msg').textContent = text; if (text) $('main').scrollTop = 0; };
const show = (id) => { for (const s of ['list', 'order', 'receive']) $(`#${s}`).hidden = s !== id; $('main').scrollTop = 0; };
const productOf = (sku) => state.products.find((p) => p.sku === sku);

let busy = false;
/** One thing at a time; an error stays on the page until the next step. */
async function work(task) {
  if (busy) return;
  busy = true;
  $('main').inert = true;
  try { await task(); } catch (e) {
    say(e.status ? e.message : 'เชื่อมต่อไม่ได้ ตรวจสัญญาณ แล้วเปิดใบนี้ใหม่ดูก่อนกดซ้ำ', false);
    if (!e.status) console.error(e);
  } finally { busy = false; $('main').inert = false; }
}

// ───────────────────────── the list ─────────────────────────
const STATUS = { open: 'รอรับ', received: 'รับครบ', closed: 'ปิดยอดค้าง', cancelled: 'ยกเลิก' };
const LINES_SHOWN = 4;
const due = (l) => Math.max(0, round(l.ordered - l.arrived));
/** Base units in one of the line's own unit, as they were when the order was written. */
const perUnit = (l) => l.ordered / l.qty;
/** In the line's own unit when that comes out whole. */
const amount = (l, base) => { const n = round(base / perUnit(l)); return Number.isInteger(n) ? `${qty(n)} ${esc(l.uom)}` : `${qty(base)} ${esc(l.baseUom)}`; };
const progress = (o) => {
  const done = o.lines.reduce((sum, l) => sum + Math.min(1, l.arrived / l.ordered), 0) / o.lines.length;
  const some = o.lines.some((l) => l.arrived > 0);
  return `<div class="meter ${done >= 1 ? 'full' : ''}"><i style="width:${done * 100}%"></i></div><div class="small muted">${some ? `รับแล้ว ${fmt(Math.floor(done * 100))}%` : 'ยังไม่ได้รับ'}</div>`;
};
const goods = (o) => `${o.lines.slice(0, LINES_SHOWN).map((l) => `<div>${esc(l.sku)} <b>${qty(l.qty)}</b> ${esc(l.uom)}</div>`).join('')}${o.lines.length > LINES_SHOWN ? `<div class="muted small">และอีก ${o.lines.length - LINES_SHOWN} รายการ</div>` : ''}`;
const doc = (o) => `<button type="button" class="link" data-open="${o.id}">${esc(o.code)}</button><div class="small">${esc(o.supplier ?? '')}</div>`;

async function openList(done = '') {
  if (location.hash) history.replaceState(null, '', location.pathname + location.search);
  Object.assign(state, await api(url()), { order: null });
  const { open, closed } = state;
  $('#list').innerHTML = `
    <div class="page-head"><h2>${open.length ? `รอรับ ${open.length} ใบ` : 'รอรับ'}</h2><div class="page-actions"><button type="button" class="ghost" data-need="purchases" data-sap>นำเข้าจาก SAP</button><button type="button" data-need="purchases" data-new>+ สร้างใบสั่งซื้อ</button></div></div>
    ${open.length ? `<div class="table-wrap"><table class="orders"><thead><tr><th>ใบสั่งซื้อ</th><th>สินค้า</th><th>นัดส่ง</th><th>รับแล้ว</th><th></th></tr></thead><tbody>
      ${open.map((o) => `<tr><td class="doc">${doc(o)}</td><td class="goods">${goods(o)}</td>
        <td>${o.expectedDate ? day(o.expectedDate) : '–'}${o.late ? '<div><span class="chip short-chip">เลยกำหนด</span></div>' : ''}</td><td class="progress">${progress(o)}</td>
        <td class="do"><button type="button" data-need="receive" data-receive="${o.id}">รับของ</button></td></tr>`).join('')}</tbody></table></div>`
      : `<div class="none"><h2>ไม่มีใบสั่งซื้อที่รอรับ</h2><p>${can('purchases') ? 'ใส่สินค้าที่สั่งไว้ พอรถมาถึงก็รับทีละรอบ ระบบบอกว่ายังค้างอะไร' : 'หัวหน้าคลังเป็นคนสร้างใบสั่งซื้อ แล้วใบที่รอรับจะขึ้นที่นี่'}</p></div>`}
    ${closed.length ? `<div class="block"><h2>ปิดแล้ว</h2><div class="table-wrap"><table class="orders"><thead><tr><th>ใบสั่งซื้อ</th><th>สินค้า</th><th>ผล</th><th>ปิดเมื่อ</th></tr></thead><tbody>
      ${closed.map((o) => `<tr><td class="doc">${doc(o)}</td><td class="goods">${goods(o)}</td><td><span class="chip ${o.status === 'received' ? 'picked' : ''}">${STATUS[o.status]}</span></td><td>${when(o.closedAt)}<div class="muted small">${esc(o.closedBy)}</div></td></tr>`).join('')}</tbody></table></div></div>` : ''}`;
  show('list');
  say(done);
}

// ───────────────────────── one order ─────────────────────────
async function openOrder(id, done = '') {
  const o = state.order = await api(url(`/${id}`));
  history.replaceState(null, '', `${location.pathname}${location.search}#${id}`);
  const isOpen = o.status === 'open';
  $('#order').innerHTML = `
    <p><button type="button" class="ghost" data-back>← ทุกใบ</button></p>
    <div class="page-head"><div><h2 class="big">${esc(o.code)} <span class="chip ${o.status === 'received' ? 'picked' : ''}">${STATUS[o.status]}</span>${o.inspect ? '<span class="chip held">ต้องตรวจ QC</span>' : ''}</h2>
      <p class="muted">${[esc(o.supplier ?? ''), o.expectedDate && `นัดส่ง ${day(o.expectedDate)}${o.late ? ' (เลยกำหนด)' : ''}`, esc(o.note ?? '')].filter(Boolean).join(' · ')}</p></div>
      ${isOpen ? `<div class="page-actions">
        <button type="button" class="ghost" data-need="purchases" data-edit>แก้ไข</button>
        ${o.receipts.length ? '<button type="button" class="ghost" data-need="purchases" data-close-rest>ปิดยอดค้าง</button>' : '<button type="button" class="danger" data-need="purchases" data-cancel>ยกเลิกใบ</button>'}
        <button type="button" data-need="receive" data-receive="${o.id}">รับของ</button></div>` : ''}</div>
    <div class="table-wrap"><table class="orders lines"><thead><tr><th>สินค้า</th><th class="num">สั่ง</th><th class="num">มาแล้ว</th><th class="num">${isOpen ? 'ค้างรับ' : 'ไม่ได้มา'}</th><th>สภาพตอนรับ</th></tr></thead><tbody>
      ${o.lines.map((l) => `<tr><td><b class="mono">${esc(l.sku)}</b><div class="muted small">${esc(l.name)}</div></td><td class="num" data-label="สั่ง">${qty(l.qty)} ${esc(l.uom)}</td>
        <td class="num" data-label="มาแล้ว">${amount(l, l.arrived)}</td><td class="num" data-label="ค้าง">${due(l) ? `<b>${amount(l, due(l))}</b>` : '<span class="good">ครบ</span>'}</td>
        <td>${[l.good && `ใช้ได้ ${qty(l.good)}`, l.inspect && `รอตรวจ ${qty(l.inspect)}`, l.damaged && `<span class="damaged">ชำรุด ${qty(l.damaged)}</span>`].filter(Boolean).join(' · ') || '–'}${l.arrived ? ` ${esc(l.baseUom)}` : ''}</td></tr>`).join('')}</tbody></table></div>
    ${o.receipts.length ? `<div class="block"><h2>รับเข้าแล้ว ${o.receipts.length} รอบ</h2>${o.receipts.map((r) => `<div class="card delivery"><p class="plain"><b>${when(r.receivedAt)}</b> <span class="muted">${esc(r.receivedBy)}${r.refDoc ? ` · ใบส่งของ ${esc(r.refDoc)}` : ''}</span></p>
      <table><tbody>${r.goods.map((g) => `<tr><td class="mono">${esc(g.sku)}</td><td>${[g.lotNo && `Lot ${esc(g.lotNo)}`, g.expiryDate && `หมดอายุ ${g.expiryDate}`].filter(Boolean).join(' · ')} ${conditionChip(g.condition)}</td>
        <td><a class="mono" href="${pageUrl('/', state.warehouse)}&q=${encodeURIComponent(g.code)}">${esc(g.code)}</a></td><td class="num">${qty(g.qty)} ${esc(g.uom)}</td></tr>`).join('')}</tbody></table></div>`).join('')}</div>` : ''}`;
  show('order');
  say(done);
}

// ───────────────────────── receive one delivery ─────────────────────────
// What was typed lives in `bay`, not in the page: { rows: [{ line, qty, uom, lotNo, expiryDate, condition, toCode }], refDoc, avoid, plan }
let bay = null;
const newRow = (line, more = {}) => ({ line, qty: '', uom: line.uom, lotNo: '', expiryDate: '', condition: state.order.inspect ? 'qc_pending' : 'good', toCode: '', ...more });
const filled = () => bay.rows.filter((r) => String(r.qty).trim() !== '');
const CONDITION = { good: 'ใช้ได้', qc_pending: HELD_TH.qc_pending, damaged: HELD_TH.damaged };

async function openReceive(id) {
  if (state.order?.id !== id || $('#order').hidden) await openOrder(id);
  if (state.order.status !== 'open') return;
  bay = { rows: state.order.lines.filter((l) => due(l) > 0).map((l) => newRow(l)), refDoc: '', avoid: new Set(), plan: null };
  drawReceive();
  show('receive');
}

const rowHtml = (r) => {
  const i = bay.rows.indexOf(r), p = productOf(r.line.sku), about = esc(r.line.sku);
  const units = [...new Set([r.line.uom, r.line.baseUom, ...(p?.uoms ?? [])])];
  const box = (k, label, attributes) => `<label>${label}<input data-k="${k}" value="${esc(r[k])}" aria-label="${label} ${about}" ${attributes}></label>`;
  return `<div class="arrival ${r.condition}" data-i="${i}">
    ${box('qty', 'จำนวน', 'type="number" min="0.001" step="any" inputmode="decimal"')}
    <label>หน่วย<select data-k="uom" aria-label="หน่วย ${about}">${units.map((u) => `<option ${u === r.uom ? 'selected' : ''}>${esc(u)}</option>`).join('')}</select></label>
    <label>สภาพ<select data-k="condition" aria-label="สภาพ ${about}">${Object.entries(CONDITION).filter(([id]) => id !== 'good' || !state.order.inspect).map(([id, text]) => `<option value="${id}" ${id === r.condition ? 'selected' : ''}>${text}</option>`).join('')}</select></label>
    ${box('lotNo', r.line.lotControl ? 'Lot *' : 'Lot', 'maxlength="40" autocomplete="off"')}
    ${box('expiryDate', r.line.expiryControl ? 'หมดอายุ *' : 'หมดอายุ', 'type="date"')}
    ${box('toCode', 'ช่อง', 'placeholder="ระบบเลือก" autocomplete="off" autocapitalize="characters"')}
    ${bay.rows.filter((x) => x.line === r.line).length > 1 ? `<button type="button" class="remove" data-remove="${i}" aria-label="เอาแถวนี้ของ ${about} ออก">×</button>` : ''}</div>`;
};
function drawReceive() {
  const o = state.order;
  const lines = [...new Set(bay.rows.map((r) => r.line))];
  $('#receive').innerHTML = `
    <p><button type="button" class="ghost" data-leave>← ${esc(o.code)}</button></p>
    <div class="page-head"><div><h2 class="big">รับของ ${esc(o.code)}</h2><p class="muted">${esc(o.supplier ?? '')}${o.inspect ? `${o.supplier ? ' · ' : ''}ใบนี้ต้องตรวจ QC ของจะเบิกไม่ได้จนกว่าจะผ่าน` : ''}</p></div>
      <div class="page-actions"><button type="button" class="ghost" data-scan>สแกนสินค้า</button><button type="button" class="ghost" data-all>มาครบทุกรายการ</button></div></div>
    <form id="bay">
      ${lines.map((l) => `<div class="card arriving" data-sku="${esc(l.sku)}"><div class="top"><div><b class="mono">${esc(l.sku)}</b> <span class="muted">${esc(l.name)}</span></div><div>ค้างรับ <b>${amount(l, due(l))}</b></div></div>
        ${bay.rows.filter((r) => r.line === l).map(rowHtml).join('')}
        <div class="actions"><button type="button" data-full="${l.id}">มาครบ</button><button type="button" data-more="${l.id}">+ อีก Lot</button><button type="button" data-more="${l.id}" data-condition="damaged">+ ของชำรุด</button>${o.inspect ? '' : `<button type="button" data-more="${l.id}" data-condition="qc_pending">+ รอตรวจ</button>`}</div></div>`).join('')}
      <div id="arrival-plan"></div>
      <div class="finish"><label>เลขใบส่งของ <input name="refDoc" maxlength="60" placeholder="ไม่บังคับ" autocomplete="off" value="${esc(bay.refDoc)}"></label><button type="submit"></button></div>
    </form>`;
  drawPlan();
}
function drawPlan() {
  const { plan } = bay;
  $('#bay [type="submit"]').textContent = plan ? 'ยืนยันรับเข้าตามนี้' : 'ดูช่องวาง';
  $('#arrival-plan').innerHTML = !plan ? '' : `<div class="card"><h2>วางตามนี้</h2><table class="put"><tbody>${plan.rows.flatMap((r) => r.cells.map((c, i) => `<tr>
      <td>${i ? '' : `<b class="mono">${esc(r.sku)}</b> ${conditionChip(r.condition)}<div class="muted small">${r.lotNo ? `Lot ${esc(r.lotNo)}` : ''}</div>${r.expired ? '<div class="small damaged">หมดอายุแล้ว จะไม่ถูกเลือกตอนเบิก</div>' : ''}`}</td>
      <td><b class="mono">${esc(c.code)}</b>${c.capacity ? `<div class="muted small">หลังวาง ${qty(c.after)}/${qty(c.capacity)} ${esc(c.capacityUom)}</div>` : ''}</td>
      <td class="num">${qty(c.qty)} ${esc(r.uom)}</td><td class="num">${c.capacity ? `<button type="button" class="ghost skip" data-skip="${c.locationId}" aria-label="ข้าม ${esc(c.code)} หาช่องอื่น">ข้าม</button>` : ''}</td></tr>`)).join('')}</tbody></table>
    <p class="plain ${plan.complete ? 'good' : 'muted'}">${plan.complete ? 'รอบนี้ครบทั้งใบ ใบสั่งซื้อจะปิดเอง' : 'รับรอบนี้แล้วยังมีของค้างรับ ใบจะเปิดรอรอบถัดไป'}</p></div>`;
}
const dropPlan = () => { if (bay.plan) { bay.plan = null; drawPlan(); } };

async function submitReceive() {
  const rows = filled().map(({ line, ...r }) => ({ lineId: line.id, ...r }));
  if (rows.length === 0) throw Object.assign(new Error('ใส่จำนวนที่มาถึงอย่างน้อย 1 รายการ'), { status: 400 });
  const { id } = state.order;
  const ask = (more) => send('POST', `/${id}/receive`, { rows, refDoc: bay.refDoc, avoid: [...bay.avoid], ...more });
  if (!bay.plan) {
    bay.plan = await ask();
    say();
    drawPlan();
    $('#arrival-plan').scrollIntoView({ block: 'nearest' });
    return;
  }
  try {
    const { complete } = await ask({ save: true, plan: bay.plan.key });
    const held = rows.some((r) => r.condition === 'qc_pending') ? ' ของที่รอตรวจอยู่ในหน้าตรวจ QC' : '';
    await openOrder(id, `รับเข้าแล้ว ${rows.length} รายการ${complete ? ' ครบทั้งใบ' : ''}${held}`);
  } catch (e) {
    if (e.details?.key) bay.plan = e.details; else if (e.status) bay.plan = null; // the new plan is on the screen beside the message
    drawPlan();
    throw e;
  }
}

/** A scan leads to the goods on the order; it does not count them. */
async function scanGoods() {
  const code = await scanCode('สแกนสินค้าที่มาถึง');
  if (!code) return;
  const found = findProduct(state.products, code);
  const row = found && bay.rows.find((r) => r.line.sku === found.product.sku);
  if (!row) return say(found ? `${found.product.sku} ไม่อยู่ในยอดค้างรับของใบนี้` : `ไม่พบบาร์โค้ดหรือ SKU ${code}`, false);
  say();
  if (row.qty === '') row.uom = found.uom;
  drawReceive();
  const box = document.querySelector(`[data-i="${bay.rows.indexOf(row)}"] [data-k="qty"]`);
  box.scrollIntoView({ block: 'center' });
  box.focus();
}

$('#receive').addEventListener('input', (e) => {
  if (e.target.name === 'refDoc') { bay.refDoc = e.target.value; return; } // it changes no cell
  const row = bay.rows[e.target.closest('[data-i]').dataset.i];
  row[e.target.dataset.k] = e.target.value;
  if (e.target.dataset.k === 'condition') e.target.closest('.arrival').className = `arrival ${row.condition}`;
  bay.avoid.clear();
  dropPlan();
});
$('#receive').addEventListener('submit', (e) => { e.preventDefault(); work(submitReceive); });

/** What of the line no row accounts for yet, in base units. */
const missing = (line) => due(line) - bay.rows.filter((r) => r.line === line && r.qty !== '').reduce((sum, r) => {
  const p = productOf(line.sku);
  return sum + Number(r.qty) * (r.uom === line.uom ? perUnit(line) : (p && factorOf(p, r.uom)) ?? 1);
}, 0);
/** Puts what is missing in the first empty row, in the line's unit when that comes out whole. */
function fill(line) {
  const row = bay.rows.find((r) => r.line === line && r.qty === '');
  const left = round(missing(line));
  if (!row || left <= 0) return;
  const packs = round(left / perUnit(line));
  [row.qty, row.uom] = Number.isInteger(packs) ? [packs, line.uom] : [left, line.baseUom];
}

// ───────────────────────── write or edit one ─────────────────────────
function openEditor(order = null) {
  const lines = (order?.lines ?? []).map(({ sku, qty, uom, arrived, baseUom }) => ({ sku, qty, uom, arrived, baseUom }));
  const dialog = document.createElement('dialog');
  dialog.className = 'wide';
  dialog.innerHTML = `<form class="form">
    <h2>${order ? `แก้ไข ${esc(order.code)}` : 'สร้างใบสั่งซื้อ'}</h2>
    <div class="row"><label>เลขที่ใบสั่งซื้อ <input name="code" maxlength="60" required autocomplete="off" placeholder="PO-0001" value="${esc(order?.code)}"></label>
      <label>ผู้ขาย <input name="supplier" maxlength="120" list="suppliers" placeholder="ไม่บังคับ" value="${esc(order?.supplier)}"></label></div>
    <div class="row"><label>วันที่นัดส่ง <input name="expectedDate" type="date" value="${esc(order?.expectedDate)}"></label>
      <label>หมายเหตุ <input name="note" maxlength="200" placeholder="ไม่บังคับ" value="${esc(order?.note)}"></label></div>
    <label class="check"><input name="inspect" type="checkbox" ${order?.inspect ? 'checked' : ''}> ต้องตรวจ QC ก่อน ของทั้งใบเบิกไม่ได้จนกว่าจะผ่าน</label>
    <label for="add-sku">สแกนบาร์โค้ด หรือพิมพ์ SKU แล้วกด Enter</label>
    <div class="add-line"><input id="add-sku" list="skus" autocomplete="off" autocapitalize="off" spellcheck="false" enterkeyhint="done"><button type="button" class="ghost" data-add>เพิ่ม</button></div>
    <datalist id="skus">${state.products.map((p) => `<option value="${esc(p.sku)}">${esc(p.name)}</option>`).join('')}</datalist>
    <datalist id="suppliers">${[...new Set([...state.open, ...state.closed].map((o) => o.supplier).filter(Boolean))].map((s) => `<option value="${esc(s)}">`).join('')}</datalist>
    <div id="lines"></div>
    <p class="msg err" role="alert"></p>
    <div class="dialog-actions"><button type="button" class="ghost" data-close>ปิด</button><button>บันทึก</button></div>
  </form>`;
  const form = dialog.querySelector('form'), scan = dialog.querySelector('#add-sku'), list = dialog.querySelector('#lines');
  const complain = (text) => { dialog.querySelector('.msg').textContent = text; };
  const typed = () => JSON.stringify([...new FormData(form)].concat(lines, scan.value));

  const draw = () => {
    list.innerHTML = lines.map((l, i) => {
      const p = productOf(l.sku);
      const units = l.arrived ? [l.uom] : [...new Set([l.uom, p?.base_uom, ...(p?.uoms ?? [])].filter(Boolean))];
      return `<div class="line no-lot" data-i="${i}"><div class="about"><span class="sku">${esc(l.sku)}</span> <span class="small">${esc(p?.name ?? '')}</span>${l.arrived ? `<div class="small muted">รับแล้ว ${qty(l.arrived)} ${esc(l.baseUom)}</div>` : ''}</div>
        <input data-k="qty" type="number" min="0.001" step="any" inputmode="decimal" required value="${esc(l.qty)}" aria-label="จำนวน ${esc(l.sku)}">
        <select data-k="uom" aria-label="หน่วย ${esc(l.sku)}">${units.map((u) => `<option ${u === l.uom ? 'selected' : ''}>${esc(u)}</option>`).join('')}</select>
        ${l.arrived ? '<span></span>' : `<button type="button" class="remove" aria-label="เอา ${esc(l.sku)} ออก">×</button>`}</div>`;
    }).join('') || '<p class="muted">ยังไม่มีรายการ</p>';
  };
  /** Scanning the same thing again counts one more. False when the code names nothing. */
  function add() {
    const code = scan.value.trim();
    if (!code) return true;
    const found = findProduct(state.products, code);
    complain(found ? '' : `ไม่พบบาร์โค้ดหรือ SKU ${code}`);
    if (!found) { scan.select(); return false; }
    const same = lines.find((l) => l.sku === found.product.sku && l.uom === found.uom);
    if (same) same.qty = Number(same.qty) + 1; else lines.push({ sku: found.product.sku, qty: 1, uom: found.uom });
    scan.value = '';
    draw();
    list.querySelector(`[data-i="${lines.indexOf(same ?? lines.at(-1))}"]`).scrollIntoView({ block: 'nearest' });
    return true;
  }
  scan.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); add(); } });
  dialog.querySelector('[data-add]').addEventListener('click', () => { add(); scan.focus(); });
  list.addEventListener('input', (e) => { lines[e.target.closest('.line').dataset.i][e.target.dataset.k] = e.target.value; complain(''); });
  list.addEventListener('click', (e) => { if (e.target.closest('.remove')) { lines.splice(e.target.closest('.line').dataset.i, 1); draw(); } });
  list.addEventListener('keydown', (e) => { if (e.key === 'Enter' && e.target.matches('input')) { e.preventDefault(); scan.focus(); } });

  draw();
  const start = typed();
  const mayClose = () => typed() === start || confirm('ปิดโดยไม่บันทึก?');
  dialog.querySelector('[data-close]').addEventListener('click', () => { if (mayClose()) dialog.close(); });
  dialog.addEventListener('cancel', (e) => { if (!mayClose()) e.preventDefault(); });
  dialog.addEventListener('close', () => dialog.remove());
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!add()) return; // something typed but not added yet
    if (lines.length === 0) { complain('ใส่สินค้าอย่างน้อย 1 รายการ'); return scan.focus(); }
    const button = dialog.querySelector('.dialog-actions button:last-child');
    button.disabled = true;
    try {
      const saved = await send(order ? 'PUT' : 'POST', order ? `/${order.id}` : '', {
        code: form.code.value, supplier: form.supplier.value, expectedDate: form.expectedDate.value, note: form.note.value, inspect: form.inspect.checked,
        revision: order?.revision, lines: lines.map(({ sku, qty, uom }) => ({ sku, qty, uom })),
      });
      dialog.close();
      work(() => openOrder(saved.id, `บันทึก ${saved.code} แล้ว`));
    } catch (err) { complain(err.message); button.disabled = false; }
  });
  document.body.append(dialog);
  dialog.showModal();
  (order ? scan : form.code).focus();
}

// ───────────────────────── presses ─────────────────────────
$('main').addEventListener('click', (e) => {
  const d = e.target.closest('button')?.dataset;
  if (!d) return;
  const o = state.order;
  if ('new' in d) return openEditor();
  if ('edit' in d) return openEditor(o);
  if ('back' in d) return work(() => openList());
  if (d.open) return work(() => openOrder(d.open));
  if (d.receive) return work(() => openReceive(d.receive));
  if ('cancel' in d) return void (confirm(`ยกเลิก ${o.code}? สต็อกไม่เปลี่ยน`) && work(async () => { await send('DELETE', `/${o.id}`); await openList(`ยกเลิก ${o.code} แล้ว`); }));
  if ('closeRest' in d) return void (confirm(`ปิดยอดค้างของ ${o.code}? ของที่ยังไม่มาจะไม่รอแล้ว`) && work(async () => { await send('POST', `/${o.id}/close`, { revision: o.revision }); await openOrder(o.id, `ปิด ${o.code} แล้ว`); }));
  // while receiving
  if ('leave' in d) return void ((filled().length === 0 || confirm('ออกโดยไม่รับของรอบนี้?')) && work(() => openOrder(o.id)));
  if ('scan' in d) return work(scanGoods);
  if (d.skip) { bay.avoid.add(d.skip); bay.plan = null; return work(submitReceive); }
  if (d.remove) bay.rows.splice(d.remove, 1);
  else if ('all' in d) for (const line of new Set(bay.rows.map((r) => r.line))) fill(line);
  else if (d.full) fill(bay.rows.find((r) => r.line.id === d.full).line);
  else if (d.more) {
    const last = bay.rows.findLastIndex((r) => r.line.id === d.more), { line, lotNo, expiryDate, uom } = bay.rows[last];
    // damaged cans are of the Lot above and counted one by one; another Lot is not
    bay.rows.splice(last + 1, 0, newRow(line, d.condition ? { condition: d.condition, lotNo, expiryDate, uom: d.condition === 'damaged' ? line.baseUom : uom } : { uom }));
  } else return;
  bay.plan = null;
  drawReceive();
  if (d.more) document.querySelector(`[data-i="${bay.rows.findLastIndex((r) => r.line.id === d.more)}"] input`).focus();
});

const page = await openPage('purchases', { beforeLeave: async () => { if (bay && !$('#receive').hidden && filled().length > 0 && !confirm('ออกโดยไม่รับของรอบนี้?')) throw new Error('stay'); } });
if (page && !page.warehouse) say('บริษัทนี้ยังไม่มีคลังสินค้า เพิ่มคลังในหน้าคลังสินค้าก่อน', false);
else if (page) {
  state.warehouse = page.warehouse;
  const wanted = location.hash.slice(1);
  $('#list').addEventListener('click', (e) => { if (e.target.closest('[data-sap]')) openSapImport({ kind: 'purchases', ...page, done: openList }); });
  work(async () => {
    state.products = await api('/api/products');
    await openList();
    if (wanted) await openOrder(wanted);
  });
}
