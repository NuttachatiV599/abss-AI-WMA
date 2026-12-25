// The product register page: look things up, add or edit one product, or bring in an Excel file (product-import.js).

import { $, api, esc, fmt } from './common.js';
import { openImport } from './product-import.js';
import { openSapImport } from './sap-import.js';
import { openPage } from './shell.js';

const SHOWN = 200; // rows drawn at once; the filter finds the rest
let products = [];

// ───────────────────────── list ─────────────────────────
const size = (p) => ([p.width_mm, p.depth_mm, p.height_mm].some(Boolean) ? [p.width_mm, p.depth_mm, p.height_mm].map((n) => (n ? fmt(n) : '–')).join(' × ') : '–');
const packText = (p) => p.packs.map((k) => `<div class="muted small">1 ${esc(k.uom)} = ${fmt(k.factor)} ${esc(p.base_uom)}</div>`).join('');

function render() {
  const words = $('#filter').value.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const found = products.filter((p) => {
    const hay = [p.sku, p.name, p.category, p.barcode, ...p.packs.map((k) => k.barcode)].join(' ').toLowerCase();
    return words.every((w) => hay.includes(w));
  });
  $('#none').hidden = products.length > 0;
  $('#filter').hidden = products.length === 0;
  $('#count').textContent = products.length === 0 ? '' : words.length ? `พบ ${fmt(found.length)} จาก ${fmt(products.length)} รายการ` : `${fmt(products.length)} รายการ`;
  $('#list').innerHTML = found.length === 0 ? '' : `<thead><tr><th>SKU</th><th>ชื่อสินค้า</th><th>หน่วยนับ</th><th>กว้าง × ลึก × สูง (มม.)</th><th class="num">หนัก (กก.)</th><th>บาร์โค้ด</th><th class="num">คงเหลือทุกคลัง</th><th data-need="products"></th></tr></thead>
    <tbody>${found.slice(0, SHOWN).map((p) => `<tr>
      <td class="sku">${esc(p.sku)}</td>
      <td class="name">${esc(p.name)}<div class="small">${p.category ? `<span class="chip">${esc(p.category)}</span>` : ''}${p.lot_control ? '<span class="chip">คุม Lot</span>' : ''}${p.expiry_control ? '<span class="chip">คุมวันหมดอายุ</span>' : ''}</div></td>
      <td>${esc(p.base_uom)}${packText(p)}</td>
      <td class="size">${size(p)}${p.max_stack_layers ? `<div class="muted small">ซ้อนได้ ${fmt(p.max_stack_layers)} ชั้น</div>` : ''}</td>
      <td class="num">${p.weight_kg ? Number(p.weight_kg).toLocaleString('th-TH', { maximumFractionDigits: 3 }) : '–'}</td>
      <td>${esc(p.barcode ?? '–')}</td>
      <td class="num">${p.on_hand ? `${fmt(p.on_hand)} ${esc(p.base_uom)}` : '–'}${p.min_stock ? `<div class="muted small">ขั้นต่ำ ${fmt(p.min_stock)}</div>` : ''}</td>
      <td data-need="products"><button type="button" class="ghost" data-edit="${p.id}" aria-label="แก้ไข ${esc(p.sku)}">แก้ไข</button></td></tr>`).join('')}</tbody>
    ${found.length > SHOWN ? `<tfoot><tr><td colspan="8" class="muted">แสดง ${SHOWN} รายการแรก พิมพ์ค้นหาเพื่อดูรายการอื่น</td></tr></tfoot>` : ''}`;
}

async function reload(done = '') {
  products = await api('/api/products');
  render();
  $('#msg').className = 'msg ok';
  $('#msg').textContent = done;
}

// ───────────────────────── add / edit one ─────────────────────────
const packRow = (k = {}) => `<div class="pack">
  <label>หน่วย <input data-k="uom" list="units" maxlength="12" placeholder="CASE" value="${esc(k.uom)}" required></label>
  <label>มีจำนวน <span class="of"><input data-k="factor" type="number" min="0" step="any" inputmode="decimal" placeholder="12" value="${k.factor ?? ''}" required><span class="base"></span></span></label>
  <label class="barcode">บาร์โค้ดของหน่วยนี้ <input data-k="barcode" maxlength="60" placeholder="ไม่บังคับ" value="${esc(k.barcode)}"></label>
  <button type="button" data-remove aria-label="เอาหน่วยนี้ออก">×</button>
</div>`;

/** Edits `p`, or with null asks for a new product. */
function openProduct(p = null) {
  const dialog = document.createElement('dialog');
  dialog.className = 'product wide';
  const measure = (name, label, value, step = 1) => `<label>${label} <input name="${name}" type="number" min="${step}" step="${step}" inputmode="decimal" value="${value ?? ''}"></label>`;
  dialog.innerHTML = `<form class="form">
    <h2>${p ? `แก้ไข ${esc(p.sku)}` : 'เพิ่มสินค้า'}</h2>
    <div class="row sku-name">
      <label>SKU <input name="sku" required maxlength="40" placeholder="OIL-1L" value="${esc(p?.sku)}"></label>
      <label>ชื่อสินค้า <input name="name" required maxlength="200" placeholder="น้ำมันพืช 1 ลิตร" value="${esc(p?.name)}"></label>
    </div>
    <div class="row three">
      <label>หน่วยนับหลัก (เล็กที่สุด) <input name="baseUom" list="units" required maxlength="12" placeholder="PCS" value="${esc(p?.base_uom)}" ${p?.used ? 'readonly title="มีประวัติสต็อกแล้ว เปลี่ยนหน่วยนับหลักไม่ได้"' : ''}></label>
      <label>บาร์โค้ด <input name="barcode" maxlength="60" placeholder="ไม่บังคับ" value="${esc(p?.barcode)}"></label>
      <label>หมวด <input name="category" list="categories" maxlength="80" placeholder="ไม่บังคับ" value="${esc(p?.category)}"></label>
    </div>
    <datalist id="categories">${[...new Set(products.map((x) => x.category).filter(Boolean))].sort().map((c) => `<option value="${esc(c)}">`).join('')}</datalist>
    <h3>ขนาดและน้ำหนักต่อ 1 <span class="base"></span></h3>
    <div class="row four">
      ${measure('widthMm', 'กว้าง (มม.)', p?.width_mm)}${measure('depthMm', 'ลึก (มม.)', p?.depth_mm)}${measure('heightMm', 'สูง (มม.)', p?.height_mm)}${measure('weightKg', 'หนัก (กก.)', p?.weight_kg, 0.001)}
    </div>
    <div class="row three">${measure('maxStackLayers', 'ซ้อนได้ไม่เกิน (ชั้น)', p?.max_stack_layers)}</div>
    <p class="muted small">ขนาดใช้คำนวณความจุช่อง และแนะนำช่องตอนรับเข้า · ถ้าเว้นจำนวนชั้น ระบบคิดจากความสูงช่องอย่างเดียว</p>
    <h3>แจ้งเตือนที่กระดิ่ง</h3>
    <div class="row three"><label>สต็อกขั้นต่ำ <span class="of"><input name="minStock" type="number" min="0.001" step="any" inputmode="decimal" placeholder="ไม่เตือน" value="${p?.min_stock ?? ''}"><span class="base"></span></span></label></div>
    <p class="muted small">เตือนเมื่อของที่เบิกได้ รวมทุกคลัง เหลือต่ำกว่านี้</p>
    <h3>หน่วยแพ็ก</h3>
    <div class="form" id="packs">${(p?.packs ?? []).map(packRow).join('')}</div>
    <button type="button" id="add-pack" class="ghost">+ เพิ่มหน่วย เช่น ลัง, พาเลท</button>
    <div class="checks">
      <label><input type="checkbox" name="lotControl" ${p?.lot_control ? 'checked' : ''}> ต้องใส่ Lot ตอนรับเข้า</label>
      <label><input type="checkbox" name="expiryControl" ${p?.expiry_control ? 'checked' : ''}> ต้องใส่วันหมดอายุตอนรับเข้า</label>
    </div>
    <p class="msg" role="alert"></p>
    <div class="dialog-actions">
      ${p && !p.used ? '<button type="button" class="danger" data-delete>ลบสินค้า</button>' : ''}
      <button type="button" class="ghost" data-cancel>ยกเลิก</button>
      ${p ? '' : '<button class="ghost" value="next">บันทึกและเพิ่มต่อ</button>'}
      <button value="save">บันทึก</button>
    </div>
  </form>`;
  const form = dialog.querySelector('form');
  const packs = dialog.querySelector('#packs');
  const msg = dialog.querySelector('.msg');
  const say = (text, ok = false) => { msg.className = `msg ${ok ? 'ok' : 'err'}`; msg.textContent = text; };
  const showBase = () => { for (const el of dialog.querySelectorAll('.base')) el.textContent = form.baseUom.value.trim().toUpperCase() || 'หน่วย'; };
  const busy = (on) => { for (const b of dialog.querySelectorAll('.dialog-actions button')) b.disabled = on; };

  form.addEventListener('input', () => { say(''); showBase(); });
  dialog.querySelector('#add-pack').addEventListener('click', () => {
    packs.insertAdjacentHTML('beforeend', packRow());
    showBase();
    packs.lastElementChild.querySelector('input').focus();
  });
  packs.addEventListener('click', (e) => { if (e.target.closest('[data-remove]')) e.target.closest('.pack').remove(); });
  dialog.querySelector('[data-cancel]').addEventListener('click', () => dialog.close());
  dialog.addEventListener('close', () => dialog.remove());

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = form.elements;
    const input = {
      ...Object.fromEntries(['sku', 'name', 'baseUom', 'barcode', 'category', 'widthMm', 'depthMm', 'heightMm', 'weightKg', 'maxStackLayers', 'minStock'].map((k) => [k, f.namedItem(k).value])),
      lotControl: f.lotControl.checked, expiryControl: f.expiryControl.checked,
      packs: [...packs.children].map((row) => Object.fromEntries([...row.querySelectorAll('[data-k]')].map((i) => [i.dataset.k, i.value]))),
    };
    busy(true);
    try {
      const saved = await api(p ? `/api/products/${p.id}` : '/api/products', { method: p ? 'PUT' : 'POST', body: JSON.stringify(input) });
      const done = `บันทึก ${saved.sku} แล้ว`;
      if (e.submitter?.value === 'next') {
        form.reset();
        packs.innerHTML = '';
        // the next product is usually the same kind
        for (const k of ['baseUom', 'category']) f.namedItem(k).value = input[k];
        for (const k of ['lotControl', 'expiryControl']) f.namedItem(k).checked = input[k];
        showBase();
        say(done, true);
        f.sku.focus();
      } else dialog.close();
      await reload(done);
    } catch (err) { say(err.message); } finally { busy(false); }
  });
  dialog.querySelector('[data-delete]')?.addEventListener('click', async () => {
    if (!confirm(`ลบ ${p.sku} · ${p.name}?`)) return;
    busy(true);
    try {
      await api(`/api/products/${p.id}`, { method: 'DELETE' });
      dialog.close();
      await reload(`ลบ ${p.sku} แล้ว`);
    } catch (err) { say(err.message); busy(false); }
  });
  document.body.append(dialog);
  showBase();
  dialog.showModal();
}

// ───────────────────────── boot ─────────────────────────
$('#filter').addEventListener('input', render);
$('#list').addEventListener('click', (e) => {
  const id = e.target.dataset.edit;
  if (id) openProduct(products.find((p) => p.id === id));
});
$('#add').addEventListener('click', () => openProduct());
$('#import').addEventListener('click', () => openImport(reload));
$('#import-sap').addEventListener('click', () => openSapImport({ kind: 'products', done: reload }));

if (await openPage('products')) {
  $('#filter').value = new URLSearchParams(location.search).get('q') ?? ''; // from an alert
  reload().catch((e) => { $('#msg').className = 'msg err'; $('#msg').textContent = `โหลดสินค้าไม่ได้: ${e.message}`; });
}
