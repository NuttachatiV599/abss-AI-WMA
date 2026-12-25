// The ใบเบิก tab of the 3D page: choose an open order or a zone of a pick round, walk its cells in order, confirm it all at once.
// `stage` is the 3D floor: show(stops), clear(), lookAt(locationId), reload().

import { $, api, esc, fmt } from './common.js';
import { inFrontNote, inFrontTotal, movedEarlier } from './in-front.js';
import { askMissing, confirmWalk, loadWalk, ordersOf, pickerNote, takeZone, targetInUrl, titleOf, walkSearch, zoneButtons } from './rounds.js';
import { forgetTicks, pickAmount, restoreTicks, saveTicks } from './walk.js';
import { pageUrl } from './warehouses.js';

const REASON = { expired: 'หมดอายุแล้ว', closed: 'ช่องปิดอยู่' };

export function orderPanel(stage) {
  let warehouse = null;
  let plan = null;
  let shown = false; // the stops are lit on the 3D floor
  let asked = 0;     // only the latest answer is drawn
  const url = (path) => `/api/warehouses/${warehouse.id}/${path}`;
  const say = (text, ok = false) => { $('#order-msg').className = `msg ${ok ? 'ok' : 'err'}`; $('#order-msg').textContent = text; };

  /** `target` as in rounds.js; null = the list. */
  function choose(target, ...said) {
    history.replaceState(null, '', `?${walkSearch(target)}#order`);
    return open(...said);
  }

  /** Always asks again: goods may have come in, or gone out, since the last look. */
  async function open(message = '', ok = false) {
    if (!warehouse) return;
    const mine = ++asked;
    const target = targetInUrl();
    try {
      const answer = target ? await loadWalk(url, target) : await Promise.all([api(url('orders')), api(url('rounds'))]);
      if (mine !== asked) return;
      say(message, ok);
      if (!target) return drawList(answer[0].open.filter((o) => !o.roundNo), answer[1]);
      if (answer.stops.length === 0 && answer.round) return choose(null, `${titleOf(answer)} หยิบครบแล้ว`, true);
      drawPlan(answer);
    } catch (e) {
      if (mine !== asked) return;
      if (!target) return say(e.message);
      say(e.message); // closed, cancelled or broken meanwhile: say so, and offer the way out
      leave();
      $('#order').innerHTML = `<div class="actions"><button type="button" data-list>ดูใบเบิกที่รอหยิบ</button><a class="button ghost" href="${pageUrl('/orders.html', warehouse)}">หน้าใบเบิก</a></div>`;
    }
  }

  function leave() {
    if (shown) stage.clear();
    shown = false;
  }

  // ───────────────────────── the list ─────────────────────────
  function drawList(orders, rounds) {
    leave();
    plan = null;
    $('#order').innerHTML = `
      ${rounds.length ? `<h3>รอบหยิบ แยกตามโซน</h3><div class="source">${zoneButtons(rounds, 'ghost')}</div>` : ''}
      ${orders.length ? `<h3>รอหยิบ ${orders.length} ใบ</h3><div class="source">${orders.map((o) => `<button type="button" class="ghost" data-open="${o.id}"><b>PICK-${o.no}</b>${o.refDoc ? ` · ${esc(o.refDoc)}` : ''}<div class="muted small">${o.lines.length} รายการ: ${esc(o.lines.slice(0, 3).map((l) => `${l.sku} ${fmt(l.qty)} ${l.uom}`).join(', '))}${o.lines.length > 3 ? ' …' : ''}</div></button>`).join('')}</div>`
        : `<p class="muted">${rounds.length ? 'ไม่มีใบเบิกอื่นที่รอหยิบ' : 'ไม่มีใบเบิกที่รอหยิบ'}</p>`}
      <div class="actions" data-need="orders"><a class="button" href="${pageUrl('/orders.html', warehouse)}#new">+ สร้างใบเบิก</a></div>`;
  }

  // ───────────────────────── one order, or one zone of a round ─────────────────────────
  function amount(p) {
    const { qty, uom, base } = pickAmount(p);
    return `${fmt(qty)} ${esc(uom)}${base ? `<div class="muted small">${fmt(base.qty)} ${esc(base.uom)}</div>` : ''}`;
  }

  function drawPlan(next) {
    plan = next;
    restoreTicks(plan);
    const { order, stops, short, skipped } = plan;
    const { refDoc, note } = order ?? { note: plan.round.note };
    const moved = movedEarlier(stops);
    $('#order').innerHTML = `
      <div class="order-head"><div><b class="code">${titleOf(plan)}</b>${refDoc ? `<div class="muted">${esc(refDoc)}</div>` : ''}</div>
        <button type="button" class="ghost" data-list>งานอื่น</button></div>
      ${note ? `<p class="note">${esc(note)}</p>` : ''}${order ? '' : pickerNote(plan)}
      ${short.length ? `<div class="short" role="alert"><b>สต็อกไม่พอ ยังยืนยันไม่ได้</b><ul>${short.map((s) => `<li>${esc(s.sku)}${s.lotNo ? ` Lot ${esc(s.lotNo)}` : ''} มี ${fmt(s.found)} จาก ${fmt(s.wanted)} ${esc(s.uom)}</li>`).join('')}</ul>
        <a data-need="orders" href="${pageUrl('/orders.html', warehouse)}#edit=${order.id}">แก้ใบเบิก</a></div>` : ''}
      ${stops.length ? `${inFrontTotal(stops)}<h3>เดินหยิบตามลำดับนี้</h3><ol class="stops">${stops.map((s, i) => `<li class="${s.done ? 'done' : ''}">
        <label class="stop"><input type="checkbox" data-tick="${i}" ${s.done ? 'checked' : ''} aria-label="หยิบจาก ${esc(s.code)} แล้ว"><span class="no">${i + 1}</span></label>
        <div class="stop-body"><button type="button" class="link" data-look="${s.locationId}" title="ดูช่องนี้บน 3D">${esc(s.code)}</button>${inFrontNote(s, moved[i])}
          ${s.closed ? '<p class="msg err">ช่องปิดอยู่ กด “ของไม่ครบ” ให้ระบบหาช่องอื่น</p>' : ''}${s.picks.map((p, n) => `<div class="stop-pick"><div><b>${esc(p.sku)}</b> <span class="muted small">${esc(p.name)}</span>
            <div class="muted small">${[p.lotNo && `Lot ${esc(p.lotNo)}`, `รับ ${p.receivedDate}`, p.expiryDate && `หมดอายุ ${p.expiryDate}`].filter(Boolean).map((t) => `<span class="nowrap">${t}</span>`).join(' · ')}</div></div><div class="num">${amount(p)}</div></div>${order ? '' : ordersOf(p)}${order || s.done ? '' : `<button type="button" class="link small" data-missing="${i}.${n}">ของไม่ครบ</button>`}`).join('')}</div></li>`).join('')}</ol>` : ''}
      ${skipped.map((s) => `<p class="small muted">ข้าม ${esc(s.code)} ${esc(s.sku)} ${fmt(s.qty)} ${esc(s.uom)}: ${REASON[s.reason]}</p>`).join('')}
      <button type="button" id="order-confirm" ${short.length ? 'disabled' : ''}></button>`;
    drawTicks();
  }
  function drawTicks() {
    const done = plan.stops.filter((s) => s.done).length;
    $('#order-confirm').textContent = `${plan.order ? 'ยืนยันเบิกทั้งใบ' : `ยืนยันหยิบโซน ${plan.zone}`}${done ? ` (หยิบแล้ว ${done}/${plan.stops.length} ช่อง)` : ''}`;
    stage.show(plan.stops);
    shown = true;
  }

  async function confirmAll(button) {
    const done = plan.stops.filter((s) => s.done).length;
    if (done > 0 && done < plan.stops.length && !confirm(`ยังไม่ได้ติ๊ก ${plan.stops.length - done} ช่อง ตัดสต็อก${plan.order ? 'ทั้งใบ' : `ทั้งโซน ${plan.zone} `}เลยไหม?`)) return;
    button.disabled = true;
    say('');
    const confirmed = plan;
    let text;
    try { text = await confirmWalk(url, plan); } catch (e) {
      if (e.details?.key) drawPlan(e.details); else button.disabled = false;
      return say(e.message);
    }
    forgetTicks(confirmed);
    leave();
    history.replaceState(null, '', `?${walkSearch(null)}#order`);
    await stage.reload();
    await open(text, true);
  }

  async function missing(at) {
    const [i, n] = at.split('.');
    const text = await askMissing(url, plan, plan.stops[i], plan.stops[i].picks[n]);
    if (!text) return;
    leave();
    await stage.reload();
    await open(text, true);
  }

  $('#order').addEventListener('change', (e) => {
    const { tick } = e.target.dataset;
    if (tick === undefined) return;
    plan.stops[tick].done = e.target.checked;
    e.target.closest('li').classList.toggle('done', e.target.checked);
    saveTicks(plan);
    drawTicks();
  });
  $('#order').addEventListener('click', (e) => {
    const button = e.target.closest('button');
    if (!button) return;
    if (button.dataset.open) return choose({ order: button.dataset.open });
    if (button.dataset.round) return choose({ round: button.dataset.round, zone: button.dataset.zone });
    if (button.dataset.missing) return missing(button.dataset.missing).catch((err) => say(err.message));
    if ('take' in button.dataset) return takeZone(url, plan).then(drawPlan, (err) => say(err.message));
    if ('list' in button.dataset) return choose(null);
    if (button.dataset.look) return stage.lookAt(button.dataset.look);
    if (button.id === 'order-confirm') confirmAll(button).catch((err) => say(err.message));
  });

  return {
    /** The page is ready; draws at once when the address already says #order. */
    start(w) { warehouse = w; if (location.hash === '#order') return open(); },
    open: () => open(),
    /** An order's stops are lit on the 3D floor. */
    walking: () => shown,
    leave,
  };
}
