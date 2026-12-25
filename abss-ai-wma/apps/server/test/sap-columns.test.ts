import { test } from 'node:test';
import assert from 'node:assert/strict';
// @ts-expect-error browser code, no types
import { ambiguous, guessColumns, guessDecimal, mapRows, parts } from '../public/sap-columns.js';
// @ts-expect-error browser code, no types
import { readCsv, readTable } from '../public/spreadsheet.js';

const table = (...rows: unknown[][]) => rows.map((cells, i) => ({ row: i + 1, cells }));
const bytes = (text: string) => new TextEncoder().encode(text);
const heads = (t: any, kind: string, remembered = {}) => {
  const { headings, map } = guessColumns(t, kind, remembered);
  return Object.fromEntries(Object.entries(map).map(([id, i]) => [id, headings.find((h: any) => h.index === i).text]));
};

test('the headings of ECC, of S/4HANA and of the tables behind them are known', () => {
  assert.deepEqual(heads(table(['Purch.Doc.', 'Item', 'Vendor/supplying plant', 'Material', 'Short Text', 'Order Quantity', 'Order Unit', 'Delivery Date', 'Plnt', 'Plant']), 'purchases'),
    { document: 'Purch.Doc.', supplier: 'Vendor/supplying plant', sku: 'Material', qty: 'Order Quantity', uom: 'Order Unit', expectedDate: 'Delivery Date', plant: 'Plant' });
  assert.deepEqual(heads(table(['Purchase Order', 'Supplier', 'Supplier Name', 'Material', 'Order Quantity']), 'purchases'),
    { document: 'Purchase Order', supplier: 'Supplier Name', sku: 'Material', qty: 'Order Quantity' });
  assert.deepEqual(heads(table(['VBELN', 'POSNR', 'MATNR', 'LFIMG', 'VRKME', 'CHARG', 'WERKS']), 'orders'),
    { document: 'VBELN', sku: 'MATNR', qty: 'LFIMG', uom: 'VRKME', lotNo: 'CHARG', plant: 'WERKS' });
  assert.deepEqual(heads(table(['Material', 'Material Description', 'Base Unit of Measure', 'Material Group']), 'products'),
    { sku: 'Material', name: 'Material Description', baseUom: 'Base Unit of Measure', category: 'Material Group' });
});

test('headings are found under a title, and what the person chose last time comes first', () => {
  const t = table(['Purchasing Documents per Document Number'], [], ['Doc', 'Material', 'Quantity', 'Open Qty'], ['45', 'A', 5, 2]);
  assert.equal(guessColumns(t, 'purchases').at, 2);
  assert.deepEqual(heads(t, 'purchases', { document: 'Doc', qty: 'Open Qty' }), { document: 'Doc', sku: 'Material', qty: 'Open Qty' });
  assert.throws(() => guessColumns(table(['x']), 'orders'), /ไม่พบหัวคอลัมน์/);
});

test('totals, deleted items, zero quantities and rows repeated per plant are left out and counted', () => {
  const t = table(['EBELN', 'MATNR', 'MENGE', 'EINDT', 'LOEKZ'], ['45', 'A', 5, 46477, ''], ['45', 'B', 5, '', 'L'], ['45', 'C', '0,000', ''], ['', '', 10], ['45', 'D', 1, '', 'No']);
  const { rows, left } = mapRows(t, 'purchases', guessColumns(t, 'purchases'));
  assert.deepEqual(rows, [{ row: 2, values: { document: '45', sku: 'A', qty: 5, expectedDate: '2027-03-31' } }, { row: 6, values: { document: '45', sku: 'D', qty: 1 } }]);
  assert.deepEqual(left, { empty: 1, deleted: 1, zero: 1, twice: 0 });
  const p = table(['Material', 'Material Description', 'BUn', 'Plant'], ['A', 'Oil', 'CAN', '1000'], ['A', 'Oil', 'CAN', '2000'], ['A', 'Other', 'CAN', '3000']);
  const products = mapRows(p, 'products', guessColumns(p, 'products'));
  assert.deepEqual([products.rows.map((r: any) => r.row), products.left.twice], [[2, 4], 1]);
});

test('days written month first are told from the column as a whole', () => {
  const days = (...d: string[]) => { const t = table(['EBELN', 'MATNR', 'MENGE', 'EINDT'], ...d.map((x) => ['1', 'A', 1, x])); return mapRows(t, 'purchases', guessColumns(t, 'purchases')).rows.map((r: any) => r.values.expectedDate); };
  assert.deepEqual(days('02/01/2027', '01/31/2027'), ['2027-02-01', '2027-01-31']);
  assert.deepEqual(days('02.01.2027', '31.01.2027'), ['02.01.2027', '31.01.2027']);
});

test('how quantities are written: only text can be unclear', () => {
  const q = (...list: unknown[]) => list.map((qty) => ({ row: 1, values: { qty } }));
  assert.deepEqual([ambiguous(q(1.5, '10')), ambiguous(q('1.234'))], [false, true]);
  assert.deepEqual([guessDecimal(q('1.234,560')), guessDecimal(q('12,5')), guessDecimal(q('1,234.500')), guessDecimal(q('1,234'))], [',', ',', '.', '.']);
});

test('what SAP GUI saves: tabs named .xls, UTF-16, and lists with bars', async () => {
  const xls = await readTable({ name: 'ME2N.XLS', arrayBuffer: async () => bytes('Report\n\nEBELN\tMATNR\tMENGE\n45\tA\t1,5\n').buffer });
  assert.deepEqual(xls.at(-1).cells, ['45', 'A', '1,5']);
  const utf16 = new Uint8Array([0xff, 0xfe, ...new Uint8Array(new Uint16Array([...'ชื่อ\tB\n1\t2'].map((c) => c.charCodeAt(0))).buffer)]);
  assert.deepEqual(readCsv(utf16)[0].cells, ['ชื่อ', 'B']);
  const list = readCsv(bytes(['Title', '-'.repeat(30), '|Delivery|Material|Dlv.qty|', '-'.repeat(30), '|80001   |A       |1,000  |', '-'.repeat(30), '|Delivery|Material|Dlv.qty|', '|80002   |B       |2,000  |'].join('\n')));
  const { rows, left } = mapRows(list, 'orders', guessColumns(list, 'orders'));
  assert.deepEqual([rows.map((r: any) => r.values), left.empty], [[{ document: '80001', sku: 'A', qty: '1,000' }, { document: '80002', sku: 'B', qty: '2,000' }], 0]);
  await assert.rejects(readTable({ name: 'x.xls', arrayBuffer: async () => bytes('<html>').buffer }), /หน้าเว็บ/);
});

test('large files go in parts, and no document is cut in two', () => {
  const rows = ['A', 'B', 'A', 'C'].map((d, row) => ({ row, d }));
  assert.deepEqual(parts(rows, (r: any) => r.d, { documents: 2 }).map((p: any) => p.map((r: any) => r.row)), [[0, 2, 1], [3]]);
  assert.equal(parts(rows, (r: any) => r.d, { size: 2 }).length, 2);
});
