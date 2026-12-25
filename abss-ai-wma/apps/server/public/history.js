// The history of the company: who did what, when, and what it was before. The filters live in the URL, so a view can be sent to someone.

import { $, api, esc, fmt } from './common.js';
import { KIND_TH, fieldsOf, itemText, sentenceOf, titleOf } from './history-text.js';
import { openPage } from './shell.js';
import { toExcelDate, writeXlsx } from './spreadsheet.js';

const DAYS_BACK = 7;
const CLOSED_AT = 3; // longer events show this many items until they are opened
const EXPORT_MAX = 10_000;
const ZONE = 'Asia/Bangkok';
const state = { events: [], next: null, warehouses: [], asked: 0 };
const form = $('#filters');
const say = (text = '', ok = false) => { $('#msg').className = `msg ${ok ? 'ok' : 'err'}`; $('#msg').textContent = text; };

const dayOf = (at) => new Date(at).toLocaleDateString('sv-SE', { timeZone: ZONE });
const dayName = (at) => new Date(at).toLocaleDateString('th-TH', { timeZone: ZONE, weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
const timeOf = (at) => new Date(at).toLocaleTimeString('th-TH', { timeZone: ZONE, hour: '2-digit', minute: '2-digit' });
const warehouseOf = (e) => state.warehouses.find((w) => w.id === e.warehouseId)?.code ?? '';
const query = (more = {}) => new URLSearchParams([...Object.entries({ ...Object.fromEntries(new FormData(form)), ...more })].filter(([, v]) => v));

// ───────────────────────── one event ─────────────────────────
/** The document or thing the whole event is about, unless its items are different things. */
function aboutOf(e) {
  if (e.entity === 'stock') return e.ref;
  const labels = new Set(e.items.map((i) => i.label ?? ''));
  return labels.size === 1 ? [...labels][0] : '';
}
function itemHtml(e, item, about) {
  const fields = fieldsOf(e, item).map(({ field, from, to }) => `<dt>${esc(field)}</dt><dd>${
    from === null ? esc(to) : to === null ? `<del>${esc(from)}</del>` : `<del>${esc(from || '(ว่าง)')}</del><span class="arrow">→</span>${esc(to || '(ว่าง)')}`}</dd>`).join('');
  const label = item.label && item.label !== about ? `<span class="sku"${item.name ? ` title="${esc(item.name)}"` : ''}>${esc(item.label)}</span>` : '';
  const said = esc(sentenceOf(e, item));
  return label || said || fields ? `<li>${label}${said}${fields ? `<dl>${fields}</dl>` : ''}</li>` : '';
}
function eventHtml(e, i) {
  const about = aboutOf(e);
  const items = e.open ? e.items : e.items.slice(0, CLOSED_AT);
  const rest = e.count - items.length;
  return `<li class="event"><time datetime="${esc(e.at)}">${timeOf(e.at)}</time>
    <div class="what"><b>${esc(titleOf(e))}</b>${about ? `<span class="about">${esc(about)}</span>` : ''}${e.count > 1 ? ` <span class="muted">${fmt(e.count)} รายการ</span>` : ''}</div>
    <div class="by">${esc(e.actor ?? 'ระบบ')}${warehouseOf(e) ? ` · ${esc(warehouseOf(e))}` : ''}</div>
    <ul class="items">${items.map((item) => itemHtml(e, item, about)).join('')}
      ${rest > 0 && !e.open ? `<li><button type="button" class="link" data-open="${i}">ดูอีก ${fmt(rest)} รายการ</button></li>` : ''}
      ${rest > 0 && e.open ? `<li class="muted">และอีก ${fmt(rest)} รายการ</li>` : ''}</ul></li>`;
}

// ───────────────────────── the list ─────────────────────────
function draw() {
  const days = groupDays();
  $('#days').innerHTML = [...days.values()].map((list) => `<section class="day"><h2>${dayName(list[0][0].at)}</h2><ol>${list.map(([e, i]) => eventHtml(e, i)).join('')}</ol></section>`).join('')
    || '<div class="none"><h2>ไม่มีการแก้ไขที่ตรงกับตัวกรอง</h2><p>ลองขยายช่วงวันที่ หรือล้างคำค้น</p></div>';
  $('#more').hidden = !state.next;
}
function groupDays() {
  const days = new Map();
  state.events.forEach((e, i) => days.set(dayOf(e.at), [...(days.get(dayOf(e.at)) ?? []), [e, i]]));
  return days;
}

async function load() {
  const mine = ++state.asked; // a slow answer to older filters is dropped
  const url = new URL(location.href);
  for (const [k, v] of Object.entries(Object.fromEntries(new FormData(form)))) if (v) url.searchParams.set(k, v); else url.searchParams.delete(k);
  history.replaceState(null, '', url);
  try {
    const { events, next, actors } = await api(`/api/history?${query()}`);
    if (mine !== state.asked) return;
    Object.assign(state, { events, next });
    const chosen = form.elements.actor.value;
    const names = chosen && !actors.includes(chosen) ? [chosen, ...actors] : actors;
    form.elements.actor.innerHTML = `<option value="">ทุกคน</option>${names.map((a) => `<option ${a === chosen ? 'selected' : ''}>${esc(a)}</option>`).join('')}`;
    say();
    draw();
  } catch (e) { if (mine === state.asked) say(e.message); }
}
let typing;
form.addEventListener('input', (e) => {
  clearTimeout(typing);
  if (!form.elements.from.value || !form.elements.to.value) return;
  typing = setTimeout(load, e.target.name === 'q' ? 350 : 0);
});
form.addEventListener('submit', (e) => { e.preventDefault(); clearTimeout(typing); load(); });

$('#more').addEventListener('click', async (e) => {
  e.target.disabled = true;
  const mine = state.asked;
  try {
    const { events, next } = await api(`/api/history?${query({ before: state.next })}`);
    if (mine !== state.asked) return;
    state.events.push(...events);
    state.next = next;
    draw();
  } catch (err) { say(err.message); } finally { e.target.disabled = false; }
});
$('#days').addEventListener('click', async ({ target }) => {
  const e = state.events[target.dataset.open];
  if (!e) return;
  target.disabled = true;
  try {
    if (e.items.length < e.count) {
      const { moment, actor, entity, action, ref, warehouseId } = e;
      e.items = (await api(`/api/history/event?${new URLSearchParams(Object.entries({ moment, actor, entity, action, ref, warehouseId }).filter(([, v]) => v))}`)).items;
    }
    e.open = true;
    draw();
  } catch (err) { say(err.message); target.disabled = false; }
});

// ───────────────────────── the file ─────────────────────────
$('#export').addEventListener('click', async ({ target }) => {
  target.disabled = true;
  try {
    const rows = [];
    let before = '';
    do {
      say(`กำลังรวบรวม ${fmt(rows.length)} แถว`, true);
      const { events, next } = await api(`/api/history?${query({ before, full: '1' })}`);
      for (const e of events) {
        for (const item of e.items) {
          rows.push([toExcelDate(dayOf(e.at)), timeOf(e.at), e.actor ?? 'ระบบ', warehouseOf(e), titleOf(e), e.entity === 'stock' ? e.ref : '', item.label ?? '', itemText(e, item)]);
        }
      }
      before = next;
    } while (before && rows.length < EXPORT_MAX);
    if (rows.length === 0) return say('ไม่มีรายการให้ดาวน์โหลด');
    const a = Object.assign(document.createElement('a'), {
      href: URL.createObjectURL(writeXlsx('ประวัติ', [
        { title: 'วันที่', width: 12, format: 'date' }, { title: 'เวลา', width: 8 }, { title: 'ผู้ทำ', width: 28 }, { title: 'คลัง', width: 10 }, { title: 'ทำอะไร', width: 24 },
        { title: 'เอกสาร', width: 16, format: 'text' }, { title: 'สิ่งที่เปลี่ยน', width: 20, format: 'text' }, { title: 'รายละเอียด', width: 90 }], rows)),
      download: `AWM-history-${form.elements.from.value}-${form.elements.to.value}.xlsx`,
    });
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 60_000);
    say(`ดาวน์โหลดแล้ว ${fmt(rows.length)} แถว${before ? ' ยังมีรายการเก่ากว่านี้ เลือกช่วงวันที่ให้สั้นลงเพื่อดาวน์โหลดส่วนที่เหลือ' : ''}`, !before);
  } catch (err) { say(err.message); } finally { target.disabled = false; }
});

// ───────────────────────── boot ─────────────────────────
const page = await openPage('history');
if (page) {
  state.warehouses = page.warehouses;
  const asked = new URLSearchParams(location.search);
  const kinds = Object.entries(KIND_TH).filter(([k]) => k !== 'people' || page.me.company.role === 'admin');
  form.elements.kind.innerHTML = `<option value="">ทุกเรื่อง</option>${kinds.map(([k, text]) => `<option value="${k}">${text}</option>`).join('')}`;
  form.elements.warehouseId.innerHTML = `<option value="">ทุกคลัง</option>${page.warehouses.map((w) => `<option value="${w.id}">${esc(`${w.code} · ${w.name}`)}</option>`).join('')}`;
  const now = Date.now();
  const first = { from: dayOf(now - (DAYS_BACK - 1) * 86_400_000), to: dayOf(now) };
  for (const k of ['q', 'kind', 'warehouseId', 'from', 'to']) form.elements[k].value = asked.get(k) ?? first[k] ?? '';
  if (asked.get('actor')) form.elements.actor.innerHTML += `<option selected>${esc(asked.get('actor'))}</option>`;
  await load();
}
