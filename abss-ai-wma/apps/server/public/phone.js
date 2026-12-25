// The phone page: find, receive and pick by scanning, without the 3D floor. One scan button (and one box for typing or a
// hand scanner) serves every tab; what a code does depends on the tab. The API calls are the ones the 3D page makes.

import { $, HELD_TH, api, conditionChip, esc, findProduct, fmt, fullBySize } from './common.js';
import { inFrontNote, movedEarlier } from './in-front.js';
import { openAdjust } from './adjust-dialog.js';
import { editsHtml, openCellEditor } from './cell-editor.js';
import { scanCode } from './scanner.js';
import { askMissing, confirmWalk, loadWalk, ordersOf, pickerNote, takeZone, targetInUrl, titleOf, walkSearch, zoneButtons } from './rounds.js';
import { openPage } from './shell.js';
import { checkScan, forgetTicks, pickAmount, restoreTicks, saveTicks } from './walk.js';
import { pageUrl, sameSite } from './warehouses.js';

const state = { warehouse: null, neighbours: [], products: [], tab: 'find', busy: false, operator: false };
const atDesk = matchMedia('(pointer: fine)');
const SUGGESTIONS = 8;
const REASON = { expired: 'หมดอายุแล้ว', closed: 'ช่องปิดอยู่' };
const STATUS = { active: '', blocked: 'ปิดชั่วคราว', damaged: 'ชำรุด' };

const say = (text = '', ok = false) => { $('#msg').className = `msg ${ok ? 'ok' : 'err'}`; $('#msg').textContent = text; };
/** Brings what matters now above the scan button. */
const reveal = (selector) => $(selector)?.scrollIntoView({ block: 'nearest' });
const url = (path) => `/api/warehouses/${state.warehouse.id}/${path}`;
const post = (path, body) => api(path, { method: 'POST', body: JSON.stringify(body) });
const about = (parts) => parts.filter(Boolean).map((t) => `<span class="nowrap">${esc(t)}</span>`).join(' · ');

let focusNext = null; // a field to go to, once the page takes input again
/** One thing at a time: while the server works, taps and scans wait. `unsure`: how to check, when the answer to a save is lost. */
async function work(task, { unsure = '' } = {}) {
  if (state.busy) return;
  state.busy = true;
  $('.phone').inert = true;
  try { await task(); } catch (e) {
    if (e.status) say(e.message);
    else if (e instanceof TypeError) {
      say(unsure ? `สัญญาณขาดระหว่างบันทึก ยังไม่รู้ว่าบันทึกแล้วหรือยัง ${unsure}` : 'เชื่อมต่อไม่ได้ ตรวจสัญญาณ หรือโหลดหน้าใหม่เพื่อเข้าสู่ระบบ');
      console.error(e);
    } else say(e.message);
  } finally {
    state.busy = false;
    $('.phone').inert = false;
    if (focusNext) $(focusNext)?.focus();
    focusNext = null;
  }
}

// ───────────────────────── codes ─────────────────────────
const LIKE_CELL = /^[a-z][a-z0-9]?-\d\d-/i;
/**
 * { product, uom }, { cell }, or { rows, products } for text that names neither exactly. `moved` comes with an old label:
 * its cell was split or merged since, and these are the cells that stand there now.
 */
async function resolve(code) {
  const found = findProduct(state.products, code);
  if (found) return found;
  const rows = await api(url(`search?q=${encodeURIComponent(code)}`));
  const cell = rows.find((r) => r.code === code.toUpperCase());
  if (cell) return { cell: { id: cell.location_id, code: cell.code } };
  if (LIKE_CELL.test(code)) {
    const now = await api(url(`moved?code=${encodeURIComponent(code)}`));
    if (now.cells.length) return { moved: now, rows, products: [] };
  }
  const text = code.toLowerCase();
  return { rows, products: state.products.filter((p) => p.sku.toLowerCase().includes(text) || p.name.toLowerCase().includes(text)) };
}
const onCode = (text) => work(async () => {
  const code = text.trim();
  if (!code) return;
  say();
  $('#code').value = '';
  if (atDesk.matches) focusNext = '#code'; // ready for a hand scanner's next code; on a phone it would open the keyboard
  const found = await resolve(code);
  if (found.moved && state.tab !== 'find') return say(`${movedText(found.moved, code)} สแกนป้าย ${found.moved.cells.map((c) => c.code).join(' หรือ ')}`);
  await { find: onFind, receive: onReceive, pick: onPick }[state.tab](found, code);
});

function movedText({ why, cells }, code) {
  const now = cells.map((c) => c.code).join(', ');
  return { split: `${code.toUpperCase()} แบ่งเป็น ${now} แล้ว`, merged: `${code.toUpperCase()} รวมอยู่ใน ${now} แล้ว`, whole: `${code.toUpperCase()} รวมกลับเป็น ${now} แล้ว` }[why];
}

const productTap = (p) => `<button type="button" class="tap" data-product="${esc(p.sku)}"><span><b class="mono">${esc(p.sku)}</b><small>${esc(p.name)}</small></span></button>`;
function suggest(products) {
  if (products.length === 0) return '';
  return `<h3>สินค้า${products.length > SUGGESTIONS ? ` ${SUGGESTIONS} จาก ${fmt(products.length)} รายการ พิมพ์ให้ยาวขึ้น` : ''}</h3><div class="taps">${products.slice(0, SUGGESTIONS).map(productTap).join('')}</div>`;
}

// ───────────────────────── find ─────────────────────────
const cellTap = (r) => `<button type="button" class="tap" data-cell="${r.location_id}"><span><b class="mono">${esc(r.code)}</b><small>${r.sku ? about([r.showSku && r.sku, HELD_TH[r.stock_status], r.lot_no && `Lot ${r.lot_no}`, r.expiry_date && `หมดอายุ ${r.expiry_date}`]) : 'ว่าง'}</small></span>${r.sku ? `<span class="num">${fmt(r.qty)} ${esc(r.base_uom)}</span>` : ''}</button>`;

const cellLinks = (cells) => `<div class="taps">${cells.map((c) => `<button type="button" class="tap" data-cell="${c.id}"><b class="mono">${esc(c.code)}</b></button>`).join('')}</div>`;

async function onFind(found, code) {
  if (found.product) return showProduct(found.product);
  if (found.cell) return showCell(found.cell.id);
  if (found.moved) {
    const { cells } = found.moved;
    if (cells.length === 1) await showCell(cells[0].id); else $('#tab-find').innerHTML = `<h2>เลือกช่อง</h2>${cellLinks(cells)}`;
    return say(movedText(found.moved, code), true);
  }
  $('#tab-find').innerHTML = found.rows.length + found.products.length === 0
    ? `<h2>ไม่พบ ${esc(code)}</h2><p class="muted">สแกนบาร์โค้ดสินค้า ป้ายช่อง หรือพิมพ์ SKU ชื่อ Lot</p>`
    : `${suggest(found.products)}${found.rows.length ? `<h3>ช่อง</h3><div class="taps">${found.rows.map((r) => cellTap({ ...r, showSku: true })).join('')}</div>` : ''}`;
}

async function showProduct(product) {
  const sku = encodeURIComponent(product.sku);
  const [found, elsewhere] = await Promise.all([api(url(`search?q=${sku}`)), state.neighbours.length ? api(url(`elsewhere?sku=${sku}`)) : []]);
  const rows = found.filter((r) => r.sku === product.sku);
  const total = rows.reduce((sum, r) => sum + r.qty, 0);
  $('#tab-find').innerHTML = `
    <h2 class="mono">${esc(product.sku)}</h2><p class="muted">${esc(product.name)}</p>
    <p>${rows.length ? `<b>${fmt(total)} ${esc(product.base_uom)}</b> ใน ${new Set(rows.map((r) => r.code)).size} ช่อง` : 'ไม่มีสต็อกในคลังนี้'}${elsewhere.length ? ` · คลังอื่นในไซต์อีก ${fmt(elsewhere.reduce((sum, w) => sum + w.qty, 0))} ${esc(product.base_uom)}` : ''}</p>
    <div class="taps">${rows.map(cellTap).join('')}</div>
    ${elsewhere.length ? `<h3>คลังอื่นในไซต์</h3><div class="taps">${elsewhere.map((w) => `<a class="tap" href="${pageUrl('/phone.html', w)}&q=${sku}"><span><b class="mono">${esc(w.code)}</b><small>${esc(w.name)}</small></span><span class="num">${fmt(w.qty)} ${esc(w.uom)}</span></a>`).join('')}</div>` : ''}
    <div class="actions need-operator"><button type="button" data-receive="${esc(product.sku)}">รับเข้า</button>${rows.length ? `<button type="button" data-pick="${esc(product.sku)}">เบิกตาม FIFO</button>` : ''}</div>`;
}

let shownCell = null;
async function showCell(id) {
  const d = await api(`/api/locations/${id}`);
  shownCell = d;
  const used = d.fill_share !== undefined ? Math.min(100, d.fill_share * 100) : d.capacity_qty ? Math.min(100, (d.qty_in_capacity_uom / d.capacity_qty) * 100) : 0;
  $('#tab-find').innerHTML = `
    <div class="code">${esc(d.code)}${STATUS[d.status] === '' ? '' : `<span class="chip ${esc(d.status)}">${esc(STATUS[d.status] ?? d.status)}</span>`}</div>
    ${d.capacity_qty ? `<div class="meter ${esc(d.occupancy)}"><i style="width:${used}%"></i></div><div class="muted">${d.fill_share !== undefined ? fullBySize(d) : `${fmt(d.qty_in_capacity_uom)} / ${fmt(d.capacity_qty)} ${esc(d.capacity_uom)}`}</div>` : ''}
    <div class="muted">กว้าง ${fmt(d.width_mm)} × ลึก ${fmt(d.depth_mm)} × สูง ${fmt(d.height_mm)} มม.</div>
    ${inFrontNote(d)}
    <h3>สินค้าในช่อง</h3>
    ${d.stock.map((s) => `<div class="take"><div><b class="mono">${esc(s.sku)}</b>${conditionChip(s.stock_status)}<small>${esc(s.name)}</small><small>${about([s.lot_no && `Lot ${s.lot_no}`, s.expiry_date && `หมดอายุ ${s.expiry_date}`, s.qty_reserved > 0 && `จองให้รอบหยิบ ${fmt(s.qty_reserved)}`])}</small></div>
      <div class="num">${fmt(s.qty)} ${esc(s.base_uom)}${s.stock_status === 'good' && d.status === 'active' ? `<br><button type="button" class="ghost need-operator" data-pick="${esc(s.sku)}" data-lot="${esc(s.lot_no)}" data-from="${esc(d.code)}">เบิก</button>` : ''}<br><button type="button" class="ghost need-manager" data-adjust="${s.id}">ปรับยอด</button></div></div>`).join('') || '<p class="muted">ว่าง</p>'}
    <div class="actions">${d.status === 'active' ? `<button type="button" class="need-operator" data-receive-at="${esc(d.code)}">รับเข้าช่องนี้</button>` : ''}<a class="button ghost" href="${pageUrl('/', state.warehouse)}&q=${encodeURIComponent(d.code)}">ดูบน 3D</a>${['active', 'blocked'].includes(d.status) ? `<button type="button" class="need-manager" data-edit="${d.id}">แก้ขนาด แบ่ง รวม</button>` : ''}</div>
    ${editsHtml(d.edits)}`;
}

/** The form that changes the cell itself, in place of its details. */
async function editCell(id) {
  const cell = await api(`/api/locations/${id}`);
  await openCellEditor($('#tab-find'), cell, {
    products: state.products,
    run: (task) => work(async () => { say(); await task(); }, { unsure: 'ค้นหาช่องนั้นดูก่อนกดซ้ำ' }),
    close: () => work(async () => { say(); await showCell(id); }),
    done: async ({ text, cells, labels }) => {
      for (const kind of ['receive', 'pick']) dropPlan(jobs[kind]); // it may name a cell that is gone
      if (cells.length === 1) await showCell(cells[0].id); else $('#tab-find').innerHTML = `<h2>ช่องตอนนี้</h2>${cellLinks(cells)}`;
      if (labels) $('#tab-find').insertAdjacentHTML('beforeend', `<div class="actions"><a class="button" href="${pageUrl('/labels.html', state.warehouse)}&cell=${encodeURIComponent(cells.map((c) => c.code).join(','))}">พิมพ์ป้าย ${cells.length} ช่อง</a></div>`);
      $('.phone-body').scrollTop = 0;
      say(text, true);
    },
  });
  $('.phone-body').scrollTop = 0;
}

// ───────────────────────── receive, and pick one product ─────────────────────────
// Both work the same way: goods and a quantity; without a cell the server plans the cells, and saving posts that very plan.
const KINDS = {
  receive: {
    path: 'putaway', ask: 'แนะนำช่องวาง', direct: 'บันทึกรับเข้า', confirm: 'ยืนยันวางตามนี้', done: 'รับเข้าแล้ว', put: 'วางที่',
    auto: 'ระบบแนะนำช่องให้ หรือสแกนป้ายช่องที่จะวาง',
    line: (l) => [l.reason === 'same-lot' ? 'เติมของล็อตเดียวกัน' : 'ช่องว่าง', `หลังวาง ${fmt(l.after)}/${fmt(l.capacity)} ${l.capacityUom}`, l.bySize && 'คิดจากขนาดสินค้า'],
  },
  pick: {
    path: 'pick', ask: 'หาช่องตาม FIFO', direct: 'ยืนยันเบิก', confirm: 'ยืนยันเบิกตามนี้', done: 'เบิกแล้ว', put: 'จาก',
    auto: 'ระบบเลือกช่องที่รับเข้าก่อนให้ (FIFO)',
    line: (l, uom) => [l.lotNo && `Lot ${l.lotNo}`, `รับ ${l.receivedDate}`, l.expiryDate && `หมดอายุ ${l.expiryDate}`, `จาก ${fmt(l.available)} ${uom}`],
  },
};
const newJob = (refDoc = '') => ({ product: null, qty: '', uom: '', lotNo: '', expiryDate: '', refDoc, cell: '', plan: null, avoid: [], checked: new Set() });
const jobs = { receive: newJob(), pick: newJob() };
const dropPlan = (job) => Object.assign(job, { plan: null, checked: new Set() });

function chooseGoods(kind, { product, uom }, more = {}) {
  const { refDoc, cell } = jobs[kind];
  jobs[kind] = { ...newJob(refDoc), cell: kind === 'receive' ? cell : '', product, uom, ...more };
  openTab(kind);
  const field = `#tab-${kind} [name="qty"]`;
  if (state.busy) focusNext = field; else $(field).focus();
}

function jobHtml(kind) {
  const job = jobs[kind], k = KINDS[kind], { product: p, plan } = job;
  const must = (needed) => (kind === 'receive' && needed ? 'required' : '');
  const units = [p.base_uom, ...p.uoms];
  const moved = plan?.reach ? movedEarlier(plan.reach, (r) => plan.lines.findIndex((l) => l.locationId === r.locationId) + 1) : [];
  const shown = new Set(); // two Lots in one cell: what is in front is said once
  const before = (id) => {
    const i = plan.reach?.findIndex((r) => r.locationId === id) ?? -1;
    if (i < 0 || shown.has(id)) return '';
    shown.add(id);
    return inFrontNote(plan.reach[i], moved[i]);
  };
  return `<form class="form" data-kind="${kind}">
    <div class="goods-card"><div><b class="mono">${esc(p.sku)}</b><div>${esc(p.name)}</div></div><button type="button" class="ghost" data-drop>เปลี่ยน</button></div>
    <div class="row"><label>จำนวน <input name="qty" type="number" inputmode="decimal" min="0.001" step="any" required value="${esc(job.qty)}"></label>
      <label>หน่วย <select name="uom">${units.map((u) => `<option ${u === job.uom ? 'selected' : ''}>${esc(u)}</option>`).join('')}</select></label></div>
    <div class="row"><label>Lot${must(p.lot_control) ? ' *' : ''} <input name="lotNo" maxlength="40" autocapitalize="characters" autocomplete="off" ${must(p.lot_control)} value="${esc(job.lotNo)}"></label>
      ${kind === 'receive' ? `<label>วันหมดอายุ${p.expiry_control ? ' *' : ''} <input name="expiryDate" type="date" ${must(p.expiry_control)} value="${esc(job.expiryDate)}"></label>` : ''}</div>
    <label>เอกสารอ้างอิง <input name="refDoc" maxlength="60" autocomplete="off" value="${esc(job.refDoc)}"></label>
    ${job.cell ? `<p class="where"><span>${k.put}ช่อง <b class="mono">${esc(job.cell)}</b></span><button type="button" class="ghost" data-nocell>ให้ระบบเลือก</button></p>` : plan ? '' : `<p class="where muted">${k.auto}</p>`}
    ${plan ? `<div><h3>${kind === 'receive' ? 'วางตามนี้' : 'หยิบตามลำดับนี้'}</h3>${plan.lines.map((l, i) => `
      ${before(l.locationId)}<div class="plan-line ${job.checked.has(l.code) ? 'checked' : ''}"><span class="no">${job.checked.has(l.code) ? '✓' : i + 1}</span>
        <div><b class="mono">${esc(l.code)}</b><small>${about(k.line(l, plan.uom))}</small></div><span class="num">${fmt(l.qty)} ${esc(plan.uom)}</span>
        ${kind === 'receive' ? `<button type="button" class="ghost" data-skip="${l.locationId}" aria-label="ข้าม ${esc(l.code)} หาช่องอื่น">ข้าม</button>` : ''}</div>`).join('')}
      ${(plan.skipped ?? []).map((s) => `<p class="small muted">ข้าม ${esc(s.code)} ${fmt(s.qty)} ${esc(plan.uom)}: ${REASON[s.reason]}</p>`).join('')}
      ${plan.expired ? '<p class="msg err">วันหมดอายุผ่านไปแล้ว ของนี้จะไม่ถูกเลือกตอนเบิก FIFO</p>' : ''}</div>` : ''}
    <button class="wide">${job.cell ? k.direct : plan ? k.confirm : k.ask}</button>
  </form>`;
}

const askPlan = (kind, more) => {
  const { product, qty, uom, lotNo, expiryDate, refDoc, avoid } = jobs[kind];
  return post(url(KINDS[kind].path), { sku: product.sku, qty, uom, lotNo, expiryDate, refDoc, avoid, ...more });
};

async function submitJob(kind) {
  const job = jobs[kind], k = KINDS[kind];
  say();
  if (!job.cell && !job.plan) {
    job.plan = await askPlan(kind);
    draw();
    return reveal(`#tab-${kind} form > button`);
  }
  let codes = [job.cell];
  if (job.cell) {
    await post('/api/movements', {
      warehouseId: state.warehouse.id, type: kind, sku: job.product.sku, qty: Number(job.qty), uom: job.uom, lotNo: job.lotNo, refDoc: job.refDoc,
      ...(kind === 'receive' ? { toCode: job.cell, expiryDate: job.expiryDate } : { fromCode: job.cell }),
    });
  } else {
    try { codes = (await askPlan(kind, { save: true, plan: job.plan.key })).lines.map((l) => l.code); } catch (e) {
      if (e.status) { dropPlan(job); if (e.details?.key) job.plan = e.details; draw(); }
      throw e;
    }
  }
  const text = `${k.done} ${job.product.sku} ${fmt(job.qty)} ${job.uom} ${k.put} ${[...new Set(codes)].join(', ')}`;
  jobs[kind] = newJob(job.refDoc); // the next product of the same document
  if (kind === 'pick') await openList(); else draw();
  say(text, true);
}

/** A cell scanned while a plan is on the screen: is it one of the plan's? */
function checkCell(job, code) {
  const line = job.plan.lines.findIndex((l) => l.code === code);
  if (line < 0) return say(`${code} ไม่อยู่ในแผนนี้ ต้องไป ${job.plan.lines.filter((l) => !job.checked.has(l.code)).map((l) => l.code).join(', ') || 'ครบแล้ว'}`);
  job.checked.add(code);
  draw();
  reveal('.phone section:not([hidden]) form > button');
  say(`ถูกช่อง ${code} จำนวน ${fmt(job.plan.lines.filter((l) => l.code === code).reduce((sum, l) => sum + l.qty, 0))} ${job.plan.uom}`, true);
}

function onReceive(found, code) {
  const job = jobs.receive;
  if (found.product) {
    if (job.product?.sku !== found.product.sku) return chooseGoods('receive', found);
    if (job.plan) return say(`ถูกสินค้า ${found.product.sku}`, true);
    job.uom = found.uom;
    return draw();
  }
  if (found.cell) {
    if (job.plan) return checkCell(job, found.cell.code);
    job.cell = found.cell.code;
    return draw();
  }
  notExact('receive', found, code);
}

/** Text that names no product exactly: offer the ones that look like it, above what is on the tab. */
function notExact(kind, { products }, code) {
  if (products.length === 0) return say(`ไม่พบสินค้าหรือช่อง ${code}`);
  const el = $(`#tab-${kind}`);
  el.querySelector('.suggested')?.remove();
  el.insertAdjacentHTML('afterbegin', `<div class="suggested">${suggest(products)}</div>`);
  $('.phone-body').scrollTop = 0;
}

// ───────────────────────── pick orders, and zones of pick rounds ─────────────────────────
let orders = [], rounds = [];
let walk = null; // { plan, at, cell: scanned right, goods: SKUs scanned right }

const setTargetInUrl = (target) => history.replaceState(null, '', `?${walkSearch(target)}#pick`);
async function openList() {
  walk = null;
  setTargetInUrl(null);
  const [{ open }, inRounds] = await Promise.all([api(url('orders')), api(url('rounds'))]);
  [orders, rounds] = [open.filter((o) => !o.roundNo), inRounds];
  draw();
}
/** `target` as in rounds.js. */
async function openWalk(target) {
  setTargetInUrl(target);
  let plan;
  try { plan = await loadWalk(url, target); } catch (e) {
    if (e.status) await openList(); // closed or cancelled meanwhile
    throw e;
  }
  if (plan.stops.length > 0 || plan.order) return startWalk(plan);
  await openList();
  say(`${titleOf(plan)} หยิบครบแล้ว`, true);
}
function startWalk(plan) {
  restoreTicks(plan);
  walk = { plan };
  goTo(Math.max(0, plan.stops.findIndex((s) => !s.done)));
}
function goTo(at) {
  Object.assign(walk, { at, cell: false, goods: new Set() });
  draw();
}

const listHtml = () => `
  ${rounds.length ? `<h3>รอบหยิบ แยกตามโซน</h3><div class="taps">${zoneButtons(rounds, 'tap')}</div>` : ''}
  ${orders.length ? `<h3>ใบเบิกที่รอหยิบ ${orders.length} ใบ</h3><div class="taps">${orders.map((o) => `<button type="button" class="tap" data-order="${o.id}"><span><b class="mono">PICK-${o.no}</b>${o.refDoc ? ` ${esc(o.refDoc)}` : ''}
    <small>${o.lines.length} รายการ: ${esc(o.lines.slice(0, 3).map((l) => `${l.sku} ${fmt(l.qty)} ${l.uom}`).join(', '))}${o.lines.length > 3 ? ' …' : ''}</small></span></button>`).join('')}</div>` : rounds.length ? '' : '<h2>ไม่มีใบเบิกที่รอหยิบ</h2>'}
  <p class="muted">เบิกสินค้าเดียวโดยไม่ใช้ใบเบิก: สแกนสินค้าได้เลย</p>
  <a class="button ghost" href="${pageUrl('/orders.html', state.warehouse)}#new">+ สร้างใบเบิก</a>`;

function walkHtml() {
  const { plan, at } = walk;
  const { order, stops, short, skipped } = plan;
  const { refDoc, note } = order ?? { note: plan.round.note };
  const stop = stops[at];
  const done = stops.filter((s) => s.done).length;
  const all = done === stops.length;
  return `
    <div class="order-head"><div><b class="mono">${titleOf(plan)}</b>${refDoc ? ` ${esc(refDoc)}` : ''}</div><button type="button" class="ghost" data-list>งานอื่น</button></div>
    ${note ? `<p class="note">${esc(note)}</p>` : ''}${order ? '' : pickerNote(plan)}
    ${short.length ? `<div class="short" role="alert"><b>สต็อกไม่พอ ยังยืนยันไม่ได้</b><ul>${short.map((s) => `<li>${esc(s.sku)}${s.lotNo ? ` Lot ${esc(s.lotNo)}` : ''} มี ${fmt(s.found)} จาก ${fmt(s.wanted)} ${esc(s.uom)}</li>`).join('')}</ul><a href="${pageUrl('/orders.html', state.warehouse)}#edit=${order.id}">แก้ใบเบิก</a></div>` : ''}
    ${stop ? `<div class="meter full"><i style="width:${(done / stops.length) * 100}%"></i></div><div class="muted">หยิบแล้ว ${done} จาก ${stops.length} จุด</div>
    <article class="stop-card ${stop.done ? 'done' : ''}">
      <div class="muted">จุดที่ ${at + 1}${stop.done ? ' · หยิบแล้ว' : ''}</div>
      <div class="code">${esc(stop.code)}</div>${walk.cell ? '<div class="verified">✓ ถูกช่อง</div>' : ''}
      ${inFrontNote(stop, movedEarlier(stops)[at])}
      ${stop.closed ? '<p class="msg err">ช่องปิดอยู่ กด “ของไม่ครบ” ให้ระบบหาช่องอื่น</p>' : ''}
      ${stop.picks.map((p, n) => { const { qty, uom, base } = pickAmount(p); return `<div class="take"><div><b class="mono">${esc(p.sku)}</b>${walk.goods.has(p.sku) ? ' <span class="verified">✓ ถูกสินค้า</span>' : ''}<small>${esc(p.name)}</small>
        <small>${about([p.lotNo && `Lot ${p.lotNo}`, `รับ ${p.receivedDate}`, p.expiryDate && `หมดอายุ ${p.expiryDate}`])}</small></div><div class="num">${fmt(qty)} ${esc(uom)}${base ? `<small>${fmt(base.qty)} ${esc(base.uom)}</small>` : ''}</div></div>${order ? '' : `${ordersOf(p)}${stop.done ? '' : `<button type="button" class="ghost" data-missing="${n}">ของไม่ครบ</button>`}`}`; }).join('')}
    </article>
    <div class="step"><button type="button" class="ghost" data-go="${at - 1}" aria-label="จุดก่อนหน้า" ${at === 0 ? 'disabled' : ''}>‹</button>
      <button type="button" data-done class="${stop.done ? 'ghost' : ''}">${stop.done ? 'ยังไม่ได้หยิบ' : 'หยิบแล้ว'}</button>
      <button type="button" class="ghost" data-go="${at + 1}" aria-label="จุดถัดไป" ${at === stops.length - 1 ? 'disabled' : ''}>›</button></div>
    <details><summary>ดูทุกจุด</summary><div class="taps">${stops.map((s, i) => `<button type="button" class="tap ${s.done ? 'done' : ''}" data-go="${i}" ${i === at ? 'aria-current="step"' : ''}><span>${s.done ? '✓' : i + 1} <b class="mono">${esc(s.code)}</b><small>${esc([...new Set(s.picks.map((p) => p.sku))].join(', '))}</small></span></button>`).join('')}</div></details>` : ''}
    ${skipped.map((s) => `<p class="small muted">ข้าม ${esc(s.code)} ${esc(s.sku)} ${fmt(s.qty)} ${esc(s.uom)}: ${REASON[s.reason]}</p>`).join('')}
    <button type="button" class="wide ${all ? '' : 'ghost'}" data-confirm ${short.length || !stops.length ? 'disabled' : ''}>${order ? 'ยืนยันเบิกทั้งใบ' : `ยืนยันหยิบโซน ${esc(plan.zone)}`}</button>`;
}

function toggleDone() {
  const { plan, at } = walk;
  const stop = plan.stops[at];
  stop.done = !stop.done;
  saveTicks(plan);
  say();
  if (!stop.done) return draw();
  // on to the next one that is left, going round to those that were passed over
  const order = plan.stops.map((_, i) => (at + 1 + i) % plan.stops.length);
  const next = order.find((i) => !plan.stops[i].done);
  if (next !== undefined) { goTo(next); $('.phone-body').scrollTop = 0; return; }
  draw();
  say('หยิบครบทุกจุดแล้ว กดยืนยันเพื่อตัดสต็อก', true);
  reveal('[data-confirm]');
}

async function confirmPicked() {
  const { plan } = walk;
  say();
  let text;
  try { text = await confirmWalk(url, plan); } catch (e) {
    if (e.details?.key) startWalk(e.details);
    throw e;
  }
  forgetTicks(plan);
  await openList();
  say(text, true);
}

/** Not inside work(): the page must stay alive under the dialog. */
async function missing(n) {
  const { plan, at } = walk;
  const text = await askMissing(url, plan, plan.stops[at], plan.stops[at].picks[n]);
  if (!text) return;
  await work(async () => {
    try { startWalk(await loadWalk(url, targetInUrl())); if (plan.stops.length && !walk.plan.stops.length) await openList(); } catch (e) {
      if (!e.status) throw e;
      await openList(); // that was the last of the round
    }
    say(text, true);
  });
}

async function onPick(found, code) {
  if (walk) {
    if (!found.product && !found.cell) return say(`ไม่พบสินค้าหรือช่อง ${code}`);
    if (!walk.plan.stops.length) return;
    const answer = checkScan(walk.plan.stops, walk.at, found);
    if (answer.ok && found.cell) walk.cell = true;
    if (answer.ok && found.product) walk.goods.add(found.product.sku);
    draw();
    say(answer.text, answer.ok);
    return reveal('.step');
  }
  const job = jobs.pick;
  if (found.product) {
    if (job.plan && job.product.sku === found.product.sku) return say(`ถูกสินค้า ${found.product.sku}`, true);
    return chooseGoods('pick', found);
  }
  if (found.cell) {
    if (job.plan) return checkCell(job, found.cell.code);
    openTab('find'); // what is in it, each with its own pick button
    return showCell(found.cell.id);
  }
  notExact('pick', found, code);
}

// ───────────────────────── tabs ─────────────────────────
const HINT = { find: 'SKU, ชื่อสินค้า, Lot หรือช่อง', receive: 'บาร์โค้ด, SKU หรือช่องที่จะวาง', pick: 'บาร์โค้ด, SKU หรือช่อง' };
function draw() {
  const { tab } = state;
  if (tab === 'receive') $('#tab-receive').innerHTML = jobs.receive.product ? jobHtml('receive') : `<h2>รับสินค้าเข้าคลัง</h2><p class="muted">สแกนบาร์โค้ดสินค้า ใส่จำนวน แล้วระบบแนะนำช่องวาง</p>${jobs.receive.cell ? `<p>จะวางที่ช่อง <b class="mono">${esc(jobs.receive.cell)}</b> สแกนสินค้าต่อ</p>` : ''}`;
  if (tab === 'pick') $('#tab-pick').innerHTML = walk ? walkHtml() : jobs.pick.product ? jobHtml('pick') : listHtml();
}
function openTab(tab) {
  if (!(tab in HINT) || (tab !== 'find' && !state.operator)) tab = 'find';
  state.tab = tab;
  for (const b of document.querySelectorAll('.phone-tabs button')) { if (b.dataset.tab === tab) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current'); }
  for (const s of document.querySelectorAll('.phone-body section')) s.hidden = s.id !== `tab-${tab}`;
  $('#code').placeholder = HINT[tab];
  if (location.hash.slice(1) !== tab) history.replaceState(null, '', `#${tab}`);
  $('.phone-body').scrollTop = 0;
  draw();
}

$('#code-form').addEventListener('submit', (e) => { e.preventDefault(); onCode($('#code').value); });
$('#scan').addEventListener('click', async () => {
  if (state.busy) return;
  const stop = state.tab === 'pick' ? walk?.plan.stops[walk.at] : null;
  const code = await scanCode(stop ? `จุดที่ ${walk.at + 1}: ${stop.code}` : { find: 'สแกนสินค้าหรือช่อง', receive: 'สแกนสินค้าที่รับเข้า หรือช่องที่จะวาง', pick: 'สแกนสินค้าหรือช่อง' }[state.tab]);
  if (code) onCode(code);
});

const byFormField = (e) => {
  const form = e.target.closest('form[data-kind]');
  if (!form || !e.target.name) return;
  const job = jobs[form.dataset.kind];
  job[e.target.name] = e.target.value;
  job.avoid = [];
  if (!job.plan) return;
  dropPlan(job); // the plan was for something else; keep the field that is being typed in
  const { name } = e.target;
  draw();
  document.querySelector(`#tab-${form.dataset.kind} [name="${name}"]`).focus();
};
$('.phone-body').addEventListener('input', byFormField);
$('.phone-body').addEventListener('submit', (e) => {
  e.preventDefault();
  const { kind } = e.target.dataset;
  work(() => submitJob(kind), { unsure: jobs[kind].plan || jobs[kind].cell ? 'ค้นหาช่องนั้นดูยอดก่อนกดซ้ำ' : '' });
});

$('.phone').addEventListener('click', (e) => {
  const button = e.target.closest('button');
  if (!button) return;
  const d = button.dataset, job = jobs[state.tab];
  const product = (sku) => { const p = state.products.find((x) => x.sku === sku); return { product: p, uom: p.base_uom }; };
  if (d.tab) {
    say();
    openTab(d.tab);
    if (d.tab === 'pick' && !walk && !jobs.pick.product) work(openList);
  } else if (d.cell || d.look) { work(async () => { await showCell(d.cell ?? d.look); openTab('find'); }); }
  else if (d.adjust) {
    say();
    openAdjust(state.warehouse, shownCell, shownCell.stock.find((s) => s.id === d.adjust), (text) => work(async () => { await showCell(shownCell.id); say(text, true); }));
  } else if (d.edit) { say(); work(() => editCell(d.edit)); }
  else if (d.product) { say(); if (state.tab === 'find') work(() => showProduct(product(d.product).product)); else chooseGoods(state.tab, product(d.product)); }
  else if (d.receive) { say(); jobs.receive.cell = ''; chooseGoods('receive', product(d.receive)); }
  else if (d.receiveAt) { say(); jobs.receive = { ...jobs.receive, cell: d.receiveAt, plan: null }; openTab('receive'); }
  else if (d.pick) { say(); walk = null; setTargetInUrl(null); chooseGoods('pick', product(d.pick), { lotNo: d.lot ?? '', cell: d.from ?? '' }); }
  else if ('drop' in d) { say(); jobs[state.tab] = newJob(job.refDoc); if (state.tab === 'pick') work(openList); else draw(); }
  else if ('nocell' in d) { job.cell = ''; draw(); }
  else if (d.skip) {
    work(async () => {
      job.avoid.push(d.skip);
      try { say(); const plan = await askPlan('receive'); dropPlan(job); job.plan = plan; } catch (err) { job.avoid.pop(); throw err; } // the plan on the screen still stands
      draw();
    });
  } else if (d.order) { say(); work(() => openWalk({ order: d.order })); }
  else if (d.round) { say(); work(() => openWalk({ round: d.round, zone: d.zone })); }
  else if ('take' in d) { say(); work(async () => { const plan = await takeZone(url, walk.plan); restoreTicks(plan); walk.plan = plan; if (walk.at >= plan.stops.length) return openWalk(targetInUrl()); draw(); }); }
  else if (d.missing) { say(); missing(d.missing); }
  else if ('list' in d) { say(); work(openList); }
  else if (d.go) { say(); goTo(Number(d.go)); }
  else if ('done' in d) toggleDone();
  else if ('confirm' in d) {
    const left = walk.plan.stops.filter((s) => !s.done).length;
    if (left === 0 || confirm(`ยังไม่ได้หยิบ ${left} จุด ตัดสต็อก${walk.plan.order ? 'ทั้งใบ' : 'ทั้งโซน'}เลยไหม?`)) work(confirmPicked, { unsure: 'กด “งานอื่น” ถ้างานนี้ไม่อยู่ในรายการแล้ว แปลว่าตัดสต็อกแล้ว' });
  }
});

// ───────────────────────── boot ─────────────────────────
const page = await openPage('phone');
if (page && !page.warehouse) say('บริษัทนี้ยังไม่มีคลังสินค้า เพิ่มคลังในหน้าคลังสินค้าก่อน');
else if (page) {
  state.warehouse = page.warehouse;
  state.neighbours = sameSite(page.warehouses, page.warehouse);
  state.operator = document.body.classList.contains('can-operate');
  $('#tab-find').innerHTML = '<h2>ค้นหาของในคลัง</h2><p class="muted">สแกนบาร์โค้ดสินค้าหรือป้ายช่อง หรือพิมพ์ด้านบน</p>';
  await work(async () => { state.products = await api('/api/products'); });
  $('#scan').disabled = false;
  const target = targetInUrl();
  openTab(location.hash.slice(1));
  if (state.tab === 'pick') work(() => (target ? openWalk(target) : openList()));
  const q = new URLSearchParams(location.search).get('q');
  if (q && state.tab === 'find') onCode(q);
  window.addEventListener('hashchange', () => openTab(location.hash.slice(1)));
}
