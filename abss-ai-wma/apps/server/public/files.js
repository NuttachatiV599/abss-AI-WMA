// Files from an ERP: what came in, and why some were refused. What they must look like is on the API Doc page.

import { markSeen, refresh } from './bell.js';
import { $, api, esc, fmt, openDialog } from './common.js';
import { openPage } from './shell.js';

const page = await openPage('files');
const when = (t) => new Date(t).toLocaleString('th-TH', { dateStyle: 'medium', timeStyle: 'short' });
const say = (text, bad = false) => { $('#msg').className = `msg ${bad ? 'err' : 'ok'}`; $('#msg').textContent = text; };
let files = [], kinds;

// ───────────────────────── what came ─────────────────────────
const UNIT = { products: 'รายการ', purchases: 'ใบ', orders: 'ใบ' };
const outcome = (f) => (f.status === 'rejected' ? `ผิด ${fmt(f.problemCount)} จุด`
  : [['เพิ่ม', f.created], ['แก้', f.updated], ['เหมือนเดิม', f.unchanged]].filter(([, n]) => n).map(([w, n]) => `${w} ${fmt(n)}`).join(' · ') + ` ${UNIT[f.kind]}`);

async function loadFiles() {
  ({ files } = await api('/api/files'));
  drawFiles();
}
function drawFiles() {
  const only = $('#refused-only').checked;
  const rows = files.filter((f) => !only || f.status === 'rejected');
  $('#list').innerHTML = rows.length ? `<div class="table-wrap"><table>
    <thead><tr><th>ไฟล์</th><th>ชนิด</th><th>ผล</th><th></th><th>ส่งโดย</th><th>เวลา</th></tr></thead>
    <tbody>${rows.map((f) => `<tr class="${f.status === 'rejected' && !f.seen ? 'unseen' : ''}">
      <td>${f.status === 'rejected' ? `<button type="button" class="link" data-file="${f.id}">${esc(f.name)}</button>` : `<b>${esc(f.name)}</b>`}</td>
      <td>${f.kind ? esc(kinds[f.kind].name) : '<span class="muted">ไม่รู้ชนิด</span>'}</td>
      <td><span class="chip ${f.status === 'accepted' ? 'in' : 'out'}">${f.status === 'accepted' ? 'รับแล้ว' : 'ไม่รับ'}</span></td>
      <td>${outcome(f)}</td><td class="muted">${esc(f.sentBy)}</td><td class="muted nowrap">${when(f.receivedAt)}</td></tr>`).join('')}</tbody></table></div>`
    : `<div class="none"><h2>${only && files.length ? 'ไม่มีไฟล์ที่ไม่รับ' : 'ยังไม่มีไฟล์เข้ามา'}</h2><p>${only && files.length ? 'ไฟล์ล่าสุดรับได้ทั้งหมด' : 'ลองกด “ส่งไฟล์เอง” ด้วย<a href="/api-doc.html#files">ไฟล์ตัวอย่าง</a>ได้ ข้อมูลในไฟล์จะเข้าระบบจริง'}</p></div>`;
}
$('#refused-only').addEventListener('change', drawFiles);
$('#list').addEventListener('click', (e) => { const { file } = e.target.dataset; if (file) openFile(file).catch((err) => say(err.message, true)); });

/** Its problems; opening it is what takes it off the bell. */
async function openFile(id) {
  const file = await api(`/api/files/${encodeURIComponent(id)}`);
  const dialog = openDialog(`<h2>${esc(file.name)}</h2>
    <p class="muted small">${when(file.receivedAt)} · ส่งโดย ${esc(file.sentBy)}</p>
    ${file.status === 'rejected' ? `<p>ไม่รับทั้งไฟล์ ยังไม่มีอะไรเข้าระบบ แก้ ${fmt(file.problemCount)} จุดนี้แล้วส่งใหม่</p>
    <div class="problems"><table><thead><tr><th class="num">แถว</th><th>ปัญหา</th></tr></thead><tbody>${file.problems.map((p) => `<tr><td class="num">${p.row ?? 'ทั้งไฟล์'}</td><td>${esc(p.text)}</td></tr>`).join('')}</tbody></table></div>
    ${file.problemCount > file.problems.length ? `<p class="muted small">แสดง ${file.problems.length} จาก ${fmt(file.problemCount)} จุด</p>` : ''}` : `<p>รับแล้ว ${outcome(file)}</p>`}
    <div class="dialog-actions"><button type="button" data-close>ปิด</button></div>`);
  dialog.addEventListener('close', () => { if (new URLSearchParams(location.search).has('file')) history.replaceState(null, '', location.pathname); });
  if (file.status === 'rejected' && !file.seen) {
    await markSeen({ files: [file.id] });
    const row = files.find((f) => f.id === file.id);
    if (row) { row.seen = true; drawFiles(); }
  }
}

$('#send').addEventListener('click', () => $('#pick').click());
$('#pick').addEventListener('change', async (e) => {
  const chosen = [...e.target.files];
  $('#send').disabled = true;
  try {
    const answers = [];
    for (const file of chosen) {
      say(`กำลังส่ง ${file.name}`);
      const big = file.size > 2 * 1024 * 1024; // refused by its size; no need to carry it there
      answers.push(await api(`/api/files?name=${encodeURIComponent(file.name)}${big ? `&size=${file.size}` : ''}`, { method: 'POST', body: big ? undefined : file }));
    }
    const bad = answers.filter((a) => a.status === 'rejected');
    say(bad.length ? `ไม่รับ ${bad.map((a) => a.name).join(', ')}` : answers.map((a) => `${a.name} ${a.repeated ? 'รับไปแล้วก่อนหน้านี้' : `รับแล้ว ${outcome(a)}`}`).join(', '), bad.length > 0);
    if (chosen.length === 1 && bad.length) await openFile(bad[0].id);
    refresh();
  } catch (err) { say(err.message, true); }
  $('#send').disabled = false;
  e.target.value = '';
  loadFiles().catch((err) => say(err.message, true));
});

if (page) {
  try {
    ({ kinds } = await api('/api/file-settings'));
    await loadFiles();
    const asked = new URLSearchParams(location.search).get('file');
    if (asked) await openFile(asked);
  } catch (e) { say(e.message, true); }
}
