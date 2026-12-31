// The heatmap on the 3D floor: the buttons that choose what the colours mean, their legend, and the summary in the panel.
// app.js paints the cells with what bandOf() says. The view is in the address (?color=picks&days=30), so it can be sent on.

import { $, api, esc, fmt } from './common.js';
import { LONG_IDLE, VIEWS, paint, percent, summarise } from './heat-scale.js';

const DAYS = [7, 30, 90, 365];
const LISTED = 10;
const dayText = (day) => new Date(day).toLocaleDateString('th-TH', { timeZone: 'UTC', day: 'numeric', month: 'short', year: 'numeric' });

/** `repaint` is called whenever the colours changed; `open` shows a cell of the list. */
export function heatmap({ repaint, open }) {
  const asked = new URLSearchParams(location.search);
  let view = VIEWS[asked.get('color')] ? asked.get('color') : null;
  let days = DAYS.includes(Number(asked.get('days'))) ? Number(asked.get('days')) : 30;
  let scene = null, heat = null, painted = null, only = null, latest = 0;

  const bar = $('#heat-bar');
  bar.innerHTML = `<div class="segments" role="group" aria-label="สีของช่อง">${[['', 'ความจุ'], ...Object.entries(VIEWS).map(([id, v]) => [id, v.name])]
    .map(([id, name]) => `<button type="button" value="${id}">${name}</button>`).join('')}</div>
    <select aria-label="ช่วงเวลาที่นับการหยิบ">${DAYS.map((d) => `<option value="${d}">${d === 365 ? '1 ปี' : `${d} วัน`}ล่าสุด</option>`).join('')}</select>`;
  const select = bar.querySelector('select');
  bar.addEventListener('click', ({ target }) => {
    const button = target.closest('button');
    if (!button || button.value === (view ?? '')) return;
    view = button.value || null;
    only = null;
    show();
  });
  select.addEventListener('change', () => { days = Number(select.value); only = null; show(); });
  $('#heat-legend').addEventListener('click', ({ target }) => {
    const name = target.closest('button')?.value;
    if (name === undefined) return;
    only = only === name ? null : name;
    drawLegend();
    repaint();
  });
  $('#heat').addEventListener('click', ({ target }) => { if (target.dataset.cell) open(target.dataset.cell); });

  function drawBar() {
    for (const b of bar.querySelectorAll('button')) b.setAttribute('aria-pressed', String(b.value === (view ?? '')));
    select.value = String(days);
    select.hidden = view !== 'picks';
    const url = new URL(location.href);
    for (const [k, v] of [['color', view], ['days', view === 'picks' ? days : null]]) if (v) url.searchParams.set(k, v); else url.searchParams.delete(k);
    history.replaceState(null, '', url);
  }

  function drawLegend() {
    $('#legend').hidden = Boolean(painted);
    $('#heat-legend').hidden = !painted;
    if (!painted) return;
    $('#heat-legend').innerHTML = painted.bands.map((b) => `<li><button type="button" value="${esc(b.name)}" aria-pressed="${only === b.name}" ${b.cells ? '' : 'disabled'} title="แตะเพื่อดูเฉพาะกลุ่มนี้">
      <i class="sw" style="background:${b.color}"></i>${b.name} <b>${fmt(b.cells)}</b></button></li>`).join('');
  }

  /** Fetches what the view needs and paints it. Keeps the old colours until the new ones are here. */
  async function show() {
    drawBar();
    const mine = ++latest; // a slow answer to an earlier choice is dropped
    try {
      if (view && view !== 'use') {
        const answer = await api(`/api/warehouses/${scene.warehouse.id}/heat?days=${days}`);
        if (mine !== latest) return;
        heat = answer;
      }
      painted = view && scene.locations.length ? paint(view, scene.locations, heat) : null;
      if (only && !painted?.bands.some((b) => b.name === only && b.cells)) only = null; // the band is gone after a movement
      $('#heat').hidden = !painted;
      if (painted) $('#heat').innerHTML = summaryHtml();
    } catch (e) {
      if (mine !== latest) return;
      painted = null;
      $('#heat').hidden = false;
      $('#heat').innerHTML = `<p class="msg err" role="alert">แสดง Heatmap ไม่ได้: ${esc(e.message)}</p>`;
    }
    drawLegend();
    repaint();
  }

  function summaryHtml() {
    const { zones, ranked, total, half } = summarise(view, scene.locations, painted);
    const nameOf = new Map(scene.zones.map((z) => [z.code, z.name]));
    const table = (heads, cells) => `<table><thead><tr><th>โซน</th>${heads.map((h) => `<th class="num">${h}</th>`).join('')}</tr></thead><tbody>
      ${zones.map((z) => `<tr><td><b>${esc(z.zone)}</b> ${esc(nameOf.get(z.zone) ?? '')}</td>${cells(z).map((c) => `<td class="num">${c}</td>`).join('')}</tr>`).join('')}</tbody></table>`;
    const list = (title, row) => (ranked.length === 0 ? '' : `<h3>${title}</h3><ol class="ranked">${ranked.slice(0, LISTED).map((c) =>
      `<li><button type="button" class="link" data-cell="${c.loc.id}">${esc(c.loc.code)}</button>${row(c)}</li>`).join('')}</ol>`);

    if (view === 'use') {
      const measured = zones.reduce((n, z) => n + z.measured, 0), sum = zones.reduce((n, z) => n + z.sum, 0);
      return `<h2>% พื้นที่ใช้ ตอนนี้</h2>
        <p>${measured ? `เต็มเฉลี่ย ${percent(sum / measured)}% ของความจุ จาก ${fmt(measured)} ช่อง` : 'ยังวัดความจุไม่ได้'}</p>
        ${table(['ช่อง', 'เต็มเฉลี่ย'], (z) => [fmt(z.cells), z.measured ? `${percent(z.sum / z.measured)}%` : '–'])}
        <p class="muted small">เฉลี่ยรวมช่องว่าง ช่องที่ของเกินความจุนับเป็น 100%</p>`;
    }
    if (view === 'picks') {
      const short = heat.since && heat.since > heat.from;
      return `<h2>ความถี่หยิบ ${heat.days === 365 ? '1 ปี' : `${heat.days} วัน`}ล่าสุด</h2>
        <p>${total ? `หยิบ ${fmt(total)} ครั้ง ครึ่งหนึ่งมาจาก ${fmt(half)} ช่อง จากทั้งหมด ${fmt(scene.locations.length)} ช่อง` : 'ไม่มีการหยิบในช่วงนี้'}</p>
        ${short ? `<p class="note small">คลังนี้เริ่มมีข้อมูลเมื่อ ${dayText(heat.since)} จึงยังไม่ครบช่วงที่เลือก</p>` : ''}
        ${heat.gone ? `<p class="note small">อีก ${fmt(heat.gone)} ครั้งหยิบจากช่องที่ถูกลบหรือแบ่งไปแล้ว จึงไม่อยู่บนผัง</p>` : ''}
        ${table(['ช่อง', 'หยิบ (ครั้ง)', 'สัดส่วน'], (z) => [fmt(z.cells), fmt(z.sum), total ? `${percent(z.sum / total)}%` : '–'])}
        ${list('หยิบบ่อยที่สุด', (c) => `<span class="num">${fmt(c.value)} ครั้ง</span>`)}
        <p class="muted small">ไปหยิบที่ช่องหนึ่งครั้ง นับเป็น 1 ไม่ว่าจะหยิบกี่ชิ้นหรือกี่ Lot</p>`;
    }
    const long = zones.reduce((n, z) => n + z.long, 0), held = zones.reduce((n, z) => n + z.measured, 0);
    return `<h2>ของนิ่ง ตอนนี้</h2>
      <p>${held ? `นิ่งเกิน ${LONG_IDLE} วัน ${fmt(long)} ช่อง จาก ${fmt(held)} ช่องที่มีของ` : 'ยังไม่มีของในคลังนี้'}</p>
      ${table(['มีของ', `เกิน ${LONG_IDLE} วัน`], (z) => [fmt(z.measured), fmt(z.long)])}
      ${list('นิ่งนานที่สุด', (c) => `<span class="what" title="${esc(heat.cells[c.loc.id].name)}">${esc(heat.cells[c.loc.id].sku)}</span><span class="num">${fmt(c.value)} วัน</span>`)}
      <p class="muted small">นับจากวันที่สินค้าตัวนั้นถูกเบิกจากคลังนี้ครั้งล่าสุด หรือวันที่รับเข้า ถ้ารับมาหลังจากนั้น ช่องที่มีหลายสินค้าใช้ตัวที่นิ่งนานสุด${heat.since ? ` การเบิกก่อน ${dayText(heat.since)} ไม่มีในระบบ` : ''}</p>`;
  }

  return {
    /** The scene was drawn (again): its cells get this view's colours. */
    draw(data) { scene = data; return show(); },
    /** { value, band, faded } of a cell, or null when the colours are the usual ones. */
    bandOf(id) {
      const cell = painted?.byCell.get(id);
      return cell ? { ...cell, faded: only !== null && cell.band.name !== only } : null;
    },
    /** What the view says of a cell, for the tooltip and the panel; '' when there is nothing to say. */
    textOf(id) {
      const cell = painted?.byCell.get(id);
      return !cell ? '' : cell.value === null ? cell.band.name : VIEWS[view].say(cell.value, { days: heat?.days });
    },
    get tall() { return Boolean(painted) && view !== 'use'; },
  };
}
