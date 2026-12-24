// "Move this first": how the pages say what stands in front of a cell. The answers come from src/in-front.ts.

import { esc, fmt } from './common.js';

/** 63 CAN + 20 CASE, one amount per unit. */
function amounts(goods) {
  const sums = new Map();
  for (const g of goods) sums.set(g.uom, (sums.get(g.uom) ?? 0) + g.qty);
  return [...sums].map(([uom, qty]) => `${fmt(qty)} ${esc(uom)}`).join(' + ');
}
const names = (goods) => esc([...new Set(goods.map((g) => g.sku))].join(', '));

/** The note under a cell. `movedAt` maps a cell that was already moved for an earlier stop to that stop's number. */
export function inFrontNote({ inFront, sameStack = [], noWay }, movedAt = new Map()) {
  const cells = inFront.map((c) => `<li><button type="button" class="link" data-look="${c.locationId}" title="ดูช่องนี้บน 3D">${esc(c.code)}</button>
    <span>${names(c.goods)}${movedAt.has(c.locationId) ? `<span class="small"> · ย้ายไปแล้วตอนจุด ${movedAt.get(c.locationId)}</span>` : ''}</span><b class="num">${amounts(c.goods)}</b></li>`);
  return `${cells.length ? `<div class="move-first"><b>ต้องย้ายก่อน</b><ol>${cells.join('')}</ol></div>` : ''}
    ${sameStack.length ? `<div class="move-first"><b>อาจทับอยู่ในช่องเดียวกัน</b><ul>${sameStack.map((g) => `<li><span>${esc(g.sku)}${g.lotNo ? ` Lot ${esc(g.lotNo)}` : ''}</span><b class="num">ไม่เกิน ${fmt(g.qty)} ${esc(g.uom)}</b></li>`).join('')}</ul></div>` : ''}
    ${noWay ? '<p class="move-first">ตามผัง ช่องนี้ไม่มีด้านที่เดินเข้าถึงได้ ตรวจผัง 2D</p>' : ''}`;
}

/** The same cell in front of several stops is moved once: for each stop, which of its cells an earlier stop has moved. */
export function movedEarlier(stops, numberOf = (_stop, i) => i + 1) {
  const first = new Map();
  return stops.map((s, i) => {
    const moved = new Map(s.inFront.filter((c) => first.has(c.locationId)).map((c) => [c.locationId, first.get(c.locationId)]));
    for (const c of s.inFront) if (!first.has(c.locationId)) first.set(c.locationId, numberOf(s, i));
    return moved;
  });
}

/** One line for the whole walk, or nothing. */
export function inFrontTotal(stops) {
  const cells = new Map(stops.flatMap((s) => s.inFront).map((c) => [c.locationId, c]));
  if (cells.size === 0) return '';
  return `<p class="move-first"><b>มีของบังอยู่ ${cells.size} ช่อง</b> ต้องย้ายก่อนรวม ${amounts([...cells.values()].flatMap((c) => c.goods))}</p>`;
}
