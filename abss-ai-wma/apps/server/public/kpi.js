// The KPI page: four figures, how they moved over time, and what is behind them, for one warehouse and one span of days.
// The span is in the address, so a view can be sent to someone. The PDF is this page, printed.

import { $, api, esc, fmt } from './common.js';
import { drawChart } from './kpi-chart.js';
import { FIGURES, accuracy, changeOf, faultText, howLong, percent, sheetsOf, spaceUsed, speed, stockRight } from './kpi-text.js';
import { openPage } from './shell.js';
import { writeWorkbook } from './spreadsheet.js';
import { pageUrl } from './warehouses.js';

const PRESETS = [['7', '7 วัน'], ['30', '30 วัน'], ['90', '90 วัน'], ['month', 'เดือนนี้']];
const PAPER_CHART = 330; // px, about half of A4
const state = { warehouse: null, kpi: null, asked: 0 };
const form = $('#span');
const say = (text = '') => { $('#msg').className = 'msg err'; $('#msg').textContent = text; };

// ───────────────────────── days ─────────────────────────
const today = () => new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Bangkok' });
const back = (day, n) => new Date(Date.parse(day) - n * 86_400_000).toISOString().slice(0, 10);
const spanOf = (preset) => ({ from: preset === 'month' ? `${today().slice(0, 8)}01` : back(today(), Number(preset) - 1), to: today() });
const dayText = (day, options = { day: 'numeric', month: 'short' }) => new Date(day).toLocaleDateString('th-TH', { timeZone: 'UTC', ...options });
const fullDay = (day) => dayText(day, { day: 'numeric', month: 'short', year: 'numeric' });
const spanText = ({ from, to }) => (from === to ? fullDay(from) : `${dayText(from)} – ${fullDay(to)}`);

// ───────────────────────── the report ─────────────────────────
function tile(f) {
  const { current, previous, timedSince } = state.kpi;
  const value = f.of(current);
  const change = changeOf(f, current, previous);
  const extra = f.id !== 'speed' ? '' : [
    current.minutes !== null && `เขียนใบถึงหยิบเสร็จ ค่ากลาง ${howLong(current.minutes)}`,
    current.leftOut && `ไม่นับ ${fmt(current.leftOut)} รอบที่เวลาผิดปกติ`, !timedSince && 'เริ่มจับเวลาจากการหยิบครั้งถัดไป'].filter(Boolean).join(' · ');
  return `<section class="card tile"><h2>${f.name}</h2><div class="value">${value === null ? '–' : `${f.show(value)} <small>${f.unit}</small>`}</div>
    <p>${value === null ? f.none : f.from(current)}</p>${change ? `<p class="change ${change.look}">${change.text}</p>` : ''}${extra ? `<p>${extra}</p>` : ''}</section>`;
}

const COLORS = ['var(--good)', 'var(--bad)'];
const GRAIN_TH = { day: 'รายวัน', week: 'รายสัปดาห์', month: 'รายเดือน' };
function charts() {
  const { series, grain } = state.kpi;
  const label = (s) => dayText(s.from, grain === 'month' ? { month: 'short' } : undefined);
  const points = (values, tip) => series.map((s) => ({ label: label(s), long: spanText(s), values: values(s), tip: tip(s) }));
  const or = (value, show) => (value === null ? 'ไม่มีข้อมูล' : show(value));
  return [
    { title: `ใบเบิกที่หยิบ ${GRAIN_TH[grain]}`, parts: [{ name: 'ถูกต้อง', color: COLORS[0] }, { name: 'ผิดหรือของขาด', color: COLORS[1] }], none: FIGURES[0].none,
      points: points((s) => [s.orders - s.faulty, s.faulty], (s) => [[fmt(s.orders - s.faulty), 'ใบถูกต้อง'], [fmt(s.faulty), 'ใบผิดหรือของขาด'], [or(accuracy(s), (v) => `${percent(v)}%`), 'ความแม่นยำ']]) },
    { title: `ความเร็วหยิบ ${GRAIN_TH[grain]}`, line: true, unit: 'จุดต่อชั่วโมง', parts: [{ name: 'จุดต่อชั่วโมง', color: COLORS[0] }], none: FIGURES[1].none,
      points: points((s) => [speed(s)], (s) => [[or(speed(s), (v) => fmt(Math.round(v * 10) / 10)), 'จุดต่อชั่วโมง'], [fmt(s.picks), `จุด ใน ${fmt(s.walks)} รอบเดิน`]]) },
    { title: `พื้นที่ใช้งาน ณ สิ้น${{ day: 'วัน', week: 'สัปดาห์', month: 'เดือน' }[grain]}`, line: true, unit: '%', max: 100, parts: [{ name: 'ช่องที่มีของ', color: COLORS[0] }], none: FIGURES[2].none,
      points: points((s) => [spaceUsed(s)], (s) => [[or(spaceUsed(s), (v) => `${percent(v)}%`), 'ของช่องทั้งหมด'], [fmt(s.used), `จาก ${fmt(s.cells)} ช่อง`]]) },
    { title: `ช่องที่นับ ${GRAIN_TH[grain]}`, parts: [{ name: 'ตรงกับระบบ', color: COLORS[0] }, { name: 'ไม่ตรง', color: COLORS[1] }], none: FIGURES[3].none,
      points: points((s) => [s.matched, s.counted - s.matched], (s) => [[fmt(s.matched), 'ช่องตรง'], [fmt(s.counted - s.matched), 'ช่องไม่ตรง'], [or(stockRight(s), (v) => `${percent(v)}%`), 'สต็อกตรง']]) },
  ];
}
function drawCharts(width) {
  if (!state.kpi) return;
  const cards = document.querySelectorAll('.chart');
  charts().forEach((chart, i) => drawChart(cards[i], chart, width));
}

const share = (value) => (value === null ? '<span class="muted">วัดไม่ได้</span>' : `<div class="share"><div class="meter"><i style="width:${value}%"></i></div><span>${percent(value)}%</span></div>`);
const zonesHtml = ({ zones }) => `<section class="card"><h2>พื้นที่ตามโซน ตอนนี้</h2><p class="on-screen"><a href="${pageUrl('/', state.warehouse)}&color=use">ดูเป็น Heatmap บนคลัง 3D</a></p><div class="table-scroll"><table>
  <thead><tr><th>โซน</th><th class="num">ช่อง</th><th class="num">มีของ</th><th class="num">ปิดอยู่</th><th>ช่องที่มีของ</th><th>เต็มเฉลี่ยเทียบความจุ</th></tr></thead>
  <tbody>${zones.map((z) => `<tr><td class="nowrap"><b>${esc(z.zone)}</b> ${esc(z.name ?? '')}</td><td class="num">${fmt(z.cells)}</td><td class="num">${fmt(z.used)}</td><td class="num">${fmt(z.closed)}</td>
    <td>${share(spaceUsed(z))}</td><td>${share(z.fill === null ? null : z.fill * 100)}</td></tr>`).join('')}</tbody></table></div></section>`;

const faultsHtml = ({ faults, current, timezone }) => (faults.length === 0 ? '' : `<section class="card ${faults.length > 20 ? 'long' : ''}"><h2>ใบเบิกที่ผิดหรือของขาด</h2><div class="table-scroll"><table>
  <thead><tr><th>ใบเบิก</th><th>วันที่หยิบ</th><th>เรื่อง</th></tr></thead>
  <tbody>${faults.map((f) => `<tr><td class="nowrap"><b>PICK-${f.no}</b>${f.refDoc ? ` ${esc(f.refDoc)}` : ''}</td><td class="nowrap">${new Date(f.pickedAt).toLocaleDateString('th-TH', { timeZone: timezone, day: 'numeric', month: 'short' })}</td><td>${esc(faultText(f))}</td></tr>`).join('')}</tbody></table></div>
  ${current.faulty > faults.length ? `<p class="muted">แสดง ${fmt(faults.length)} ใบล่าสุด จาก ${fmt(current.faulty)} ใบ</p>` : ''}</section>`);

const tableHtml = ({ series }) => `<details class="card on-screen"><summary>ตัวเลขในกราฟเป็นตาราง</summary><div class="table-scroll"><table>
  <thead><tr><th>ช่วง</th><th class="num">ใบที่หยิบ</th><th class="num">ผิดหรือขาด</th><th class="num">ถูกต้อง</th><th class="num">จุด/ชม.</th><th class="num">ช่องมีของ</th><th class="num">พื้นที่ใช้</th><th class="num">ช่องที่นับ</th><th class="num">ตรง</th></tr></thead>
  <tbody>${series.map((s) => { const pc = (v) => (v === null ? '–' : `${percent(v)}%`); return `<tr><td class="nowrap">${spanText(s)}</td><td class="num">${fmt(s.orders)}</td><td class="num">${fmt(s.faulty)}</td><td class="num">${pc(accuracy(s))}</td>
    <td class="num">${speed(s) === null ? '–' : fmt(Math.round(speed(s)))}</td><td class="num">${fmt(s.used)}/${fmt(s.cells)}</td><td class="num">${pc(spaceUsed(s))}</td><td class="num">${fmt(s.counted)}</td><td class="num">${pc(stockRight(s))}</td></tr>`; }).join('')}</tbody></table></div></details>`;

const HOW = `<details class="card on-screen"><summary>คิดอย่างไร</summary><dl class="how">
  <dt>ใบเบิกถูกต้อง</dt><dd>ใบที่หยิบได้ครบ และไม่มีใครแจ้งว่าหยิบผิด หารด้วยใบที่หยิบทั้งหมด แจ้งหยิบผิดได้ที่หน้าใบเบิก ถ้าไม่มีใครแจ้ง ระบบถือว่าถูก</dd>
  <dt>ความเร็วหยิบ</dt><dd>จำนวนจุดที่หยิบ หารด้วยเวลาตั้งแต่เปิดงานในเครื่องจนกดยืนยัน ไม่นับรอบที่เร็วกว่า 5 วินาทีหรือช้ากว่า 30 นาทีต่อจุด และไม่รวมการเบิกโดยไม่ใช้ใบเบิก</dd>
  <dt>พื้นที่ใช้งาน</dt><dd>ช่องที่มีของ หารด้วยช่องทั้งหมด ณ วันสุดท้ายของช่วง รวมช่องที่ปิดอยู่</dd>
  <dt>สต็อกตรงกับของจริง</dt><dd>ช่องที่นับแล้วยอดตรงทุกรายการ หารด้วยช่องที่นับ จากใบนับที่ปิดแล้ว</dd>
  <dt>ช่วงก่อน</dt><dd>จำนวนวันเท่ากัน ก่อนช่วงที่เลือก</dd></dl></details>`;

function draw() {
  const { kpi, warehouse } = state;
  $('#report').innerHTML = `
    <header class="print-head"><h1>Dashboard ${esc(warehouse.code)} · ${esc(warehouse.name)}</h1><p>${spanText(kpi)}<br>เทียบกับ ${spanText(kpi.before)}</p></header>
    <div class="tiles">${FIGURES.map(tile).join('')}</div>
    <div class="charts">${'<section class="card chart"></section>'.repeat(4)}</div>
    ${zonesHtml(kpi)}${faultsHtml(kpi)}${tableHtml(kpi)}${HOW}`;
  drawCharts();
}

// ───────────────────────── asking ─────────────────────────
async function load() {
  const span = { from: form.elements.from.value, to: form.elements.to.value };
  if (!span.from || !span.to) return;
  const mine = ++state.asked; // a slow answer to an older span is dropped
  const preset = PRESETS.find(([id]) => { const s = spanOf(id); return s.from === span.from && s.to === span.to; })?.[0];
  for (const b of document.querySelectorAll('#presets button')) b.setAttribute('aria-pressed', String(b.value === preset));
  // a preset stays "the last 30 days" when the link is opened next week
  const url = new URL(location.href);
  for (const k of ['days', 'from', 'to']) url.searchParams.delete(k);
  for (const [k, v] of Object.entries(preset ? { days: preset } : span)) url.searchParams.set(k, v);
  history.replaceState(null, '', url);
  $('#report').classList.add('loading');
  try {
    const kpi = await api(`/api/warehouses/${state.warehouse.id}/kpi?${new URLSearchParams(span)}`);
    if (mine !== state.asked) return;
    state.kpi = kpi;
    say();
    draw();
    for (const id of ['#excel', '#pdf']) $(id).disabled = false;
  } catch (e) { if (mine === state.asked) say(e.message); } finally { if (mine === state.asked) $('#report').classList.remove('loading'); }
}
form.addEventListener('change', load);
form.addEventListener('submit', (e) => { e.preventDefault(); load(); });
$('#presets').addEventListener('click', ({ target }) => {
  if (!target.value) return;
  Object.assign(form.elements.from, { value: spanOf(target.value).from });
  Object.assign(form.elements.to, { value: spanOf(target.value).to });
  load();
});

// ───────────────────────── the files ─────────────────────────
const fileName = () => `AWM-KPI-${state.warehouse.code}-${state.kpi.from}-${state.kpi.to}`;
$('#excel').addEventListener('click', () => {
  const a = Object.assign(document.createElement('a'), { href: URL.createObjectURL(writeWorkbook(sheetsOf(state.kpi, state.warehouse))), download: `${fileName()}.xlsx` });
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 60_000);
});
$('#pdf').addEventListener('click', () => {
  const { title } = document;
  document.title = fileName(); // what the browser offers as the name of the PDF
  addEventListener('afterprint', () => { document.title = title; }, { once: true });
  print();
});
addEventListener('beforeprint', () => drawCharts(PAPER_CHART));
addEventListener('afterprint', () => drawCharts());
let width = 0;
new ResizeObserver(([{ contentRect }]) => {
  if (Math.abs(contentRect.width - width) < 1 || matchMedia('print').matches) return;
  width = contentRect.width;
  drawCharts();
}).observe($('#report'));

// ───────────────────────── boot ─────────────────────────
const page = await openPage('kpi');
if (page && !page.warehouse) say('บริษัทนี้ยังไม่มีคลังสินค้า เพิ่มคลังในหน้าคลังสินค้าก่อน');
else if (page) {
  state.warehouse = page.warehouse;
  $('#presets').innerHTML = PRESETS.map(([id, name]) => `<button type="button" value="${id}">${name}</button>`).join('');
  const asked = new URLSearchParams(location.search);
  const preset = PRESETS.some(([id]) => id === asked.get('days')) ? asked.get('days') : '30';
  const first = asked.get('from') && asked.get('to') ? { from: asked.get('from'), to: asked.get('to') } : spanOf(preset);
  for (const k of ['from', 'to']) { form.elements[k].value = first[k]; form.elements[k].max = today(); }
  await load();
}
