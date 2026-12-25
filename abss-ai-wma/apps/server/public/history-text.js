// The history in words: what an event is called, and what changed from what to what. The rows come from src/history.ts.

import { REASON_TH } from './adjust-dialog.js';
import { ERROR_TH, HELD_TH, fmt } from './common.js';
import { ROLE_TH, nameOf } from './roles.js';

export const KIND_TH = { stock: 'สต็อกเข้าออก', documents: 'ใบสั่งซื้อ ใบเบิก จัดส่ง', counts: 'นับสต็อก', layout: 'คลังและผัง', master: 'สินค้าและขนส่ง', people: 'ผู้ใช้และสิทธิ์' };

/** `entity.action` → its name. db/tests/history.test.ts fails when something writes to history without one. */
export const EVENT_TH = {
  'stock.receive': 'รับเข้า', 'stock.pick': 'เบิก', 'stock.transfer': 'โอนย้าย', 'stock.adjust': 'ปรับยอด', 'stock.count': 'ตั้งยอดเริ่มต้น', 'stock.status': 'เปลี่ยนสภาพของ', 'stock.putaway': 'เก็บเข้าช่อง',
  'purchase_order.create': 'เขียนใบสั่งซื้อ', 'purchase_order.edit': 'แก้ใบสั่งซื้อ', 'purchase_order.cancel': 'ยกเลิกใบสั่งซื้อ', 'purchase_order.close': 'ปิดยอดค้างใบสั่งซื้อ',
  'pick_order.create': 'เขียนใบเบิก', 'pick_order.edit': 'แก้ใบเบิก', 'pick_order.cancel': 'ยกเลิกใบเบิก', 'pick_order.wrong': 'แจ้งหยิบผิด', 'pick_order.not_wrong': 'ยกเลิกแจ้งหยิบผิด',
  'pick_round.create': 'เริ่มรอบหยิบ', 'pick_round.missing': 'แจ้งของไม่ครบ', 'pick_round.cancel': 'ยกเลิกรอบหยิบ',
  'packing.packed': 'แพ็กเสร็จ', 'packing.reopen': 'เปิดแพ็กใหม่', 'packing.skip': 'ตั้งเป็นไม่ต้องส่ง', 'packing.unskip': 'กลับมาต้องส่ง',
  'shipment.ship': 'ส่งขึ้นรถ', 'shipment.edit': 'แก้เที่ยวส่ง', 'shipment.cancel': 'ยกเลิกเที่ยวส่ง',
  'opening_count.import': 'นำเข้าสต็อกตั้งต้น', 'opening_count.add_line': 'เพิ่มของนอกไฟล์', 'opening_count.remove_line': 'ลบรายการในใบนับตั้งต้น', 'opening_count.confirm': 'ยืนยันสต็อกตั้งต้น', 'opening_count.cancel': 'ยกเลิกใบนับตั้งต้น',
  'cycle_count.create': 'เปิดใบนับ', 'cycle_count.recount': 'สั่งนับใหม่', 'cycle_count.close': 'ปิดใบนับ', 'cycle_count.cancel': 'ยกเลิกใบนับ',
  'layout.draft': 'เริ่มแก้ผัง', 'layout.discard': 'ทิ้งร่างผัง', 'layout.publish': 'เผยแพร่ผัง', 'zone.create': 'เพิ่มโซน',
  'location.edit': 'แก้ช่อง', 'location.split': 'แบ่งช่อง', 'location.unsplit': 'รวมช่องที่แบ่งไว้กลับ', 'location.merge': 'รวมช่อง', 'location.unmerge': 'แยกช่องที่รวมไว้กลับ',
  'rack_template.create': 'เพิ่มแบบช่อง', 'rack_template.edit': 'แก้แบบช่อง', 'rack_template.delete': 'ลบแบบช่อง',
  'warehouse.create': 'เพิ่มคลัง', 'warehouse.edit': 'แก้คลัง', 'warehouse.export_stock': 'ดาวน์โหลดสต็อกสำรอง', 'site.create': 'เพิ่มไซต์', 'site.edit': 'แก้ไซต์', 'site.delete': 'ลบไซต์',
  'rfid_reader.create': 'เพิ่มเครื่องอ่าน RFID', 'rfid_reader.edit': 'แก้เครื่องอ่าน RFID', 'rfid_reader.delete': 'ลบเครื่องอ่าน RFID',
  'rfid_tag.register': 'ลงทะเบียนแท็ก RFID', 'rfid_tag.remove': 'ลบแท็ก RFID',
  'product.create': 'เพิ่มสินค้า', 'product.edit': 'แก้สินค้า', 'product.delete': 'ลบสินค้า', 'alert_settings.edit': 'ตั้งค่าแจ้งเตือนสต็อก', 'carrier.create': 'เพิ่มขนส่ง', 'carrier.edit': 'แก้ขนส่ง',
  'membership.set': 'ให้สิทธิ์ผู้ใช้', 'membership.remove': 'ถอนผู้ใช้ออก', 'company.create': 'สร้างบริษัท',
  'api_key.create': 'สร้างคีย์ API', 'api_key.revoke': 'ยกเลิกคีย์ API', 'file_settings.edit': 'แก้รูปแบบไฟล์ที่รับ',
};
export const titleOf = (e) => EVENT_TH[`${e.entity}.${e.action}`] ?? `${e.entity} ${e.action}`;

const mm = (v) => `${fmt(v)} มม.`;
const yes = (v) => (v ? 'ใช่' : 'ไม่');
const rights = (v) => v.map(nameOf).join(', ');
const list = (v) => v.map(fmt).join(', ');
const goods = (lines) => lines.map((l) => `${l.sku} ${fmt(l.qty ?? l.counted ?? 0)} ${l.uom ?? ''}${l.lotNo ? ` Lot ${l.lotNo}` : ''}`.trim()).join(', ');
const packs = (v) => v.map((p) => `1 ${p.uom} = ${fmt(p.factor)}${p.barcode ? ` (${p.barcode})` : ''}`).join(', ');
const STATUS_TH = { active: 'เปิดใช้', blocked: 'ปิดชั่วคราว', damaged: 'ชำรุด' };
const ZONE_TH = { storage: 'เก็บสินค้า', picking: 'หยิบ', bulk: 'กองรวม', staging: 'พักของ', dock: 'ท่ารับส่ง', qc_hold: 'รอตรวจ', returns: 'ของคืน' };

/** Field → [its name, how its value reads]. A field that is not here is left out: ids, revisions, what follows from the rest. */
const FIELDS = {
  code: ['รหัส'], sku: ['SKU'], name: ['ชื่อ'], email: ['อีเมล'], role: ['บทบาท', (v) => ROLE_TH[v] ?? v], allow: ['ให้เพิ่มจากบทบาท', rights], deny: ['ตัดออกจากบทบาท', rights], rights: ['สิทธิ์', rights], displayName: ['ชื่อที่แสดง'], adminEmail: ['ผู้ดูแลคนแรก'],
  category: ['หมวด'], baseUom: ['หน่วยหลัก'], barcode: ['บาร์โค้ด'], packs: ['หน่วยแพ็ก', packs], weightKg: ['น้ำหนัก', (v) => `${fmt(v)} กก.`],
  widthMm: ['กว้าง', mm], depthMm: ['ลึก', mm], heightMm: ['สูง', mm], width_mm: ['กว้าง', mm], length_mm: ['ยาว', mm], height_mm: ['สูง', mm],
  lotControl: ['คุม Lot', yes], expiryControl: ['คุมวันหมดอายุ', yes], maxStackLayers: ['ซ้อนได้', (v) => `${fmt(v)} ชั้น`], minStock: ['สต็อกขั้นต่ำ', fmt], expiryDays: ['เตือนก่อนหมดอายุ', (v) => `${fmt(v)} วัน`],
  capacityQty: ['ความจุ', fmt], capacityUom: ['หน่วยความจุ'], maxWeightKg: ['รับน้ำหนัก', (v) => `${fmt(v)} กก.`], status: ['สถานะ', (v) => STATUS_TH[v] ?? v],
  bayWidthsMm: ['ความกว้างช่อง (มม.)', list], levelHeightsMm: ['ความสูงชั้น (มม.)', list], rows: ['จำนวนแถว', fmt], rowGapMm: ['ระยะระหว่างแถว', mm], positionsPerCell: ['ตำแหน่งต่อช่อง', fmt],
  zone_type: ['ประเภทโซน', (v) => ZONE_TH[v] ?? v], site_name: ['ไซต์'], address: ['ที่อยู่'], phone: ['โทร'], trackingUrl: ['ลิงก์ติดตาม'], active: ['ใช้งาน', yes],
  supplier: ['ผู้ขาย'], expectedDate: ['กำหนดส่ง'], inspect: ['ต้องตรวจ QC', yes], refDoc: ['อ้างอิง'], note: ['หมายเหตุ'], lines: ['รายการ', goods],
  lotNo: ['Lot'], tagCount: ['จำนวนแท็ก', fmt], perTag: ['ต่อแท็ก', fmt], ports: ['เสาอากาศ', (v) => v.map((p) => `${p.port}: ${p.covers.join(' ') || '-'}`).join(', ')],
  errorKind: ['ผิดเรื่อง', (v) => ERROR_TH[v] ?? v],
  carrier: ['ขนส่ง'], plate: ['ทะเบียนรถ'], driver: ['คนขับ'], trackingNo: ['เลขติดตาม'], recipient: ['ผู้รับ'],
  productsFile: ['ไฟล์สินค้า'], purchasesFile: ['ไฟล์ใบสั่งซื้อ'], ordersFile: ['ไฟล์ใบเบิก'], plants: ['รหัสโรงงาน'], usualWarehouse: ['คลังเมื่อไฟล์ไม่ระบุ'],
};
const show = (key, v) => (v === null || v === undefined || v === '' || (Array.isArray(v) && v.length === 0) ? '' : (FIELDS[key][1] ?? String)(v));

/** `[{ field, from, to }]`; `from` is null for something new, `to` for something removed. Only what `after` names can have changed. */
export function changesOf({ before, after }) {
  const plain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
  const [was, is] = [plain(before) ? before : null, plain(after) ? after : null];
  return Object.keys(FIELDS).filter((k) => k in (is ?? was ?? {})).map((k) => ({
    field: FIELDS[k][0], from: was ? show(k, was[k]) : null, to: is ? show(k, is[k]) : null,
  })).filter(({ from, to }) => (was && is ? from !== to : (from ?? to) !== ''));
}

const condition = (v) => HELD_TH[v] ?? 'ใช้ได้';
/** What an item says besides its fields: a movement, or a change that is not a set of fields. */
export function sentenceOf(event, item) {
  const { before, after } = item;
  const codes = (v) => (Array.isArray(v) ? v.join(', ') : '');
  switch (`${event.entity}.${event.action}`) {
    case 'layout.publish': return `สร้าง ${fmt(after.create ?? 0)} ช่อง ย้าย ${fmt(after.moved ?? 0)} ช่อง ยกเลิก ${fmt(after.retire ?? 0)} ช่อง${after.retired?.length ? ` (${after.retired.slice(0, 10).join(', ')}${after.retire > 10 ? ' …' : ''})` : ''}`;
    case 'location.split': return `แบ่งเป็น ${codes(after)}`;
    case 'location.unsplit': return `รวม ${codes(before)} กลับเป็นช่องเดียว`;
    case 'location.merge': return `รวม ${codes(before)}`;
    case 'location.unmerge': return `แยกกลับเป็น ${codes(after)}`;
    case 'pick_round.create': return `ใบเบิก ${after.orders.map((n) => `PICK-${n}`).join(', ')}`;
    case 'pick_round.missing': return `${before.sku} ที่ช่อง ${before.code} ขาด ${fmt(before.wanted)} หาจากช่องอื่นได้ ${fmt(after.found)} ไม่มีที่ไหนเลย ${fmt(after.nowhere)}`;
    case 'packing.packed': return `${fmt(after.packages)} ชิ้น`;
    case 'shipment.ship': return `ใบเบิก ${after.orders.map((n) => `PICK-${n}`).join(', ')} รวม ${fmt(after.packages)} ชิ้น สแกนตรวจ ${fmt(after.checked)} ชิ้น`;
    case 'shipment.cancel': return `ใบเบิก ${(before.orders ?? []).map((n) => `PICK-${n}`).join(', ')}`;
    case 'opening_count.import': return `${fmt(after.rows)} แถวจากไฟล์`;
    case 'opening_count.confirm': return `${fmt(after.lines)} รายการ ลงยอด ${fmt(after.posted)} รายการ ต่างจากไฟล์ ${fmt(after.different)} รายการ`;
    case 'opening_count.add_line': return `ช่อง ${after.code} ${goods([after])}`;
    case 'opening_count.remove_line': return `ช่อง ${before.code} ${goods([before])}`;
    case 'cycle_count.create': return `${fmt(after.cells)} ช่อง`;
    case 'cycle_count.close': return `นับ ${fmt(after.counted)} จาก ${fmt(after.cells)} ช่อง ปรับยอด ${fmt(after.adjusted)} รายการ`;
    case 'cycle_count.recount': return `ช่อง ${before.code}${before.lines?.length ? ` ผลที่ไม่ใช้: ${before.lines.map((l) => `${l.sku} นับได้ ${fmt(l.counted)} ในระบบ ${fmt(l.expected)}`).join(', ')}` : ''}`;
    default:
  }
  if (event.entity !== 'stock') return '';
  const place = item.from && item.to && item.from !== item.to ? `${item.from} → ${item.toWarehouse ? `${item.toWarehouse} ` : ''}${item.to}` : item.from ?? item.to;
  const sign = !item.from ? '+' : !item.to ? '−' : '';
  return [
    `${sign}${fmt(item.qty)} ${item.uom}`, place, item.lotNo && `Lot ${item.lotNo}`,
    item.fromStatus && item.toStatus && item.fromStatus !== item.toStatus && `${condition(item.fromStatus)} → ${condition(item.toStatus)}`,
    !item.from && item.toStatus !== 'good' && condition(item.toStatus),
    item.reason && REASON_TH[item.reason], item.note,
  ].filter(Boolean).join(' · ');
}

/** Whose fields say it better than a sentence would: these two carry both. */
const FIELDS_TOO = new Set(['packing.packed', 'cycle_count.create']);
/** The fields worth showing beside the sentence. */
export const fieldsOf = (event, item) => {
  if (event.entity === 'stock' || (sentenceOf(event, item) && !FIELDS_TOO.has(`${event.entity}.${event.action}`))) return [];
  return changesOf(item).filter((c) => c.to !== item.label || c.from !== null);
};

/** One item as plain text, for the Excel file. */
export const itemText = (event, item) => [
  sentenceOf(event, item),
  ...fieldsOf(event, item).map(({ field, from, to }) => (from === null ? `${field}: ${to}` : to === null ? `${field} เดิม: ${from}` : `${field}: ${from || '(ว่าง)'} → ${to || '(ว่าง)'}`)),
].filter(Boolean).join(' · ');
