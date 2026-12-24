// Pick orders: write one with several products, see which wait, cancel, and look back at what was taken from where.
// Picking itself happens on the 3D page (order-panel.js).

import { $, api, esc, factorOf, findProduct } from './common.js';
import { lotPicker } from './lot-picker.js';
import { openPage } from './shell.js';
import { pageUrl } from './warehouses.js';

const state = { warehouse: null, products: [], open: [], closed: [], free: {} };
const url = (path = '') => `/api/warehouses/${state.warehouse.id}/orders${path}`;
const qty = (n) => Number(n).toLocaleString('th-TH', { maximumFractionDigits: 3 });
const when = (at) => new Date(at).toLocaleString('th-TH', { dateStyle: 'medium', timeStyle: 'short' });
const say = (text, ok = true) => { $('#msg').className = `msg ${ok ? 'ok' : 'err'}`; $('#msg').textContent = text; };
const pickUrl = (id) => `${pageUrl('/', state.warehouse)}&order=${id}#order`;
const productOf = (sku) => state.products.find((p) => p.sku === sku);

// ───────────────────────── the lists ─────────────────────────
const LINES_SHOWN = 4;
const goods = (o) => `${o.lines.slice(0, LINES_SHOWN).map((l) => `<div>${esc(l.sku)} <b>${qty(l.qty)}</b> ${esc(l.uom)}${l.lotNo ? ` <span class="muted small">Lot ${esc(l.lotNo)}</span>` : ''}</div>`).join('')}${o.lines.length > LINES_SHOWN ? `<div class="muted small">และอีก ${o.lines.length - LINES_SHOWN} รายการ</div>` : ''}`;
const doc = (o) => `<b>PICK-${o.no}</b>${o.refDoc ? `<div>${esc(o.refDoc)}</div>` : ''}`;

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
  $('#open').innerHTML = open.length === 0 ? '' : `<thead><tr><th>ใบเบิก</th><th>สินค้า</th><th>หมายเหตุ</th><th>สร้างโดย</th><th></th></tr></thead><tbody>${open.map((o) => {
    const short = [...needs(o.lines)].filter(([sku, need]) => isShort(sku, need)).map(([sku]) => sku);
    return `<tr><td class="doc">${doc(o)}</td>
      <td class="goods">${goods(o)}${short.length ? `<span class="chip short-chip">สต็อกไม่พอ: ${esc(short.join(', '))}</span>` : ''}</td>
      <td>${esc(o.note ?? '')}</td><td>${esc(o.createdBy)}<div class="muted small">${when(o.createdAt)}</div></td>
      <td class="do"><a class="button" href="${pickUrl(o.id)}">หยิบ</a> <button type="button" class="ghost" data-edit="${o.id}">แก้ไข</button> <button type="button" class="danger" data-cancel="${o.id}">ยกเลิก</button></td></tr>`;
  }).join('')}</tbody>`;
  $('#closed-section').hidden = closed.length === 0;
  $('#closed').innerHTML = `<thead><tr><th>ใบเบิก</th><th>สินค้า</th><th>ผล</th><th>โดย</th><th></th></tr></thead><tbody>${closed.map((o) => `<tr>
    <td class="doc">${doc(o)}</td><td class="goods">${goods(o)}</td>
    <td><span class="chip ${o.status}">${o.status === 'picked' ? 'เบิกแล้ว' : 'ยกเลิก'}</span></td>
    <td>${esc(o.closedBy)}<div class="muted small">${when(o.closedAt)}</div></td>
    <td class="do">${o.status === 'picked' ? `<button type="button" class="ghost" data-look="${o.id}">หยิบจากไหน</button>` : ''}</td></tr>`).join('')}</tbody>`;
}

async function reload(done = '') {
  const [products, orders] = await Promise.all([api('/api/products'), api(url())]);
  Object.assign(state, { products, ...orders });
  render();
  say(done);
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

// ───────────────────────── boot ─────────────────────────
const attempt = (work) => work().catch((e) => say(e.message, false));

document.querySelector('main').addEventListener('click', (e) => {
  const { edit, cancel, look } = e.target.dataset;
  if (edit) openEditor(state.open.find((o) => o.id === edit));
  if (look) attempt(() => openPicked(look));
  if (cancel) {
    const { no } = state.open.find((o) => o.id === cancel);
    if (confirm(`ยกเลิก PICK-${no}? สต็อกไม่เปลี่ยน`)) attempt(async () => { await api(url(`/${cancel}`), { method: 'DELETE' }); await reload(`ยกเลิก PICK-${no} แล้ว`); });
  }
});
$('#new').addEventListener('click', () => openEditor());

/** #new and #edit=<id> come from the 3D page. Used once, so a reload does not open the form again. */
function openFromUrl() {
  const [, what, id] = /^#(new|edit)(?:=(.+))?$/.exec(location.hash) ?? [];
  if (!what) return;
  history.replaceState(null, '', location.pathname + location.search);
  if (what === 'new') return openEditor();
  const order = state.open.find((o) => o.id === id);
  if (order) openEditor(order); else say('ใบเบิกนี้ปิดไปแล้ว', false);
}

const page = await openPage('orders');
if (page && !page.warehouse) say('บริษัทนี้ยังไม่มีคลังสินค้า เพิ่มคลังในหน้าคลังสินค้าก่อน', false);
else if (page) {
  state.warehouse = page.warehouse;
  attempt(async () => { await reload(); $('#new').disabled = false; openFromUrl(); });
}
