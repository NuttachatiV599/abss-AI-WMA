import { test } from 'node:test';
import assert from 'node:assert/strict';
// @ts-expect-error browser code, no types
import { toOpening } from '../public/opening-import.js';
// @ts-expect-error browser code, no types
import { excelDate } from '../public/spreadsheet.js';

test('Excel day numbers become dates, whatever the time zone; the rest stays as typed', () => {
  assert.equal(excelDate(46477), '2027-03-31');
  assert.equal(excelDate(46477.75), '2027-03-31');
  assert.equal(excelDate(46477 - 1462, { from1904: true }), '2027-03-31');
  assert.equal(excelDate('31/3/2570'), '31/3/2570');
  assert.equal(excelDate(20270331), '20270331');
});

test('columns are found by heading, and a row with only a Location is an empty cell', () => {
  const { rows, ignored, problems } = toOpening([
    { row: 1, cells: ['รายงานสต็อก'] },
    { row: 3, cells: ['ตำแหน่ง', 'รหัสสินค้า', 'ชื่อ', 'จำนวน *', 'หน่วย', 'Lot No', 'วันหมดอายุ (Exp)'] },
    { row: 4, cells: ['A-01-01-01', 'OIL-1L', 'น้ำมัน', 12, 'ลัง', 2611, 46477] },
    { row: 5, cells: ['A-01-01-02', '', '', '', '', '', ''] },
    { row: 7, cells: ['A-01-01-03', 8850000000000011, undefined, 1] },
  ]);
  assert.deepEqual(rows, [
    { row: 4, code: 'A-01-01-01', sku: 'OIL-1L', qty: '12', uom: 'ลัง', lotNo: '2611', expiryDate: '2027-03-31' },
    { row: 7, code: 'A-01-01-03', sku: '8850000000000011', qty: '1' },
  ]);
  assert.deepEqual([ignored, [...problems.keys()]], [['ชื่อ'], [7]]);
  assert.throws(() => toOpening([{ row: 1, cells: ['SKU', 'จำนวน'] }]), /Location/);
  assert.throws(() => toOpening([{ row: 1, cells: ['Location', 'จำนวน', 'ยอด'] }]), /ซ้ำความหมาย/);
});
