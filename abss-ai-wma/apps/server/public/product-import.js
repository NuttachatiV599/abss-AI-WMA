// Bringing products in from Excel: read the file here in the browser, let the server say what each row
// would do, then save. Columns are found by their heading, so a company's own file works in any column order.

import { api, esc, fmt } from './common.js';
import { readTable } from './spreadsheet.js';

// A heading is compared without its (unit), spaces, * and case.
const COLUMNS = {
  sku: ['sku', 'รหัสสินค้า', 'รหัส', 'itemcode', 'productcode'],
  name: ['ชื่อสินค้า', 'ชื่อ', 'รายการ', 'รายการสินค้า', 'name', 'productname', 'description'],
  category: ['หมวด', 'หมวดหมู่', 'หมวดสินค้า', 'ประเภท', 'category'],
  baseUom: ['หน่วยนับ', 'หน่วยนับหลัก', 'หน่วย', 'uom', 'unit', 'baseuom'],
  barcode: ['บาร์โค้ด', 'บาร์โคด', 'barcode', 'ean', 'gtin'],
  widthMm: ['กว้าง', 'ความกว้าง', 'width'],
  depthMm: ['ลึก', 'ความลึก', 'ยาว', 'ความยาว', 'depth', 'length'],
  heightMm: ['สูง', 'ความสูง', 'height'],
  weightKg: ['น้ำหนัก', 'หนัก', 'weight'],
  lotControl: ['คุมlot', 'lotcontrol'],
  expiryControl: ['คุมวันหมดอายุ', 'expirycontrol'],
};
const PACK_COLUMNS = { uom: 'หน่วยแพ็ก', factor: 'จำนวนต่อแพ็ก', barcode: 'บาร์โค้ดแพ็ก' };
// how many mm (or kg) one of the heading's unit is; no unit means mm and kg
const LENGTH = { 'มม': 1, mm: 1, 'ซม': 10, cm: 10, 'ม': 1000, m: 1000, 'นิ้ว': 25.4, in: 25.4, inch: 25.4 };
const WEIGHT = { 'กก': 1, kg: 1, 'กิโลกรัม': 1, 'ก': 0.001, g: 0.001, 'กรัม': 0.001 };

const lower = (heading) => String(heading ?? '').normalize('NFC').toLowerCase();
const plain = (heading) => lower(heading).replace(/\(.*?\)|[\s*_]/g, '');
const EXAMPLE = /^ตัวอย่าง-\d+$/; // the rows product-template.xlsx comes with

function column(heading) {
  const name = plain(heading);
  const pack = /^(.+?)(\d+)$/.exec(name);
  const packKey = pack && Object.keys(PACK_COLUMNS).find((k) => PACK_COLUMNS[k] === pack[1]);
  if (packKey) return { key: packKey, pack: Number(pack[2]) };
  const key = Object.keys(COLUMNS).find((k) => COLUMNS[k].includes(name));
  if (!key) return null;
  const scales = key.endsWith('Mm') ? LENGTH : key === 'weightKg' ? WEIGHT : null;
  const unit = /\((.*?)\)/.exec(lower(heading))?.[1].replace(/[\s.]/g, '');
  if (scales && unit && !scales[unit]) throw new Error(`ไม่รู้จักหน่วยในหัวคอลัมน์ "${heading}" ใช้ มม., ซม., ม. หรือ กก., กรัม`);
  return { key, scale: scales && unit ? scales[unit] : 1 };
}

/** The product rows of a table: `[{ row: 5, sku: 'A1', … }]`, every value as text. */
export function toProducts(table) {
  const at = table.slice(0, 20).findIndex(({ cells }) => cells.some((c) => COLUMNS.sku.includes(plain(c))));
  if (at < 0) throw new Error('ไม่พบหัวคอลัมน์ SKU ในไฟล์ ลองใช้ไฟล์ตัวอย่าง');
  const headings = table[at].cells;
  const columns = Array.from(headings, column);
  const ids = columns.filter(Boolean).map((c) => `${c.key}${c.pack ?? ''}`);
  const twice = columns.findIndex((c, i) => c && ids.indexOf(`${c.key}${c.pack ?? ''}`) !== columns.slice(0, i).filter(Boolean).length);
  if (twice >= 0) throw new Error(`คอลัมน์ "${headings[twice]}" ซ้ำความหมายกับคอลัมน์อื่น เหลือไว้คอลัมน์เดียว`);
  const rows = [];
  const problems = new Map(); // row → what only the file can tell
  for (const { row, cells } of table.slice(at + 1)) {
    if (!cells.some((c) => String(c ?? '').trim())) continue;
    const product = { row };
    const packs = [];
    cells.forEach((value, i) => {
      const c = columns[i];
      if (!c || value === undefined || value === '') return;
      // Excel keeps 15 digits of a number: a longer code has already been changed
      if (typeof value === 'number' && Math.abs(value) >= 1e15) problems.set(row, `"${headings[i]}" ยาวเกิน 15 หลัก Excel ปัดตัวเลขไปแล้ว ตั้งคอลัมน์เป็นข้อความแล้วพิมพ์ใหม่`);
      if (c.pack) return void ((packs[c.pack] ??= {})[c.key] = String(value));
      const n = c.scale !== 1 && Number(String(value).replace(/,/g, ''));
      product[c.key] = String(n ? n * c.scale : value);
    });
    if (EXAMPLE.test(product.sku ?? '')) continue;
    rows.push({ ...product, packs: packs.filter(Boolean) });
  }
  return { rows, problems, ignored: headings.filter((h, i) => !columns[i] && String(h ?? '').trim()) };
}

const ACTION = { create: 'เพิ่มใหม่', update: 'แก้ไข', same: 'เหมือนเดิม' };
const PREVIEW = 300;

/** `done(message)` runs after products were saved. */
export function openImport(done) {
  const dialog = document.createElement('dialog');
  dialog.className = 'product';
  document.body.append(dialog);
  dialog.addEventListener('close', () => dialog.remove());
  const cancel = () => dialog.querySelector('[data-cancel]').addEventListener('click', () => dialog.close());

  function askFile(error = '') {
    dialog.innerHTML = `<h2>นำเข้าสินค้าจาก Excel</h2>
      <div class="drop">
        <p>ลากไฟล์ .xlsx หรือ .csv มาวางที่นี่</p>
        <button type="button">เลือกไฟล์</button>
        <input type="file" accept=".xlsx,.csv" hidden>
        <p class="muted small">ต้องมีคอลัมน์ SKU, ชื่อสินค้า, หน่วยนับ · SKU ที่มีอยู่แล้วจะถูกแก้ไข โดยช่องที่เว้นว่างจะคงค่าเดิม</p>
      </div>
      <p class="msg err" role="alert">${esc(error)}</p>
      <div class="dialog-actions"><a class="button ghost" href="/product-template.xlsx" download="AWM-สินค้า.xlsx" style="margin-right:auto">ดาวน์โหลดไฟล์ตัวอย่าง</a><button type="button" class="ghost" data-cancel>ยกเลิก</button></div>`;
    cancel();
    const drop = dialog.querySelector('.drop');
    const input = dialog.querySelector('input');
    dialog.querySelector('.drop button').addEventListener('click', () => input.click());
    input.addEventListener('change', () => input.files[0] && open(input.files[0]));
    drop.addEventListener('dragover', (e) => { e.preventDefault(); drop.classList.add('over'); });
    drop.addEventListener('dragleave', () => drop.classList.remove('over'));
    drop.addEventListener('drop', (e) => { e.preventDefault(); drop.classList.remove('over'); if (e.dataTransfer.files[0]) open(e.dataTransfer.files[0]); });
  }

  async function open(file) {
    dialog.querySelector('.msg').textContent = '';
    dialog.querySelector('.drop p').textContent = `กำลังอ่าน ${file.name}…`;
    try {
      const { rows, problems, ignored } = toProducts(await readTable(file));
      const { rows: results } = await api('/api/products/import', { method: 'POST', body: JSON.stringify({ rows }) });
      review(file.name, rows, ignored, results.map((r) => (problems.has(r.row) ? { ...r, action: 'error', error: problems.get(r.row) } : r)));
    } catch (e) { askFile(e.message); }
  }

  function review(fileName, rows, ignored, results, error = '') {
    const count = (action) => results.filter((r) => r.action === action).length;
    const bad = count('error');
    const changes = count('create') + count('update');
    const shown = [...results].sort((a, b) => (b.action === 'error') - (a.action === 'error')).slice(0, PREVIEW);
    dialog.innerHTML = `<h2>ตรวจก่อนนำเข้า</h2>
      <p class="muted small">${esc(fileName)}${ignored.length ? ` · ไม่ใช้คอลัมน์: ${ignored.map(esc).join(', ')}` : ''}</p>
      <div class="tally"><span>เพิ่มใหม่ <b>${fmt(count('create'))}</b></span><span>แก้ไข <b>${fmt(count('update'))}</b></span><span>เหมือนเดิม <b>${fmt(count('same'))}</b></span>${bad ? `<span class="bad">ผิด <b>${fmt(bad)}</b></span>` : ''}</div>
      <div class="rows"><table><thead><tr><th class="num">แถว</th><th>SKU</th><th>ชื่อสินค้า</th><th>ผล</th></tr></thead><tbody>
        ${shown.map((r) => `<tr><td class="num">${r.row}</td><td>${esc(r.sku)}</td><td>${esc(r.name)}</td><td class="${r.action}">${esc(r.error ?? ACTION[r.action])}</td></tr>`).join('')}
      </tbody></table></div>
      ${results.length > PREVIEW ? `<p class="muted small">แสดง ${PREVIEW} จาก ${fmt(results.length)} แถว (แถวที่ผิดอยู่บนสุด)</p>` : ''}
      <p class="msg err" role="alert">${esc(error)}</p>
      <div class="dialog-actions"><button type="button" class="ghost" data-back>เลือกไฟล์อื่น</button><button type="button" class="ghost" data-cancel>ยกเลิก</button>
        <button type="button" data-save ${changes ? '' : 'disabled'}>${changes ? `นำเข้า ${fmt(changes)} รายการ${bad ? ` (ข้าม ${fmt(bad)} แถวที่ผิด)` : ''}` : 'ไม่มีอะไรให้นำเข้า'}</button></div>`;
    cancel();
    dialog.querySelector('[data-back]').addEventListener('click', () => askFile());
    dialog.querySelector('[data-save]').addEventListener('click', async (e) => {
      e.target.disabled = true;
      e.target.textContent = 'กำลังนำเข้า…';
      const good = rows.filter((_, i) => results[i].action !== 'error');
      try {
        await api('/api/products/import', { method: 'POST', body: JSON.stringify({ rows: good, save: true }) });
        dialog.close();
        await done(`นำเข้าแล้ว: เพิ่มใหม่ ${fmt(count('create'))} · แก้ไข ${fmt(count('update'))}${bad ? ` · ข้าม ${fmt(bad)} แถว` : ''}`);
      } catch (err) {
        // someone changed the register since the preview: show the new verdicts on those rows
        const fresh = new Map((err.details ?? []).map((r) => [r.row, r]));
        review(fileName, rows, ignored, results.map((r) => fresh.get(r.row) ?? r), err.message);
      }
    });
  }

  askFile();
  dialog.showModal();
}
