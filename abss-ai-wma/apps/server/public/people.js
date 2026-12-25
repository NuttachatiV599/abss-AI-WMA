// Who may use the company, with which role; and for a platform admin, every company.

import { $, api, esc, ROLES, ROLE_TH } from './common.js';
import { RIGHTS } from './roles.js';
import { openPage, showMe } from './shell.js';

let me = null;

const roleOptions = (current) => ROLES.map((r) => `<option value="${r}" ${r === current ? 'selected' : ''}>${ROLE_TH[r]}</option>`).join('');
const when = (t) => (t ? new Date(t).toLocaleString('th-TH', { dateStyle: 'short', timeStyle: 'short' }) : 'ยังไม่เคย');

$('#rights').innerHTML = `<thead><tr><th>ทำอะไรได้</th>${ROLES.map((r) => `<th>${ROLE_TH[r]}</th>`).join('')}</tr></thead><tbody>
  ${RIGHTS.map(({ what, role }) => `<tr><td>${what}</td>${ROLES.map((r) => (ROLES.indexOf(r) >= ROLES.indexOf(role) ? '<td class="can">✓<span class="hidden-text">ได้</span></td>' : '<td class="cannot">–<span class="hidden-text">ไม่ได้</span></td>')).join('')}</tr>`).join('')}</tbody>`;

async function loadPeople() {
  const msg = $('#members-msg');
  $('#people-company').textContent = me.company.name;
  $('#member-form').role.innerHTML = roleOptions('operator');
  try {
    const members = await api('/api/members');
    $('#members').innerHTML = `<thead><tr><th>อีเมล</th><th>บทบาท</th><th></th></tr></thead><tbody>
      ${members.map((m) => `<tr data-email="${esc(m.email)}" data-id="${m.user_id}">
        <td>${esc(m.email)}${m.email === me.email ? ' <span class="muted">(คุณ)</span>' : ''}
          <div class="muted small">${m.display_name ? `${esc(m.display_name)} · ` : ''}เข้าล่าสุด ${when(m.last_seen_at)}</div></td>
        <td><select aria-label="บทบาท">${roleOptions(m.role)}</select></td>
        <td><button type="button" title="นำออกจากบริษัท">นำออก</button></td></tr>`).join('')}</tbody>`;
  } catch (e) { msg.className = 'msg err'; msg.textContent = e.message; }
  $('#companies').hidden = !me.isPlatformAdmin;
  if (me.isPlatformAdmin) loadCompanies();
}

$('#members').addEventListener('change', async (e) => {
  const tr = e.target.closest('tr');
  await memberAction(() => api('/api/members', { method: 'PUT', body: JSON.stringify({ email: tr.dataset.email, role: e.target.value }) }),
    `เปลี่ยน ${tr.dataset.email} เป็น ${ROLE_TH[e.target.value]} แล้ว`);
});
$('#members').addEventListener('click', async (e) => {
  if (e.target.tagName !== 'BUTTON') return;
  const tr = e.target.closest('tr');
  if (!confirm(`นำ ${tr.dataset.email} ออกจากบริษัท?`)) return;
  await memberAction(() => api(`/api/members/${tr.dataset.id}`, { method: 'DELETE' }), `นำ ${tr.dataset.email} ออกแล้ว`);
});
$('#member-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = Object.fromEntries(new FormData(e.target));
  const ok = await memberAction(() => api('/api/members', { method: 'PUT', body: JSON.stringify(f) }), `บันทึก ${f.email} เป็น ${ROLE_TH[f.role]} แล้ว`);
  if (ok) e.target.reset();
});
async function memberAction(call, done) {
  const msg = $('#members-msg');
  try {
    await call();
    await loadPeople();
    msg.className = 'msg ok'; msg.textContent = done;
    return true;
  } catch (err) {
    msg.className = 'msg err'; msg.textContent = err.message;
    await loadPeople();
    return false;
  }
}

async function loadCompanies() {
  const list = await api('/api/companies');
  $('#company-list').innerHTML = `<thead><tr><th>รหัส</th><th>ชื่อ</th><th class="num">ผู้ใช้</th></tr></thead><tbody>
    ${list.map((t) => `<tr><td>${esc(t.code)}</td><td>${esc(t.name)}</td><td class="num">${t.members}</td></tr>`).join('')}</tbody>`;
}
$('#company-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const msg = $('#company-msg');
  const f = Object.fromEntries(new FormData(e.target));
  try {
    await api('/api/companies', { method: 'POST', body: JSON.stringify(f) });
    msg.className = 'msg ok'; msg.textContent = `สร้าง ${f.code.toUpperCase()} แล้ว: สลับบริษัทได้ที่เมนูด้านซ้าย`;
    e.target.reset();
    await loadCompanies();
    me = await api('/api/me');
    showMe(me);
  } catch (err) { msg.className = 'msg err'; msg.textContent = err.message; }
});

const page = await openPage('people');
if (page) {
  me = page.me;
  loadPeople();
}
