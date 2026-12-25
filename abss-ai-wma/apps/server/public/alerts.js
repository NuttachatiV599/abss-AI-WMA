// Everything that is wrong with the stock now, looked at or not: an alert leaves this page only when its cause is gone.

import { KIND_TH, SEVERE, linkOf, placeOf, reasonOf, subjectOf } from './alert-text.js';
import { markSeen, refresh } from './bell.js';
import { $, api, esc, fmt } from './common.js';
import { can, openPage } from './shell.js';

const page = await openPage('alerts');
const say = (text, bad = false) => { $('#msg').className = `msg ${bad ? 'err' : 'ok'}`; $('#msg').textContent = text; };
let found, kind = null; // null: every kind

async function load() {
  found = await api('/api/alerts');
  $('#settings').hidden = false;
  $('#settings').expiryDays.value = found.expiryDays;
  $('#settings').expiryDays.readOnly = !can('products');
  draw();
}

function draw() {
  const { alerts, total, blind } = found;
  const there = Object.keys(KIND_TH).filter((k) => alerts.some((a) => a.kind === k));
  if (!there.includes(kind)) kind = null;
  const button = (k, label, n) => `<button type="button" data-kind="${k ?? ''}" aria-pressed="${k === kind}">${label} ${fmt(n)}</button>`;
  $('#kinds').innerHTML = there.length ? button(null, 'ทั้งหมด', total) + there.map((k) => button(k, KIND_TH[k], alerts.filter((a) => a.kind === k).length)).join('') : '';
  $('#all-seen').hidden = alerts.every((a) => a.seen);
  const rows = alerts.filter((a) => kind === null || a.kind === kind);
  $('#list').innerHTML = rows.length ? `<div class="table-wrap"><table>
    <thead><tr><th>เรื่อง</th><th>สินค้า / ช่อง</th><th>รายละเอียด</th><th>ที่ไหน</th></tr></thead>
    <tbody>${rows.map((a) => `<tr class="${a.seen ? '' : 'unseen'}">
      <td><span class="chip ${SEVERE.has(a.kind) ? 'bad' : ''}">${KIND_TH[a.kind]}</span></td>
      <td><a href="${esc(linkOf(a))}" data-alert="${esc(a.id)}">${esc(subjectOf(a))}</a>${a.name ? `<div class="muted small">${esc(a.name)}</div>` : ''}</td>
      <td>${esc(reasonOf(a))}</td><td class="muted">${esc(placeOf(a))}</td></tr>`).join('')}</tbody></table></div>
    ${total > alerts.length ? `<p class="muted small">แสดง ${fmt(alerts.length)} จาก ${fmt(total)} รายการ เรื่องหนักก่อน</p>` : ''}`
    : '<div class="none"><h2>ไม่มีเรื่องต้องเตือน</h2><p>ไม่มีสินค้าต่ำกว่าขั้นต่ำ ใกล้หมดอายุ หรือช่องที่น้ำหนักเกิน</p></div>';
  $('#blind').innerHTML = [
    blind.noMinimum && `สินค้า ${fmt(blind.noMinimum)} รายการยังไม่ตั้งสต็อกขั้นต่ำ จึงไม่เตือนเมื่อของใกล้หมด ตั้งได้ที่<a href="/products.html">หน้าสินค้า</a> หรือคอลัมน์ “สต็อกขั้นต่ำ” ในไฟล์ Excel`,
    blind.noWeight && `สินค้าในคลัง ${fmt(blind.noWeight)} รายการยังไม่ใส่น้ำหนัก น้ำหนักของช่องที่เก็บสินค้านั้นจึงคิดได้ไม่ครบ`,
  ].filter(Boolean).map((t) => `<li>${t}</li>`).join('');
}

async function seen(ids) {
  await markSeen({ alerts: ids });
  for (const a of found.alerts) if (ids.includes(a.id)) a.seen = true;
  draw();
}

$('#kinds').addEventListener('click', (e) => {
  const chosen = e.target.closest('button');
  if (chosen) { kind = chosen.dataset.kind || null; draw(); }
});
$('#list').addEventListener('click', async (e) => {
  const a = e.target.closest('[data-alert]');
  if (!a) return;
  const mark = seen([a.dataset.alert]).catch(() => {}); // looking further matters more than the mark
  if (e.ctrlKey || e.metaKey || e.shiftKey) return;
  e.preventDefault();
  await mark;
  location.href = a.href;
});
$('#all-seen').addEventListener('click', () => seen(found.alerts.filter((a) => !a.seen).map((a) => a.id)).catch((e) => say(e.message, true)));
$('#settings').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    const { expiryDays } = await api('/api/alert-settings', { method: 'PUT', body: JSON.stringify({ expiryDays: e.target.expiryDays.value }) });
    await load();
    say(`บันทึกแล้ว เตือนก่อนหมดอายุ ${fmt(expiryDays)} วัน`);
    refresh();
  } catch (err) { say(err.message, true); }
});

if (page) load().catch((e) => say(e.message, true));
