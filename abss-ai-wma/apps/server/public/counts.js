// Cycle counts: which cells are due, counting one cell at a time on a phone, and closing the count.
// A counter sees what to look for and is told only whether it agrees; the numbers are for the manager who closes it.

import { REASON_TH, reasonOptions } from './adjust-dialog.js';
import { $, HELD_TH, api, esc, findProduct, fmt } from './common.js';
import { scanCode } from './scanner.js';
import { can, openPage } from './shell.js';

const state = { warehouse: null, manager: false, products: [], list: null, count: null, reasons: new Map() };
const url = (path = '') => `/api/warehouses/${state.warehouse.id}/counts${path}`;
const send = (method, path, body) => api(url(path), { method, body: JSON.stringify(body ?? {}) });
const qty = (n) => Number(n).toLocaleString('th-TH', { maximumFractionDigits: 3 });
const when = (at) => new Date(at).toLocaleString('th-TH', { dateStyle: 'medium', timeStyle: 'short' });
const day = (at) => (at ? new Date(at).toLocaleDateString('th-TH', { dateStyle: 'medium' }) : 'ยังไม่เคยนับ');
const say = (text = '', ok = true) => { $('#msg').className = `msg ${ok ? 'ok' : 'err'}`; $('#msg').textContent = text; if (text) $('main').scrollTop = 0; };
const show = (id) => { for (const s of ['list', 'count', 'cell']) $(`#${s}`).hidden = s !== id; };

let busy = false;
/** One thing at a time; an error stays on the page until the next step. */
async function work(task) {
  if (busy) return;
  busy = true;
  $('main').inert = true;
  try { await task(); } catch (e) {
    say(e.status ? e.message : 'เชื่อมต่อไม่ได้ ตรวจสัญญาณแล้วลองอีกครั้ง', false);
    if (!e.status) console.error(e);
  } finally { busy = false; $('main').inert = false; }
}

// ───────────────────────── the list ─────────────────────────
const GROUP = { A: 'กลุ่ม A เบิกบ่อย', B: 'กลุ่ม B', C: 'กลุ่ม C เบิกน้อย', null: 'ช่องว่าง' };
const accuracy = (c) => (c.counted ? `${fmt(((c.counted - c.different) / c.counted) * 100)}%` : '–');

async function openList() {
  if (location.hash) history.replaceState(null, '', location.pathname + location.search);
  state.count = null;
  state.list = await api(url());
  const { open, closed, groups } = state.list;
  $('#list').innerHTML = `
    <div class="page-head"><h2 class="section-title">ช่องที่ถึงรอบนับ</h2><button type="button" data-need="count_manage" data-new>+ สร้างใบนับ</button></div>
    <div class="groups">${groups.map((g) => `<div class="card group"><div class="name">${GROUP[g.abc]}</div><b>${qty(g.due)}</b> <span class="muted">จาก ${qty(g.cells)} ช่อง</span><div class="muted small">นับทุก ${g.everyDays} วัน</div></div>`).join('')}</div>
    <div class="page-head"><h2 class="section-title">ใบนับที่เปิดอยู่</h2></div>
    ${open.length ? `<div class="tap-list">${open.map((c) => `<button type="button" class="tap" data-count="${c.id}"><span><b class="mono">COUNT-${c.no}</b> ${esc(c.note)}<small class="muted">${esc(c.createdBy)} · ${when(c.createdAt)}</small></span><span class="num">${qty(c.counted)}/${qty(c.cells)} ช่อง</span></button>`).join('')}</div>`
      : `<div class="none"><h2>ไม่มีใบนับที่เปิดอยู่</h2><p>${can('count_manage') ? 'สร้างใบนับ ระบบเลือกช่องที่ถึงรอบให้ คลังรับและเบิกได้ตามปกติระหว่างนับ' : 'หัวหน้าคลังเป็นคนสร้างใบนับ แล้วช่องที่ต้องนับจะขึ้นที่นี่'}</p></div><br>`}
    ${closed.length ? `<div class="page-head"><h2 class="section-title">ปิดแล้ว</h2></div><div class="table-wrap"><table class="past"><thead><tr><th>ใบนับ</th><th>ปิดเมื่อ</th><th>โดย</th><th class="num">นับ</th><th class="num">ไม่ตรง</th><th class="num">ความแม่นยำ</th></tr></thead><tbody>
      ${closed.map((c) => `<tr><td><button type="button" class="link" data-count="${c.id}">COUNT-${c.no}</button></td><td>${when(c.closedAt)}</td><td>${esc(c.closedBy)}</td><td class="num">${qty(c.counted)} ช่อง</td><td class="num">${qty(c.different)}</td><td class="num">${accuracy(c)}</td></tr>`).join('')}</tbody></table></div>` : ''}`;
  show('list');
}

// ───────────────────────── a new count ─────────────────────────
function openNew() {
  const dialog = document.createElement('dialog');
  dialog.className = 'wide';
  dialog.innerHTML = `<form class="form">
    <h2>สร้างใบนับ</h2>
    <div class="row three"><label>เลือกช่อง <select name="how"><option value="due">ระบบเลือกตามรอบ</option><option value="typed">พิมพ์รหัสช่องเอง</option></select></label>
      <label data-due>จำนวนช่อง <input name="n" type="number" min="1" max="200" value="20" required></label>
      <label data-due>โซน <select name="zone"><option value="">ทุกโซน</option>${state.list.zones.map((z) => `<option>${esc(z)}</option>`).join('')}</select></label></div>
    <label data-due>กลุ่ม <select name="abc"><option value="">ทุกกลุ่ม</option><option value="A">A เบิกบ่อย</option><option value="B">B</option><option value="C">C เบิกน้อย</option><option value="empty">ช่องว่าง</option></select></label>
    <div class="pick-cells" data-due></div>
    <label data-typed hidden>รหัสช่อง คั่นด้วยเว้นวรรคหรือขึ้นบรรทัดใหม่ <textarea name="codes" rows="4" placeholder="F1-01-01 F1-01-02"></textarea></label>
    <label>หมายเหตุ <input name="note" maxlength="200" autocomplete="off"></label>
    <p class="msg err" role="alert"></p>
    <div class="dialog-actions"><button type="button" class="ghost">ยกเลิก</button><button>สร้างใบนับ</button></div>
  </form>`;
  const form = dialog.querySelector('form');
  const [close, save] = dialog.querySelectorAll('.dialog-actions button');
  const box = dialog.querySelector('.pick-cells');
  const tell = (text) => { dialog.querySelector('.msg').textContent = text; };
  let asked = 0;
  const suggest = async () => {
    const mine = ++asked; // answers may overtake each other
    if (!form.n.checkValidity()) return;
    try {
      const cells = await api(url(`/suggest?${new URLSearchParams({ n: form.n.value, zone: form.zone.value, abc: form.abc.value })}`));
      if (mine !== asked) return;
      tell('');
      box.innerHTML = cells.map((c) => `<label><input type="checkbox" value="${esc(c.code)}" checked><b class="mono">${esc(c.code)}</b><span class="chip">${c.abc ?? 'ว่าง'}</span><span class="last">${c.lastCounted ? `นับล่าสุด ${day(c.lastCounted)}` : 'ยังไม่เคยนับ'}${c.due ? '' : ' · ยังไม่ถึงรอบ'}</span></label>`).join('')
        || '<p class="muted" style="padding:12px;margin:0">ไม่มีช่องที่เลือกได้ ช่องอาจอยู่ในใบนับอื่นแล้ว</p>';
    } catch (e) { if (mine === asked) tell(e.message); }
  };
  form.how.addEventListener('change', () => {
    const typed = form.how.value === 'typed';
    for (const el of dialog.querySelectorAll('[data-due]')) el.hidden = typed;
    dialog.querySelector('[data-typed]').hidden = !typed;
    form.n.disabled = typed;
  });
  for (const el of [form.n, form.zone, form.abc]) el.addEventListener('change', suggest);
  close.addEventListener('click', () => dialog.close());
  dialog.addEventListener('close', () => dialog.remove());
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const codes = form.how.value === 'typed' ? form.codes.value.split(/[\s,]+/).filter(Boolean) : [...box.querySelectorAll('input:checked')].map((i) => i.value);
    save.disabled = true;
    try {
      const { id, no } = await send('POST', '', { codes, note: form.note.value });
      dialog.close();
      work(async () => { await openCount(id); say(`สร้าง COUNT-${no} แล้ว ${qty(state.count.cells.length)} ช่อง`); });
    } catch (err) { tell(err.message); save.disabled = false; }
  });
  document.body.append(dialog);
  dialog.showModal();
  suggest();
}

// ───────────────────────── one count ─────────────────────────
async function openCount(id) {
  state.count = await api(url(`/${id}`));
  if (location.hash.slice(1) !== id) history.pushState(null, '', `#${id}`);
  const { no, note, status, cells, createdBy, closedBy, closedAt } = state.count;
  const open = status === 'open';
  const done = cells.filter((c) => c.countedAt).length;
  $('#count').innerHTML = `
    <div class="count-head"><div><h2><span class="mono">COUNT-${no}</span></h2><span class="muted">${esc([note, open ? `สร้างโดย ${createdBy}` : `${status === 'closed' ? 'ปิด' : 'ยกเลิก'}โดย ${closedBy} ${when(closedAt)}`].filter(Boolean).join(' · '))}</span></div>
      <div class="page-actions"><button type="button" class="ghost" data-list>ใบอื่น</button>${open ? '<button type="button" class="ghost" data-need="count_manage" data-cancel>ยกเลิกใบนับ</button>' : ''}</div></div>
    ${open ? `<div class="scan-next" data-need="count"><button type="button" data-scan>สแกนป้ายช่อง</button><form id="code-form" autocomplete="off"><input name="code" type="search" placeholder="หรือพิมพ์รหัสช่อง" aria-label="รหัสช่อง" autocapitalize="characters"><button class="ghost">เปิด</button></form></div>` : ''}
    <div class="meter full"><i style="width:${(done / cells.length) * 100}%"></i></div><div class="muted">นับแล้ว ${qty(done)} จาก ${qty(cells.length)} ช่อง</div>
    <div class="walk">${cells.map((c) => `<button type="button" class="tap ${c.countedAt ? 'counted' : ''}" data-cell="${c.locationId}" ${open && can('count') ? '' : 'disabled'}><b class="mono">${esc(c.code)}</b><span class="${c.countedAt ? (c.different ? 'bad' : 'good') : 'muted'}">${c.countedAt ? (c.different ? 'ไม่ตรง' : '✓ ตรง') : 'ยังไม่นับ'}</span></button>`).join('')}</div>
    ${can('count_manage') ? resultHtml(done) : ''}`;
  show('count');
}

const PROBLEM = { moved: 'ของเข้าหรือออกหลังจากที่นับ นับช่องนี้ใหม่', closed: 'ช่องปิดอยู่ เปิดใช้ช่องก่อน', reserved: 'จองไว้ให้รอบหยิบมากกว่าที่นับได้ แจ้งของไม่ครบในรอบก่อน แล้วนับใหม่' };
function resultHtml(done) {
  const { status, cells, lines } = state.count;
  const open = status === 'open';
  const different = lines.filter((l) => l.counted !== l.expected);
  if (done === 0) return '';
  const row = (l) => {
    const diff = Math.round((l.counted - l.expected) * 1000) / 1000;
    const chosen = state.reasons.get(l.id) ?? {};
    return `<tr data-line="${l.id}"><td><b class="mono">${esc(l.code)}</b></td>
      <td><b class="mono">${esc(l.sku)}</b><div class="muted small">${esc([l.name, l.lotNo && `Lot ${l.lotNo}`, l.expiryDate && `หมดอายุ ${l.expiryDate}`].filter(Boolean).join(' · '))}</div>
        ${l.problem ? `<div class="bad small">${PROBLEM[l.problem]}</div>` : ''}${l.orders.length ? `<div class="bad small">ใบเบิก ${l.orders.map((n) => `PICK-${n}`).join(', ')} ยังไม่ยืนยัน อาจหยิบของไปแล้ว</div>` : ''}</td>
      <td class="num" data-label="ในระบบ">${qty(l.expected)}</td><td class="num" data-label="นับได้"><b>${qty(l.counted)}</b></td><td class="num bad" data-label="ต่าง">${diff > 0 ? '+' : '−'}${qty(Math.abs(diff))} ${esc(l.uom)}</td>
      <td>${open ? `<div class="why"><select aria-label="เหตุผล ${esc(`${l.code} ${l.sku}`)}">${reasonOptions(chosen.reason ?? 'unknown')}</select><input maxlength="200" placeholder="หมายเหตุ" aria-label="หมายเหตุ ${esc(`${l.code} ${l.sku}`)}" value="${esc(chosen.note)}"><button type="button" class="ghost" data-recount="${esc(l.locationId)}">ให้นับช่องนี้ใหม่</button></div>`
        : esc([REASON_TH[l.reason], l.note].filter(Boolean).join(': '))}</td></tr>`;
  };
  return `<div class="page-head"><h2 class="section-title">${different.length ? `ผลต่าง ${qty(different.length)} รายการ` : 'ที่นับแล้วตรงทุกรายการ'}</h2></div>
    ${different.length ? `<div class="table-wrap"><table class="diffs"><thead><tr><th>ช่อง</th><th>สินค้า</th><th class="num">ในระบบ</th><th class="num">นับได้</th><th class="num">ต่าง</th><th>เหตุผล</th></tr></thead><tbody>${different.map(row).join('')}</tbody></table></div>` : ''}
    ${open ? `<div class="close-count">${done < cells.length ? `<span class="muted">ยังไม่นับ ${qty(cells.length - done)} ช่อง ถ้าปิดใบตอนนี้ ช่องเหล่านี้จะรอรอบหน้า</span>` : ''}<button type="button" data-close>${different.length ? 'ปรับสต็อกและปิดใบนับ' : 'ปิดใบนับ'}</button></div>` : ''}`;
}

async function closeCount() {
  const { id, revision, lines } = state.count;
  const reasons = lines.filter((l) => l.counted !== l.expected).map((l) => ({ id: l.id, reason: 'unknown', ...state.reasons.get(l.id) }));
  if (!confirm(reasons.length ? `ปรับสต็อก ${reasons.length} รายการให้ตรงกับที่นับ แล้วปิดใบนับ?` : 'ปิดใบนับ?')) return;
  let done;
  try { done = await send('POST', `/${id}/close`, { revision, reasons }); } catch (e) {
    if (e.status) await openCount(id); // what changed meanwhile is on the screen beside the message
    throw e;
  }
  state.reasons.clear();
  await openList();
  say(`ปิด COUNT-${done.no} แล้ว นับ ${qty(done.counted)} ช่อง ปรับสต็อก ${qty(done.adjusted)} รายการ`);
}

// ───────────────────────── one cell ─────────────────────────
let sheet = null; // { locationId, code, seen, goods, found }
const productOf = (sku) => state.products.find((p) => p.sku === sku);

async function openCell(locationId) {
  sheet = await api(url(`/${state.count.id}/cells/${locationId}`));
  drawCell();
  $('main').scrollTop = 0;
}

/** One box per unit, biggest first: 2 PALLET + 15 CAN. The server gets the sum in base units. */
function amountsHtml(sku) {
  const p = productOf(sku);
  const packs = p.packs.filter((k) => k.factor > 1).slice(-2).reverse();
  return `<div class="amounts">${[...packs, { uom: p.base_uom, factor: 1 }].map((u) => `<label>${esc(u.uom)}${u.factor > 1 ? ` (${fmt(u.factor)} ${esc(p.base_uom)})` : ''}<input type="number" min="0" step="any" inputmode="decimal" data-factor="${u.factor}" aria-label="${esc(`${sku} ${u.uom}`)}"></label>`).join('')}</div>`;
}
const goodsHtml = (g, kind, i, again) => `<div class="goods-line ${again ? 'again' : ''}" data-kind="${kind}" data-i="${i}">
  <div class="top"><div><b class="mono">${esc(g.sku)}</b> ${HELD_TH[g.stockStatus] ? `<span class="chip">${HELD_TH[g.stockStatus]}</span>` : ''}<small>${esc(g.name)}</small><small>${esc([g.lotNo && `Lot ${g.lotNo}`, g.serialNo && `S/N ${g.serialNo}`, g.unitCode, g.expiryDate && `หมดอายุ ${g.expiryDate}`].filter(Boolean).join(' · '))}</small></div>
    ${kind === 'found' ? '<button type="button" class="ghost" data-drop>เอาออก</button>' : ''}</div>${amountsHtml(g.sku)}</div>`;

function drawCell(different = null) {
  const again = (g) => different?.some((d) => d.sku === g.sku && d.lotNo === g.lotNo);
  const empty = sheet.goods.length + sheet.found.length === 0;
  $('#cell').innerHTML = `
    <div class="cell-head"><div class="code">${esc(sheet.code)}</div><button type="button" class="ghost" data-back>กลับ</button></div>
    ${different ? `<div class="look-again" role="alert"><b>ไม่ตรงกับระบบ</b> บันทึกยอดที่นับไว้แล้ว ถ้าไม่แน่ใจ นับรายการที่มีสีอีกครั้ง</div>` : ''}
    <form novalidate>
      ${empty ? '<p>ในระบบ ช่องนี้ว่าง ถ้าว่างจริงกดยืนยัน ถ้ามีของ กดพบของอื่น</p>' : '<p class="muted">นับของจริงแล้วใส่จำนวน ไม่พบเลยใส่ 0</p>'}
      ${sheet.goods.map((g, i) => goodsHtml(g, 'goods', i, again(g))).join('')}${sheet.found.map((g, i) => goodsHtml(g, 'found', i, again(g))).join('')}
      <div class="cell-actions"><button type="button" class="ghost" data-found>+ พบของอื่นในช่องนี้</button>
        <button>${empty ? 'ยืนยันว่าช่องว่าง' : different ? 'บันทึกยอดใหม่' : 'บันทึกช่องนี้'}</button>${different ? '<button type="button" class="ghost" data-next>ใช้ยอดเดิม ไปช่องถัดไป</button>' : ''}</div>
    </form>`;
  show('cell');
}

/** Empty boxes together are "not counted", not zero. */
function amountIn(line) {
  const inputs = [...line.querySelectorAll('input[data-factor]')];
  if (inputs.some((i) => i.validity.badInput)) return NaN;
  if (inputs.every((i) => i.value === '')) return '';
  return Math.round(inputs.reduce((sum, i) => sum + Number(i.value) * Number(i.dataset.factor), 0) * 1000) / 1000;
}

async function saveCell() {
  const lines = [...$('#cell').querySelectorAll('.goods-line')].map((el) => ({ el, g: sheet[el.dataset.kind][el.dataset.i], kind: el.dataset.kind, qty: amountIn(el) }));
  const blank = lines.find((l) => l.qty === '' || Number.isNaN(l.qty));
  if (blank) { blank.el.querySelector('input').focus(); return say(`ใส่ยอด ${blank.g.sku} ถ้าไม่พบใส่ 0`, false); }
  let result;
  try {
    result = await send('PUT', `/${state.count.id}/cells/${sheet.locationId}`, {
      seen: sheet.seen, goods: lines.filter((l) => l.kind === 'goods').map((l) => ({ balanceId: l.g.balanceId, qty: l.qty })),
      found: lines.filter((l) => l.kind === 'found').map((l) => ({ sku: l.g.sku, lotNo: l.g.lotNo, expiryDate: l.g.expiryDate, qty: l.qty })),
    });
  } catch (e) {
    if (e.details?.recount) await openCell(sheet.locationId);
    throw e;
  }
  if (result.different.length === 0) return nextCell(`${result.code} ตรงกับระบบ`);
  say();
  const typed = lines.map((l) => [...l.el.querySelectorAll('input[data-factor]')].map((i) => i.value));
  sheet = await api(url(`/${state.count.id}/cells/${sheet.locationId}`));
  drawCell(result.different);
  // the numbers stay to be corrected, as long as the lines are the same ones
  const now = [...$('#cell').querySelectorAll('.goods-line')];
  if (now.length === typed.length) now.forEach((el, i) => el.querySelectorAll('input[data-factor]').forEach((input, k) => { input.value = typed[i][k]; }));
  $('main').scrollTop = 0;
}

/** On to the next cell of the walk that is left, or back to the count when all are done. */
async function nextCell(text) {
  const from = sheet.locationId;
  await openCount(state.count.id);
  const { cells } = state.count;
  const at = cells.findIndex((c) => c.locationId === from);
  const next = [...cells.slice(at + 1), ...cells.slice(0, at)].find((c) => !c.countedAt && ['active', 'blocked'].includes(c.status));
  if (next) await openCell(next.locationId);
  say([text, next ? `ช่องถัดไป ${next.code}` : 'นับครบทุกช่องแล้ว'].filter(Boolean).join(' · '));
}

function openFound() {
  const dialog = document.createElement('dialog');
  dialog.innerHTML = `<form class="form">
    <h2>พบของอื่นใน ${esc(sheet.code)}</h2>
    <label>SKU หรือบาร์โค้ด <input name="sku" required list="skus" maxlength="60" autocomplete="off"></label>
    <datalist id="skus">${state.products.map((p) => `<option value="${esc(p.sku)}">${esc(p.name)}</option>`).join('')}</datalist>
    <div><button type="button" class="ghost" data-scan-goods>สแกนบาร์โค้ด</button></div>
    <div class="row"><label>Lot <input name="lotNo" maxlength="40" autocapitalize="characters"></label><label>วันหมดอายุ <input name="expiryDate" type="date"></label></div>
    <p class="msg err" role="alert"></p>
    <div class="dialog-actions"><button type="button" class="ghost" data-close>ยกเลิก</button><button>เพิ่มแล้วใส่จำนวน</button></div>
  </form>`;
  const form = dialog.querySelector('form');
  const named = () => findProduct(state.products, form.sku.value.trim())?.product;
  const need = () => { const p = named(); form.lotNo.required = Boolean(p?.lot_control); form.expiryDate.required = Boolean(p?.expiry_control); };
  form.sku.addEventListener('input', need);
  dialog.querySelector('[data-scan-goods]').addEventListener('click', async () => { const code = await scanCode('สแกนสินค้าที่พบ'); if (code) { form.sku.value = code; need(); } });
  dialog.querySelector('[data-close]').addEventListener('click', () => dialog.close());
  dialog.addEventListener('close', () => dialog.remove());
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    const p = named(), lotNo = form.lotNo.value.trim();
    const tell = (text) => { dialog.querySelector('.msg').textContent = text; };
    if (!p) return tell('ไม่พบสินค้านี้ในหน้าสินค้า');
    if ([...sheet.goods, ...sheet.found].some((g) => g.sku === p.sku && g.lotNo === lotNo && !g.serialNo && !g.unitCode && (g.stockStatus ?? 'good') === 'good')) return tell('มีรายการนี้ในช่องแล้ว ใส่ยอดรวมที่บรรทัดนั้น');
    const typed = keepTyped();
    sheet.found.push({ sku: p.sku, name: p.name, lotNo, expiryDate: form.expiryDate.value || null });
    dialog.close();
    drawCell();
    typed();
    [...$('#cell').querySelectorAll('.goods-line')].at(-1).querySelector('input').focus();
  });
  document.body.append(dialog);
  dialog.showModal();
}
/** What is typed in the lines, put back after they are drawn again. */
function keepTyped(without = null) {
  const values = [...$('#cell').querySelectorAll('.goods-line')].filter((l) => l !== without).map((l) => [...l.querySelectorAll('input[data-factor]')].map((i) => i.value));
  return () => $('#cell').querySelectorAll('.goods-line').forEach((l, i) => l.querySelectorAll('input[data-factor]').forEach((input, k) => { input.value = values[i]?.[k] ?? ''; }));
}

/** A location label, or a typed code: opens that cell if it is on this count. */
const openByCode = (text) => work(async () => {
  const code = text.trim().toUpperCase();
  if (!code) return;
  say();
  const cell = state.count.cells.find((c) => c.code === code);
  if (!cell) return say(`${code} ไม่อยู่ในใบนับนี้`, false);
  await openCell(cell.locationId);
});

// ───────────────────────── events ─────────────────────────
$('main').addEventListener('click', async (e) => {
  const b = e.target.closest('button');
  if (!b || b.type === 'submit') return;
  const d = b.dataset;
  if ('scan' in d) { const code = await scanCode('สแกนป้ายช่องที่จะนับ'); if (code) openByCode(code); return; }
  if ('new' in d) return openNew();
  if ('found' in d) return openFound();
  if ('drop' in d) { const line = b.closest('.goods-line'), typed = keepTyped(line); sheet.found.splice(Number(line.dataset.i), 1); drawCell(); return typed(); }
  if ('cancel' in d && !confirm(`ยกเลิก COUNT-${state.count.no}? ยอดที่นับไว้จะไม่ถูกใช้ สต็อกในระบบไม่เปลี่ยน`)) return;
  work(async () => {
    say();
    if (d.count) await openCount(d.count);
    else if ('list' in d) await openList();
    else if (d.cell) await openCell(d.cell);
    else if ('back' in d) await openCount(state.count.id);
    else if ('next' in d) await nextCell('');
    else if (d.recount) { await send('POST', `/${state.count.id}/cells/${d.recount}/recount`); await openCount(state.count.id); say('ส่งช่องนั้นกลับไปนับใหม่แล้ว'); }
    else if ('cancel' in d) { await send('DELETE', `/${state.count.id}`); await openList(); say('ยกเลิกใบนับแล้ว'); }
    else if ('close' in d) await closeCount();
  });
});
$('main').addEventListener('submit', (e) => {
  e.preventDefault();
  if (e.target.id === 'code-form') openByCode(e.target.code.value);
  else work(async () => { say(); await saveCell(); });
});
$('#count').addEventListener('change', (e) => {
  const line = e.target.closest('[data-line]');
  if (line) state.reasons.set(line.dataset.line, { reason: line.querySelector('select').value, note: line.querySelector('input').value });
});
$('#cell').addEventListener('keydown', (e) => {
  if (e.key !== 'Enter' || !e.target.matches('input[data-factor]')) return;
  const inputs = [...$('#cell').querySelectorAll('input[data-factor]')], next = inputs[inputs.indexOf(e.target) + 1];
  if (next) { e.preventDefault(); next.focus(); }
});
const openHash = () => work(async () => { say(); if (location.hash.length > 1) await openCount(location.hash.slice(1)); else await openList(); });
window.addEventListener('popstate', openHash);
// Coming back to the page shows what others counted meanwhile, unless something here is half typed.
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && state.count?.status === 'open' && !$('#count').hidden && !document.querySelector('dialog') && !$('#count').contains(document.activeElement)) work(() => openCount(state.count.id));
});

// ───────────────────────── boot ─────────────────────────
const page = await openPage('counts');
if (page && !page.warehouse) say('บริษัทนี้ยังไม่มีคลังสินค้า เพิ่มคลังในหน้าคลังสินค้าก่อน', false);
else if (page) {
  state.warehouse = page.warehouse;
  await work(async () => { state.products = await api('/api/products'); });
  await openHash();
}
