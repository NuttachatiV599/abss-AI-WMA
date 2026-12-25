// Which column of a file exported from SAP is which field of ours. Lists in ECC and S/4HANA name the same thing
// differently, and everyone arranges their own columns, so this only guesses: the person sees it and can change it.

import { excelDate, plainHeading } from './spreadsheet.js';

const MATERIAL = ['matnr', 'material', 'materialnumber', 'materialno', 'product', 'productnumber', 'sku', 'รหัสสินค้า', 'วัสดุ'];
const PLANT = ['werks', 'plant', 'โรงงาน'];
/** The headings each field goes by, the likeliest first, written as plain() leaves them. */
export const SAP_FIELDS = {
  products: [
    { id: 'sku', name: 'SKU', required: true, headings: MATERIAL },
    { id: 'name', name: 'ชื่อสินค้า', required: true, headings: ['maktx', 'materialdescription', 'productdescription', 'materialshorttext', 'shorttext', 'description', 'ชื่อสินค้า', 'คำอธิบายวัสดุ'] },
    { id: 'baseUom', name: 'หน่วยนับหลัก', required: true, headings: ['meins', 'baseunitofmeasure', 'baseunit', 'bun', 'uom', 'unit', 'หน่วยนับ', 'หน่วยนับหลัก'] },
    { id: 'category', name: 'หมวด', headings: ['matkl', 'materialgroup', 'productgroup', 'matlgroup', 'หมวด'] },
    { id: 'barcode', name: 'บาร์โค้ด', headings: ['ean11', 'eanupc', 'gtin', 'internationalarticlenumber', 'barcode', 'บาร์โค้ด'] },
    { id: 'lotControl', name: 'คุม Lot (X = คุม)', headings: ['xchpf', 'batchmanagement', 'batchmanagementrequirement', 'batchmgmtrqt', 'batchmgmt'] },
  ],
  purchases: [
    { id: 'document', name: 'เลขที่ใบสั่งซื้อ', required: true, headings: ['ebeln', 'purchasingdocument', 'purchaseorder', 'purchdoc', 'purchaseordernumber', 'ponumber', 'po', 'ใบสั่งซื้อ', 'เลขที่ใบสั่งซื้อ'] },
    { id: 'supplier', name: 'ผู้ขาย', headings: ['name1', 'suppliername', 'nameofsupplier', 'nameofvendor', 'vendorname', 'suppliersupplyingplant', 'vendorsupplyingplant', 'supplier', 'vendor', 'ผู้ขาย'] },
    { id: 'sku', name: 'SKU', required: true, headings: MATERIAL },
    { id: 'qty', name: 'จำนวนที่สั่ง', required: true, headings: ['menge', 'orderquantity', 'poquantity', 'scheduledquantity', 'quantity', 'จำนวน'] },
    { id: 'uom', name: 'หน่วย', headings: ['meins', 'orderunit', 'orderquantityunit', 'purchaseorderquantityunit', 'oun', 'unit', 'uom', 'หน่วย'] },
    { id: 'expectedDate', name: 'วันนัดส่ง', headings: ['eindt', 'deliverydate', 'delivdate', 'schedulelinedeliverydate', 'วันนัดส่ง'] },
    { id: 'plant', name: 'โรงงาน', headings: PLANT },
    { id: 'deleted', name: 'รายการที่ลบแล้ว (ข้าม)', headings: ['loekz', 'deletionindicator', 'deletionind', 'deletioncode', 'purchasingdocumentdeletioncode'] },
  ],
  orders: [
    { id: 'document', name: 'เลขเอกสารส่งของ', required: true, headings: ['vbeln', 'delivery', 'outbounddelivery', 'deliverydocument', 'deliverynumber', 'salesdocument', 'salesorder', 'เลขเอกสาร'] },
    { id: 'sku', name: 'SKU', required: true, headings: MATERIAL },
    { id: 'qty', name: 'จำนวน', required: true, headings: ['lfimg', 'deliveryquantity', 'actualdeliveryquantity', 'actualdeliveryqty', 'actualdeliveredquantity', 'delivqty', 'dlvqty', 'orderquantity', 'quantity', 'จำนวน'] },
    { id: 'uom', name: 'หน่วย', headings: ['vrkme', 'salesunit', 'deliveryquantityunit', 'su', 'unit', 'uom', 'หน่วย'] },
    { id: 'lotNo', name: 'Lot', headings: ['charg', 'batch', 'batchnumber', 'lot'] },
    { id: 'shipName', name: 'ผู้รับ', headings: ['name1', 'nameoftheshiptoparty', 'nameofshiptoparty', 'shiptopartyname', 'shiptoname', 'ผู้รับ'] },
    { id: 'shipAddress', name: 'ที่อยู่', headings: ['stras', 'street', 'address', 'ที่อยู่'] },
    { id: 'shipPhone', name: 'โทร', headings: ['telf1', 'telephone', 'telephone1', 'phone', 'โทร'] },
    { id: 'plant', name: 'โรงงาน', headings: PLANT },
  ],
};
/** Rows are numbered by what they belong to; this field names it. */
export const KEY_FIELD = { products: 'sku', purchases: 'document', orders: 'document' };

const plain = (heading) => plainHeading(heading).replace(/[.\/:-]/g, '');
const NOT_DELETED = /^(no|false|-|ไม่)$/i;
const filled = (v) => String(v ?? '').trim() !== '';

/**
 * Finds the heading row, below whatever title SAP printed, and guesses the columns:
 * `{ at, headings: [{ index, text }], map: { sku: 3, … } }`. `remembered` is field → heading, from the last file.
 */
export function guessColumns(table, kind, remembered = {}) {
  const fields = SAP_FIELDS[kind];
  const known = new Set([...fields.flatMap((f) => f.headings), ...Object.values(remembered).map(plain)]);
  let at = -1, best = 1;
  table.slice(0, 40).forEach(({ cells }, i) => {
    const hits = new Set(cells.map(plain).filter((h) => known.has(h))).size;
    if (hits > best) [at, best] = [i, hits];
  });
  if (at < 0) at = table.findIndex(({ cells }) => cells.filter(filled).length > 2);
  if (at < 0) throw new Error('ไม่พบหัวคอลัมน์ในไฟล์');
  const headings = table[at].cells.flatMap((text, index) => (filled(text) ? [{ index, text: String(text).trim() }] : []));
  const map = {}, taken = new Set();
  for (const f of fields) {
    const found = [plain(remembered[f.id]), ...f.headings].filter(Boolean).map((h) => headings.find((x) => plain(x.text) === h && !taken.has(x.index))).find(Boolean);
    if (found) { map[f.id] = found.index; taken.add(found.index); }
  }
  return { at, headings, map };
}

/**
 * The rows below the headings by field, and how many were left out: totals and lines (no number and no product),
 * items deleted in SAP, and items of quantity zero, as SAP writes one that was split into batches.
 */
export function mapRows(table, kind, { at, map }) {
  const rows = [], left = { empty: 0, deleted: 0, zero: 0, twice: 0 };
  const seen = new Map();
  const day = dayReader(table.slice(at + 1).map((r) => r.cells[map.expectedDate]));
  for (const { row, cells } of table.slice(at + 1)) {
    const values = {};
    for (const [id, index] of Object.entries(map)) {
      const value = cells[index];
      if (!filled(value)) continue;
      values[id] = id === 'expectedDate' ? day(excelDate(value, table)) : typeof value === 'number' ? value : value.trim();
    }
    // a SAP list prints rules of dashes, and its headings again on every page
    if (Object.values(values).some((v) => /^-{3,}$/.test(v)) || (values.sku !== undefined && values.sku === String(table[at].cells[map.sku]).trim())) continue;
    if (!filled(values.sku)) { if (Object.keys(values).length > 0) left.empty++; continue; }
    if (values.deleted !== undefined && !NOT_DELETED.test(values.deleted)) { left.deleted++; continue; }
    delete values.deleted;
    if (kind !== 'products' && /^0+([.,]0*)?$/.test(String(values.qty ?? '').trim())) { left.zero++; continue; }
    if (kind === 'products') {
      // a material list has one row for every plant
      const said = JSON.stringify(values);
      if (seen.get(String(values.sku)) === said) { left.twice++; continue; }
      seen.set(String(values.sku), said);
    }
    rows.push({ row, values });
  }
  return { rows, left };
}

/** SAP writes a day as each user has set it. 01/31/2027 can only be month first, and then the whole column is. */
function dayReader(column) {
  const split = (v) => /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})$/.exec(String(v ?? '').trim());
  const days = column.map(split).filter(Boolean);
  const monthFirst = days.some(([, , second]) => second > 12) && days.every(([, first]) => first <= 12);
  return (value) => { const d = monthFirst && split(value); return d ? `${d[3]}-${d[1]}-${d[2]}` : String(value).trim(); };
}

/** Whether a quantity typed as text could be read two ways, 1.234 or 1,234, so that the person must say. */
export const ambiguous = (rows) => rows.some(({ values: { qty } }) => typeof qty === 'string' && /[.,]/.test(qty));

/** `1.234,56` can only have a decimal comma, `1,234.56` only a point; else a point. */
export const guessDecimal = (rows) => (rows.some(({ values: { qty } }) => typeof qty === 'string' && /\.\d{3},\d|^\d+,(\d{1,2}|\d{4,})$/.test(qty)) ? ',' : '.');

/** Parts small enough for one request, never cutting a document in two. */
export function parts(rows, keyOf, { documents = 200, size = 3000 } = {}) {
  const groups = new Map();
  for (const r of rows) { const key = keyOf(r); if (!groups.has(key)) groups.set(key, []); groups.get(key).push(r); }
  const out = [];
  let part = [], count = 0;
  for (const group of groups.values()) {
    if (part.length > 0 && (count >= documents || part.length + group.length > size)) { out.push(part); part = []; count = 0; }
    part.push(...group);
    count++;
  }
  if (part.length > 0) out.push(part);
  return out;
}
