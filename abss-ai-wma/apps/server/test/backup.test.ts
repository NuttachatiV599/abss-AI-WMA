import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
// @ts-expect-error browser code, no types
import { byProduct, EXPORT_COLUMNS, exportRows, notToPick, SHEETS } from '../public/backup-sheets.js';
// @ts-expect-error browser code, no types
import { toOpening } from '../public/opening-import.js';

const PUBLIC = new URL('../public', import.meta.url).pathname;
const item = { cellStatus: 'active', stockStatus: 'good', expiryDate: null };
const copy = {
  warehouse: { code: 'BKK1', name: 'คลัง <1>', timezone: 'Asia/Bangkok' }, takenAt: '2026-12-24T18:30:00.000Z', // the 25th in Bangkok
  products: [{ sku: 'NONE', name: 'ไม่มีของ', uom: 'PCS', packs: [] }, { sku: 'OIL', name: 'น้ำมัน', uom: 'BOTTLE', packs: [{ uom: 'CASE', factor: 12 }] }],
  stock: [
    { ...item, code: 'B-01', sku: 'OIL', lotNo: '0012', receivedDate: '2026-11-01', expiryDate: '2027-03-31', qty: 1250 },
    { ...item, code: 'A-01', sku: 'OIL', lotNo: '', receivedDate: '2026-12-01', expiryDate: '2026-12-24', qty: 2.5 },
  ],
  emptyCells: [{ code: 'A-02', zone: 'A', capacityQty: 40, capacityUom: 'CASE' }],
  orders: [{ no: 7, refDoc: 'SO-1', note: null, lines: [{ sku: 'OIL', name: 'น้ำมัน', lotNo: '', qty: 2, uom: 'CASE' }] }],
};

test("the day's file can be read back as opening stock, nothing lost", () => {
  const table = [EXPORT_COLUMNS.map((c: any) => c.title), ...exportRows(copy)].map((cells, i) => ({ row: i + 1, cells }));
  const { rows, ignored } = toOpening(table);
  assert.deepEqual(rows, [
    { row: 2, code: 'A-01', sku: 'OIL', qty: '2.5', uom: 'BOTTLE', expiryDate: '2026-12-24', receivedDate: '2026-12-01' },
    { row: 3, code: 'B-01', sku: 'OIL', qty: '1250', uom: 'BOTTLE', lotNo: '0012', expiryDate: '2027-03-31', receivedDate: '2026-11-01' },
  ]);
  assert.deepEqual(ignored, ['ชื่อสินค้า', 'ห้ามหยิบเพราะ']);
  assert.equal(exportRows(copy)[0].at(-1), 'หมดอายุ', 'by the day where the warehouse is');
});

test('goods that may not be picked say why', () => {
  assert.equal(notToPick(item, '2026-12-24'), '');
  assert.equal(notToPick({ ...item, expiryDate: '2026-12-24' }, '2026-12-24'), '', 'good through its last day');
  assert.equal(notToPick({ expiryDate: '2026-12-23', cellStatus: 'blocked', stockStatus: 'on_hold' }, '2026-12-24'), 'กักไว้, ช่องปิด, หมดอายุ');
});

test('the sheets keep FIFO order, escape names, and stand empty lists', () => {
  assert.deepEqual(byProduct(copy).map((p: any) => [p.sku, p.stock.map((s: any) => s.code)]), [['OIL', ['B-01', 'A-01']]]);
  const all = (c: object) => Object.values(SHEETS).map((s: any) => s.draw(c)).join('');
  const html = all(copy);
  for (const part of ['คลัง &#60;1&#62;', '1,250 BOTTLE', '1 CASE = 12', 'PICK-7', 'A-02']) assert.ok(html.includes(part), part);
  assert.match(all({ ...copy, stock: [], emptyCells: [], orders: [] }), /ยังไม่มีสต็อก[^]*ไม่มีช่องว่าง[^]*ไม่มีใบเบิกค้าง/);
});

test('everything the backup page loads is kept on the device', () => {
  const kept = new Set([...readFileSync(`${PUBLIC}/offline-copy.js`, 'utf8').split('const MAX_AGE')[0].matchAll(/'(\/[\w-]+\.\w+)'/g)].map((m) => m[1]));
  const visit = (path: string) => {
    assert.ok(kept.has(path), `${path} is missing from FILES in offline-copy.js`);
    assert.ok(existsSync(PUBLIC + path), path);
    if (path.endsWith('.js')) for (const [, next] of readFileSync(PUBLIC + path, 'utf8').matchAll(/from '\.(\/[\w-]+\.js)'/g)) visit(next);
  };
  const html = readFileSync(`${PUBLIC}/backup.html`, 'utf8');
  visit('/backup.html');
  for (const [, path] of html.matchAll(/(?:src|href)="(\/[\w.-]+)"/g)) visit(path);
});
