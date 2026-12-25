// Bringing in a file someone exported from SAP by hand: choose it, see which column is which, see what each product or
// document would do, then import the ones that are ticked. Nothing has to be set up first.

import { api, esc, fmt } from './common.js';
import { KEY_FIELD, SAP_FIELDS, ambiguous, guessColumns, guessDecimal, mapRows, parts } from './sap-columns.js';
import { readTable } from './spreadsheet.js';

const TITLE = { products: 'นำเข้าสินค้าจาก SAP', purchases: 'นำเข้าใบสั่งซื้อจาก SAP', orders: 'นำเข้าใบเบิกจาก SAP' };
const HINT = { products: 'เช่น รายการวัสดุจาก MM60', purchases: 'เช่น รายการใบสั่งซื้อจาก ME2N ระดับรายการ (item)', orders: 'เช่น รายการใบส่งของจาก VL06O ระดับรายการ (item)' };
const UNIT = { products: 'รายการ', purchases: 'ใบ', orders: 'ใบ' };
const ACTION = { create: 'เพิ่มใหม่', update: 'แก้ไข', same: 'เหมือนเดิม', error: 'ผิด' };
const SHOWN = 300;
const memory = (kind) => `awm.sap.${kind}`;
const remembered = (kind) => { try { return JSON.parse(localStorage.getItem(memory(kind))) ?? {}; } catch { return {}; } };

/** `warehouses` and `warehouse` (the open one) are for documents only. `done(message)` runs after saving. */
export function openSapImport({ kind, warehouses = [], warehouse, done }) {
  const dialog = document.createElement('dialog');
  dialog.className = 'wide sap';
  document.body.append(dialog);
  dialog.addEventListener('close', () => dialog.remove());
  const at = (sel) => dialog.querySelector(sel);
  const cancel = () => at('[data-cancel]').addEventListener('click', () => dialog.close());
  const fields = SAP_FIELDS[kind];
  let fileName, table, guess, plants = {}, decimal;

  function askFile(error = '') {
    dialog.innerHTML = `<h2>${TITLE[kind]}</h2>
      <div class="drop"><p>ลากไฟล์ที่ export จาก SAP มาวางที่นี่</p><button type="button">เลือกไฟล์</button><input type="file" accept=".xlsx,.xls,.csv,.txt" hidden>
        <p class="muted small">ใช้ได้ทั้ง ECC และ S/4HANA ${HINT[kind]}<br>ไฟล์ .xlsx ดีที่สุด ใช้ .csv .txt หรือ .xls ของ SAP GUI ก็ได้</p></div>
      <p class="msg err" role="alert">${esc(error)}</p>
      <div class="dialog-actions"><button type="button" class="ghost" data-cancel>ยกเลิก</button></div>`;
    cancel();
    const drop = at('.drop'), input = at('input');
    at('.drop button').addEventListener('click', () => input.click());
    input.addEventListener('change', () => input.files[0] && open(input.files[0]));
    drop.addEventListener('dragover', (e) => { e.preventDefault(); drop.classList.add('over'); });
    drop.addEventListener('dragleave', () => drop.classList.remove('over'));
    drop.addEventListener('drop', (e) => { e.preventDefault(); drop.classList.remove('over'); if (e.dataTransfer.files[0]) open(e.dataTransfer.files[0]); });
  }

  async function open(file) {
    at('.drop p').textContent = `กำลังอ่าน ${file.name}`;
    try {
      table = await readTable(file);
      guess = guessColumns(table, kind, remembered(kind));
      fileName = file.name;
      decimal = undefined;
      if (kind !== 'products') plants = { ...(await api('/api/import/sap')).plants };
      match();
    } catch (e) { askFile(e.message); }
  }

  // ───────────── which column is which ─────────────
  function match(error = '') {
    const sample = (index) => table.slice(guess.at + 1).map((r) => r.cells[index]).find((v) => String(v ?? '').trim() && !/^-{3,}$/.test(v)) ?? '';
    const { rows } = mapRows(table, kind, guess);
    const asks = kind !== 'products' && ambiguous(rows);
    decimal ??= guessDecimal(rows);
    dialog.innerHTML = `<h2>ตรวจหัวคอลัมน์</h2><p class="muted small">${esc(fileName)} · ระบบเดาให้จากชื่อหัวคอลัมน์ แก้ได้ถ้าไม่ตรง</p>
      <div class="match"><table><thead><tr><th>ในระบบ</th><th>คอลัมน์ในไฟล์</th><th>ตัวอย่าง</th></tr></thead><tbody>${fields.map((f) => `<tr class="${f.required && guess.map[f.id] === undefined ? 'missing' : ''}">
        <td>${esc(f.name)}${f.required ? ' *' : ''}</td>
        <td><select data-field="${f.id}" aria-label="${esc(f.name)}"><option value="">${f.required ? 'เลือกคอลัมน์' : 'ไม่มีในไฟล์'}</option>${guess.headings.map((h) => `<option value="${h.index}" ${guess.map[f.id] === h.index ? 'selected' : ''}>${esc(h.text)}</option>`).join('')}</select></td>
        <td class="muted">${guess.map[f.id] === undefined ? '' : esc(String(f.id === 'expectedDate' ? mapRows(table, kind, guess).rows.find((r) => r.values.expectedDate)?.values.expectedDate ?? '' : sample(guess.map[f.id])).slice(0, 40))}</td></tr>`).join('')}</tbody></table></div>
      ${asks ? `<label class="ask">ตัวเลขในไฟล์เขียนแบบ <select data-decimal><option value="." ${decimal === '.' ? 'selected' : ''}>1,234.5</option><option value="," ${decimal === ',' ? 'selected' : ''}>1.234,5</option></select></label>` : ''}
      ${kind === 'products' ? '' : drawPlants(rows)}
      <p class="msg err" role="alert">${esc(error)}</p>
      <div class="dialog-actions"><button type="button" class="ghost" data-back>เลือกไฟล์อื่น</button><button type="button" class="ghost" data-cancel>ยกเลิก</button><button type="button" data-next>ตรวจรายการ</button></div>`;
    cancel();
    at('[data-back]').addEventListener('click', () => askFile());
    at('[data-decimal]')?.addEventListener('change', (e) => { decimal = e.target.value; });
    for (const s of dialog.querySelectorAll('[data-plant]')) s.addEventListener('change', () => { plants[s.dataset.plant] = s.value; });
    for (const s of dialog.querySelectorAll('[data-field]')) s.addEventListener('change', () => {
      if (s.value === '') delete guess.map[s.dataset.field]; else guess.map[s.dataset.field] = Number(s.value);
      match();
      at(`[data-field="${s.dataset.field}"]`).focus();
    });
    at('[data-next]').addEventListener('click', check);
  }

  /** Every plant in the file and the warehouse it goes to. A file without plants goes to one warehouse. */
  function drawPlants(rows) {
    const found = [...new Set(rows.map((r) => plantOf(r)))].sort();
    const codes = warehouses.map((w) => w.code);
    for (const p of found) {
      if (plants[p] === undefined) plants[p] = codes.includes(p) ? p : found.length === 1 ? warehouse.code : '';
    }
    return `<div class="plants"><h3>เข้าคลังไหน</h3>${found.map((p) => `<label><span>${p ? `โรงงาน ${esc(p)}` : 'รายการที่ไม่บอกโรงงาน'}</span>
      <select data-plant="${esc(p)}"><option value="">ไม่นำเข้า</option>${warehouses.map((w) => `<option value="${esc(w.code)}" ${plants[p] === w.code ? 'selected' : ''}>${esc(w.code)} ${esc(w.name)}</option>`).join('')}</select></label>`).join('')}</div>`;
  }
  const plantOf = (r) => String(r.values.plant ?? '').toUpperCase();

  // ───────────── what each would do ─────────────
  const send = (rows, save) => api('/api/import/sap', { method: 'POST', body: JSON.stringify({ kind, rows, decimal, save }) });
  const keyOf = (r) => JSON.stringify([r.values.warehouse, String(r.values[KEY_FIELD[kind]] ?? '').toUpperCase()]);
  const split = (rows) => parts(rows, keyOf, kind === 'products' ? { documents: 3000 } : {});

  async function check() {
    const missing = fields.filter((f) => f.required && guess.map[f.id] === undefined);
    if (missing.length > 0) return match(`เลือกคอลัมน์ของ ${missing.map((f) => f.name).join(', ')}`);
    const mapped = mapRows(table, kind, guess);
    let rows = mapped.rows, elsewhere = 0;
    if (kind !== 'products') {
      rows = rows.filter((r) => plants[plantOf(r)]).map(({ row, values: { plant, ...values } }) => ({ row, values: { ...values, warehouse: plants[String(plant ?? '').toUpperCase()] } }));
      elsewhere = mapped.rows.length - rows.length;
    }
    if (rows.length === 0) return match(elsewhere ? 'เลือกคลังอย่างน้อยหนึ่งโรงงาน' : 'ไม่พบรายการในไฟล์');
    localStorage.setItem(memory(kind), JSON.stringify(Object.fromEntries(Object.entries(guess.map).map(([id, index]) => [id, guess.headings.find((h) => h.index === index).text]))));
    await preview(rows, { ...mapped.left, elsewhere });
  }

  async function preview(rows, left, error = '') {
    dialog.inert = true;
    const button = at('[data-next], [data-save]');
    try {
      const items = [], loose = [];
      const all = split(rows);
      for (const [i, part] of all.entries()) {
        button.textContent = all.length > 1 ? `กำลังตรวจ ${i + 1}/${all.length}` : 'กำลังตรวจ';
        const answer = await send(part, false);
        items.push(...answer.items);
        loose.push(...answer.loose);
      }
      review(rows, items, loose, left, error);
    } catch (e) { match(e.message); } finally { dialog.inert = false; }
  }

  function review(rows, items, loose, left, error) {
    // taking goods off a document that is already here is not done unless someone ticks it
    for (const i of items) i.on = ['create', 'update'].includes(i.action) && i.removed.length === 0;
    const rank = (i) => (i.action === 'error' ? 0 : i.removed.length ? 1 : i.action === 'same' ? 3 : 2);
    const sorted = [...items].sort((a, b) => rank(a) - rank(b));
    const count = (action) => items.filter((i) => i.action === action).length;
    const skipped = [[left.empty, 'แถวไม่มีรหัสสินค้า'], [left.deleted, 'รายการที่ลบแล้วใน SAP'], [left.zero, 'รายการจำนวน 0'], [left.twice, 'แถวซ้ำ'], [left.elsewhere, 'รายการของโรงงานที่ไม่นำเข้า']].filter(([n]) => n);
    const why = (i) => i.problems.slice(0, 5).map((p) => `<div>แถว ${p.row}: ${esc(p.text)}</div>`).join('') + (i.problems.length > 5 ? `<div>และอีก ${fmt(i.problems.length - 5)} แถว</div>` : '');
    dialog.innerHTML = `<h2>ตรวจก่อนนำเข้า</h2><p class="muted small">${esc(fileName)}${skipped.length ? ` · ข้าม ${skipped.map(([n, what]) => `${what} ${fmt(n)}`).join(', ')}` : ''}</p>
      <div class="tally"><span>เพิ่มใหม่ <b>${fmt(count('create'))}</b></span><span>แก้ไข <b>${fmt(count('update'))}</b></span><span>เหมือนเดิม <b>${fmt(count('same'))}</b></span>${count('error') || loose.length ? `<span class="bad">ผิด <b>${fmt(count('error') + loose.length)}</b></span>` : ''}</div>
      <div class="rows"><table><thead><tr><th><span class="hidden-text">นำเข้า</span></th><th>${kind === 'products' ? 'SKU' : 'เอกสาร'}</th><th></th><th>ผล</th></tr></thead><tbody>
        ${loose.slice(0, 50).map((p) => `<tr><td></td><td class="muted">แถว ${p.row}</td><td></td><td class="error">${esc(p.text)}</td></tr>`).join('')}
        ${sorted.slice(0, SHOWN).map((i) => `<tr><td>${['create', 'update'].includes(i.action) ? `<input type="checkbox" data-i="${items.indexOf(i)}" aria-label="นำเข้า ${esc(i.label)}" ${i.on ? 'checked' : ''}>` : ''}</td><td>${esc(i.label)}</td><td class="muted">${esc(i.detail)}</td>
          <td class="${i.action === 'error' ? 'error' : i.removed.length ? 'warned' : ''}">${i.action === 'error' ? why(i) : ACTION[i.action]}${i.removed.length ? ` จะเอา ${esc(i.removed.slice(0, 5).join(', '))}${i.removed.length > 5 ? ` และอีก ${i.removed.length - 5}` : ''} ออกจากใบ เพราะไม่มีในไฟล์ ติ๊กถ้าต้องการ` : ''}</td></tr>`).join('')}
      </tbody></table></div>
      ${sorted.length > SHOWN ? `<p class="muted small">แสดง ${SHOWN} จาก ${fmt(sorted.length)} ${UNIT[kind]} รายการที่ต้องดูอยู่บนสุด</p>` : ''}
      <p class="msg err" role="alert">${esc(error)}</p>
      <div class="dialog-actions"><button type="button" class="ghost" data-back>กลับไปแก้คอลัมน์</button><button type="button" class="ghost" data-cancel>ยกเลิก</button><button type="button" data-save></button></div>`;
    const label = () => {
      const n = items.filter((i) => i.on).length;
      at('[data-save]').disabled = n === 0;
      at('[data-save]').textContent = n ? `นำเข้า ${fmt(n)} ${UNIT[kind]}` : items.some((i) => ['create', 'update'].includes(i.action)) ? 'ติ๊กรายการที่จะนำเข้า' : 'ไม่มีอะไรให้นำเข้า';
    };
    label();
    cancel();
    at('[data-back]').addEventListener('click', () => match());
    at('.rows').addEventListener('change', (e) => { items[e.target.dataset.i].on = e.target.checked; label(); });
    at('[data-save]').addEventListener('click', () => save(rows, items, left));
  }

  async function save(rows, items, left) {
    const wanted = new Set(items.filter((i) => i.on).flatMap((i) => i.rows));
    const all = split(rows.filter((r) => wanted.has(r.row)));
    const total = { create: 0, update: 0 };
    dialog.inert = true;
    try {
      for (const [i, part] of all.entries()) {
        at('[data-save]').textContent = all.length > 1 ? `กำลังนำเข้า ${i + 1}/${all.length}` : 'กำลังนำเข้า';
        for (const { action } of (await send(part, true)).items) if (action in total) total[action]++;
      }
      dialog.close();
      await done(`นำเข้าจาก SAP แล้ว เพิ่มใหม่ ${fmt(total.create)} ${UNIT[kind]} แก้ไข ${fmt(total.update)} ${UNIT[kind]}`);
    } catch (e) {
      // what was already in now reads as the same; the rest shows its new verdict
      const so = total.create + total.update;
      await preview(rows, left, `${so ? `นำเข้าไปแล้ว ${fmt(so)} ${UNIT[kind]} ที่เหลือยังไม่เข้า ` : ''}${e.message}`);
    } finally { dialog.inert = false; }
  }

  askFile();
  dialog.showModal();
}
