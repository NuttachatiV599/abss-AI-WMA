// Keys for outside systems, and whether they can reach us at all. How to call the API is on the API Doc page.

import { $, api, esc } from './common.js';
import { KEY_RIGHTS, RIGHTS, nameOf } from './roles.js';
import { openPage } from './shell.js';

const when = (t) => new Date(t).toLocaleString('th-TH', { dateStyle: 'short', timeStyle: 'short' });
const WHAT = { view: 'สินค้า สต็อกคงเหลือ และรายการเข้าออก', products: 'เพิ่มและแก้สินค้า', orders: 'ส่งใบเบิก แก้ ยกเลิก และดูสถานะกับเลขติดตาม', purchases: 'ส่งใบสั่งซื้อ แก้ ยกเลิก และดูว่ารับแล้วเท่าไร', rfid: 'ส่งผลอ่านแท็กจากเครื่องอ่าน RFID' };
let keys = [];

$('#key-rights').innerHTML = KEY_RIGHTS.map((id) => `<label class="right"><input type="checkbox" name="right" value="${id}" ${id === 'view' ? 'checked' : ''}>
  <span><b>${RIGHTS.find((r) => r.id === id).name}</b><small>${WHAT[id]}</small></span></label>`).join('');

async function loadKeys() {
  keys = await api('/api/keys');
  $('#keys').innerHTML = keys.length ? keys.map((k) => `<div class="key"><div><b>${esc(k.name)}</b> <span class="muted">${esc(k.hint)}…</span>
      <div class="small">${k.rights.map(nameOf).join(', ')}</div>
      <div class="muted small">${k.lastUsedAt ? `ใช้ล่าสุด ${when(k.lastUsedAt)}` : 'ยังไม่เคยใช้'} · สร้าง ${when(k.createdAt)} โดย ${esc(k.createdBy)}</div></div>
      <button type="button" class="danger" data-revoke="${k.id}" aria-label="ยกเลิกคีย์ ${esc(k.name)}">ยกเลิก</button></div>`).join('')
    : '<p class="plain muted">ยังไม่มีคีย์ สร้างหนึ่งคีย์ต่อหนึ่งระบบ จะได้ยกเลิกแยกกันได้</p>';
}
const say = (text, bad = false) => { $('#keys-msg').className = `msg ${bad ? 'err' : 'ok'}`; $('#keys-msg').textContent = text; };

$('#keys').addEventListener('click', async (e) => {
  const key = keys.find((k) => k.id === e.target.dataset.revoke);
  if (!key || !confirm(`ยกเลิกคีย์ “${key.name}”? ระบบนั้นจะเรียกไม่ได้ทันที และเปิดกลับไม่ได้`)) return;
  try {
    await api(`/api/keys/${key.id}`, { method: 'DELETE' });
    await loadKeys();
    say(`ยกเลิกคีย์ “${key.name}” แล้ว`);
  } catch (err) { say(err.message, true); }
});

$('#key-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const form = e.target;
  $('#key-msg').textContent = '';
  form.inert = true;
  try {
    const rights = [...form.querySelectorAll('[name="right"]:checked')].map((b) => b.value);
    showKey(await api('/api/keys', { method: 'POST', body: JSON.stringify({ name: form.name.value, rights }) }));
    form.reset();
    say('');
    await loadKeys();
  } catch (err) { $('#key-msg').textContent = err.message; } finally { form.inert = false; }
});

/** The only time anyone sees the key. */
function showKey({ name, key }) {
  const dialog = document.createElement('dialog');
  dialog.className = 'wide made';
  dialog.innerHTML = `<h2>คีย์ของ ${esc(name)}</h2><p>คัดลอกเก็บไว้ตอนนี้ ปิดหน้าต่างนี้แล้วจะดูไม่ได้อีก ถ้าหายให้ยกเลิกแล้วสร้างใหม่</p>
    <input readonly aria-label="คีย์" value="${esc(key)}"><p class="msg ok" role="status"></p>
    <div class="dialog-actions"><button type="button" class="ghost" data-close>เก็บแล้ว ปิด</button><button type="button" data-copy>คัดลอก</button></div>`;
  const input = dialog.querySelector('input');
  dialog.querySelector('[data-copy]').addEventListener('click', async () => {
    input.select();
    try { await navigator.clipboard.writeText(key); dialog.querySelector('.msg').textContent = 'คัดลอกแล้ว'; } catch { dialog.querySelector('.msg').textContent = 'กด Ctrl+C เพื่อคัดลอก'; }
  });
  dialog.querySelector('[data-close]').addEventListener('click', () => dialog.close());
  dialog.addEventListener('close', () => dialog.remove());
  document.body.append(dialog);
  dialog.showModal();
}

// ───────────────────────── can they reach us? ─────────────────────────
/** Asked the way a stranger would, without our login: Cloudflare Access answers instead of us until /api/v1 is let through. */
async function checkReach() {
  const open = await fetch('/api/v1/health', { credentials: 'omit', redirect: 'manual', cache: 'no-store' })
    .then(async (res) => res.ok && (await res.json()).ok === true).catch(() => false);
  const path = `${location.host}/api/v1`;
  $('#reach').hidden = false;
  $('#reach').innerHTML = open
    ? `<h2>ระบบภายนอกเรียกเข้ามาได้แล้ว <span class="chip open">เปิดอยู่</span></h2><p class="plain">เฉพาะ <code>${esc(path)}</code> และต้องมีคีย์ หน้าอื่นทั้งหมดยังต้อง login เหมือนเดิม</p>`
    : `<h2>ระบบภายนอกยังเรียกเข้ามาไม่ได้ <span class="chip held">ปิดอยู่</span></h2>
      <p class="plain">Cloudflare Access กั้นทั้งเว็บไว้ให้เฉพาะคนที่ login สร้างคีย์รอไว้ได้ และเปิดทางนี้เมื่อพร้อมเชื่อมจริง</p>
      <div class="actions"><a class="button" href="/api-doc.html#access">ดูวิธีเปิด</a><button type="button" class="ghost" id="again">ตรวจอีกครั้ง</button></div>`;
  $('#again')?.addEventListener('click', checkReach);
}

const page = await openPage('connect');
if (page) {
  checkReach();
  loadKeys().catch((e) => say(e.message, true));
}
