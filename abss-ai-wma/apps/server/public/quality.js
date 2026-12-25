// Goods nobody may pick: what waits for inspection, what is damaged, and what QC decided lately.

import { openAdjust } from './adjust-dialog.js';
import { $, HELD_TH, api, conditionChip, esc, fmt } from './common.js';
import { openDecision } from './quality-dialog.js';
import { openPage } from './shell.js';
import { pageUrl } from './warehouses.js';

const state = { warehouse: null, held: [] };
const when = (at) => new Date(at).toLocaleString('th-TH', { dateStyle: 'medium', timeStyle: 'short' });
const say = (text = '', ok = true) => { $('#msg').className = `msg ${ok ? 'ok' : 'err'}`; $('#msg').textContent = text; if (text) $('main').scrollTop = 0; };

const waited = (at) => Math.floor((Date.now() - new Date(at)) / 86_400_000);
const row = (h) => `<tr><td class="doc"><b>${esc(h.sku)}</b><div class="muted small">${esc(h.name)}</div></td>
  <td>${h.lotNo ? `Lot ${esc(h.lotNo)}` : '–'}${h.expiryDate ? `<div class="muted small">หมดอายุ ${h.expiryDate}</div>` : ''}</td>
  <td><a class="mono" href="${pageUrl('/', state.warehouse)}&q=${encodeURIComponent(h.code)}">${esc(h.code)}</a></td>
  <td>${h.refDoc ? `${esc(h.refDoc)}<div class="muted small">${esc(h.supplier ?? '')}</div>` : '–'}</td>
  <td>${when(h.receivedAt)}${h.condition === 'qc_pending' && waited(h.receivedAt) > 0 ? `<div class="muted small">รอมา ${fmt(waited(h.receivedAt))} วัน</div>` : ''}</td>
  <td class="num"><b>${fmt(h.qty)}</b> ${esc(h.uom)}${h.condition === 'on_hold' ? conditionChip(h.condition) : ''}</td>
  <td class="do" data-need="quality adjust">${h.condition === 'qc_pending'
    ? `<button type="button" data-need="quality" data-decide="${h.id}" data-result="good">ผ่าน</button> <button type="button" class="danger" data-need="quality" data-decide="${h.id}" data-result="damaged">ไม่ผ่าน</button>`
    : `<button type="button" class="ghost" data-need="quality" data-decide="${h.id}">เปลี่ยนผลหรือย้าย</button> <button type="button" class="danger" data-need="adjust" data-out="${h.id}">คืนหรือทิ้ง</button>`}</td></tr>`;
const table = (rows) => `<div class="table-wrap"><table class="orders"><thead><tr><th>สินค้า</th><th>Lot</th><th>ช่อง</th><th>ใบสั่งซื้อ</th><th>รับเข้า</th><th class="num">จำนวน</th><th data-need="quality adjust"></th></tr></thead><tbody>${rows.map(row).join('')}</tbody></table></div>`;
const name = (condition) => HELD_TH[condition] ?? 'ใช้ได้';

async function reload(done = '') {
  const { held, recent } = await api(`/api/warehouses/${state.warehouse.id}/quality`);
  state.held = held;
  const waiting = held.filter((h) => h.condition === 'qc_pending');
  const bad = held.filter((h) => h.condition !== 'qc_pending');
  $('#list').innerHTML = `
    <div class="block"><h2>รอตรวจ${waiting.length ? ` ${waiting.length} รายการ` : ''}</h2>${waiting.length ? table(waiting)
      : '<div class="none"><h2>ไม่มีของรอตรวจ</h2><p>ของที่รับเข้าเป็น "รอตรวจ" จะขึ้นที่นี่ และเบิกไม่ได้จนกว่าจะผ่าน</p></div>'}</div>
    ${bad.length ? `<div class="block"><h2>ชำรุดหรือพักไว้</h2>${table(bad)}</div>` : ''}
    ${recent.length ? `<div class="block"><h2>ผลตรวจล่าสุด</h2><div class="table-wrap"><table class="orders"><thead><tr><th>สินค้า</th><th>ผล</th><th>ช่อง</th><th>หมายเหตุ</th><th>โดย</th><th class="num">จำนวน</th></tr></thead><tbody>
      ${recent.map((r) => `<tr><td class="doc"><b>${esc(r.sku)}</b>${r.lotNo ? `<div class="muted small">Lot ${esc(r.lotNo)}</div>` : ''}</td><td>${name(r.from)} → <b class="${r.to}">${name(r.to)}</b></td>
        <td class="mono">${esc(r.fromCode === r.toCode ? r.toCode : `${r.fromCode} → ${r.toCode}`)}</td><td>${esc(r.note ?? '')}</td><td>${esc(r.actor)}<div class="muted small">${when(r.at)}</div></td><td class="num">${fmt(r.qty)} ${esc(r.uom)}</td></tr>`).join('')}</tbody></table></div></div>` : ''}`;
  say(done);
}
const attempt = (work) => work().catch((e) => say(e.message, false));
const refresh = (text) => attempt(() => reload(text));

$('main').addEventListener('click', (e) => {
  const { decide, result, out } = e.target.dataset;
  const h = state.held.find((x) => x.id === (decide ?? out));
  if (!h) return;
  if (decide) return openDecision(state.warehouse, h, refresh, result);
  openAdjust(state.warehouse, { code: h.code }, { id: h.id, version: h.version, sku: h.sku, lot_no: h.lotNo, qty: h.qty, base_uom: h.uom }, refresh, { qty: 0, reason: 'returned' });
});

const page = await openPage('quality');
if (page && !page.warehouse) say('บริษัทนี้ยังไม่มีคลังสินค้า เพิ่มคลังในหน้าคลังสินค้าก่อน', false);
else if (page) { state.warehouse = page.warehouse; attempt(() => reload()); }
