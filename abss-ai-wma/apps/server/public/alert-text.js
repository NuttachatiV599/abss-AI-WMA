// A stock alert in words, the same on the bell and on its page. The alerts come from src/alerts.ts.

import { fmt } from './common.js';

/** In the order they are shown, worst first. */
export const KIND_TH = { out: 'ของหมด', expired: 'หมดอายุแล้ว', overweight: 'น้ำหนักเกิน', low: 'ต่ำกว่าขั้นต่ำ', expiring: 'ใกล้หมดอายุ' };
export const SEVERE = new Set(['out', 'expired', 'overweight']);

const day = (d) => new Date(`${d}T00:00:00Z`).toLocaleDateString('th-TH', { dateStyle: 'medium', timeZone: 'UTC' });
const daysLeft = (n) => (n < 0 ? `เลยมา ${fmt(-n)} วัน` : n === 0 ? 'หมดอายุวันนี้' : `อีก ${fmt(n)} วัน`);

/** What it is about. */
export const subjectOf = (a) => (a.kind === 'overweight' ? `ช่อง ${a.cells[0]}` : a.sku);
/** What is wrong, in one line. */
export function reasonOf(a) {
  switch (a.kind) {
    case 'out': return `ไม่มีของให้เบิก ขั้นต่ำ ${fmt(a.limit)} ${a.uom}`;
    case 'low': return `เบิกได้อีก ${fmt(a.qty)} จากขั้นต่ำ ${fmt(a.limit)} ${a.uom}`;
    case 'overweight': return `หนัก ${fmt(a.qty)} กก. รับได้ ${fmt(a.limit)} กก.`;
    default: return `${daysLeft(a.daysLeft)} (${day(a.expiryDate)}) เหลือ ${fmt(a.qty)} ${a.uom}`;
  }
}
/** Where it is. Goods below their minimum are counted over all warehouses. */
export const placeOf = (a) => (a.warehouse === null ? 'รวมทุกคลัง'
  : [a.warehouse, a.lotNo && `Lot ${a.lotNo}`, a.kind !== 'overweight' && `ช่อง ${a.cells.join(', ')}${a.cellCount > a.cells.length ? ` และอีก ${fmt(a.cellCount - a.cells.length)} ช่อง` : ''}`].filter(Boolean).join(' · '));
/** Where something can be done about it: the product, or the cells on the 3D floor. */
export const linkOf = (a) => (a.warehouse === null ? `/products.html?q=${encodeURIComponent(a.sku)}`
  : `/?warehouse=${a.warehouseId}&q=${encodeURIComponent(a.kind === 'overweight' ? a.cells[0] : a.lotNo || a.sku)}`);
