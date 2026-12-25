import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cut } from '../src/kpi.ts';
// @ts-expect-error browser code, no types
import { FIGURES, changeOf, howLong, percent, sheetsOf, speed } from '../public/kpi-text.js';
// @ts-expect-error browser code, no types
import { writeWorkbook } from '../public/spreadsheet.js';

const [accuracy, , space, stock] = FIGURES;

test('a span is cut into days, weeks from Monday, or months, with nothing lost at the ends', () => {
  assert.deepEqual(cut({ from: '2026-12-25', to: '2026-12-25' }), { grain: 'day', spans: [{ from: '2026-12-25', to: '2026-12-25' }] });
  assert.equal(cut({ from: '2026-11-26', to: '2026-12-26' }).spans.length, 31);
  const weeks = cut({ from: '2026-11-25', to: '2027-01-05' }); // Wednesday … Tuesday
  assert.deepEqual([weeks.grain, weeks.spans[0], weeks.spans[1], weeks.spans.at(-1)],
    ['week', { from: '2026-11-25', to: '2026-11-29' }, { from: '2026-11-30', to: '2026-12-06' }, { from: '2027-01-04', to: '2027-01-05' }]);
  const months = cut({ from: '2026-01-31', to: '2026-12-25' });
  assert.deepEqual([months.grain, months.spans.length, months.spans[0], months.spans[1]], ['month', 12, { from: '2026-01-31', to: '2026-01-31' }, { from: '2026-02-01', to: '2026-02-28' }]);
});

test('no data is no figure, and one mistake never reads as 100%', () => {
  assert.equal(accuracy.of({ orders: 0, faulty: 0 }), null);
  assert.equal(speed({ picks: 0, seconds: 0 }), null);
  assert.equal(speed({ picks: 30, seconds: 1800 }), 60);
  assert.equal(percent(accuracy.of({ orders: 9999, faulty: 1 })), '99.9');
  assert.equal(percent(100), '100');
  assert.deepEqual([0.4, 42.4, 90, 4320].map(howLong), ['ไม่ถึง 1 นาที', '42 นาที', '1.5 ชั่วโมง', '3 วัน']);
});

test('a change says which way, and for space not whether that is good', () => {
  assert.deepEqual(changeOf(accuracy, { orders: 10, faulty: 1 }, { orders: 10, faulty: 2 }), { text: '▲ 10 จุดเปอร์เซ็นต์ จากช่วงก่อน', look: 'better' });
  assert.equal(changeOf(space, { used: 1, cells: 10 }, { used: 2, cells: 10 }).look, '');
  assert.equal(changeOf(stock, { counted: 1, matched: 1 }, { counted: 0, matched: 0 }), null);
});

test('the Excel file has a sheet for each part, and empty cells where nothing was measured', async () => {
  const none = { orders: 0, faulty: 0, short: 0, wrong: 0, picks: 0, seconds: 0, walks: 0, leftOut: 0, counted: 0, matched: 0, used: 0, cells: 0 };
  const now = { ...none, orders: 3, faulty: 1, short: 1, used: 1, cells: 3, minutes: 12.34 };
  const sheets = sheetsOf({ from: '2026-12-25', to: '2026-12-25', before: { from: '2026-12-24', to: '2026-12-24' }, timezone: 'Asia/Bangkok', current: now, previous: { ...none, minutes: null },
    series: [{ ...now, from: '2026-12-25', to: '2026-12-25' }], zones: [{ zone: 'A', name: null, cells: 3, used: 1, closed: 0, fill: null }],
    faults: [{ no: 7, refDoc: null, pickedAt: '2026-12-24T18:00:00Z', restNo: 8, kind: 'lot', note: null }] }, { code: 'BKK1', name: 'บางนา' });
  for (const s of sheets) for (const row of s.rows) assert.equal(row.length, s.columns.length, s.name);
  const summary = sheets[0].rows.find((r: unknown[]) => r[0] === 'ใบเบิกถูกต้อง');
  assert.deepEqual(summary.slice(1, 3), [66.7, '']);
  assert.deepEqual(sheets[3].rows[0].slice(2), [46381, 'หยิบผิด: ผิด Lot หรือวันหมดอายุ · ของไม่ครบ ที่ขาดอยู่ใน PICK-8'], 'the day in Thailand');
  const text = new TextDecoder().decode(await writeWorkbook(sheets).arrayBuffer());
  for (const part of ['xl/worksheets/sheet4.xml', 'name="โซน (ตอนนี้)" sheetId="3" r:id="rId3"', 'Id="rId5" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles"']) assert.ok(text.includes(part), part);
});
