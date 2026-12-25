// Keys for outside systems, whether they can reach us at all, and how to call the API (read from its own description).

import { $, api, esc } from './common.js';
import { KEY_RIGHTS, RIGHTS, nameOf } from './roles.js';
import { openPage } from './shell.js';

const when = (t) => new Date(t).toLocaleString('th-TH', { dateStyle: 'short', timeStyle: 'short' });
const WHAT = { view: 'สินค้า สต็อกคงเหลือ และรายการเข้าออก', products: 'เพิ่มและแก้สินค้า', orders: 'ส่งใบเบิก แก้ ยกเลิก และดูสถานะกับเลขติดตาม', purchases: 'ส่งใบสั่งซื้อ แก้ ยกเลิก และดูว่ารับแล้วเท่าไร' };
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
      <ol><li>เปิด <a href="https://one.dash.cloudflare.com/" target="_blank" rel="noopener noreferrer">Cloudflare Zero Trust</a> ไปที่ Access แล้ว Applications กด Add an application เลือก Self-hosted</li>
        <li>ใส่โดเมน <code>${esc(location.host)}</code> สองรายการ ช่อง Path ใส่ <code>api/v1</code> และ <code>api/v1/*</code></li>
        <li>เพิ่ม Policy ให้ Action เป็น Bypass และ Include เป็น Everyone แล้วบันทึก</li></ol>
      <button type="button" class="ghost" id="again">ตรวจอีกครั้ง</button>`;
  $('#again')?.addEventListener('click', checkReach);
}

// ───────────────────────── the guide ─────────────────────────
const TYPE = { string: 'ข้อความ', number: 'ตัวเลข', boolean: 'true / false', array: 'รายการ', object: 'กลุ่ม' };
let schemas = {};
const solve = (s) => (s.$ref ? schemas[s.$ref.split('/').at(-1)] : s);
/** Every field of a body or an answer, one row each: lines[].sku */
function fields(schema, path = '') {
  const s = solve(schema);
  if (s.type === 'array') return fields(s.items, `${path}[]`);
  return Object.entries(s.properties ?? {}).flatMap(([name, given]) => {
    const f = solve(given), at = path ? `${path}.${name}` : name;
    const about = [f.description, f.enum && !f.description?.includes(f.enum[0]) && f.enum.join(', '), f.example !== undefined && `เช่น ${f.example}`].filter(Boolean).join(' · ');
    return [`<tr><td>${esc(at)}${s.required?.includes(name) ? ' *' : ''}</td><td class="muted">${TYPE[f.type] ?? ''}</td><td>${esc(about)}</td></tr>`, ...fields(f, at)];
  });
}
const table = (title, rows) => (rows.length ? `<h4>${title}</h4><table><tbody>${rows.join('')}</tbody></table>` : '');
const shape = (part) => part.content['application/json']?.schema;

async function showGuide(warehouse) {
  const doc = await api('/api/v1/openapi.json');
  schemas = doc.components.schemas;
  const code = warehouse?.code ?? 'BKK1';
  $('#example').textContent = [
    '# ส่งออเดอร์เข้าคลัง', `curl -X POST ${location.origin}/api/v1/warehouses/${code}/orders \\`, "  -H 'Authorization: Bearer awm_…' -H 'Content-Type: application/json' \\",
    `  -d '{"ref":"SO-0001","shipTo":{"name":"ร้านตัวอย่าง"},"lines":[{"sku":"SKU1","qty":2}]}'`, '',
    '# ดูสต็อกคงเหลือ', `curl ${location.origin}/api/v1/warehouses/${code}/stock -H 'Authorization: Bearer awm_…'`].join('\n');
  const groups = new Map();
  for (const [path, methods] of Object.entries(doc.paths)) {
    for (const [method, op] of Object.entries(methods)) groups.set(op.tags[0], [...(groups.get(op.tags[0]) ?? []), { path, method, op }]);
  }
  $('#routes').innerHTML = [...groups].map(([tag, routes]) => `<h3>${esc(tag)}</h3>${routes.map(({ path, method, op }) => `
    <details class="route"><summary><span class="method">${method.toUpperCase()}</span><code>${esc(path)}</code><span>${esc(op.summary)}</span></summary>
      <div class="inside">${op.description ? `<p>${esc(op.description)}</p>` : ''}
        ${table('ใน URL', op.parameters.map((p) => `<tr><td>${esc(p.name)}${p.required ? ' *' : ''}</td><td>${esc(p.description)}${p.schema.example ? ` · เช่น ${esc(p.schema.example)}` : ''}</td></tr>`))}
        ${op.requestBody && shape(op.requestBody) ? table('ที่ส่ง (JSON)', fields(shape(op.requestBody))) : ''}
        ${table('ที่ได้กลับ', fields(shape(op.responses[200])))}</div></details>`).join('')}`).join('');
}

const page = await openPage('connect');
if (page) {
  checkReach();
  loadKeys().catch((e) => say(e.message, true));
  showGuide(page.warehouse).catch((e) => { $('#routes').textContent = e.message; });
}
