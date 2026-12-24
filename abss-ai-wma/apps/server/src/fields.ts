// Reads one field a person typed or a file brought in: the clean value, or an error that names the field.

import { httpError } from './errors.ts';

// Units are stored as codes, because a cell's capacity unit (CAN, PALLET) must match a product's unit exactly.
const THAI_UNITS: Record<string, string> = {
  ชิ้น: 'PCS', อัน: 'PCS', ปี๊บ: 'CAN', กระป๋อง: 'CAN', ขวด: 'BOTTLE', ถุง: 'BAG', กระสอบ: 'SACK', ม้วน: 'ROLL', ถัง: 'DRUM',
  กล่อง: 'BOX', แพ็ค: 'PACK', แพ็ก: 'PACK', โหล: 'DOZEN', ลัง: 'CASE', พาเลท: 'PALLET', พาเลต: 'PALLET', กก: 'KG', 'กก.': 'KG', กิโลกรัม: 'KG', ลิตร: 'L',
};

export const blank = (v: unknown) => v === undefined || v === null || String(v).trim() === '';

export function text(v: unknown, what: string, max: number, required = true): string | null {
  const s = String(v ?? '').normalize('NFC').replace(/\s+/g, ' ').trim();
  if (!s && required) throw httpError(400, `ใส่${what === 'SKU' ? ' ' : ''}${what}`);
  if (s.length > max) throw httpError(400, `${what}ยาวเกิน ${max} ตัวอักษร`);
  if (/[\u0000-\u001f\u007f]/.test(s)) throw httpError(400, `${what}มีอักขระที่ใช้ไม่ได้`);
  return s || null;
}
export function unit(v: unknown, what: string): string {
  const s = String(v ?? '').normalize('NFC').trim();
  const code = THAI_UNITS[s] ?? s.toUpperCase();
  if (!code) throw httpError(400, `ใส่${what}`);
  if (!/^[A-Z0-9]{1,12}$/.test(code)) throw httpError(400, `${what} "${s.slice(0, 20)}" ใช้ไม่ได้ ใช้ A-Z, 0-9 ไม่เกิน 12 ตัว เช่น PCS, CASE, PALLET`);
  return code;
}
export function number(v: unknown, what: string, max: number, decimals: number): number | null {
  if (blank(v)) return null;
  const n = typeof v === 'number' ? v : Number(String(v).trim().replace(/,(?=\d{3}(\D|$))/g, ''));
  const rounded = Math.round(n * 10 ** decimals) / 10 ** decimals;
  if (!(rounded > 0 && rounded <= max)) throw httpError(400, `${what} ต้องเป็นตัวเลขมากกว่า 0 ไม่เกิน ${max.toLocaleString('en')}`);
  return rounded;
}
export function flag(v: unknown, what: string): boolean {
  if (typeof v === 'boolean') return v;
  const s = String(v ?? '').trim().toLowerCase();
  if (['ใช่', 'มี', 'y', 'yes', 'true', '1', 'x', '✓'].includes(s)) return true;
  if (['', 'ไม่', 'ไม่ใช่', 'ไม่มี', 'n', 'no', 'false', '0', '-'].includes(s)) return false;
  throw httpError(400, `${what}ให้ใส่ ใช่ หรือ ไม่`);
}
/** `YYYY-MM-DD` from that, or from day/month/year as Thai files write it. Buddhist years (2570) become 2027. */
export function date(v: unknown, what: string): string | null {
  if (blank(v)) return null;
  const s = String(v).trim();
  const [, y1, m1, d1] = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:T.*)?$/.exec(s) ?? [];
  const [, d2, m2, y2] = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})$/.exec(s) ?? [];
  const typed = Number(y1 ?? y2);
  const [year, month, day] = [typed >= 2400 ? typed - 543 : typed, Number(m1 ?? m2), Number(d1 ?? d2)];
  const at = new Date(Date.UTC(year, month - 1, day));
  if (!(year >= 2000 && year < 2100 && at.getUTCMonth() === month - 1 && at.getUTCDate() === day)) {
    throw httpError(400, `${what} "${s.slice(0, 20)}" ใช้ไม่ได้ ใส่เป็น วัน/เดือน/ปี เช่น 31/12/2027`);
  }
  return at.toISOString().slice(0, 10);
}
