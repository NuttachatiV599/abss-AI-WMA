// What is printed for working on paper: the steps, the stock with room to write, the empty cells, the open orders and
// the form. Text in, HTML out, so it is the same with and without the system.

import { esc } from './common.js';
import { toExcelDate } from './spreadsheet.js';

const CELL = { blocked: 'ช่องปิด', damaged: 'ช่องชำรุด' };
const STOCK = { damaged: 'ของชำรุด', qc_pending: 'รอตรวจ', on_hold: 'กักไว้' };
const FORM_ROWS = 23;
const PAPER_AFTER_HOURS = 24; // the warehouse owner's decision
const RESTORE_HOURS = 6; // how far back the database can go on Neon Free: neon.com/docs/introduction/plans

export const amount = (n) => Number(n).toLocaleString('en', { maximumFractionDigits: 3 });
export const when = (at, zone) => new Date(at).toLocaleString('th-TH', { dateStyle: 'medium', timeStyle: 'short', timeZone: zone });
/** `YYYY-MM-DD` where the warehouse is. */
export const today = (zone, now = new Date()) => now.toLocaleDateString('sv-SE', { timeZone: zone });

/** Why these goods may not be picked, or ''. */
export const notToPick = (s, day) =>
  [STOCK[s.stockStatus], CELL[s.cellStatus], s.expiryDate && s.expiryDate < day && 'หมดอายุ'].filter(Boolean).join(', ');

/** The products in stock with their balances, oldest first. */
export function byProduct({ stock, products }) {
  const about = new Map(products.map((p) => [p.sku, { ...p, stock: [] }]));
  for (const s of stock) about.get(s.sku).stock.push(s);
  return [...about.values()].filter((p) => p.stock.length > 0);
}

// ───────────────────────── the day's file ─────────────────────────
// The headings are those สต็อกตั้งต้น reads, so this file can also bring the stock back.
export const EXPORT_COLUMNS = [
  { title: 'Location', width: 16, format: 'text' }, { title: 'SKU', width: 20, format: 'text' }, { title: 'ชื่อสินค้า', width: 36, format: 'text' },
  { title: 'จำนวน', width: 12 }, { title: 'หน่วย', width: 12 }, { title: 'Lot', width: 18, format: 'text' },
  { title: 'วันหมดอายุ', width: 16, format: 'date' }, { title: 'วันที่รับ', width: 16, format: 'date' }, { title: 'ห้ามหยิบเพราะ', width: 20 },
];
export function exportRows(copy) {
  const day = today(copy.warehouse.timezone, new Date(copy.takenAt));
  const about = new Map(copy.products.map((p) => [p.sku, p]));
  return [...copy.stock].sort((a, b) => (a.code < b.code ? -1 : a.code > b.code ? 1 : 0)).map((s) => [
    s.code, s.sku, about.get(s.sku).name, s.qty, about.get(s.sku).uom, s.lotNo, toExcelDate(s.expiryDate), toExcelDate(s.receivedDate), notToPick(s, day),
  ]);
}

// ───────────────────────── sheets ─────────────────────────
const sheet = (title, copy, body, note = '') => `<section class="sheet">
  <header><div><h2>${title}</h2>${note ? `<p>${note}</p>` : ''}</div>
    <p class="as-of"><b>${esc(copy.warehouse.code)} · ${esc(copy.warehouse.name)}</b><br>ข้อมูล ณ ${esc(when(copy.takenAt, copy.warehouse.timezone))}</p></header>
  ${body}</section>`;
const line = (width = '') => `<span class="line ${width}"></span>`;
/** `top` is repeated on every page the table runs over, like the headings. */
const table = (name, heads, body, top = '') => `<table class="${name}"><thead>${top && `<tr class="top"><th colspan="${heads.length}">${top}</th></tr>`}<tr>${heads.map(([text, kind = '']) => `<th class="${kind}">${text}</th>`).join('')}</tr></thead>${body}</table>`;

export const SHEETS = {
  steps: { name: 'ขั้นตอนทำงานตอนระบบล่ม', draw: stepsSheet },
  stock: { name: 'สต็อกเรียงตามสินค้า ของเก่าอยู่บน', draw: stockSheet, count: (c) => c.stock.length, unit: 'รายการ' },
  empty: { name: 'ช่องว่างสำหรับรับเข้า', draw: emptySheet, count: (c) => c.emptyCells.length, unit: 'ช่อง' },
  orders: { name: 'ใบเบิกที่ยังไม่ได้หยิบ', draw: ordersSheet, count: (c) => c.orders.length, unit: 'ใบ' },
  form: { name: 'แบบฟอร์มจดรับ เบิก โอน', draw: formSheet },
};

function stepsSheet(copy) {
  const list = (items) => `<ol>${items.map((i) => `<li>${i}</li>`).join('')}</ol>`;
  return sheet('ขั้นตอนทำงานตอนระบบล่ม', copy, `
    <div class="contacts"><p>หัวหน้าคลัง ${line()} โทร ${line()}</p><p>ผู้ดูแลระบบ ${line()} โทร ${line()}</p></div>
    <h3>ทุกวันก่อนเลิกงาน</h3>
    ${list(['ดาวน์โหลด Excel จากหน้าแผนสำรอง แล้วเก็บไว้นอกเครื่องนี้ เช่น ไดรฟ์ของบริษัท',
      'ดูว่ายังมีใบขั้นตอนนี้และแบบฟอร์มเปล่าพิมพ์ไว้ที่โต๊ะคลัง'])}
    <h3>เมื่อระบบใช้ไม่ได้</h3>
    ${list([`จดเวลาที่ระบบล่ม ${line('brief')} น. ลองเครื่องอื่นและเน็ตมือถือ ถ้ายังใช้ไม่ได้ แจ้งผู้ดูแลระบบทันที`,
      `<b>ยังไม่ครบ ${PAPER_AFTER_HOURS} ชั่วโมง</b> พักการรับ เบิก และโอนไว้ก่อน ค้นหาของจากหน้าแผนสำรองได้ ถ้ามีของด่วน ให้หัวหน้าคลังอนุมัติ แล้วจดลงแบบฟอร์มทุกบรรทัด`,
      `<b>ครบ ${PAPER_AFTER_HOURS} ชั่วโมงแล้วยังใช้ไม่ได้</b> หัวหน้าคลังประกาศใช้กระดาษ จดเวลา ${line('brief')} น. ตั้งแต่ตอนนี้ห้ามใครบันทึกในระบบ แม้ระบบจะกลับมาเอง`,
      'เปิดหน้าแผนสำรองในเครื่องที่ใช้ AWM อยู่ (เปิดได้แม้ไม่มีเน็ต) เลือกเครื่องที่ข้อมูลใหม่ที่สุด แล้วพิมพ์ชุดกระดาษ',
      'ใช้ใบสต็อกชุดเดียวทั้งคลัง วางไว้ที่โต๊ะเดียว ของที่เคลื่อนไหวหลังเวลาบนหัวกระดาษยังไม่อยู่ในใบ ให้ดูของจริงในช่องก่อน',
      '<b>เบิก</b> หยิบบรรทัดบนสุดของสินค้าก่อน เพราะเข้ามาก่อน ข้ามบรรทัดที่เขียนว่าห้ามหยิบ',
      '<b>รับเข้า</b> เลือกช่องจากใบช่องว่าง ขีดช่องที่ใช้แล้วออก จด Lot และวันหมดอายุทุกครั้งที่มี',
      'ทุกครั้งที่ของขยับ จดลงแบบฟอร์ม 1 บรรทัดทันที แล้วแก้ยอดในใบสต็อก',
      'ระหว่างนี้ห้ามแบ่งช่อง รวมช่อง หรือแก้ผัง'])}
    <h3>เมื่อระบบกลับมา</h3>
    ${list([`หัวหน้าคลังประกาศเลิกใช้กระดาษ จดเวลา ${line('brief')} น. และเก็บแบบฟอร์มทุกแผ่นมารวมกัน หยุดรับและเบิกจนกว่าจะคีย์เสร็จ`,
      'เปิดดูประวัติของช่องที่ทำงานค้างตอนระบบล่ม รายการที่เข้าระบบไปแล้วไม่ต้องคีย์ซ้ำ',
      'คนเดียวคีย์ในหน้า รับ / เบิก / โอน ทีละบรรทัดตามเวลาในกระดาษ <b>ใส่รหัสช่องและ Lot ตามที่จด</b> อย่าให้ระบบเลือกช่องให้',
      'ช่องเอกสารอ้างอิงใส่ PAPER-วันที่-เลขแผ่น เช่น PAPER-241226-1 แล้วติ๊กช่อง “คีย์แล้ว”',
      'ใบเบิกที่หยิบไปแล้วบนกระดาษ คีย์เป็นการเบิกทีละบรรทัด แล้วยกเลิกใบเบิกใบนั้นในระบบ',
      'นับของจริงทุกช่องที่อยู่ในแบบฟอร์มเทียบกับระบบ ถ้าไม่ตรง แจ้งหัวหน้าคลังก่อนเปิดงานตามปกติ'])}
    <h3>ถ้าข้อมูลในระบบหาย</h3>
    <p>อย่าเพิ่งคีย์อะไร แจ้งผู้ดูแลระบบทันที เพราะฐานข้อมูลย้อนกลับได้ไม่เกิน ${RESTORE_HOURS} ชั่วโมง ถ้ากู้ไม่ทัน ใช้ Excel ล่าสุดนำเข้าที่หน้าสต็อกตั้งต้น แล้วนับยืนยันทุกช่อง</p>`);
}

function stockSheet(copy) {
  const day = today(copy.warehouse.timezone);
  const groups = byProduct(copy);
  if (groups.length === 0) return sheet('สต็อก', copy, '<p>คลังนี้ยังไม่มีสต็อก</p>');
  const body = groups.map((p) => `<tbody>
    <tr class="product"><th colspan="7"><b class="mono">${esc(p.sku)}</b> ${esc(p.name)}
      <span>${[`รวม ${amount(p.stock.reduce((n, s) => n + s.qty, 0))} ${esc(p.uom)}`, ...p.packs.map((k) => `1 ${esc(k.uom)} = ${amount(k.factor)}`)].join(' · ')}</span></th></tr>
    ${p.stock.map((s) => { const why = notToPick(s, day); return `<tr class="${why ? 'no' : ''}"><td class="mono">${esc(s.code)}</td>
      <td>${esc(s.lotNo || '–')}${why ? `<b class="why">ห้ามหยิบ: ${esc(why)}</b>` : ''}</td><td>${esc(s.receivedDate)}</td><td>${esc(s.expiryDate ?? '–')}</td>
      <td class="num">${amount(s.qty)} ${esc(p.uom)}</td><td class="write"></td><td class="write"></td></tr>`; }).join('')}</tbody>`).join('');
  return sheet('สต็อกเรียงตามสินค้า', copy, table('stock', [['ช่อง'], ['Lot'], ['วันที่รับ'], ['หมดอายุ'], ['คงเหลือ', 'num'], ['เข้า / ออก', 'write'], ['เหลือ', 'write']], body,
    `${esc(copy.warehouse.code)} · ข้อมูล ณ ${esc(when(copy.takenAt, copy.warehouse.timezone))}`),
    'หยิบจากบรรทัดบนก่อน ของเก่าอยู่บน');
}

function emptySheet(copy) {
  const zones = Map.groupBy(copy.emptyCells, (c) => c.zone);
  const body = [...zones].map(([zone, cells]) => `<h3>โซน ${esc(zone)} · ${amount(cells.length)} ช่อง</h3>
    <ul class="cells">${cells.map((c) => `<li><i></i><b class="mono">${esc(c.code)}</b>${c.capacityQty ? ` ${amount(c.capacityQty)} ${esc(c.capacityUom)}` : ''}</li>`).join('')}</ul>`).join('');
  return sheet('ช่องว่างสำหรับรับเข้า', copy, body || '<p>ไม่มีช่องว่าง</p>', 'ตัวเลขหลังรหัสคือความจุ ใช้ช่องไหนแล้วขีดออก');
}

function ordersSheet(copy) {
  const body = copy.orders.map((o) => `<div class="order"><h3>PICK-${o.no}${o.refDoc ? ` · ${esc(o.refDoc)}` : ''}</h3>${o.note ? `<p>${esc(o.note)}</p>` : ''}${o.roundNo ? `<p><b>อยู่ใน ROUND-${o.roundNo}</b> ${o.taken.length ? `หยิบไปแล้ว ${esc(o.taken.map((t) => `${t.sku} ${amount(t.qty)} ${t.uom}`).join(', '))} หยิบเพิ่มเฉพาะส่วนที่ขาด` : 'ยังไม่ได้หยิบ'}</p>` : ''}
    ${table('order-lines', [['SKU'], ['สินค้า'], ['Lot'], ['จำนวน', 'num'], ['หยิบจากช่อง', 'write'], ['ครบ', 'tick']],
      `<tbody>${o.lines.map((l) => `<tr><td class="mono">${esc(l.sku)}</td><td>${esc(l.name)}</td><td>${esc(l.lotNo || 'ตามใบสต็อก')}</td><td class="num">${amount(l.qty)} ${esc(l.uom)}</td><td class="write"></td><td class="tick"><i></i></td></tr>`).join('')}</tbody>`)}</div>`).join('');
  return sheet('ใบเบิกที่ยังไม่ได้หยิบ', copy, body || '<p>ไม่มีใบเบิกค้าง</p>');
}

function formSheet(copy) {
  const heads = [['เวลา'], ['รับ / เบิก / โอน'], ['SKU'], ['Lot'], ['หมดอายุ'], ['จำนวน + หน่วย'], ['จากช่อง'], ['ไปช่อง'], ['ผู้ทำ'], ['คีย์แล้ว', 'tick']];
  const row = `<tr>${'<td></td>'.repeat(heads.length - 1)}<td class="tick"><i></i></td></tr>`;
  return `<section class="sheet form-sheet">
    <header><div><h2>แบบฟอร์มจดรับ เบิก โอน</h2><p>1 บรรทัดต่อ 1 ช่อง 1 Lot จดทันทีที่ของขยับ</p></div>
      <p class="as-of"><b>${esc(copy.warehouse.code)} · ${esc(copy.warehouse.name)}</b><br>วันที่ ${line('brief')} แผ่นที่ ${line('brief')}</p></header>
    ${table('paper', heads, `<tbody>${row.repeat(FORM_ROWS)}</tbody>`)}
    <p class="sign">ผู้คีย์ ${line()} ผู้ตรวจ ${line()}</p></section>`;
}
