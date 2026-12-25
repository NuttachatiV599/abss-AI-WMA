// The KPI page in numbers and words: what each figure is, how it compares, and the sheets of the Excel file. No page here.
// The counts come from src/kpi.ts.

import { ERROR_TH, fmt } from './common.js';
import { toExcelDate } from './spreadsheet.js';

const share = (part, whole) => (whole ? (part / whole) * 100 : null);
export const accuracy = (s) => share(s.orders - s.faulty, s.orders);
/** Picks an hour: all picks over all time, so a long walk weighs more than a short one. */
export const speed = (s) => (s.seconds ? s.picks / (s.seconds / 3600) : null);
export const spaceUsed = (s) => share(s.used, s.cells);
export const stockRight = (s) => share(s.matched, s.counted);

const one = (n) => Number(n).toLocaleString('th-TH', { maximumFractionDigits: 1 });
/** Never "100%" while something is wrong. */
export const percent = (n) => (n > 99.9 && n < 100 ? '99.9' : one(n));

export function howLong(minutes) {
  if (minutes < 1) return 'ไม่ถึง 1 นาที';
  if (minutes < 60) return `${Math.round(minutes)} นาที`;
  const [hours, days] = [minutes / 60, minutes / 1440];
  return days < 2 ? `${one(hours)} ชั่วโมง` : `${one(days)} วัน`;
}

/** The four figures at the top. `up`: 1 more is better, 0 neither. */
export const FIGURES = [
  { id: 'accuracy', name: 'ใบเบิกถูกต้อง', of: accuracy, unit: '%', show: percent, up: 1, none: 'ยังไม่มีใบเบิกที่หยิบในช่วงนี้',
    from: (s) => `${fmt(s.orders - s.faulty)} จาก ${fmt(s.orders)} ใบ${s.short ? ` · ของขาด ${fmt(s.short)}` : ''}${s.wrong ? ` · แจ้งหยิบผิด ${fmt(s.wrong)}` : ''}` },
  { id: 'speed', name: 'ความเร็วหยิบ', of: speed, unit: 'จุด/ชม.', show: one, up: 1, none: 'ยังไม่มีการจับเวลาในช่วงนี้',
    from: (s) => `${fmt(s.picks)} จุด จาก ${fmt(s.walks)} รอบเดิน` },
  { id: 'space', name: 'พื้นที่ใช้งาน', of: spaceUsed, unit: '%', show: percent, up: 0, none: 'คลังนี้ยังไม่มีช่องเก็บ',
    from: (s) => `มีของ ${fmt(s.used)} จาก ${fmt(s.cells)} ช่อง` },
  { id: 'stock', name: 'สต็อกตรงกับของจริง', of: stockRight, unit: '%', show: percent, up: 1, none: 'ยังไม่มีใบนับที่ปิดในช่วงนี้',
    from: (s) => `ตรง ${fmt(s.matched)} จาก ${fmt(s.counted)} ช่องที่นับ` },
];

/** How a figure moved from the span before: { text, look }, or null when either side has nothing to compare. */
export function changeOf(figure, now, before) {
  const [a, b] = [figure.of(now), figure.of(before)];
  if (a === null || b === null) return null;
  const by = Math.round((a - b) * 10) / 10;
  if (by === 0) return { text: 'เท่ากับช่วงก่อน', look: '' };
  return { text: `${by > 0 ? '▲' : '▼'} ${one(Math.abs(by))} ${figure.unit === '%' ? 'จุดเปอร์เซ็นต์' : figure.unit} จากช่วงก่อน`, look: figure.up === 0 ? '' : by * figure.up > 0 ? 'better' : 'worse' };
}

/** What was wrong with an order. */
export const faultText = (f) => [f.kind && `หยิบผิด: ${ERROR_TH[f.kind]}${f.note ? ` · ${f.note}` : ''}`, f.restNo && `ของไม่ครบ ที่ขาดอยู่ใน PICK-${f.restNo}`].filter(Boolean).join(' · ');

const round = (n, digits = 1) => (n === null || n === undefined ? '' : Math.round(n * 10 ** digits) / 10 ** digits);
/** The whole report for writeWorkbook(). A figure without anything behind it is an empty cell, not a zero. */
export function sheetsOf(kpi, warehouse) {
  const { current: now, previous: before } = kpi;
  const number = (title, width = 14) => ({ title, width });
  const date = (title) => ({ title, width: 12, format: 'date' });
  const text = (title, width) => ({ title, width, format: 'text' });
  return [
    { name: 'สรุป', columns: [text('KPI', 38), number('ช่วงนี้'), number('ช่วงก่อน'), text('หน่วย', 12), text('คิดจาก', 60)], rows: [
      ['คลัง', '', '', '', `${warehouse.code} · ${warehouse.name}`],
      ['ช่วงนี้', '', '', '', `${kpi.from} ถึง ${kpi.to}`], ['ช่วงก่อน', '', '', '', `${kpi.before.from} ถึง ${kpi.before.to}`],
      ...FIGURES.map((f) => [f.name, round(f.of(now)), round(f.of(before)), f.unit, f.of(now) === null ? f.none : f.from(now)]),
      ['เวลาตั้งแต่เขียนใบเบิกถึงหยิบเสร็จ (ค่ากลาง)', round(now.minutes), round(before.minutes), 'นาที', `${fmt(now.orders)} ใบ`],
      ['ใบเบิกที่หยิบ', now.orders, before.orders, 'ใบ', ''], ['ใบที่ของขาด', now.short, before.short, 'ใบ', ''], ['ใบที่แจ้งหยิบผิด', now.wrong, before.wrong, 'ใบ', ''],
      ['รอบเดินที่ไม่นับความเร็ว', now.leftOut, before.leftOut, 'รอบ', 'เร็วหรือช้าผิดปกติ'],
    ] },
    { name: 'ตามเวลา', columns: [date('ตั้งแต่'), date('ถึง'), number('ใบเบิกที่หยิบ'), number('ใบที่ผิดหรือขาด'), number('ถูกต้อง (%)'), number('จุดที่หยิบ (จับเวลา)', 20), number('ชั่วโมงเดิน'), number('จุดต่อชั่วโมง'),
      number('ช่องที่มีของ'), number('ช่องทั้งหมด'), number('พื้นที่ใช้ (%)'), number('ช่องที่นับ'), number('ช่องที่ตรง'), number('สต็อกตรง (%)')],
      rows: kpi.series.map((s) => [toExcelDate(s.from), toExcelDate(s.to), s.orders, s.faulty, round(accuracy(s)), s.picks, round(s.seconds / 3600, 2), round(speed(s)), s.used, s.cells, round(spaceUsed(s)), s.counted, s.matched, round(stockRight(s))]) },
    { name: 'โซน (ตอนนี้)', columns: [text('โซน', 8), text('ชื่อ', 28), number('ช่องทั้งหมด'), number('มีของ'), number('ปิดอยู่'), number('ใช้ช่อง (%)'), number('เต็มเฉลี่ย (%)')],
      rows: kpi.zones.map((z) => [z.zone, z.name ?? '', z.cells, z.used, z.closed, round(spaceUsed(z)), round(z.fill === null ? null : z.fill * 100)]) },
    { name: 'ใบที่ผิดหรือขาด', columns: [text('ใบเบิก', 14), text('อ้างอิง', 20), date('วันที่หยิบ'), text('เรื่อง', 80)],
      rows: kpi.faults.map((f) => [`PICK-${f.no}`, f.refDoc ?? '', toExcelDate(new Date(f.pickedAt).toLocaleDateString('sv-SE', { timeZone: kpi.timezone })), faultText(f)]) },
  ];
}
