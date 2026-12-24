import { test } from 'node:test';
import assert from 'node:assert/strict';
// @ts-expect-error browser code, no types
import { cellText, drawSheets, moduleSize, pathOf, sheetOf } from '../public/label.js';

const symbol = (width: number, height = width) => ({ width, height, data: new Uint8Array(width * height) });
const measure = (text: string) => text.length * 0.6;
const cell = { code: 'A-01-02-03', level: 'ชั้น 3', place: 'แถว 1 · ตำแหน่ง 2', zone: 'โซน A', warehouse: 'BKK1' };

test('labels fill an A4 page inside the edge printers leave blank; a roll carries one at a time', () => {
  const a4 = sheetOf('a4', { width: 100, height: 50 });
  assert.deepEqual([a4.cols, a4.rows], [2, 5]);
  assert.ok(a4.left >= 5 && a4.top >= 5);
  assert.deepEqual([sheetOf('a4', { width: 200, height: 140 }).rows, sheetOf('a4', { width: 60, height: 40 }).cols], [2, 3]);
  assert.deepEqual(sheetOf('roll', { width: 100, height: 50 }), { width: 100, height: 50, cols: 1, rows: 1, left: 0, top: 0 });
});

test('sizes that cannot be printed are refused', () => {
  assert.throws(() => sheetOf('roll', { width: 30, height: 25 }), /กว้าง 40–200/);
  assert.throws(() => sheetOf('roll', { width: 100, height: NaN }), /สูง 25–200/);
  assert.throws(() => sheetOf('roll', { width: 100, height: 150 }), /กว้างกว่า/);
});

test('bars are whole printer dots wide, and never too thin to scan', () => {
  const dots = moduleSize('code128', 145, 100) / (25.4 / 203);
  assert.ok(Math.abs(dots - Math.round(dots)) < 1e-9 && dots >= 2);
  assert.throws(() => moduleSize('code128', 145, 40), /แคบเกินไป/);
});

test('dark modules next to each other are one shape', () => {
  assert.equal(pathOf({ width: 4, height: 2, data: [0, 0, 255, 0, 255, 255, 255, 0] }), 'M0 0h2v1h-2zM3 0h1v1h-1zM3 1h1v1h-1z');
});

test('the page count follows the labels, and only A4 has cutting lines', () => {
  const labels = Array.from({ length: 11 }, () => ({ cell, symbol: symbol(21) }));
  const a4 = drawSheets(labels, { paper: 'a4', kind: 'qr', width: 100, height: 50 }, measure).sheets;
  assert.equal(a4.length, 2);
  assert.equal(a4[1].match(/class="cut"/g).length, 1);
  const roll = drawSheets(labels, { paper: 'roll', kind: 'qr', width: 100, height: 50 }, measure).sheets;
  assert.equal(roll.length, 11);
  assert.doesNotMatch(roll[0], /class="cut"/);
});

test('a floor stack has no level on its label', () => {
  const location = { code: 'F1-02-03', zone_code: 'F1', row_no: 2, bay_no: 3, level_no: 1 };
  const about = { warehouse: { code: 'BKK1', name: 'คลังนำร่อง' }, zoneName: 'ลานกองปี๊บ' };
  assert.equal(cellText(location, { ...about, isFloor: true }).level, '');
  assert.equal(cellText(location, { ...about, isFloor: false }).level, 'ชั้น 1');
});
