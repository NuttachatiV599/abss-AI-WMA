// The bell in the top bar of every page: files that were refused and that this person has not looked at yet.
// Opening one (files.js) takes it off; the red number is what is left.

import { $, api, esc, fmt } from './common.js';

const BELL = '<path d="M6 9.5a6 6 0 0 1 12 0c0 5 2 6.5 2 6.5H4s2-1.5 2-6.5M10 19.5a2.2 2.2 0 0 0 4 0"/>';
const EVERY = 2 * 60_000;
const AWAY = 10 * 60_000;
let shown = { count: 0, items: [] };

/** Its place in the bar, before anyone is signed in. */
export function drawBell() {
  $('.bar').insertAdjacentHTML('beforeend', `<div class="bell" data-need="files">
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
    if (e.target.closest('[data-all]')) return void markSeen(shown.items.map((i) => i.id)).catch(() => {});
    const a = e.target.closest('a');
    if (!a || e.ctrlKey || e.metaKey || e.shiftKey) return;
    e.preventDefault();
    try { await beforeLeave(); } catch { return; } // the page says why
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
export async function markSeen(ids) {
  show(await api('/api/notifications/seen', { method: 'POST', body: JSON.stringify({ ids }) }));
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
function draw() {
  const { count, items } = shown;
  $('#alerts').innerHTML = `<header><h2>ไฟล์ที่ไม่รับ${count ? ` ${fmt(count)} รายการ` : ''}</h2>${count ? '<button type="button" data-all>ดูแล้วทั้งหมด</button>' : ''}</header>
    ${count ? `<ul>${items.map((i) => `<li><a href="/files.html?file=${i.id}"><b>${esc(i.name)}</b>
      <span class="why">${i.problem.row ? `แถว ${i.problem.row}: ` : ''}${esc(i.problem.text)}${i.problemCount > 1 ? ` และอีก ${fmt(i.problemCount - 1)} จุด` : ''}</span>
      <span class="muted small">${when(i.receivedAt)}</span></a></li>`).join('')}</ul>` : '<p class="nothing">ไม่มีรายการที่ยังไม่ได้ดู</p>'}
    <footer><a href="/files.html">ดูไฟล์ทั้งหมด</a></footer>`;
}
