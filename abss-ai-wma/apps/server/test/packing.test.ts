import { test } from 'node:test';
import assert from 'node:assert/strict';
// @ts-expect-error browser code, no types
import { countKinds, divide, goodsWeight, leftOf, putIn } from '../public/packing.js';
// @ts-expect-error browser code, no types
import { deliveryNotes, labels } from '../public/shipping-sheets.js';

const goods = [{ sku: 'TIN', qty: 100, uom: 'CAN', weightKg: 18.5 }, { sku: 'LID', qty: 0.3, uom: 'KG', weightKg: null }];
const symbol = { width: 21, height: 21, data: new Uint8Array(441) };
const sender = { code: 'BKK1', name: 'คลัง', timezone: 'Asia/Bangkok', address: null, company: 'บริษัท' };

test('what is left goes down with every package, without rounding dust', () => {
  const pack = { kind: 'box', lines: [] as { sku: string; qty: number }[] };
  for (const _ of [1, 2, 3]) putIn(pack, 'LID', 0.1);
  assert.deepEqual([pack.lines, leftOf(goods, [pack], 'LID'), leftOf(goods, [pack], 'TIN')], [[{ sku: 'LID', qty: 0.3 }], 0, 100]);
  putIn(pack, 'TIN', 101);
  assert.equal(leftOf(goods, [pack], 'TIN'), -1);
});

test('dividing fills new packages evenly, the last takes the rest, and what was packed stays', () => {
  const first = { kind: 'box', lines: [{ sku: 'TIN', qty: 4 }] };
  const packages = divide(goods, [first, { kind: 'box', lines: [] }], 'TIN', 48, 'pallet');
  assert.deepEqual(packages.map((p: any) => [p.kind, p.lines[0].qty]), [['box', 4], ['pallet', 48], ['pallet', 48]]);
  assert.deepEqual(divide(goods, [], 'LID', 0.1, 'box').map((p: any) => p.lines[0].qty), [0.1, 0.1, 0.1]);
  assert.equal(countKinds(packages), 'กล่อง 1 · พาเลท 2');
  assert.equal(goodsWeight(goods, first), 74);
  assert.equal(goodsWeight(goods, { lines: [{ sku: 'LID', qty: 1 }] }), null);
  for (const per of [0, NaN, 0.001]) assert.throws(() => divide([{ sku: 'TIN', qty: 100 }], [], 'TIN', per, 'box'), RangeError);
});

test('every package gets its own label; text people typed cannot become markup', () => {
  const lines = Array.from({ length: 6 }, (_, i) => ({ sku: `S${i}`, name: '<b>x', qty: 1, uom: 'PCS' }));
  const order = { no: 7, refDoc: 'SO-1', recipient: '<img src=x>', address: null, phone: null, carrier: null, sender, packages: [{ no: 1, kind: 'box', weightKg: 2, lines }, { no: 2, kind: 'loose', weightKg: null, lines: lines.slice(0, 4) }] };
  const [one, two] = labels(order, [symbol, symbol]);
  assert.match(one, /1<span>\/2/);
  assert.match(one, /และอีก 3 รายการ/);
  assert.doesNotMatch(two, /และอีก/);
  assert.doesNotMatch(one, /<img|<b>x/);
});

test('a delivery note lists the goods by Lot and leaves room for what is not known yet', () => {
  const [note] = deliveryNotes({
    no: 3, shippedAt: '2026-12-25T04:00:00Z', carrier: 'ขนส่ง', plate: null, driver: 'สมชาย', trackingNo: null, note: null, sender,
    orders: [{ no: 7, recipient: 'ร้าน', note: null, packages: [{ kind: 'box', weightKg: 2 }, { kind: 'box', weightKg: 3.5 }], goods: [{ sku: 'TIN', name: 'ปี๊บ', uom: 'CAN', qty: 100, lots: [{ lotNo: 'A', expiryDate: '2027-06-30', qty: 60 }, { lotNo: '', expiryDate: null, qty: 40 }] }] }],
  });
  assert.match(note, /SHIP-3 \/ PICK-7/);
  assert.match(note, /30\/06\/2027.*60 CAN/s);
  assert.match(note, /40 CAN/);
  assert.match(note, /รวม 2 ชิ้น.*5\.5 กก\./s);
  assert.match(note, /ทะเบียนรถ <span class="line">/);
});
