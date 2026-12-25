// Bringing products in from Excel: read the file here in the browser, let the server say what each row
// would do, then save. Columns are found by their heading, so a company's own file works in any column order.

import { openImportDialog } from './import-dialog.js';
import { plainHeading, readColumns } from './spreadsheet.js';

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
  maxStackLayers: ['ซ้อนได้ไม่เกิน', 'ซ้อนได้', 'ซ้อนได้กี่ชั้น', 'maxstacklayers', 'stacklayers'],
  minStock: ['สต็อกขั้นต่ำ', 'ขั้นต่ำ', 'จุดสั่งซื้อ', 'minstock', 'min', 'reorderpoint'],
  lotControl: ['คุมlot', 'lotcontrol'],
  expiryControl: ['คุมวันหมดอายุ', 'expirycontrol'],
};
const PACK_COLUMNS = { uom: 'หน่วยแพ็ก', factor: 'จำนวนต่อแพ็ก', barcode: 'บาร์โค้ดแพ็ก' };
// how many mm (or kg) one of the heading's unit is; no unit means mm and kg
const LENGTH = { 'มม': 1, mm: 1, 'ซม': 10, cm: 10, 'ม': 1000, m: 1000, 'นิ้ว': 25.4, in: 25.4, inch: 25.4 };
const WEIGHT = { 'กก': 1, kg: 1, 'กิโลกรัม': 1, 'ก': 0.001, g: 0.001, 'กรัม': 0.001 };

const EXAMPLE = /^ตัวอย่าง-\d+$/; // the rows product-template.xlsx comes with

function column(heading) {
  const name = plainHeading(heading);
  const pack = /^(.+?)(\d+)$/.exec(name);
  const packKey = pack && Object.keys(PACK_COLUMNS).find((k) => PACK_COLUMNS[k] === pack[1]);
  if (packKey) return { key: packKey, pack: Number(pack[2]) };
  const key = Object.keys(COLUMNS).find((k) => COLUMNS[k].includes(name));
  if (!key) return null;
  const scales = key.endsWith('Mm') ? LENGTH : key === 'weightKg' ? WEIGHT : null;
  const unit = /\((.*?)\)/.exec(String(heading).normalize('NFC').toLowerCase())?.[1].replace(/[\s.]/g, '');
  if (scales && unit && !scales[unit]) throw new Error(`ไม่รู้จักหน่วยในหัวคอลัมน์ "${heading}" ใช้ มม., ซม., ม. หรือ กก., กรัม`);
  return { key, scale: scales && unit ? scales[unit] : 1 };
}

/** The product rows of a table: `[{ row: 5, sku: 'A1', … }]`, every value as text. */
export function toProducts(table) {
  const { rows, ...rest } = readColumns(table, { anchor: COLUMNS.sku, missing: 'ไม่พบหัวคอลัมน์ SKU ในไฟล์ ลองใช้ไฟล์ตัวอย่าง', column });
  const products = rows.map(({ row, cells }) => {
    const product = { row };
    const packs = [];
    for (const { column: c, value } of cells) {
      if (c.pack) { (packs[c.pack] ??= {})[c.key] = String(value); continue; }
      const n = c.scale !== 1 && Number(String(value).replace(/,/g, ''));
      product[c.key] = String(n ? n * c.scale : value);
    }
    return { ...product, packs: packs.filter(Boolean) };
  });
  return { rows: products.filter((p) => !EXAMPLE.test(p.sku ?? '')), ...rest };
}

/** `done(message)` runs after products were saved. */
export const openImport = (done) => openImportDialog({
  title: 'นำเข้าสินค้าจาก Excel',
  hint: 'ต้องมีคอลัมน์ SKU, ชื่อสินค้า, หน่วยนับ · SKU ที่มีอยู่แล้วจะถูกแก้ไข โดยช่องที่เว้นว่างจะคงค่าเดิม',
  template: '<a class="button ghost" href="/product-template.xlsx" download="AWM-สินค้า.xlsx">ดาวน์โหลดไฟล์ตัวอย่าง</a>',
  read: toProducts,
  url: '/api/products/import',
  columns: [{ title: 'SKU', key: 'sku' }, { title: 'ชื่อสินค้า', key: 'name' }],
  done,
});
