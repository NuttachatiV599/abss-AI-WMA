import { test } from 'node:test';
import assert from 'node:assert/strict';
// @ts-expect-error browser code, no types
import { findProduct } from '../public/common.js';
// @ts-expect-error browser code, no types
import { nearestMiddle, pixelsUnder } from '../public/scanner.js';
// @ts-expect-error browser code, no types
import { checkScan, pickAmount } from '../public/walk.js';

test('a barcode names the product and the pack, also when the scanner adds a zero to a UPC', () => {
  const products = [{ sku: 'OIL', barcode: '012345678905', base_uom: 'PCS', packs: [{ uom: 'CASE', barcode: '0098765432105' }] }, { sku: 'CAN', barcode: null, base_uom: 'CAN', packs: [] }];
  assert.equal(findProduct(products, '0012345678905').uom, 'PCS');
  assert.equal(findProduct(products, '098765432105').uom, 'CASE');
  assert.equal(findProduct(products, 'can').product.sku, 'CAN');
  assert.equal(findProduct(products, '12345678905'), null);
});

test('of several codes in view, the one nearest the middle is read; unreadable ones are not', () => {
  const at = (text: string, y: number, isValid = true) => ({ text, isValid, position: { topLeft: { x: 40, y: y - 5 }, bottomRight: { x: 60, y: y + 5 } } });
  assert.equal(nearestMiddle([at('top', 10), at(' middle ', 45), at('broken', 50, false)], 100, 100), 'middle');
  assert.equal(nearestMiddle([], 100, 100), null);
});

test('the frame on the screen maps to the video pixels under it', () => {
  // 1920 x 1080 filling a 400 x 800 box: scaled by 800/1080, cut off left and right
  const area = pixelsUnder({ videoWidth: 1920, videoHeight: 1080 }, { left: 0, top: 0, width: 400, height: 800 }, { left: 0, top: 200, width: 400, height: 400 });
  assert.deepEqual(area, { x: 690, y: 270, width: 540, height: 540 });
});

test('a scan on a walk is right, belongs to a later stop, or is not on what is left', () => {
  const stop = (code: string, sku: string, done = false) => ({ code, done, picks: [{ sku }] });
  const stops = [stop('A-01', 'OIL', true), stop('A-02', 'OIL'), stop('A-03', 'CAN')];
  assert.equal(checkScan(stops, 1, { cell: { code: 'A-02' } }).ok, true);
  assert.equal(checkScan(stops, 1, { product: { sku: 'OIL' } }).ok, true);
  assert.match(checkScan(stops, 1, { product: { sku: 'CAN' } }).text, /จุดที่ 3.*OIL/);
  const passed = checkScan(stops, 1, { cell: { code: 'A-01' } });
  assert.equal(passed.ok, false);
  assert.match(passed.text, /ไม่อยู่ในรายการที่เหลือ.*A-02/);
});

test('amounts are in the ordered unit only when that is whole', () => {
  assert.deepEqual(pickAmount({ qty: 240, uom: 'PCS', orderUom: 'CASE', perOrderUom: 12 }), { qty: 20, uom: 'CASE', base: { qty: 240, uom: 'PCS' } });
  assert.deepEqual(pickAmount({ qty: 30, uom: 'PCS', orderUom: 'CASE', perOrderUom: 12 }), { qty: 30, uom: 'PCS', base: null });
});
