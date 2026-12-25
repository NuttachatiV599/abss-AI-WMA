// Opening stock: bring the file in, count on the floor, confirm. What people count is saved line by line as they go,
// so several can count at once; nothing is stock until a manager confirms.

import { $, api, esc } from './common.js';
import { openImport } from './opening-import.js';
import { can, openPage } from './shell.js';

const CELLS_SHOWN = 100;
const state = { warehouse: null, count: null, confirmed: [], filter: 'all', shown: CELLS_SHOWN };
const url = (path = '') => `/api/warehouses/${state.warehouse.id}/opening${path}`;
const qty = (n) => Number(n).toLocaleString('th-TH', { maximumFractionDigits: 3 });
const say = (text, ok = true) => { $('#msg').className = `msg ${ok ? 'ok' : 'err'}`; $('#msg').innerHTML = text; };

const FILTERS = {
  all: ['ทั้งหมด', () => true],
  left: ['ยังไม่นับ', (l) => l.counted === null],
  diff: ['ต่างจากไฟล์', (l) => l.counted !== null && l.counted !== l.expected],
  problem: ['ต้องแก้', (l) => l.problem],
};
const linesOf = (name) => state.count.lines.filter(FILTERS[name][1]);

// ───────────────────────── drawing ─────────────────────────
function render() {
  $('#start').hidden = Boolean(state.count);
  $('#counting').hidden = !state.count;
  if (state.count) { renderProgress(); renderLines(); }
  $('#confirmed').hidden = state.confirmed.length === 0;
  $('#confirmed').innerHTML = `<h2>ยืนยันแล้ว</h2><table><thead><tr><th>ใบนับ</th><th>เมื่อ</th><th>โดย</th><th class="num">รายการ</th><th class="num">ต่างจากไฟล์</th></tr></thead><tbody>
    ${state.confirmed.map((c) => `<tr><td>OPENING-${c.no}</td><td>${new Date(c.postedAt).toLocaleString('th-TH', { dateStyle: 'medium', timeStyle: 'short' })}</td><td>${esc(c.postedBy)}</td><td class="num">${qty(c.lines)}</td><td class="num">${qty(c.different)}</td></tr>`).join('')}</tbody></table>`;
}

function renderProgress() {
  const { no, lines, createdBy } = state.count;
  const done = lines.length - linesOf('left').length;
  $('#done').textContent = `นับแล้ว ${qty(done)} จาก ${qty(lines.length)} รายการ`;
  $('#about').textContent = `ใบนับ OPENING-${no} · นำเข้าโดย ${createdBy}`;
  $('#bar').style.width = `${lines.length ? (done / lines.length) * 100 : 0}%`;
  $('#filters').innerHTML = Object.entries(FILTERS).filter(([name]) => name !== 'problem' || linesOf(name).length > 0 || state.filter === name)
    .map(([name, [label]]) => `<button type="button" data-filter="${name}" aria-pressed="${state.filter === name}">${label} ${qty(linesOf(name).length)}</button>`).join('');
}

function renderLines() {
  const words = $('#filter').value.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const found = linesOf(state.filter).filter((l) => {
    const hay = [l.code, l.sku, l.name, l.lotNo].join(' ').toLowerCase();
    return words.every((w) => hay.includes(w));
  });
  const cells = Map.groupBy ? Map.groupBy(found, (l) => l.code) : found.reduce((m, l) => m.set(l.code, [...(m.get(l.code) ?? []), l]), new Map());
  $('#lines').innerHTML = found.length === 0 ? '' : `<thead><tr><th>สินค้า</th><th>Lot / วันที่</th><th class="num">ในไฟล์</th><th>นับได้</th><th>ผล</th><th data-need="count_manage"></th></tr></thead>
    ${[...cells].slice(0, state.shown).map(([code, lines]) => `<tbody data-cell="${esc(code)}">
      <tr class="cell"><th colspan="6" scope="rowgroup"><span class="code">${esc(code)}</span>${exactButton(lines)}</th></tr>
      ${lines.map(lineRow).join('')}</tbody>`).join('')}`;
  $('#more').innerHTML = found.length === 0 ? '<span class="muted">ไม่มีรายการ</span>'
    : cells.size > state.shown ? `<button type="button" class="ghost">แสดงเพิ่ม (อีก ${qty(cells.size - state.shown)} ช่อง)</button>` : '';
}

/** One tap when a whole cell is right; a single line has its own button already. */
const exactButton = (lines) => (lines.filter((l) => l.counted === null).length > 1 ? '<button type="button" class="ghost" data-need="count" data-exact-cell>ตรงทั้งช่อง</button>' : '');

const lineRow = (l) => `<tr class="line" data-line="${l.id}">
  <td class="goods"><span class="sku">${esc(l.sku)}</span><div class="muted small">${esc(l.name)}</div></td>
  <td class="lot">${esc(l.lotNo || '–')}<div class="muted small">${[l.receivedDate && `รับ ${l.receivedDate}`, l.expiryDate && `หมดอายุ ${l.expiryDate}`].filter(Boolean).join(' · ')}</div></td>
  <td class="num expected">${l.expected ? `${qty(l.expected)} ${esc(l.uom)}` : 'ไม่มีในไฟล์'}</td>
  <td class="count"><label><input type="number" ${can('count') ? '' : 'disabled'} min="0" step="any" inputmode="decimal" value="${l.counted ?? ''}" aria-label="นับได้ ${esc(`${l.code} ${l.sku} ${l.lotNo}`)}">${esc(l.uom)}</label></td>
  <td class="result" aria-live="polite">${resultOf(l)}</td>
  <td class="remove-cell" data-need="count_manage"><button type="button" class="remove" aria-label="เอา ${esc(`${l.sku} ใน ${l.code}`)} ออกจากใบนับ">×</button></td></tr>`;

function resultOf(l) {
  const problem = l.problem ? `<div class="err small">${esc(l.problem)}</div>` : '';
  if (l.counted === null) return `<button type="button" class="ghost" data-need="count" data-exact>ตรงตามไฟล์</button>${problem}`;
  const diff = Math.round((l.counted - l.expected) * 1000) / 1000;
  return `${diff === 0 ? '<span class="ok">✓ ตรง</span>' : `<span class="diff">${diff > 0 ? `เกิน ${qty(diff)}` : `ขาด ${qty(-diff)}`}</span>`}${problem}`;
}

// ───────────────────────── counting ─────────────────────────
const lineById = (id) => state.count.lines.find((l) => l.id === id);

/** Saves counts and redraws only those lines, so the next box being typed in is left alone. */
async function save(counts) {
  const rows = new Map(counts.map(({ id }) => [id, $(`[data-line="${id}"]`)]));
  const cell = rows.values().next().value?.closest('tbody');
  try {
    const { lines } = await api(url('/counts'), { method: 'PUT', body: JSON.stringify({ counts }) });
    for (const line of lines) {
      Object.assign(lineById(line.id), line);
      const row = rows.get(line.id);
      row.querySelector('.result').innerHTML = resultOf(line);
      const input = row.querySelector('input');
      if (input !== document.activeElement) input.value = line.counted ?? '';
    }
    const inCell = [...cell.querySelectorAll('.line')].map((row) => lineById(row.dataset.line));
    if (!exactButton(inCell)) cell.querySelector('[data-exact-cell]')?.remove();
    renderProgress();
    say('');
  } catch (e) {
    for (const row of rows.values()) row.querySelector('.result').innerHTML = `<span class="err">ยังไม่ได้บันทึก: ${esc(e.message)}</span> <button type="button" class="ghost" data-retry>ลองอีกครั้ง</button>`;
  }
}
const typed = (row) => ({ id: row.dataset.line, qty: row.querySelector('input').value });
const exact = (lines) => lines.map((l) => ({ id: l.id, qty: l.expected }));

$('#lines').addEventListener('change', (e) => { if (e.target.matches('input')) save([typed(e.target.closest('.line'))]); });
$('#lines').addEventListener('keydown', (e) => {
  if (e.key !== 'Enter' || !e.target.matches('input')) return;
  const inputs = [...$('#lines').querySelectorAll('input')];
  (inputs[inputs.indexOf(e.target) + 1] ?? e.target).focus(); // leaving the box saves it
  if (document.activeElement === e.target) e.target.blur();
});
$('#lines').addEventListener('click', async (e) => {
  const button = e.target.closest('button');
  if (!button) return;
  const row = button.closest('.line');
  if ('retry' in button.dataset) return save([typed(row)]);
  if ('exact' in button.dataset) return save(exact([lineById(row.dataset.line)]));
  if ('exactCell' in button.dataset) return save(exact([...button.closest('tbody').querySelectorAll('.line')].map((r) => lineById(r.dataset.line)).filter((l) => l.counted === null)));
  const line = lineById(row.dataset.line);
  if (!confirm(`เอา ${line.sku} ในช่อง ${line.code} ออกจากใบนับ?`)) return;
  await attempt(() => api(url(`/lines/${line.id}`), { method: 'DELETE' }), `เอา ${esc(line.sku)} ออกจากช่อง ${esc(line.code)} แล้ว`);
});

/** Goods on the floor that the file does not know. */
async function openFound() {
  const products = await api('/api/products');
  const dialog = document.createElement('dialog');
  dialog.innerHTML = `<form class="form">
    <h2>พบของนอกไฟล์</h2>
    <label>Location <input name="code" required maxlength="24" placeholder="F1-02-03" autocapitalize="characters"></label>
    <label>SKU <input name="sku" required list="skus" maxlength="40" autocomplete="off"></label>
    <datalist id="skus">${products.map((p) => `<option value="${esc(p.sku)}">${esc(p.name)}</option>`).join('')}</datalist>
    <div class="row"><label>นับได้ <input name="qty" type="number" min="0.001" step="any" inputmode="decimal" required></label><label>หน่วย <select name="uom"></select></label></div>
    <div class="row"><label>Lot <input name="lotNo" maxlength="40"></label><label>วันหมดอายุ <input name="expiryDate" type="date"></label></div>
    <label>วันที่รับ (ใช้จัดลำดับ FIFO) <input name="receivedDate" type="date"></label>
    <p class="msg err" role="alert"></p>
    <div class="dialog-actions"><button type="button" class="ghost">ยกเลิก</button><button>เพิ่มในใบนับ</button></div>
  </form>`;
  const form = dialog.querySelector('form');
  const [close, add] = dialog.querySelectorAll('.dialog-actions button');
  form.sku.addEventListener('input', () => {
    const p = products.find((x) => x.sku === form.sku.value.trim().toUpperCase());
    form.uom.innerHTML = p ? [p.base_uom, ...p.uoms].map((u) => `<option>${esc(u)}</option>`).join('') : '';
    form.lotNo.required = Boolean(p?.lot_control);
    form.expiryDate.required = Boolean(p?.expiry_control);
  });
  close.addEventListener('click', () => dialog.close());
  dialog.addEventListener('close', () => dialog.remove());
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    add.disabled = true;
    try {
      const { lines: [line] } = await api(url('/lines'), { method: 'POST', body: JSON.stringify(Object.fromEntries(new FormData(form))) });
      dialog.close();
      await reload();
      say(`เพิ่ม ${esc(line.sku)} ในช่อง ${esc(line.code)} แล้ว`);
    } catch (err) { dialog.querySelector('.msg').textContent = err.message; add.disabled = false; }
  });
  document.body.append(dialog);
  dialog.showModal();
}

// ───────────────────────── confirming ─────────────────────────
/** Looks at the latest numbers first: others may still be counting. */
async function openConfirm() {
  await reload();
  if (!state.count) return;
  for (const [name, text] of [['left', 'ยังไม่ได้นับ'], ['problem', 'ต้องแก้ก่อนยืนยัน']]) {
    const lines = linesOf(name);
    if (lines.length === 0) continue;
    show(name);
    return say(`${text} ${qty(lines.length)} รายการ`, false);
  }
  const { no, revision, lines } = state.count;
  const different = linesOf('diff');
  const LISTED = 200;
  const dialog = document.createElement('dialog');
  dialog.className = 'wide';
  dialog.innerHTML = `<h2>ยืนยันยอด OPENING-${no}</h2>
    <div class="tally"><span>ช่อง <b>${qty(new Set(lines.map((l) => l.code)).size)}</b></span><span>รายการ <b>${qty(lines.length)}</b></span><span>ตรงตามไฟล์ <b>${qty(lines.length - different.length)}</b></span><span class="warned">ต่างจากไฟล์ <b>${qty(different.length)}</b></span></div>
    ${different.length ? `<div class="rows"><table><thead><tr><th>Location</th><th>SKU</th><th>Lot</th><th class="num">ในไฟล์</th><th class="num">นับได้</th></tr></thead><tbody>
      ${different.slice(0, LISTED).map((l) => `<tr><td>${esc(l.code)}</td><td>${esc(l.sku)}</td><td>${esc(l.lotNo || '–')}</td><td class="num">${l.expected ? qty(l.expected) : 'ไม่มี'}</td><td class="num"><b>${qty(l.counted)}</b> ${esc(l.uom)}</td></tr>`).join('')}</tbody></table></div>
      ${different.length > LISTED ? `<p class="muted small">แสดง ${LISTED} จาก ${qty(different.length)} รายการ</p>` : ''}` : ''}
    <p>ยอดที่นับได้จะเป็นสต็อกในระบบทันที และแก้ใบนับนี้ไม่ได้อีก</p>
    <p class="msg err" role="alert"></p>
    <div class="dialog-actions"><button type="button" class="ghost">กลับไปตรวจ</button><button type="button">ยืนยันยอด</button></div>`;
  const [back, go] = dialog.querySelectorAll('.dialog-actions button');
  back.addEventListener('click', () => dialog.close());
  dialog.addEventListener('close', () => dialog.remove());
  go.addEventListener('click', async () => {
    go.disabled = true;
    try {
      const done = await api(url('/confirm'), { method: 'POST', body: JSON.stringify({ revision }) });
      dialog.close();
      await reload();
      say(`ยืนยัน OPENING-${done.no} แล้ว ${qty(done.posted)} รายการเป็นสต็อกในระบบ <a href="/?warehouse=${state.warehouse.id}#cell">ดูในคลัง 3D</a>`);
    } catch (e) {
      dialog.querySelector('.msg').textContent = e.message; // someone counted meanwhile: go back and look again
    }
  });
  document.body.append(dialog);
  dialog.showModal();
}

// ───────────────────────── boot ─────────────────────────
async function reload(done) {
  const { count, confirmed } = await api(url());
  Object.assign(state, { count, confirmed });
  render();
  if (done) say(esc(done)); else say('');
}
async function attempt(work, done) {
  try { await work(); await reload(); say(done); } catch (e) { say(esc(e.message), false); }
}
function show(filter) {
  Object.assign(state, { filter, shown: CELLS_SHOWN });
  renderProgress();
  renderLines();
}

$('#filter').addEventListener('input', () => { state.shown = CELLS_SHOWN; renderLines(); });
$('#filters').addEventListener('click', (e) => { const name = e.target.dataset.filter; if (name) show(name); });
$('#more').addEventListener('click', (e) => { if (e.target.matches('button')) { state.shown += CELLS_SHOWN; renderLines(); } });
for (const b of document.querySelectorAll('[data-import]')) b.addEventListener('click', () => openImport(state.warehouse, reload));
$('#found').addEventListener('click', () => openFound().catch((e) => say(esc(e.message), false)));
$('#confirm').addEventListener('click', () => openConfirm().catch((e) => say(esc(e.message), false)));
$('#cancel').addEventListener('click', () => {
  if (confirm(`ยกเลิกใบนับ OPENING-${state.count.no}? รายการและยอดที่นับไว้ ${qty(state.count.lines.length)} รายการจะหายไป สต็อกในระบบไม่เปลี่ยน`)) {
    attempt(() => api(url(), { method: 'DELETE' }), 'ยกเลิกใบนับแล้ว');
  }
});
// Coming back to the page shows what others counted meanwhile, unless something here is half typed or unsaved.
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && state.count && !document.querySelector('dialog, #lines input:focus, [data-retry]')) reload().catch(() => {});
});

const page = await openPage('opening');
if (page && !page.warehouse) say('บริษัทนี้ยังไม่มีคลังสินค้า <a href="/warehouses.html">เพิ่มคลังก่อน</a>', false);
else if (page) {
  state.warehouse = page.warehouse;
  $('#start .wait').hidden = can('count_manage');
  reload().catch((e) => say(`โหลดใบนับไม่ได้: ${esc(e.message)}`, false));
}
