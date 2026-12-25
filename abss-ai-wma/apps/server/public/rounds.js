// Pick rounds on the pages that walk them (the 3D page and the phone): one zone of a round is walked like an order.
// A target says what is walked: { order } or { round, zone }, in the address as ?order= or ?round=&zone=.
// `url(path)` gives the API address of the open warehouse.

import { api, esc, fmt } from './common.js';
import { secondsWalked } from './walk.js';

const post = (path, body) => api(path, { method: 'POST', body: JSON.stringify(body) });
const zoneUrl = (url, { round, zone }) => url(`rounds/${round}/zones/${zone}`);
const placeOf = (plan) => ({ round: plan.round.id, zone: plan.zone });

export function targetInUrl() {
  const search = new URLSearchParams(location.search);
  const [order, round, zone] = ['order', 'round', 'zone'].map((k) => search.get(k));
  return order ? { order } : round && zone ? { round, zone } : null;
}
/** The address's query with this target in it, and no other. */
export function walkSearch(target) {
  const search = new URLSearchParams(location.search);
  for (const k of ['order', 'round', 'zone']) search.delete(k);
  for (const [k, v] of Object.entries(target ?? {})) search.set(k, v);
  return search;
}

const asWalk = (zone) => ({ ...zone, short: [], skipped: [] }); // a round has its goods reserved: nothing can be short any more
export const loadWalk = async (url, target) => (target.order ? post(url(`orders/${target.order}/pick`), {}) : asWalk(await api(zoneUrl(url, target))));
export const titleOf = (plan) => (plan.order ? `PICK-${plan.order.no}` : `ROUND-${plan.round.no} โซน ${plan.zone}`);
export const takeZone = async (url, plan) => asWalk(await post(`${zoneUrl(url, placeOf(plan))}/take`, {}));

/** Takes the goods of the walk out of stock and says what came of it. An error that carries a newer plan has it in `details`. */
export async function confirmWalk(url, plan) {
  const cells = `ตัดสต็อก ${plan.stops.length} ช่อง`;
  if (plan.order) {
    await post(url(`orders/${plan.order.id}/pick`), { save: true, plan: plan.key, seconds: secondsWalked(plan) });
    return `เบิก PICK-${plan.order.no} แล้ว ${cells}`;
  }
  const done = await refresh(post(`${zoneUrl(url, placeOf(plan))}/pick`, { plan: plan.key, seconds: secondsWalked(plan) }));
  return [`หยิบ ${titleOf(plan)} แล้ว ${cells}`, ...settledText(done)].join(' · ');
}
const refresh = (saving) => saving.catch((e) => { if (e.details?.key) e.details = asWalk(e.details); throw e; });

const picks = (numbers) => numbers.map((no) => `PICK-${no}`).join(', ');
/** What became of the orders whose goods are all picked or not to be found. */
export function settledText({ picked, returned, split, roundClosed }) {
  return [
    picked.length && `ครบแล้ว ${picks(picked)}`,
    ...split.map((s) => `PICK-${s.no} ได้ไม่ครบ ส่วนที่ขาดอยู่ใน PICK-${s.restNo}`),
    returned.length && `${picks(returned)} กลับไปรอหยิบ`,
    roundClosed && 'ปิดรอบแล้ว',
  ].filter(Boolean);
}

/** One button per zone that still has something to pick. */
export const zoneButtons = (rounds, look) => rounds.flatMap((r) => r.zones.filter((z) => z.left > 0).map((z) =>
  `<button type="button" class="${look}" data-round="${r.id}" data-zone="${esc(z.zone)}"><span><b class="mono">ROUND-${r.no} โซน ${esc(z.zone)}</b><small class="muted">เหลือ ${z.left} จาก ${z.cells} ช่อง · ${r.orders.length} ใบ${z.picker ? ` · ${esc(z.picker)} หยิบอยู่` : ''}</small></span></button>`)).join('');

/** Who walks this zone, and the button to say "I do". */
export function pickerNote({ picker, mine, zone }) {
  return mine ? `<p class="picker">คุณรับโซน ${esc(zone)} อยู่</p>`
    : `<p class="picker ${picker ? 'taken' : ''}">${picker ? `${esc(picker)} หยิบโซนนี้อยู่` : 'ยังไม่มีคนรับโซนนี้'} <button type="button" class="ghost" data-take>${picker ? 'รับช่วงต่อ' : 'รับโซนนี้'}</button></p>`;
}

/** What to put with which order, when the goods of several come out of the cell together. */
export const ordersOf = (p) => `<div class="for-orders">${p.orders.map((o) => `<span>PICK-${o.no} <b>${fmt(o.qty)}</b> ${esc(p.uom)}</span>`).join('')}</div>`;

/** Asks how much is really there. Gives what to say afterwards, or '' when the person changed their mind. */
export function askMissing(url, plan, stop, p) {
  const dialog = document.createElement('dialog');
  dialog.innerHTML = `<form class="form"><h2>ของไม่ครบที่ ${esc(stop.code)}</h2>
    <p><b>${esc(p.sku)}</b>${p.lotNo ? ` Lot ${esc(p.lotNo)}` : ''} ต้องหยิบ ${fmt(p.qty)} ${esc(p.uom)}</p>
    ${stop.closed ? '<p>ช่องนี้ปิดอยู่ ระบบจะหาช่องอื่นให้ ของในช่องนี้ไม่เปลี่ยน</p>'
      : `<label>มีให้หยิบจริง (${esc(p.uom)}) <input name="found" type="number" inputmode="decimal" min="0" step="any" required></label>
    <p class="muted">ยอดที่เหลือของรายการนี้ในช่องจะถูกพักไว้ให้หัวหน้าคลังตรวจ แล้วระบบหาช่องอื่นมาแทน</p>`}
    <p class="msg err" role="alert"></p>
    <div class="dialog-actions"><button type="button" class="ghost" data-close>ปิด</button><button>หาช่องอื่น</button></div></form>`;
  return new Promise((resolve) => {
    let text = '';
    dialog.querySelector('[data-close]').addEventListener('click', () => dialog.close());
    dialog.addEventListener('close', () => { dialog.remove(); resolve(text); });
    dialog.querySelector('form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const button = e.submitter ?? dialog.querySelector('.dialog-actions button:last-child');
      button.disabled = true;
      try {
        const done = await post(`${zoneUrl(url, placeOf(plan))}/missing`, { plan: plan.key, balanceId: p.balanceId, found: e.target.found?.value });
        const instead = done.instead.map((i) => `${i.code} ${fmt(i.qty)} ${done.uom}${i.zone === plan.zone ? '' : ` (โซน ${i.zone})`}`).join(', ');
        text = [`ขาด ${fmt(done.missing)} ${done.uom}`, instead && `หยิบแทนจาก ${instead}`, done.nowhere > 0 && `ไม่มีที่อื่นอีก ${fmt(done.nowhere)} ${done.uom}`, ...settledText(done)].filter(Boolean).join(' · ');
        dialog.close();
      } catch (err) {
        dialog.querySelector('.msg').textContent = err.message;
        button.disabled = false;
      }
    });
    document.body.append(dialog);
    dialog.showModal();
  });
}
