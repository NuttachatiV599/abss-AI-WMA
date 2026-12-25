// What a file from an ERP must look like, on the API Doc page: per kind, a sample to download, and for admins changing it.

import { $, api, esc, openDialog } from './common.js';
import { can } from './shell.js';

let options, warehouses;

export async function showFormats(list) {
  warehouses = list;
  options = await api('/api/file-settings');
  drawFormats();
}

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
  const dialog = openDialog(`<h2>ไฟล์${kinds[kind].name}</h2><form class="form">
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
  const dialog = openDialog(`<h2>คลังของเอกสาร</h2><form class="form">
    <label>รหัสโรงงาน = รหัสคลัง บรรทัดละหนึ่งคู่ <textarea name="plants" rows="6" placeholder="1000 = ${esc(warehouses[0]?.code ?? 'BKK1')}">${esc(Object.entries(settings.plants).map((p) => p.join(' = ')).join('\n'))}</textarea></label>
    <label>ไฟล์ที่ไม่ระบุคลัง ให้เข้าคลัง ${select('warehouse', [['', 'ไม่รับ'], ...warehouses.map((w) => [w.code, `${w.code} ${w.name}`])], settings.warehouse ?? '')}</label>
    <p class="msg err" role="alert"></p><div class="dialog-actions"><button type="button" class="ghost" data-close>ยกเลิก</button><button>บันทึก</button></div></form>`);
  onSave(dialog, (form) => {
    const pairs = form.plants.value.split('\n').filter((l) => l.trim()).map((l) => {
      const [plant, code, more] = l.split('=').map((s) => s.trim());
      if (!plant || !code || more !== undefined) throw new Error(`อ่านบรรทัด “${l.trim()}” ไม่ได้ เขียนเป็น 1000 = ${warehouses[0]?.code ?? 'BKK1'}`);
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
