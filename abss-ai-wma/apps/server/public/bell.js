// The bell in the top bar of every page: refused files and stock alerts that this person has not looked at yet.
// Opening one takes it off; the red number is what is left.

import { KIND_TH, SEVERE, linkOf, placeOf, reasonOf, subjectOf } from './alert-text.js';
import { $, api, esc, fmt } from './common.js';

const BELL = '<path d="M6 9.5a6 6 0 0 1 12 0c0 5 2 6.5 2 6.5H4s2-1.5 2-6.5M10 19.5a2.2 2.2 0 0 0 4 0"/>';
const EVERY = 2 * 60_000;
const AWAY = 10 * 60_000;
let shown = { count: 0, files: [], alerts: [] };

/** Its place in the bar, before anyone is signed in. */
export function drawBell() {
  $('.bar').insertAdjacentHTML('beforeend', `<div class="bell" data-need="files alerts">
    <button type="button" class="icon-button" aria-haspopup="true" aria-expanded="false" aria-controls="alerts"><svg class="icon" viewBox="0 0 24 24" aria-hidden="true">${BELL}</svg><span class="count" hidden></span></button>
    <div class="alerts" id="alerts" hidden></div></div>`);
  name();
}

/** `beforeLeave` as in openPage: the page finishes its saving before a click here leads away. */
export function startBell(beforeLeave) {
  const button = $('.bell > button'), list = $('#alerts');
  const open = (yes) => { list.hidden = !yes; button.setAttribute('aria-expanded', String(yes)); if (yes) draw(); };
  button.addEventListener('click', () => { open(list.hidden); if (!list.hidden) refresh(); });
  document.addEventListener('click', (e) => { if (!e.composedPath().includes($('.bell'))) open(false); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !list.hidden) { open(false); button.focus(); } });
  list.addEventListener('click', async (e) => {
    if (e.target.closest('[data-all]')) return void markSeen({ files: shown.files.map((f) => f.id), alerts: shown.alerts.map((a) => a.id) }).catch(() => {});
    const a = e.target.closest('a');
    if (!a) return;
    const seen = a.dataset.alert && markSeen({ alerts: [a.dataset.alert] }).catch(() => {}); // a file is seen once its problems are open
    if (e.ctrlKey || e.metaKey || e.shiftKey) return;
    e.preventDefault();
    try { await beforeLeave(); } catch { return; } // the page says why
    await seen;
    location.href = a.href;
  });

  // Asks only while someone is at the screen: a page left open all night must not keep the database awake.
  let active = Date.now(), asked = Date.now();
  const ask = () => {
    if (document.hidden || Date.now() - active > AWAY || Date.now() - asked < EVERY) return;
    asked = Date.now();
    refresh();
  };
  for (const type of ['pointerdown', 'pointermove', 'keydown', 'scroll']) document.addEventListener(type, () => { active = Date.now(); }, { passive: true, capture: true });
  document.addEventListener('visibilitychange', () => { if (!document.hidden) { active = Date.now(); ask(); } });
  setInterval(ask, 30_000);
  refresh();
}

/** Asks again; without an answer the last number stays. */
export async function refresh() {
  try { show(await api('/api/notifications')); } catch { /* the page itself says when the system is down */ }
}
/** `seen`: ids of `files`, of `alerts`, or both. */
export async function markSeen(seen) {
  show(await api('/api/notifications/seen', { method: 'POST', body: JSON.stringify(seen) }));
}

function show(answer) {
  shown = answer;
  const badge = $('.bell .count');
  badge.hidden = answer.count === 0;
  badge.textContent = answer.count > 99 ? '99+' : answer.count;
  name();
  if (!$('#alerts').hidden) draw();
}
function name() {
  const label = shown.count ? `การแจ้งเตือน ยังไม่ได้ดู ${shown.count} รายการ` : 'การแจ้งเตือน';
  $('.bell > button').setAttribute('aria-label', label);
  $('.bell > button').title = label;
}

const when = (t) => new Date(t).toLocaleString('th-TH', { dateStyle: 'medium', timeStyle: 'short' });
const fileItem = (f) => `<li><a href="/files.html?file=${f.id}"><b>${esc(f.name)}</b>
  <span class="why bad">ไม่รับไฟล์ ${f.problem.row ? `แถว ${f.problem.row}: ` : ''}${esc(f.problem.text)}${f.problemCount > 1 ? ` และอีก ${fmt(f.problemCount - 1)} จุด` : ''}</span>
  <span class="muted small">${when(f.receivedAt)}</span></a></li>`;
const alertItem = (a) => `<li><a href="${esc(linkOf(a))}" data-alert="${esc(a.id)}"><b>${esc(subjectOf(a))}${a.name ? ` <span class="of-product">${esc(a.name)}</span>` : ''}</b>
  <span class="why ${SEVERE.has(a.kind) ? 'bad' : ''}">${KIND_TH[a.kind]} · ${esc(reasonOf(a))}</span>
  <span class="muted small">${esc(placeOf(a))}</span></a></li>`;
function draw() {
  const { count, files, alerts } = shown;
  $('#alerts').innerHTML = `<header><h2>การแจ้งเตือน${count ? ` ${fmt(count)} รายการ` : ''}</h2>${count ? '<button type="button" data-all>ดูแล้วทั้งหมด</button>' : ''}</header>
    ${count ? `<ul>${files.map(fileItem).join('')}${alerts.map(alertItem).join('')}</ul>` : '<p class="nothing">ไม่มีรายการที่ยังไม่ได้ดู</p>'}
    <footer><a href="/alerts.html" data-need="alerts">แจ้งเตือนสต็อกทั้งหมด</a><a href="/files.html" data-need="files">ไฟล์ทั้งหมด</a></footer>`;
}
