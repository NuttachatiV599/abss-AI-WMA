// Who may use the company, with which role and which rights of their own; and for a platform admin, every company.

import { $, api, esc } from './common.js';
import { RIGHTS, ROLES, ROLE_TH, defaultsOf, nameOf, rightsOf } from './roles.js';
import { openPage, showMe } from './shell.js';

let me = null;
let members = [];

const roleOptions = (current) => ROLES.map((r) => `<option value="${r}" ${r === current ? 'selected' : ''}>${ROLE_TH[r]}</option>`).join('');
const when = (t) => (t ? new Date(t).toLocaleString('th-TH', { dateStyle: 'short', timeStyle: 'short' }) : 'ยังไม่เคย');
const memberOf = (el) => members.find((m) => m.user_id === el.closest('tr')?.dataset.id);
const isCustom = (m) => m.allow.length + m.deny.length > 0;

$('#rights').innerHTML = `<thead><tr><th>ทำอะไรได้</th>${ROLES.map((r) => `<th>${ROLE_TH[r]}</th>`).join('')}</tr></thead><tbody>
  ${RIGHTS.map(({ id, name, what }) => `<tr><td><b>${name}</b><div class="muted small">${what}</div></td>${ROLES.map((r) => (defaultsOf(r).includes(id) ? '<td class="can">✓<span class="hidden-text">ได้</span></td>' : '<td class="cannot">–<span class="hidden-text">ไม่ได้</span></td>')).join('')}</tr>`).join('')}</tbody>`;

const ownRights = (m) => [m.allow.length && `เพิ่ม ${m.allow.map(nameOf).join(', ')}`, m.deny.length && `ตัด ${m.deny.map(nameOf).join(', ')}`].filter(Boolean).join(' · ');

async function loadPeople() {
  const msg = $('#members-msg');
  $('#people-company').textContent = me.company.name;
  try {
    members = await api('/api/members');
    $('#members').innerHTML = `<thead><tr><th>อีเมล</th><th>บทบาท</th><th></th></tr></thead><tbody>
      ${members.map((m) => `<tr data-id="${m.user_id}">
        <td>${esc(m.email)}${m.email === me.email ? ' <span class="muted">(คุณ)</span>' : ''}
          <div class="muted small">${m.display_name ? `${esc(m.display_name)} · ` : ''}เข้าล่าสุด ${when(m.last_seen_at)}</div>
          ${isCustom(m) ? `<div class="small own-rights"><span class="chip">ปรับเอง</span> ${esc(ownRights(m))}</div>` : ''}</td>
        <td><select aria-label="บทบาทของ ${esc(m.email)}">${roleOptions(m.role)}</select></td>
        <td class="do"><button type="button" class="ghost" data-rights aria-label="ปรับสิทธิ์ของ ${esc(m.email)}">ปรับสิทธิ์</button>
          <button type="button" class="danger" data-remove aria-label="นำ ${esc(m.email)} ออกจากบริษัท">นำออก</button></td></tr>`).join('')}</tbody>`;
  } catch (e) { msg.className = 'msg err'; msg.textContent = e.message; }
  $('#companies').hidden = !me.isPlatformAdmin;
  if (me.isPlatformAdmin) loadCompanies();
}

const save = (member) => api('/api/members', { method: 'PUT', body: JSON.stringify(member) });

$('#members').addEventListener('change', async (e) => {
  const m = memberOf(e.target);
  const role = e.target.value;
  if (isCustom(m) && !confirm(`${m.email} มีสิทธิ์ที่ปรับเองอยู่ เปลี่ยนเป็น${ROLE_TH[role]}แล้วจะเริ่มจากค่าเริ่มต้นของบทบาทใหม่`)) { e.target.value = m.role; return; }
  await memberAction(() => save({ email: m.email, role }), `เปลี่ยน ${m.email} เป็น${ROLE_TH[role]}แล้ว`);
});
$('#members').addEventListener('click', async (e) => {
  const m = memberOf(e.target);
  if ('rights' in e.target.dataset) return openRights(m);
  if (!('remove' in e.target.dataset) || !confirm(`นำ ${m.email} ออกจากบริษัท?`)) return;
  await memberAction(() => api(`/api/members/${m.user_id}`, { method: 'DELETE' }), `นำ ${m.email} ออกแล้ว`);
});
$('#member-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = Object.fromEntries(new FormData(e.target));
  const ok = await memberAction(() => save(f), `บันทึก ${f.email} เป็น${ROLE_TH[f.role]}แล้ว`);
  if (ok) e.target.reset();
});
async function memberAction(call, done) {
  const msg = $('#members-msg');
  try {
    await call();
    await refreshMe();
    await loadPeople();
    msg.className = 'msg ok'; msg.textContent = done;
    return true;
  } catch (err) {
    msg.className = 'msg err'; msg.textContent = err.message;
    await loadPeople();
    return false;
  }
}
/** An admin may have changed themselves: the menu follows at once. */
async function refreshMe() {
  me = await api('/api/me');
  if (me.company) showMe(me);
}

// ───────────────────────── one person's rights ─────────────────────────
/** Check boxes that start from the person's rights now. Another role ticks its own defaults; the dialog always says what differs from them. */
function openRights(m) {
  const dialog = document.createElement('dialog');
  dialog.className = 'wide rights-dialog';
  dialog.innerHTML = `<form class="form">
    <h2>สิทธิ์ของ ${esc(m.display_name || m.email)}</h2>
    <label>บทบาท (ค่าเริ่มต้น) <select name="role">${roleOptions(m.role)}</select></label>
    ${[...new Set(RIGHTS.map((r) => r.group))].map((group) => `<fieldset><legend>${group}</legend>${RIGHTS.filter((r) => r.group === group).map((r) => `
      <label class="right"><input type="checkbox" name="right" value="${r.id}" ${r.locked ? 'disabled' : ''}>
        <span><b>${r.name}</b> <span class="chip" hidden></span><small>${r.what}</small></span></label>`).join('')}</fieldset>`).join('')}
    <p class="msg err" role="alert"></p>
    <div class="dialog-actions"><button type="button" class="ghost template" data-default>กลับไปใช้ค่าเริ่มต้น</button><button type="button" class="ghost" data-close>ยกเลิก</button><button>บันทึก</button></div>
  </form>`;
  const form = dialog.querySelector('form');
  const boxes = [...form.querySelectorAll('[name="right"]')];
  const mark = () => {
    const usual = defaultsOf(form.role.value);
    for (const box of boxes) {
      const chip = box.closest('label').querySelector('.chip');
      chip.hidden = box.checked === usual.includes(box.value);
      chip.className = `chip ${box.checked ? 'added' : 'taken'}`;
      chip.textContent = box.checked ? 'เพิ่ม' : 'ตัดออก';
    }
    form.querySelector('[data-default]').disabled = boxes.every((b) => b.checked === usual.includes(b.value));
  };
  const tick = (rights) => { for (const box of boxes) box.checked = rights.includes(box.value); mark(); };
  tick(rightsOf(m));
  form.addEventListener('change', (e) => (e.target === form.role ? tick(defaultsOf(form.role.value)) : mark()));
  form.querySelector('[data-default]').addEventListener('click', () => tick(defaultsOf(form.role.value)));
  form.querySelector('[data-close]').addEventListener('click', () => dialog.close());
  dialog.addEventListener('close', () => dialog.remove());
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    form.inert = true;
    try {
      await save({ email: m.email, role: form.role.value, rights: boxes.filter((b) => b.checked).map((b) => b.value) });
    } catch (err) {
      form.querySelector('.msg').textContent = err.message;
      return;
    } finally { form.inert = false; }
    dialog.close();
    await memberAction(async () => {}, `บันทึกสิทธิ์ของ ${m.email} แล้ว มีผลเมื่อเปิดหน้าถัดไป`);
  });
  document.body.append(dialog);
  dialog.showModal();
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
    await refreshMe();
  } catch (err) { msg.className = 'msg err'; msg.textContent = err.message; }
});

const page = await openPage('people');
if (page) {
  me = page.me;
  $('#member-form').role.innerHTML = roleOptions('operator');
  loadPeople();
}
