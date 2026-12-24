// Bringing opening stock in from Excel. The file to start from is made here, with every empty cell of this
// warehouse already in it, because a code that does not match the layout is what goes wrong most.

import { api } from './common.js';
import { openImportDialog } from './import-dialog.js';
import { excelDate, plainHeading, readColumns, writeXlsx } from './spreadsheet.js';

const COLUMNS = {
  code: ['location', 'locationcode', 'รหัสlocation', 'รหัสช่อง', 'ช่อง', 'ช่องเก็บ', 'ตำแหน่ง', 'ที่เก็บ', 'bin'],
  sku: ['sku', 'รหัสสินค้า', 'รหัส', 'itemcode', 'productcode'],
  qty: ['จำนวน', 'จำนวนคงเหลือ', 'คงเหลือ', 'ยอด', 'ยอดคงเหลือ', 'qty', 'quantity', 'onhand'],
  uom: ['หน่วย', 'หน่วยนับ', 'uom', 'unit'],
  lotNo: ['lot', 'lotno', 'lotno.', 'เลขlot', 'ล็อต', 'ล็อท', 'batch', 'batchno'],
  expiryDate: ['วันหมดอายุ', 'หมดอายุ', 'exp', 'exp.', 'expdate', 'expiry', 'expirydate'],
  receivedDate: ['วันที่รับ', 'วันรับ', 'วันที่รับเข้า', 'วันรับเข้า', 'received', 'receiveddate', 'receiptdate'],
};
const column = (heading) => {
  const key = Object.keys(COLUMNS).find((k) => COLUMNS[k].includes(plainHeading(heading)));
  return key ? { key } : null;
};

/** The stock rows of a table, every value as text. A row with only a Location is an empty cell, not a mistake. */
export function toOpening(table) {
  const { rows, ...rest } = readColumns(table, { anchor: COLUMNS.code, missing: 'ไม่พบหัวคอลัมน์ Location ในไฟล์ ลองใช้ไฟล์ตั้งต้น', column });
  return {
    rows: rows.filter(({ cells }) => cells.some((c) => c.column.key !== 'code')).map(({ row, cells }) => ({
      row, ...Object.fromEntries(cells.map(({ column: { key }, value }) => [key, key.endsWith('Date') ? excelDate(value, table) : String(value)])),
    })),
    ...rest,
  };
}

async function downloadTemplate(warehouse) {
  const { locations } = await api(`/api/warehouses/${warehouse.id}/scene`);
  const free = locations.filter((l) => l.status === 'active' && l.occupancy === 'empty').map((l) => [l.code, '', '', '', '', '', '']);
  if (free.length === 0) throw new Error(locations.length ? 'ทุกช่องมีสต็อกในระบบแล้ว' : 'คลังนี้ยังไม่มีช่องเก็บ วางผังแล้วเผยแพร่ก่อน');
  const file = writeXlsx('สต็อกตั้งต้น', [
    { title: 'Location', width: 16, format: 'text' }, { title: 'SKU', width: 20, format: 'text' }, { title: 'จำนวน', width: 12 },
    { title: 'หน่วย', width: 12 }, { title: 'Lot', width: 18, format: 'text' }, { title: 'วันหมดอายุ', width: 16, format: 'date' },
    { title: 'วันที่รับ', width: 16, format: 'date' },
  ], free);
  const a = Object.assign(document.createElement('a'), { href: URL.createObjectURL(file), download: `AWM-สต็อกตั้งต้น-${warehouse.code}.xlsx` });
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 60_000);
}

/** `done(message)` runs after the lines were saved. */
export const openImport = (warehouse, done) => openImportDialog({
  title: 'นำเข้าสต็อกตั้งต้นจาก Excel',
  hint: 'ต้องมีคอลัมน์ Location, SKU, จำนวน · หน่วยที่เว้นว่างคือหน่วยนับหลัก · วันที่เป็น วัน/เดือน/ปี (ค.ศ. หรือ พ.ศ.) · วันที่รับใช้จัดลำดับ FIFO ถ้าว่างจะนับเป็นวันที่ยืนยันยอด',
  template: '<button type="button" class="ghost">ดาวน์โหลดไฟล์ตั้งต้น (มีรหัสช่องครบ)</button>',
  onTemplate: () => downloadTemplate(warehouse),
  read: toOpening,
  url: `/api/warehouses/${warehouse.id}/opening/import`,
  columns: [{ title: 'Location', key: 'code' }, { title: 'SKU', key: 'sku' }, { title: 'จำนวน', key: 'qty', num: true }],
  done,
});
