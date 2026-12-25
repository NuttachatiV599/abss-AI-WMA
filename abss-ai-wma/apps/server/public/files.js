// Files from an ERP: what came in, why some were refused, what they must look like, and setting up the sender.

import { markSeen, refresh } from './bell.js';
import { $, api, esc, fmt } from './common.js';
import { can, openPage } from './shell.js';

const page = await openPage('files');
const when = (t) => new Date(t).toLocaleString('th-TH', { dateStyle: 'medium', timeStyle: 'short' });
const say = (text, bad = false) => { $('#msg').className = `msg ${bad ? 'err' : 'ok'}`; $('#msg').textContent = text; };
let files = [], options;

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
      <td>${f.kind ? esc(options.kinds[f.kind].name) : '<span class="muted">ไม่รู้ชนิด</span>'}</td>
      <td><span class="chip ${f.status === 'accepted' ? 'in' : 'out'}">${f.status === 'accepted' ? 'รับแล้ว' : 'ไม่รับ'}</span></td>
      <td>${outcome(f)}</td><td class="muted">${esc(f.sentBy)}</td><td class="muted nowrap">${when(f.receivedAt)}</td></tr>`).join('')}</tbody></table></div>`
    : `<div class="none"><h2>${only && files.length ? 'ไม่มีไฟล์ที่ไม่รับ' : 'ยังไม่มีไฟล์เข้ามา'}</h2><p>${only && files.length ? 'ไฟล์ล่าสุดรับได้ทั้งหมด' : 'ลองกด “ส่งไฟล์เอง” ด้วยไฟล์ตัวอย่างด้านล่างได้ ข้อมูลในไฟล์จะเข้าระบบจริง'}</p></div>`;
}
$('#refused-only').addEventListener('change', drawFiles);
$('#list').addEventListener('click', (e) => { const { file } = e.target.dataset; if (file) openFile(file).catch((err) => say(err.message, true)); });

/** Its problems; opening it is what takes it off the bell. */
async function openFile(id) {
  const file = await api(`/api/files/${encodeURIComponent(id)}`);
  const dialog = makeDialog(`<h2>${esc(file.name)}</h2>
    <p class="muted small">${when(file.receivedAt)} · ส่งโดย ${esc(file.sentBy)}</p>
    ${file.status === 'rejected' ? `<p>ไม่รับทั้งไฟล์ ยังไม่มีอะไรเข้าระบบ แก้ ${fmt(file.problemCount)} จุดนี้แล้วส่งใหม่</p>
    <div class="problems"><table><thead><tr><th class="num">แถว</th><th>ปัญหา</th></tr></thead><tbody>${file.problems.map((p) => `<tr><td class="num">${p.row ?? 'ทั้งไฟล์'}</td><td>${esc(p.text)}</td></tr>`).join('')}</tbody></table></div>
    ${file.problemCount > file.problems.length ? `<p class="muted small">แสดง ${file.problems.length} จาก ${fmt(file.problemCount)} จุด</p>` : ''}` : `<p>รับแล้ว ${outcome(file)}</p>`}
    <div class="dialog-actions"><button type="button" data-close>ปิด</button></div>`);
  dialog.addEventListener('close', () => { if (new URLSearchParams(location.search).has('file')) history.replaceState(null, '', location.pathname); });
  if (file.status === 'rejected' && !file.seen) {
    await markSeen([file.id]);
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

// ───────────────────────── what they must look like ─────────────────────────
function drawFormats() {
  const { settings, kinds, separators, encodings } = options;
  const change = (what) => (can('people') ? `<button type="button" class="ghost" data-edit="${what}">แก้</button>` : '');
  const plants = Object.entries(settings.plants);
  $('#format-cards').innerHTML = Object.entries(kinds).map(([kind, { name, fields }]) => {
    const f = settings.formats[kind];
    return `<article class="card format ${f.on ? '' : 'off'}"><h3>${name}${f.on ? '' : ' <span class="chip">ปิดรับ</span>'}</h3>
      <div class="pattern">${esc(f.prefix)}*.${f.extension}</div>
      <div class="muted small">คั่นด้วย ${esc(separators[f.separator])} · ${esc(encodings[f.encoding])} · ตัวเลขแบบ ${f.decimal === '.' ? '1,234.5' : '1.234,5'}</div>
      <ul>${fields.filter((x) => f.columns[x.id]).map((x) => `<li><code>${esc(f.columns[x.id])}</code><span>${esc(x.name)}${x.required ? ' *' : ''}</span></li>`).join('')}</ul>
      <div class="actions"><button type="button" class="ghost" data-sample="${kind}">ไฟล์ตัวอย่าง</button>${change(kind)}</div></article>`;
  }).join('') + `<article class="card format"><h3>คลังของเอกสาร</h3>
      <ul>${plants.map(([plant, code]) => `<li><code>${esc(plant)}</code><span>คลัง ${esc(code)}</span></li>`).join('')}<li><span>ไฟล์ไม่ระบุ</span><span>${settings.warehouse ? `คลัง ${esc(settings.warehouse)}` : 'ไม่รับ'}</span></li></ul>
      ${plants.length ? '' : '<p class="muted small">ถ้าไฟล์ใช้รหัสโรงงานของ SAP ให้จับคู่กับรหัสคลังที่นี่</p>'}
      <div class="actions">${change('plants')}</div></article>`;
}
$('#format-cards').addEventListener('click', (e) => {
  const { sample, edit } = e.target.dataset;
  if (sample) saveSample(sample);
  if (edit) (edit === 'plants' ? editPlants : editFormat)(edit);
});

function saveSample(kind) {
  const { settings, kinds } = options;
  const f = settings.formats[kind];
  const fields = kinds[kind].fields.filter((x) => f.columns[x.id]);
  const lines = [fields.map((x) => f.columns[x.id]), ...[0, 1].map((i) => fields.map((x) => x.samples[i]))].map((l) => l.join(f.separator));
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([lines.join('\r\n'), '\r\n'], { type: 'text/plain' }));
  a.download = `${f.prefix}_SAMPLE.${f.extension}`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

const select = (name, choices, value) => `<select name="${name}">${choices.map(([v, label]) => `<option value="${esc(v)}" ${v === value ? 'selected' : ''}>${esc(label)}</option>`).join('')}</select>`;
function editFormat(kind) {
  const { settings, kinds, extensions, separators, encodings } = options;
  const f = settings.formats[kind];
  const dialog = makeDialog(`<h2>ไฟล์${kinds[kind].name}</h2><form class="form">
    <label class="check"><input type="checkbox" name="on" ${f.on ? 'checked' : ''}> รับไฟล์แบบนี้</label>
    <div class="row"><label>ชื่อไฟล์ขึ้นต้นด้วย <input name="prefix" required maxlength="30" value="${esc(f.prefix)}"></label><label>นามสกุล ${select('extension', extensions.map((x) => [x, `.${x}`]), f.extension)}</label></div>
    <div class="row three"><label>ตัวคั่นคอลัมน์ ${select('separator', Object.entries(separators), f.separator)}</label><label>รหัสตัวอักษร ${select('encoding', Object.entries(encodings), f.encoding)}</label>
      <label>ตัวเลข ${select('decimal', [['.', '1,234.5'], [',', '1.234,5']], f.decimal)}</label></div>
    <p class="plain muted small">หัวคอลัมน์ในไฟล์ เว้นว่างถ้าไฟล์ไม่มี ช่องที่มี * ต้องมี</p>
    <div class="columns-form">${kinds[kind].fields.map((x) => `<span id="f-${x.id}">${esc(x.name)}${x.required ? ' *' : ''}</span><input name="column-${x.id}" aria-labelledby="f-${x.id}" maxlength="60" ${x.required ? 'required' : ''} placeholder="${x.sap}" value="${esc(f.columns[x.id] ?? '')}">`).join('')}</div>
    <p class="msg err" role="alert"></p><div class="dialog-actions"><button type="button" class="ghost" data-close>ยกเลิก</button><button>บันทึก</button></div></form>`);
  onSave(dialog, (form) => {
    const next = structuredClone(settings);
    next.formats[kind] = {
      on: form.on.checked, ...Object.fromEntries(['prefix', 'extension', 'separator', 'encoding', 'decimal'].map((n) => [n, form[n].value])),
      columns: Object.fromEntries(kinds[kind].fields.map((x) => [x.id, form[`column-${x.id}`].value])),
    };
    return next;
  });
}
function editPlants() {
  const { settings } = options;
  const dialog = makeDialog(`<h2>คลังของเอกสาร</h2><form class="form">
    <label>รหัสโรงงาน = รหัสคลัง บรรทัดละหนึ่งคู่ <textarea name="plants" rows="6" placeholder="1000 = ${esc(page.warehouses[0]?.code ?? 'BKK1')}">${esc(Object.entries(settings.plants).map((p) => p.join(' = ')).join('\n'))}</textarea></label>
    <label>ไฟล์ที่ไม่ระบุคลัง ให้เข้าคลัง ${select('warehouse', [['', 'ไม่รับ'], ...page.warehouses.map((w) => [w.code, `${w.code} ${w.name}`])], settings.warehouse ?? '')}</label>
    <p class="msg err" role="alert"></p><div class="dialog-actions"><button type="button" class="ghost" data-close>ยกเลิก</button><button>บันทึก</button></div></form>`);
  onSave(dialog, (form) => {
    const pairs = form.plants.value.split('\n').filter((l) => l.trim()).map((l) => {
      const [plant, code, more] = l.split('=').map((s) => s.trim());
      if (!plant || !code || more !== undefined) throw new Error(`อ่านบรรทัด “${l.trim()}” ไม่ได้ เขียนเป็น 1000 = ${page.warehouses[0]?.code ?? 'BKK1'}`);
      return [plant, code];
    });
    return { ...settings, plants: Object.fromEntries(pairs), warehouse: form.warehouse.value };
  });
}
function onSave(dialog, read) {
  dialog.querySelector('form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const form = e.target;
    form.inert = true;
    try {
      options = await api('/api/file-settings', { method: 'PUT', body: JSON.stringify(read(form)) });
      drawFormats();
      dialog.close();
    } catch (err) { dialog.querySelector('.msg').textContent = err.message; }
    form.inert = false;
  });
}
function makeDialog(html) {
  const dialog = document.createElement('dialog');
  dialog.className = 'wide';
  dialog.innerHTML = html;
  dialog.querySelector('[data-close]').addEventListener('click', () => dialog.close());
  dialog.addEventListener('close', () => dialog.remove());
  document.body.append(dialog);
  dialog.showModal();
  return dialog;
}

if (page) {
  $('#command').textContent = `powershell -ExecutionPolicy Bypass -File C:\\AWM\\awm-files.ps1 -Setup -Url ${location.origin}`;
  try {
    options = await api('/api/file-settings');
    drawFormats();
    await loadFiles();
    const asked = new URLSearchParams(location.search).get('file');
    if (asked) await openFile(asked);
  } catch (e) { say(e.message, true); }
}
