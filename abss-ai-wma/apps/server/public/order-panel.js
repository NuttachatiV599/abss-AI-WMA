// The ใบเบิก tab of the 3D page: choose an open order, walk its cells in order, confirm the whole order at once.
// `stage` is the 3D floor: show(stops), clear(), lookAt(locationId), reload().

import { $, api, esc, fmt } from './common.js';
import { inFrontNote, inFrontTotal, movedEarlier } from './in-front.js';
import { pageUrl } from './warehouses.js';

const REASON = { expired: 'หมดอายุแล้ว', closed: 'ช่องปิดอยู่' };

export function orderPanel(stage) {
  let warehouse = null;
  let plan = null;
  let shown = false; // the stops are lit on the 3D floor
  let asked = 0;     // only the latest answer is drawn
  const url = (path = '') => `/api/warehouses/${warehouse.id}/orders${path}`;
  const chosen = () => new URLSearchParams(location.search).get('order');
  const say = (text, ok = false) => { $('#order-msg').className = `msg ${ok ? 'ok' : 'err'}`; $('#order-msg').textContent = text; };

  function choose(id) {
    const search = new URLSearchParams(location.search);
    if (id) search.set('order', id); else search.delete('order');
    history.replaceState(null, '', `?${search}#order`);
    return open();
  }

  /** Always asks again: goods may have come in, or gone out, since the last look. */
  async function open(message = '', ok = false) {
    if (!warehouse) return;
    const mine = ++asked;
    const id = chosen();
    try {
      const answer = id ? await api(url(`/${id}/pick`), { method: 'POST', body: '{}' }) : await api(url());
      if (mine !== asked) return;
      say(message, ok);
      if (id) drawPlan(answer); else drawList(answer.open);
    } catch (e) {
      if (mine !== asked) return;
      if (!id) return say(e.message);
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
  function drawList(orders) {
    leave();
    plan = null;
    $('#order').innerHTML = `
      ${orders.length ? `<h3>รอหยิบ ${orders.length} ใบ</h3><div class="source">${orders.map((o) => `<button type="button" class="ghost" data-open="${o.id}"><b>PICK-${o.no}</b>${o.refDoc ? ` · ${esc(o.refDoc)}` : ''}<div class="muted small">${o.lines.length} รายการ: ${esc(o.lines.slice(0, 3).map((l) => `${l.sku} ${fmt(l.qty)} ${l.uom}`).join(', '))}${o.lines.length > 3 ? ' …' : ''}</div></button>`).join('')}</div>`
        : '<p class="muted">ไม่มีใบเบิกที่รอหยิบ</p>'}
      <div class="actions"><a class="button" href="${pageUrl('/orders.html', warehouse)}#new">+ สร้างใบเบิก</a></div>`;
  }

  // ───────────────────────── one order ─────────────────────────
  // What was ticked stays ticked on this device, also when the phone reloads the page. A stop whose goods changed is a new stop.
  const tickKey = () => `awm.picked.${plan.order.id}`;
  const nameOf = (stop) => `${stop.locationId} ${stop.picks.map((p) => `${p.sku}/${p.lotNo}/${p.qty}`).join(' ')}`;
  const readTicks = () => { try { return new Set(JSON.parse(localStorage.getItem(tickKey()) ?? '[]')); } catch { return new Set(); } };

  /** In the unit the order asked for when it comes out whole: 20 CASE, not 240 PCS. */
  function amount(p) {
    const packs = p.qty / p.perOrderUom;
    return p.orderUom !== p.uom && Number.isInteger(packs) ? `${fmt(packs)} ${esc(p.orderUom)}<div class="muted small">${fmt(p.qty)} ${esc(p.uom)}</div>` : `${fmt(p.qty)} ${esc(p.uom)}`;
  }

  function drawPlan(next) {
    plan = next;
    const ticks = readTicks();
    for (const s of plan.stops) s.done = ticks.has(nameOf(s));
    const { order, stops, short, skipped } = plan;
    const moved = movedEarlier(stops);
    $('#order').innerHTML = `
      <div class="order-head"><div><b class="code">PICK-${order.no}</b>${order.refDoc ? `<div class="muted">${esc(order.refDoc)}</div>` : ''}</div>
        <button type="button" class="ghost" data-list>ใบอื่น</button></div>
      ${order.note ? `<p class="note">${esc(order.note)}</p>` : ''}
      ${short.length ? `<div class="short" role="alert"><b>สต็อกไม่พอ ยังยืนยันไม่ได้</b><ul>${short.map((s) => `<li>${esc(s.sku)}${s.lotNo ? ` Lot ${esc(s.lotNo)}` : ''} มี ${fmt(s.found)} จาก ${fmt(s.wanted)} ${esc(s.uom)}</li>`).join('')}</ul>
        <a href="${pageUrl('/orders.html', warehouse)}#edit=${order.id}">แก้ใบเบิก</a></div>` : ''}
      ${stops.length ? `${inFrontTotal(stops)}<h3>เดินหยิบตามลำดับนี้</h3><ol class="stops">${stops.map((s, i) => `<li class="${s.done ? 'done' : ''}">
        <label class="stop"><input type="checkbox" data-tick="${i}" ${s.done ? 'checked' : ''} aria-label="หยิบจาก ${esc(s.code)} แล้ว"><span class="no">${i + 1}</span></label>
        <div class="stop-body"><button type="button" class="link" data-look="${s.locationId}" title="ดูช่องนี้บน 3D">${esc(s.code)}</button>${inFrontNote(s, moved[i])}
          ${s.picks.map((p) => `<div class="stop-pick"><div><b>${esc(p.sku)}</b> <span class="muted small">${esc(p.name)}</span>
            <div class="muted small">${[p.lotNo && `Lot ${esc(p.lotNo)}`, `รับ ${p.receivedDate}`, p.expiryDate && `หมดอายุ ${p.expiryDate}`].filter(Boolean).map((t) => `<span class="nowrap">${t}</span>`).join(' · ')}</div></div><div class="num">${amount(p)}</div></div>`).join('')}</div></li>`).join('')}</ol>` : ''}
      ${skipped.map((s) => `<p class="small muted">ข้าม ${esc(s.code)} ${esc(s.sku)} ${fmt(s.qty)} ${esc(s.uom)}: ${REASON[s.reason]}</p>`).join('')}
      <button type="button" id="order-confirm" ${short.length ? 'disabled' : ''}></button>`;
    drawTicks();
  }
  function drawTicks() {
    const done = plan.stops.filter((s) => s.done).length;
    $('#order-confirm').textContent = `ยืนยันเบิกทั้งใบ${done ? ` (หยิบแล้ว ${done}/${plan.stops.length} ช่อง)` : ''}`;
    stage.show(plan.stops);
    shown = true;
  }

  async function confirmAll(button) {
    const done = plan.stops.filter((s) => s.done).length;
    if (done > 0 && done < plan.stops.length && !confirm(`ยังไม่ได้ติ๊ก ${plan.stops.length - done} ช่อง ตัดสต็อกทั้งใบเลยไหม?`)) return;
    button.disabled = true;
    say('');
    const { order, stops } = plan;
    try {
      await api(url(`/${order.id}/pick`), { method: 'POST', body: JSON.stringify({ save: true, plan: plan.key }) });
    } catch (e) {
      if (e.details?.key) drawPlan(e.details); else button.disabled = false;
      return say(e.message);
    }
    localStorage.removeItem(tickKey());
    leave();
    const search = new URLSearchParams(location.search);
    search.delete('order');
    history.replaceState(null, '', `?${search}#order`);
    await stage.reload();
    await open(`เบิก PICK-${order.no} แล้ว ตัดสต็อก ${stops.length} ช่อง`, true);
  }

  $('#order').addEventListener('change', (e) => {
    const { tick } = e.target.dataset;
    if (tick === undefined) return;
    plan.stops[tick].done = e.target.checked;
    e.target.closest('li').classList.toggle('done', e.target.checked);
    localStorage.setItem(tickKey(), JSON.stringify(plan.stops.filter((s) => s.done).map(nameOf)));
    drawTicks();
  });
  $('#order').addEventListener('click', (e) => {
    const button = e.target.closest('button');
    if (!button) return;
    if (button.dataset.open) return choose(button.dataset.open);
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
