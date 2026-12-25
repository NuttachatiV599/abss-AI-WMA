// API Doc: everything someone connecting another system has to read, in one place. The routes come from the API's own
// description, the file formats from the company's settings.

import { $, api, esc } from './common.js';
import { showFormats } from './file-formats.js';
import { openPage } from './shell.js';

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
  $('#toc-routes').innerHTML = [...groups.keys()].map((tag, i) => `<li><a href="#routes-${i}">${esc(tag)}</a></li>`).join('');
  $('#routes').innerHTML = [...groups].map(([tag, routes], i) => `<h3 id="routes-${i}">${esc(tag)}</h3>${routes.map(({ path, method, op }) => `
    <details class="route"><summary><span class="method">${method.toUpperCase()}</span><code>${esc(path)}</code><span>${esc(op.summary)}</span></summary>
      <div class="inside">${op.description ? `<p>${esc(op.description)}</p>` : ''}
        ${table('ใน URL', op.parameters.map((p) => `<tr><td>${esc(p.name)}${p.required ? ' *' : ''}</td><td>${esc(p.description)}${p.schema.example ? ` · เช่น ${esc(p.schema.example)}` : ''}</td></tr>`))}
        ${op.requestBody && shape(op.requestBody) ? table('ที่ส่ง (JSON)', fields(shape(op.requestBody))) : ''}
        ${table('ที่ได้กลับ', fields(shape(op.responses[200])))}</div></details>`).join('')}`).join('');
}

const rfidConfig = (code) => JSON.stringify({
  broker: { url: 'mqtt://broker:1883' }, awm: { url: location.origin, warehouse: code, key: 'awm_…' },
  everyMinutes: 60, readSeconds: 60, outbox: '/data/outbox', readers: [{ code: 'FX9600-1', topic: 'awm/FX9600-1' }],
}, null, 2);
for (const el of document.querySelectorAll('[data-host]')) el.textContent = location.host;
$('#command').textContent = `powershell -ExecutionPolicy Bypass -File C:\\AWM\\awm-files.ps1 -Setup -Url ${location.origin}`;
const page = await openPage('api-doc');
if (page) {
  $('#rfid-config').textContent = rfidConfig(page.warehouse?.code ?? 'BKK1');
  await Promise.all([
    showGuide(page.warehouse).catch((e) => { $('#routes').textContent = e.message; }),
    showFormats(page.warehouses).catch((e) => { $('#format-cards').textContent = e.message; }),
  ]);
  // the browser went to the linked section before what stands above it was drawn
  if (location.hash) document.getElementById(location.hash.slice(1))?.scrollIntoView();
}
