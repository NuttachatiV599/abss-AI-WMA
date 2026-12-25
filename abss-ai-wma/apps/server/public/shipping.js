// Packing and shipping: what was picked goes into packages, scanned one by one; packed orders wait for a truck; a carrier
// takes them away. Labels and delivery notes are printed by shipping-print.js.

import { $, api, esc, factorOf, findProduct, fmt } from './common.js';
import { countKinds, divide, goodsWeight, KIND_TH, leftOf, MAX_PACKAGES, packageCode, putIn } from './packing.js';
import { scanCode } from './scanner.js';
import { can, openPage } from './shell.js';
import { pageUrl } from './warehouses.js';

const state = { warehouse: null, manager: false, products: [], toPack: [], packed: [], notShipped: [], shipments: [], recipients: [], carriers: [], chosen: new Set() };
const url = (path) => `/api/warehouses/${state.warehouse.id}/${path}`;
const send = (method, path, body) => api(path, { method, body: JSON.stringify(body) });
const when = (at) => new Date(at).toLocaleString('th-TH', { dateStyle: 'medium', timeStyle: 'short' });
/** `html` is trusted; escape what people typed. */
const say = (html = '', ok = true) => { $('#msg').className = `msg ${ok ? 'ok' : 'err'}`; $('#msg').innerHTML = html; if (html) $('main').scrollTop = 0; };
const attempt = (work) => work().catch((e) => say(esc(e.message), false));
const printUrl = (what, ids) => `${pageUrl('/shipping-print.html', state.warehouse)}&${what}=${[ids].flat().join(',')}`;
const printLink = (what, ids, text, kind = 'button ghost') => `<a class="${kind}" target="_blank" href="${printUrl(what, ids)}">${text}</a>`;
const carrierOptions = (chosen) => state.carriers.filter((c) => c.active || c.id === chosen)
  .map((c) => `<option value="${c.id}" ${c.id === chosen ? 'selected' : ''}>${esc(c.name)}</option>`).join('');
const CAMERA = '<svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M4 8V5a1 1 0 0 1 1-1h3M16 4h3a1 1 0 0 1 1 1v3M20 16v3a1 1 0 0 1-1 1h-3M8 20H5a1 1 0 0 1-1-1v-3M8 8.5v7M12 8.5v7M16 8.5v7"/></svg>';

// ───────────────────────── the lists ─────────────────────────
const GOODS_SHOWN = 4;
const goods = (o) => o.goods.slice(0, GOODS_SHOWN).map((g) => `<div>${esc(g.sku)} <b>${fmt(g.qty)}</b> ${esc(g.uom)}</div>`).join('')
  + (o.goods.length > GOODS_SHOWN ? `<div class="muted small">และอีก ${o.goods.length - GOODS_SHOWN} รายการ</div>` : '');
const doc = (o) => `<td class="doc"><b>PICK-${o.no}</b>${o.refDoc ? `<div>${esc(o.refDoc)}</div>` : ''}${o.restOfNo ? `<div class="muted small">ส่วนที่ขาดของ PICK-${o.restOfNo}</div>` : ''}</td>`;
const table = (heads, rows) => `<div class="table-wrap"><table class="orders"><thead><tr>${heads.map((h) => (h === null ? '<th class="tick"><input type="checkbox" data-all aria-label="เลือกทุกใบ"></th>' : `<th>${h}</th>`)).join('')}</tr></thead><tbody>${rows.join('')}</tbody></table></div>`;
const carrierName = (id) => state.carriers.find((c) => c.id === id)?.name ?? '';

function render() {
  const { toPack, packed, shipments, notShipped } = state;
  $('#lists').innerHTML = `
    <section class="block"><div class="page-head"><h2>รอแพ็ก${toPack.length ? ` ${toPack.length} ใบ` : ''}</h2><div class="page-actions"><button type="button" class="ghost" data-carriers>ขนส่ง</button></div></div>
      ${toPack.length ? table(['ใบเบิก', 'ของที่หยิบมา', 'หมายเหตุ', 'หยิบเสร็จ', ''], toPack.map((o) => `<tr>${doc(o)}<td class="goods">${goods(o)}</td>
        <td>${esc(o.note ?? '')}</td><td>${when(o.pickedAt)}</td>
        <td class="do"><button type="button" data-need="ship" data-pack="${o.id}">${o.packages.length ? 'แพ็กต่อ' : 'แพ็ก'}</button> <button type="button" class="ghost" data-need="ship" data-skip="${o.id}">ไม่ต้องส่ง</button></td></tr>`))
      : '<div class="none"><h2>ไม่มีใบเบิกที่รอแพ็ก</h2><p>ใบเบิกที่หยิบครบแล้วจะขึ้นที่นี่</p></div>'}</section>
    <section class="block" ${packed.length ? '' : 'hidden'}><div class="page-head"><h2>แพ็กแล้ว รอขึ้นรถ ${packed.length} ใบ</h2><div class="page-actions"><button type="button" data-need="ship" id="ship">ส่งขึ้นรถ</button></div></div>
      ${table([null, 'ใบเบิก', 'ผู้รับ', 'จำนวนชิ้น', 'ขนส่งที่ตั้งไว้', ''], packed.map((o) => `<tr><td class="tick"><input type="checkbox" data-choose="${o.id}" ${state.chosen.has(o.id) ? 'checked' : ''} aria-label="เลือก PICK-${o.no}"></td>${doc(o)}
        <td class="who-to"><b>${esc(o.recipient)}</b><div class="muted small">${esc(o.address ?? '')}</div></td>
        <td><b>${fmt(o.packages.length)}</b> ชิ้น<div class="muted small">${countKinds(o.packages)}</div></td><td>${esc(carrierName(o.carrierId) || '–')}</td>
        <td class="do">${printLink('labels', o.id, 'พิมพ์ป้าย')} <button type="button" class="ghost" data-need="ship" data-reopen="${o.id}">แก้การแพ็ก</button></td></tr>`))}</section>
    <section class="block" ${shipments.length ? '' : 'hidden'}><h2>ส่งออกแล้ว</h2>
      ${table(['เที่ยวส่ง', 'ขนส่ง', 'เลขติดตาม', 'ใบเบิก', ''], shipments.map((s) => `<tr><td class="doc"><b>SHIP-${s.no}</b><div class="muted small">${when(s.shippedAt)}</div></td>
        <td><b>${esc(s.carrier)}</b>${s.carrierPhone ? `<div class="small">โทร ${esc(s.carrierPhone)}</div>` : ''}<div class="muted small">${esc([s.plate, s.driver].filter(Boolean).join(' · '))}</div></td>
        <td>${tracking(s)}</td><td>${s.orders.map((o) => `<div>PICK-${o.no}${o.refDoc ? ` ${esc(o.refDoc)}` : ''} <span class="muted">${esc(o.recipient)} · ${fmt(o.packages)} ชิ้น</span></div>`).join('')}</td>
        <td class="do">${printLink('note', s.id, 'ใบส่งสินค้า')} <button type="button" class="ghost" data-need="ship" data-truck="${s.id}">แก้ไข</button> <button type="button" class="danger" data-need="ship_manage" data-unship="${s.id}">ยกเลิก</button></td></tr>`))}</section>
    <details class="block" ${notShipped.length ? '' : 'hidden'}><summary>ไม่ต้องส่ง ${notShipped.length} ใบ</summary>
      ${table(['ใบเบิก', 'ของที่หยิบมา', 'โดย', ''], notShipped.map((o) => `<tr>${doc(o)}<td class="goods">${goods(o)}</td><td>${esc(o.updatedBy)}<div class="muted small">${when(o.updatedAt)}</div></td>
        <td class="do"><button type="button" class="ghost" data-need="ship" data-unskip="${o.id}">นำกลับมาแพ็ก</button></td></tr>`))}</details>`;
  drawChosen();
}
function tracking(s) {
  if (!s.trackingNo) return `<button type="button" class="ghost add-tracking" data-need="ship" data-truck="${s.id}">ใส่เลขติดตาม</button>`;
  if (!s.trackingUrl) return esc(s.trackingNo);
  return `<a target="_blank" rel="noopener noreferrer" href="${esc(s.trackingUrl.replaceAll('{no}', encodeURIComponent(s.trackingNo)))}">${esc(s.trackingNo)}</a>`;
}
function drawChosen() {
  const n = state.chosen.size;
  $('#ship').disabled = n === 0;
  $('#ship').textContent = n ? `ส่งขึ้นรถ (${n} ใบ)` : 'ส่งขึ้นรถ';
  const all = $('[data-all]');
  Object.assign(all, { checked: n > 0 && n === state.packed.length, indeterminate: n > 0 && n < state.packed.length });
}

async function reload(done = '') {
  Object.assign(state, await api(url('shipping')));
  state.chosen = new Set(state.packed.map((o) => o.id).filter((id) => state.chosen.has(id)));
  render();
  say(done);
}

// ───────────────────────── packing one order ─────────────────────────
// `work` is the order being packed: what the page shows is drawn from it, and typing goes into it at once.
let work = null;
const form = $('#packing');
const snapshot = () => JSON.stringify([work.recipient, work.phone, work.address, work.carrierId, work.packages]);
const dirty = () => work !== null && snapshot() !== work.saved;

async function openPacking(id) {
  const o = await api(url(`packings/${id}`));
  if (o.status !== 'none' && o.status !== 'open') return reload(`PICK-${o.no} ${o.status === 'packed' ? 'แพ็กเสร็จแล้ว' : 'ตั้งไว้ว่าไม่ต้องส่ง'}`);
  work = { ...o, recipient: o.recipient ?? '', phone: o.phone ?? '', address: o.address ?? '', carrierId: o.carrierId ?? '', at: 0,
    packages: o.packages.map((p) => ({ kind: p.kind, weightKg: p.weightKg ?? '', lines: p.lines.map(({ sku, qty }) => ({ sku, qty })) })) };
  if (work.packages.length === 0) work.packages.push({ kind: 'box', weightKg: '', lines: [] });
  work.at = work.packages.length - 1;
  work.saved = snapshot();
  form.innerHTML = `
    <div class="page-head"><div><h2 class="big">แพ็ก PICK-${o.no}${o.refDoc ? ` · ${esc(o.refDoc)}` : ''}</h2>${o.note ? `<p>${esc(o.note)}</p>` : ''}</div>
      <div class="page-actions"><button type="button" class="ghost" data-back>กลับ</button></div></div>
    <div class="bench">
      <section class="card"><h2>ของที่หยิบมา</h2>
        <label for="scan-code" class="muted small">สแกนสินค้าทีละชิ้นหรือทีละแพ็ก เข้า<span id="into"></span></label>
        <div class="add-line"><input id="scan-code" autocapitalize="off" spellcheck="false" enterkeyhint="done" placeholder="บาร์โค้ด หรือ SKU"><button type="button" class="ghost" data-add>ใส่</button><button type="button" class="ghost camera" data-camera aria-label="สแกนด้วยกล้อง">${CAMERA}</button></div>
        <p id="scan-msg" class="msg" role="status"></p><div id="goods"></div></section>
      <section class="card"><div class="packages-head"><h2 id="packages-title"></h2><button type="button" class="ghost" data-new>+ เพิ่มชิ้น</button></div><div id="packages"></div></section>
      <section class="card form to-whom"><h2>ส่งถึง</h2>
        <label>ชื่อผู้รับ <input name="recipient" list="recipients" maxlength="160" value="${esc(work.recipient)}"></label>
        <datalist id="recipients">${state.recipients.map((r) => `<option value="${esc(r.recipient)}">${esc(r.address ?? '')}</option>`).join('')}</datalist>
        <label>เบอร์โทร <input name="phone" type="tel" maxlength="60" value="${esc(work.phone)}"></label>
        <label class="wide">ที่อยู่ <textarea name="address" rows="2" maxlength="400">${esc(work.address)}</textarea></label>
        <label>ขนส่ง <select name="carrierId"><option value="">เลือกตอนส่งขึ้นรถ</option>${carrierOptions(work.carrierId)}</select></label></section>
    </div>
    <div class="finish"><p id="finish-msg" class="msg err" role="alert"></p><button type="button" class="ghost" data-save>บันทึกไว้ก่อน</button><button>แพ็กเสร็จ</button></div>`;
  $('#lists').hidden = true;
  form.hidden = false;
  say();
  drawWork();
  if (matchMedia('(pointer: fine)').matches) $('#scan-code').focus();
}

const nameOf = (i) => `${KIND_TH[work.packages[i].kind] === KIND_TH.loose ? 'ชิ้น' : KIND_TH[work.packages[i].kind]}ที่ ${i + 1}`;
function drawWork() {
  drawGoods();
  $('#packages-title').textContent = `แพ็กเป็น ${fmt(work.packages.length)} ชิ้น`;
  $('#packages').innerHTML = work.packages.map((p, i) => {
    const weight = goodsWeight(work.goods, p);
    return `<article class="package ${i === work.at ? 'current' : ''}" data-i="${i}">
      <div class="package-head"><button type="button" class="link" data-into aria-pressed="${i === work.at}">ชิ้นที่ ${i + 1}</button>
        <select data-k="kind" aria-label="ชนิดของชิ้นที่ ${i + 1}">${Object.entries(KIND_TH).map(([k, name]) => `<option value="${k}" ${k === p.kind ? 'selected' : ''}>${name}</option>`).join('')}</select>
        <span class="weight"><input data-k="weightKg" type="number" min="0.01" step="any" inputmode="decimal" value="${esc(p.weightKg)}" placeholder="${weight ? `ของ ${fmt(weight)}` : 'น้ำหนัก'}" aria-label="น้ำหนักชิ้นที่ ${i + 1} (กก.)"> กก.</span>
        <button type="button" class="remove" data-drop aria-label="เอาชิ้นที่ ${i + 1} ออก">×</button></div>
      ${p.lines.map((l, k) => `<div class="packed-line" data-line="${k}"><span>${esc(l.sku)}</span><input data-k="qty" type="number" min="0.001" step="any" inputmode="decimal" value="${esc(l.qty)}" aria-label="จำนวน ${esc(l.sku)} ในชิ้นที่ ${i + 1}"><span class="muted">${esc(work.goods.find((g) => g.sku === l.sku)?.uom ?? '')}</span>
        <button type="button" class="remove" data-out aria-label="เอา ${esc(l.sku)} ออกจากชิ้นที่ ${i + 1}">×</button></div>`).join('') || '<p class="muted small">ยังว่าง</p>'}</article>`;
  }).join('');
}
/** Only the left side, so a number being typed on the right keeps its cursor. */
function drawGoods() {
  $('#into').textContent = nameOf(work.at);
  const typed = Object.fromEntries([...document.querySelectorAll('#goods [data-per]')].map((el) => [el.dataset.per, el.value]));
  $('#goods').innerHTML = work.goods.map((g) => {
    const left = leftOf(work.goods, work.packages, g.sku);
    const packs = state.products.find((p) => p.sku === g.sku)?.packs ?? [];
    return `<div class="to-pack ${left === 0 ? 'all-in' : ''}" data-sku="${esc(g.sku)}"><div class="top"><div><b class="mono">${esc(g.sku)}</b> <span class="small">${esc(g.name)}</span></div>
      <div class="num ${left < 0 ? 'over' : ''}">${left === 0 ? `ครบ ${fmt(g.qty)} ${esc(g.uom)}` : left < 0 ? `เกิน ${fmt(-left)} ${esc(g.uom)}` : `เหลือ ${fmt(left)} จาก ${fmt(g.qty)} ${esc(g.uom)}`}</div></div>
      ${left > 0 ? `<div class="put"><button type="button" class="ghost" data-rest>ใส่ที่เหลือทั้งหมด</button>
        <span class="divide">แบ่งชิ้นละ <input data-per="${esc(g.sku)}" type="number" min="0.001" step="any" inputmode="decimal" value="${esc(typed[g.sku] ?? packs.findLast((k) => k.factor > 1 && k.factor <= left)?.factor ?? '')}" aria-label="จำนวน ${esc(g.sku)} ต่อชิ้น"> ${esc(g.uom)}
        <button type="button" class="ghost" data-divide="box">กล่อง</button><button type="button" class="ghost" data-divide="pallet">พาเลท</button></span></div>` : ''}</div>`;
  }).join('');
}

const scanSay = (text, ok) => { $('#scan-msg').className = `msg ${ok ? 'ok' : 'err'}`; $('#scan-msg').textContent = text; };
/** One scan puts one unit (or the whole pack the barcode names) into the current package. */
function addScanned(code) {
  if (!code) return;
  const found = findProduct(state.products, code);
  $('#scan-code').value = '';
  if (!found) return scanSay(`ไม่พบบาร์โค้ดหรือ SKU ${code}`, false);
  const { sku } = found.product;
  const item = work.goods.find((g) => g.sku === sku);
  if (!item) return scanSay(`${sku} ไม่อยู่ในใบเบิกนี้ อย่าใส่ลงกล่อง`, false);
  const qty = factorOf(found.product, found.uom), left = leftOf(work.goods, work.packages, sku);
  if (left <= 0) return scanSay(`${sku} แพ็กครบแล้ว ชิ้นนี้เกินจากที่หยิบมา`, false);
  if (qty > left) return scanSay(`${sku} เหลือให้แพ็ก ${fmt(left)} ${item.uom} แต่ 1 ${found.uom} มี ${fmt(qty)}`, false);
  putIn(work.packages[work.at], sku, qty);
  drawWork();
  scanSay(`ใส่ ${sku} ${fmt(qty)} ${item.uom} ลง${nameOf(work.at)} แล้ว เหลือ ${fmt(left - qty)}`, true);
}

async function save(done) {
  const { status, revision } = await send('PUT', url(`packings/${work.id}`), {
    revision: work.revision, recipient: work.recipient, phone: work.phone, address: work.address, carrierId: work.carrierId || null, packages: work.packages, done });
  Object.assign(work, { status, revision, saved: snapshot() });
}
function closePacking() {
  work = null;
  form.hidden = true;
  form.innerHTML = '';
  $('#lists').hidden = false;
}
const finishSay = (text) => { $('#finish-msg').textContent = text; };

form.addEventListener('keydown', (e) => {
  if (e.key !== 'Enter' || e.target.matches('textarea, button')) return;
  e.preventDefault(); // Enter ends a scan or a number; it never finishes the order
  if (e.target.id === 'scan-code') addScanned(e.target.value.trim());
});
form.addEventListener('input', (e) => {
  const { name, value, dataset } = e.target;
  finishSay('');
  if (name) {
    work[name] = value;
    // someone shipped to before: the rest is filled in, but never over what was typed
    const known = name === 'recipient' && state.recipients.find((r) => r.recipient === value);
    if (known) for (const k of ['phone', 'address']) if (!work[k]) form.elements[k].value = work[k] = known[k] ?? '';
  }
  const i = e.target.closest('.package')?.dataset.i;
  if (i === undefined || !dataset.k) return;
  if (dataset.k !== 'qty') work.packages[i][dataset.k] = value;
  else work.packages[i].lines[e.target.closest('[data-line]').dataset.line].qty = value;
  drawGoods();
});
form.addEventListener('click', (e) => {
  const button = e.target.closest('button');
  const i = e.target.closest('.package')?.dataset.i;
  if (!button) return;
  const { dataset } = button;
  const sku = e.target.closest('[data-sku]')?.dataset.sku;
  finishSay('');
  if ('add' in dataset) addScanned($('#scan-code').value.trim());
  if ('camera' in dataset) scanCode(`สแกนสินค้าเข้า${nameOf(work.at)}`).then(addScanned);
  if ('new' in dataset && work.packages.length < MAX_PACKAGES) { work.at = work.packages.push({ kind: work.packages.at(-1)?.kind ?? 'box', weightKg: '', lines: [] }) - 1; drawWork(); $('.package.current').scrollIntoView({ block: 'nearest' }); }
  if ('into' in dataset) { work.at = Number(i); drawWork(); }
  if ('drop' in dataset) {
    work.packages.splice(i, 1);
    if (work.packages.length === 0) work.packages.push({ kind: 'box', weightKg: '', lines: [] });
    work.at = Math.min(work.at > i ? work.at - 1 : work.at, work.packages.length - 1);
    drawWork();
  }
  if ('out' in dataset) { work.packages[i].lines.splice(button.closest('[data-line]').dataset.line, 1); drawWork(); }
  if ('rest' in dataset) { putIn(work.packages[work.at], sku, leftOf(work.goods, work.packages, sku)); drawWork(); }
  if ('divide' in dataset) {
    try {
      work.packages = divide(work.goods, work.packages, sku, Number(button.parentElement.querySelector('[data-per]').value), dataset.divide);
      work.at = work.packages.length - 1;
      drawWork();
      scanSay('', true);
    } catch (err) { scanSay(err.message, false); }
  }
  if ('save' in dataset) save(false).then(() => { const { no } = work; closePacking(); return reload(`บันทึกการแพ็ก PICK-${no} ไว้แล้ว`); }).catch((err) => finishSay(err.message));
  if ('back' in dataset && (!dirty() || confirm('กลับโดยไม่บันทึกการแพ็กที่แก้ไว้?'))) { closePacking(); attempt(() => reload()); }
});
form.addEventListener('submit', async (e) => {
  e.preventDefault();
  const button = e.submitter;
  if (button) button.disabled = true;
  try {
    await save(true);
    const { id, no, packages } = work;
    state.chosen.add(id);
    closePacking();
    await reload(`แพ็ก PICK-${no} เสร็จแล้ว ${packages.length} ชิ้น ${printLink('labels', id, 'พิมพ์ป้าย', 'button')}`);
  } catch (err) { if (work) finishSay(err.message); else say(esc(err.message), false); }
  if (button) button.disabled = false;
});
addEventListener('beforeunload', (e) => { if (dirty()) e.preventDefault(); });

// ───────────────────────── onto the truck ─────────────────────────
const truckFields = (s = {}) => `<div class="row">
    <label>ทะเบียนรถ <input name="plate" maxlength="40" value="${esc(s.plate)}"></label>
    <label>คนขับ / เบอร์โทร <input name="driver" maxlength="120" value="${esc(s.driver)}"></label></div>
  <div class="row"><label>เลขติดตาม <input name="trackingNo" maxlength="80" placeholder="ใส่ทีหลังได้" autocapitalize="off" value="${esc(s.trackingNo)}"></label>
    <label>หมายเหตุ <input name="note" maxlength="200" value="${esc(s.note)}"></label></div>`;
const carrierField = (chosen) => `<label>ขนส่ง <select name="carrierId" required><option value="">เลือกขนส่ง</option>${carrierOptions(chosen)}</select></label>`;
const truckOf = (f) => Object.fromEntries(['carrierId', 'plate', 'driver', 'trackingNo', 'note'].map((k) => [k, f.elements[k].value]));

function openDialog(html, onSubmit) {
  const dialog = document.createElement('dialog');
  dialog.className = 'wide';
  dialog.innerHTML = `<form class="form" autocomplete="off">${html}</form>`;
  dialog.addEventListener('close', () => dialog.remove());
  dialog.addEventListener('click', (e) => { if ('close' in e.target.dataset) dialog.close(); });
  dialog.addEventListener('submit', async (e) => {
    e.preventDefault();
    const button = e.submitter;
    if (button) button.disabled = true;
    try { await onSubmit(e.target, dialog); } catch (err) { dialog.querySelector('.msg.err').textContent = err.message; }
    if (button) button.disabled = false;
  });
  document.body.append(dialog);
  dialog.showModal();
  return dialog;
}

/** The chosen orders leave together. Scanning a label ticks its package; what is not ticked is said, not blocked. */
function openShip() {
  const orders = state.packed.filter((o) => state.chosen.has(o.id));
  const meant = [...new Set(orders.map((o) => o.carrierId))];
  const all = orders.flatMap((o) => o.packages.map((p) => ({ o, p, code: packageCode(state.warehouse.code, o.no, p.no) })));
  const dialog = openDialog(`<h2>ส่งขึ้นรถ ${orders.length} ใบ ${fmt(all.length)} ชิ้น</h2>
    ${carrierField(meant.length === 1 ? meant[0] : null)}${truckFields()}
    <label for="label-code">สแกนป้ายทุกชิ้นที่ขึ้นรถ</label>
    <div class="add-line"><input id="label-code" autocapitalize="off" spellcheck="false" enterkeyhint="done" placeholder="${esc(all[0].code)}"><button type="button" class="ghost camera" data-camera aria-label="สแกนด้วยกล้อง">${CAMERA}</button></div>
    <p id="load-msg" class="msg" role="status"></p>
    <div class="rows load">${orders.map((o) => `<fieldset><legend><b>PICK-${o.no}</b> ${esc(o.recipient)}</legend><div>${o.packages.map((p) => `<label><input type="checkbox" value="${esc(packageCode(state.warehouse.code, o.no, p.no))}"> ${KIND_TH[p.kind]} ${p.no}/${o.packages.length}</label>`).join('')}</div></fieldset>`).join('')}</div>
    <p id="unchecked" class="warned"></p><p class="msg err" role="alert"></p>
    <div class="dialog-actions"><button type="button" class="ghost" data-close>ปิด</button><button>ยืนยันส่งออก</button></div>`, async (f) => {
    const { id, no } = await send('POST', url('shipments'), { ...truckOf(f), orders: orders.map((o) => ({ id: o.id, revision: o.revision })), checked: ticked().length });
    dialog.close();
    await reload(`ส่งออก SHIP-${no} แล้ว ${printLink('note', id, 'พิมพ์ใบส่งสินค้า', 'button')}`);
  });
  const boxes = [...dialog.querySelectorAll('.load input')];
  const ticked = () => boxes.filter((b) => b.checked);
  const count = () => { const rest = boxes.length - ticked().length; dialog.querySelector('#unchecked').textContent = rest ? `ยังไม่ได้ตรวจ ${fmt(rest)} จาก ${fmt(boxes.length)} ชิ้น` : ''; };
  const input = dialog.querySelector('#label-code');
  const loadSay = (text, ok) => { const el = dialog.querySelector('#load-msg'); el.className = `msg ${ok ? 'ok' : 'err'}`; el.textContent = text; };
  const check = (code) => {
    if (!code) return;
    input.value = '';
    const box = boxes.find((b) => b.value.toUpperCase() === code.toUpperCase());
    if (!box) return loadSay(`${code} ไม่ได้อยู่ในเที่ยวนี้ อย่าเพิ่งขึ้นรถ`, false);
    loadSay(box.checked ? `${code} ตรวจไปแล้ว` : `${code} ถูกต้อง`, !box.checked);
    box.checked = true;
    box.closest('label').scrollIntoView({ block: 'nearest' });
    count();
  };
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); check(input.value.trim()); } });
  dialog.querySelector('[data-camera]').addEventListener('click', () => scanCode('สแกนป้ายบนกล่อง').then(check));
  dialog.addEventListener('change', count);
  count();
}

function openTruck(s) {
  const dialog = openDialog(`<h2>แก้ไข SHIP-${s.no}</h2>${carrierField(s.carrierId)}${truckFields(s)}<p class="msg err" role="alert"></p>
    <div class="dialog-actions"><button type="button" class="ghost" data-close>ปิด</button><button>บันทึก</button></div>`, async (f) => {
    await send('PUT', url(`shipments/${s.id}`), { ...truckOf(f), revision: s.revision });
    dialog.close();
    await reload(`บันทึก SHIP-${s.no} แล้ว`);
  });
}

// ───────────────────────── carriers ─────────────────────────
function openCarriers() {
  let editing = null; // the carrier in the form; null = a new one
  const draw = (error = '') => {
    dialog.querySelector('form').innerHTML = `<h2>ขนส่ง</h2>
      <div class="rows"><table><tbody>${state.carriers.map((c) => `<tr><td><b>${esc(c.name)}</b>${c.active ? '' : ' <span class="chip">เลิกใช้</span>'}<div class="muted small">${[c.phone && `โทร ${esc(c.phone)}`, c.trackingUrl && 'มีลิงก์ติดตาม'].filter(Boolean).join(' · ')}</div></td>
        <td class="num">${can('ship_manage') ? `<button type="button" class="ghost" data-edit="${c.id}">แก้ไข</button>` : ''}</td></tr>`).join('') || '<tr><td class="muted">ยังไม่มีขนส่ง</td></tr>'}</tbody></table></div>
      ${can('ship_manage') ? `<h3>${editing ? `แก้ไข ${esc(editing.name)}` : 'เพิ่มขนส่ง'}</h3>
      <div class="row"><label>ชื่อ <input name="name" required maxlength="120" value="${esc(editing?.name)}"></label><label>เบอร์โทร <input name="phone" type="tel" maxlength="60" value="${esc(editing?.phone)}"></label></div>
      <label>ลิงก์ติดตามพัสดุ <input name="trackingUrl" maxlength="300" placeholder="ไม่บังคับ เช่น https://ขนส่ง/track?no={no}" value="${esc(editing?.trackingUrl)}"></label>
      <p class="muted small plain">ใส่ {no} ตรงที่เป็นเลขติดตาม ถ้าขนส่งไม่มีเว็บติดตาม ให้เว้นว่าง</p>
      ${editing ? `<label class="check"><input type="checkbox" name="active" ${editing.active ? 'checked' : ''}> ยังใช้งานอยู่</label>` : ''}` : '<p class="muted">หัวหน้าคลังเพิ่มและแก้ไขขนส่งได้</p>'}
      <p class="msg err" role="alert">${esc(error)}</p>
      <div class="dialog-actions"><button type="button" class="ghost" data-close>ปิด</button>${can('ship_manage') ? `${editing ? '<button type="button" class="ghost" data-edit="">เพิ่มรายใหม่</button>' : ''}<button>${editing ? 'บันทึก' : 'เพิ่ม'}</button>` : ''}</div>`;
  };
  const dialog = openDialog('', async (f) => {
    const carrier = { name: f.elements.name.value, phone: f.elements.phone.value, trackingUrl: f.elements.trackingUrl.value, active: f.elements.active?.checked };
    await send(editing ? 'PUT' : 'POST', `/api/carriers${editing ? `/${editing.id}` : ''}`, carrier);
    editing = null;
    await reload();
    draw();
  });
  dialog.addEventListener('click', (e) => {
    if (e.target.dataset.edit === undefined) return;
    editing = state.carriers.find((c) => c.id === e.target.dataset.edit) ?? null;
    draw();
    dialog.querySelector('[name="name"]').focus();
  });
  draw();
}

// ───────────────────────── boot ─────────────────────────
const act = (path, body, done) => attempt(async () => { await send('POST', url(path), body); await reload(done); });
$('#lists').addEventListener('click', (e) => {
  const { pack, skip, unskip, reopen, truck, unship, carriers } = e.target.dataset;
  const order = [...state.toPack, ...state.packed, ...state.notShipped].find((o) => o.id === (skip ?? unskip ?? reopen));
  if (pack) attempt(() => openPacking(pack));
  if (skip && (order.packages.length === 0 || confirm(`PICK-${order.no} แพ็กไว้บางส่วนแล้ว ไม่ต้องส่งและล้างการแพ็ก?`))) act(`packings/${skip}/skip`, { revision: order.revision }, `PICK-${order.no} ไม่ต้องส่ง`);
  if (unskip) act(`packings/${unskip}/skip`, { revision: order.revision, skip: false }, `PICK-${order.no} กลับมารอแพ็ก`);
  if (reopen && confirm(`แก้การแพ็ก PICK-${order.no}? ถ้าจำนวนชิ้นเปลี่ยน ต้องพิมพ์ป้ายใหม่ทั้งใบ`)) attempt(async () => { await send('POST', url(`packings/${reopen}/reopen`), { revision: order.revision }); await openPacking(reopen); });
  if (truck) openTruck(state.shipments.find((s) => s.id === truck));
  if (unship) {
    const { no } = state.shipments.find((s) => s.id === unship);
    if (confirm(`ยกเลิก SHIP-${no}? ของในเที่ยวนี้กลับไปรอขึ้นรถ`)) attempt(async () => { await api(url(`shipments/${unship}`), { method: 'DELETE' }); await reload(`ยกเลิก SHIP-${no} แล้ว`); });
  }
  if (carriers !== undefined) openCarriers();
  if (e.target.id === 'ship') openShip();
});
$('#lists').addEventListener('change', (e) => {
  const { choose, all } = e.target.dataset;
  if (choose) { if (e.target.checked) state.chosen.add(choose); else state.chosen.delete(choose); }
  if (all !== undefined) {
    state.chosen = new Set(e.target.checked ? state.packed.map((o) => o.id) : []);
    for (const box of document.querySelectorAll('[data-choose]')) box.checked = e.target.checked;
  }
  drawChosen();
});

const page = await openPage('shipping', { beforeLeave: async () => { if (dirty()) await save(false).catch((e) => { finishSay(e.message); throw e; }); } });
if (page && !page.warehouse) say('บริษัทนี้ยังไม่มีคลังสินค้า เพิ่มคลังในหน้าคลังสินค้าก่อน', false);
else if (page) {
  state.warehouse = page.warehouse;
  attempt(async () => {
    state.products = await api('/api/products');
    await reload();
    $('#lists').hidden = false;
    const [, id] = /^#pack=(.+)$/.exec(location.hash) ?? [];
    if (!id) return;
    history.replaceState(null, '', location.pathname + location.search); // once, so a reload shows the lists
    await openPacking(id);
  });
}
