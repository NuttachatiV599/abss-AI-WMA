// One small chart over time, as SVG: stacked columns, or a line. The pointer or the arrow keys read out a column.

import { esc, fmt } from './common.js';

const HEIGHT = 208, TOP = 18, BOTTOM = 24, LEFT = 40, RIGHT = 14;
const BAR_MAX = 24, LABEL_ROOM = 58;

/** A round number at or above `max`, and the step to it. Counts never get half steps. */
function scale(max, whole) {
  const rough = Math.max(max, whole ? 1 : 0.1) / 4;
  const power = 10 ** Math.floor(Math.log10(rough));
  let step = [1, 2, 5, 10].find((m) => m * power >= rough) * power;
  if (whole) step = Math.max(1, Math.ceil(step));
  return { step, top: Math.ceil(Math.max(max, step) / step - 1e-9) * step };
}

/**
 * Draws into `el` (a .chart card) and draws again when called again. `points`: [{ label, long, tip, values }], where `long` heads the tip and
 * `values` are the stacked parts, or for a line its one value or null for a gap. `parts`: [{ name, color }]. `max` fixes the top of the axis.
 */
export function drawChart(el, { title, line = false, points, parts, max, unit = '', none }, width = el.clientWidth - 36) {
  const heading = `<h2>${esc(title)}</h2><p class="key">${parts.length > 1 ? parts.map((p) => `<span><i style="background:${p.color}"></i>${esc(p.name)}</span>`).join('') : esc(unit)}</p>`;
  const sums = points.map((p) => (line ? p.values[0] : p.values.reduce((a, b) => a + b, 0)));
  if (!sums.some((s) => (line ? s !== null : s > 0))) { el.innerHTML = `${heading}<p class="nothing">${esc(none)}</p>`; return; }

  const { step, top } = max ? { step: max / 4, top: max } : scale(Math.max(...sums.map((s) => s ?? 0)), !line);
  const band = (width - LEFT - RIGHT) / points.length;
  const x = (i) => LEFT + band * (i + 0.5);
  const y = (v) => HEIGHT - BOTTOM - (v / top) * (HEIGHT - TOP - BOTTOM);
  const ticks = Array.from({ length: Math.round(top / step) + 1 }, (_, i) => i * step);
  const every = Math.ceil(LABEL_ROOM / band);
  const grid = ticks.map((t) => `<line class="${t === 0 ? 'base' : 'grid'}" x1="${LEFT}" x2="${width - RIGHT}" y1="${y(t)}" y2="${y(t)}"/><text x="${LEFT - 8}" y="${y(t) + 4}" text-anchor="end">${fmt(t)}</text>`).join('');
  // counted back from the last one, so today always has its name
  const labels = points.map((p, i) => ((points.length - 1 - i) % every === 0 ? `<text x="${x(i)}" y="${HEIGHT - 6}" text-anchor="middle">${esc(p.label)}</text>` : '')).join('');

  el.innerHTML = `${heading}<svg viewBox="0 0 ${width} ${HEIGHT}" tabindex="0" role="img" aria-label="${esc(`${title} ใช้ลูกศรซ้ายขวาอ่านทีละช่วง`)}">
    ${grid}${labels}<line class="at" y1="${TOP}" y2="${HEIGHT - BOTTOM}"/>${line ? lineOf(points, x, y, unit) : columnsOf(points, parts, x, y, Math.min(BAR_MAX, band * 0.7))}</svg><div class="tip" role="status" hidden></div>`;
  readOut(el, points, x, width, band);
}

function columnsOf(points, parts, x, y, bar) {
  return points.map((p, i) => {
    let under = 0;
    const filled = p.values.map((v, n) => ({ v, n })).filter(({ v }) => v > 0);
    return filled.map(({ v, n }, at) => {
      const [bottom, topEdge] = [y(under) - (at > 0 ? 2 : 0), y(under + v)]; // 2 px of card between the parts
      under += v;
      const height = Math.max(1, bottom - topEdge);
      const r = at === filled.length - 1 ? Math.min(4, height, bar / 2) : 0;
      return `<path fill="${parts[n].color}" d="M${x(i) - bar / 2} ${bottom}v${-(height - r)}q0 ${-r} ${r} ${-r}h${bar - 2 * r}q${r} 0 ${r} ${r}v${height - r}z"/>`;
    }).join('');
  }).join('');
}

function lineOf(points, x, y, unit) {
  const runs = [];
  points.forEach((p, i) => {
    if (p.values[0] === null) return;
    if (i === 0 || points[i - 1].values[0] === null) runs.push([]);
    runs.at(-1).push([x(i), y(p.values[0])]);
  });
  const path = (run) => run.map(([a, b], i) => `${i ? 'L' : 'M'}${a} ${b}`).join('');
  const last = points.findLastIndex((p) => p.values[0] !== null);
  const [lx, ly] = runs.at(-1).at(-1);
  const near = lx > 80 ? 'end' : 'start';
  return runs.map((run) => (run.length > 1
    ? `<path class="wash" d="${path(run)}L${run.at(-1)[0]} ${y(0)}L${run[0][0]} ${y(0)}z"/><path class="line" d="${path(run)}"/>` : `<circle cx="${run[0][0]}" cy="${run[0][1]}" r="5"/>`)).join('')
    + `<circle cx="${lx}" cy="${ly}" r="5"/><text class="end" x="${lx + (near === 'end' ? 5 : -5)}" y="${ly - 10}" text-anchor="${near}">${fmt(Math.round(points[last].values[0] * 10) / 10)}${unit === '%' ? '%' : ''}</text>`;
}

function readOut(el, points, x, width, band) {
  const [svg, tip, at] = ['svg', '.tip', '.at'].map((s) => el.querySelector(s));
  let shown = null;
  const show = (i) => {
    shown = i;
    tip.hidden = i === null;
    at.style.visibility = i === null ? '' : 'visible';
    if (i === null) return;
    at.setAttribute('x1', x(i)); at.setAttribute('x2', x(i));
    tip.innerHTML = `${esc(points[i].long)}${points[i].tip.map(([value, name]) => `<br><b>${esc(value)}</b> ${esc(name)}`).join('')}`;
    const box = svg.getBoundingClientRect();
    const card = el.getBoundingClientRect(); // an <svg> has no offsetLeft
    const left = box.left - card.left + (x(i) / width) * box.width;
    tip.style.top = `${box.top - card.top + 8}px`;
    tip.style.left = `${left + 12 + tip.offsetWidth > el.clientWidth ? Math.max(4, left - tip.offsetWidth - 12) : left + 12}px`;
  };
  svg.addEventListener('pointermove', (e) => {
    const box = svg.getBoundingClientRect();
    const i = Math.floor((((e.clientX - box.left) / box.width) * width - LEFT) / band);
    show(Math.min(points.length - 1, Math.max(0, i)));
  });
  svg.addEventListener('pointerleave', () => show(null));
  svg.addEventListener('focus', () => { if (svg.matches(':focus-visible')) show(points.length - 1); });
  svg.addEventListener('blur', () => show(null));
  svg.addEventListener('keydown', (e) => {
    const by = { ArrowLeft: -1, ArrowRight: 1 }[e.key];
    if (e.key === 'Escape') show(null);
    if (!by) return;
    e.preventDefault();
    show(Math.min(points.length - 1, Math.max(0, (shown ?? points.length) + by)));
  });
}
