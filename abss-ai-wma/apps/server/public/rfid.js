// RFID: what the antennas read against what the system says. Nothing here changes stock: a difference becomes a count sheet.

import { $, api, esc, fmt, openDialog } from './common.js';
import { can, openPage } from './shell.js';

const page = await openPage('rfid');
const url = (path = '') => `/api/warehouses/${page.warehouse.id}/rfid${path}`;
const send = (method, path, body) => api(path, { method, ...(body ? { body: JSON.stringify(body) } : {}) });
const when = (t) => new Date(t).toLocaleString('th-TH', { dateStyle: 'medium', timeStyle: 'short' });
const say = (text, bad = false) => { $('#msg').className = `msg ${bad ? 'err' : 'ok'}`; $('#msg').innerHTML = text; };
const COUNTED = { item: 'นับชิ้น', pallet: 'นับพาเลท' };
const STATUS = { ok: ['อ่านได้', 'good'], silent: ['ไม่ตอบ', 'bad'], refused: ['เริ่มอ่านไม่ได้', 'bad'] };
let data, round, products = [];

async function load() {
  data = await api(url());
  round = data.latest;
  drawRound();
  drawReaders();
  drawUnknown();
  await loadTags();
}

// ───────────────────────── one round ─────────────────────────
const isDifferent = (a) => !a.unsure && a.lines.some((l) => l.expected !== l.seen);
const zoneOf = (code) => data.places.zones.find((z) => code.startsWith(`${z}-`));
/** "โซน F1" when it is all of it, else the cells. */
function nameOfArea(cells) {
  const zone = zoneOf(cells[0]);
  if (cells.length > 1 && zone && cells.length === data.places.cells.filter((c) => zoneOf(c) === zone).length && cells.every((c) => zoneOf(c) === zone)) return `โซน ${zone} (${fmt(cells.length)} ช่อง)`;
  return cells.length > 4 ? `${cells.slice(0, 3).join(', ')} และอีก ${fmt(cells.length - 3)} ช่อง` : cells.join(', ');
}
const unitOf = (a, l) => (a.tagged === 'pallet' ? 'พาเลท' : l.uom);
function gap(l) {
  const n = l.seen - l.expected;
  return n === 0 ? '<span class="chip good">ตรง</span>' : `<span class="chip bad">${n < 0 ? 'ขาด' : 'เกิน'} ${fmt(Math.abs(n))}</span>`;
}
const areaTable = (areas) => `<div class="table-wrap"><table><thead><tr><th>บริเวณ</th><th>สินค้า</th><th class="num">ในระบบ</th><th class="num">อ่านได้</th><th>ผล</th></tr></thead><tbody>${areas.map((a) => {
  const where = `<td title="${esc(a.cells.join(', '))}"><b>${esc(nameOfArea(a.cells))}</b></td>`;
  if (a.unsure) return `<tr>${where}<td class="muted">${esc(a.unsure)}</td><td></td><td></td><td><span class="chip held">อ่านไม่ครบ</span></td></tr>`;
  if (a.lines.length === 0) return `<tr>${where}<td class="muted">ว่าง</td><td></td><td></td><td><span class="chip good">ตรง</span></td></tr>`;
  return a.lines.map((l) => `<tr>${where}<td>${esc(l.sku)} <span class="muted">${esc(l.name)}${l.lotNo ? ` · Lot ${esc(l.lotNo)}` : ''}</span></td>
    <td class="num" data-label="ในระบบ">${fmt(l.expected)} ${esc(unitOf(a, l))}</td><td class="num" data-label="อ่านได้">${fmt(l.seen)} ${esc(unitOf(a, l))}</td><td>${gap(l)}</td></tr>`).join('');
}).join('')}</tbody></table></div>`;

function drawRound() {
  if (!round) {
    $('#result').innerHTML = `<h2>ยังไม่มีผลอ่าน</h2><p class="plain muted">เพิ่มเครื่องอ่านและบอกว่าเสาแต่ละต้นเห็นช่องไหน ลงทะเบียนแท็ก แล้ว<a href="/api-doc.html#rfid">ต่อเครื่องอ่านเข้าระบบ</a> ระหว่างที่ยังไม่มีเครื่อง ใช้เครื่องอ่านจำลองแทนได้</p>`;
    return;
  }
  const [different, unsure, agree] = [round.areas.filter(isDifferent), round.areas.filter((a) => a.unsure), round.areas.filter((a) => !a.unsure && !isDifferent(a))];
  $('#result').innerHTML = `<header class="head"><h2>${different.length ? `ไม่ตรง ${fmt(different.length)} บริเวณ` : unsure.length || !round.areas.length ? 'ยังสรุปไม่ได้ครบ' : 'ตรงกับระบบทั้งหมด'}</h2>
      <div><select id="which" aria-label="รอบที่อ่าน">${data.rounds.map((r) => `<option value="${r.id}" ${r.id === round.id ? 'selected' : ''}>${when(r.endedAt)}${r.different ? ` · ไม่ตรง ${fmt(r.different)}` : ''}</option>`).join('')}</select>
      ${different.length && can('count_manage') ? '<button type="button" id="count">เปิดใบนับบริเวณที่ไม่ตรง</button>' : ''}</div></header>
    <div class="tally"><span><b>${fmt(round.tags)}</b> แท็กที่อ่านได้</span>${round.unknown ? `<span class="warned"><b>${fmt(round.unknown)}</b> ยังไม่ลงทะเบียน</span>` : ''}
      ${round.unplaced ? `<span class="warned"><b>${fmt(round.unplaced)}</b> อ่านจากเสาที่ยังไม่บอกว่าเห็นช่องไหน</span>` : ''}
      ${round.readers.map((r) => `<span>${esc(r.code)} <span class="chip ${STATUS[r.status][1]}">${STATUS[r.status][0]}</span></span>`).join('')}</div>
    ${different.length || unsure.length ? areaTable([...different, ...unsure]) : ''}
    ${agree.length ? `<details class="agree" ${different.length || unsure.length ? '' : 'open'}><summary>ตรงกับระบบ ${fmt(agree.length)} บริเวณ</summary>${areaTable(agree)}</details>` : ''}
    ${round.areas.length ? '' : '<p class="plain muted">เสาของเครื่องอ่านในรอบนี้ยังไม่ได้ตั้งว่าเห็นช่องไหน กด “แก้ไข” ที่เครื่องอ่านด้านล่าง</p>'}`;
}
$('#result').addEventListener('change', async (e) => {
  if (e.target.id !== 'which') return;
  try { round = await api(url(`/rounds/${e.target.value}`)); drawRound(); } catch (err) { say(esc(err.message), true); }
});
$('#result').addEventListener('click', async (e) => {
  if (e.target.id !== 'count') return;
  e.target.disabled = true;
  try {
    const codes = [...new Set(round.areas.filter(isDifferent).flatMap((a) => a.cells))];
    const { no } = await send('POST', `/api/warehouses/${page.warehouse.id}/counts`, { codes, note: `RFID ไม่ตรง ${when(round.endedAt)}` });
    say(`เปิดใบนับ COUNT-${fmt(no)} แล้ว ${fmt(codes.length)} ช่อง <a href="/counts.html?warehouse=${page.warehouse.id}">ไปหน้านับสต็อก</a>`);
  } catch (err) { say(esc(err.message), true); e.target.disabled = false; }
});

// ───────────────────────── readers ─────────────────────────
function drawReaders() {
  $('#readers').innerHTML = data.readers.map((r) => `<div class="reader"><div><b>${esc(r.code)}</b>
      ${r.status ? `<span class="chip ${STATUS[r.status][1]}">${STATUS[r.status][0]}</span> <span class="muted small">รอบล่าสุด ${when(r.seenAt)}</span>` : '<span class="chip">ยังไม่เคยส่งผล</span>'}
      <ul class="ports">${portsOf(r).map((p) => `<li class="${r.antennas[p.port] === 'disconnected' ? 'loose' : p.covers.length ? '' : 'bare'}">เสา ${p.port} ${p.covers.length ? `${esc(p.covers.join(', '))} · ${COUNTED[p.tagged]}` : 'ยังไม่ได้ตั้ง'}${r.antennas[p.port] === 'disconnected' ? ' · หลุด' : ''}</li>`).join('')}</ul></div>
      <button type="button" class="ghost" data-reader="${r.id}" aria-label="แก้ไข ${esc(r.code)}">แก้ไข</button></div>`).join('')
    || '<p class="plain muted">ยังไม่มีเครื่องอ่าน เครื่องที่ส่งผลเข้ามาจะขึ้นที่นี่เอง หรือเพิ่มรอไว้ก่อนได้</p>';
}
/** The ports people set, and those the reader says have an antenna. */
function portsOf(r) {
  const set = new Set(r.ports.map((p) => p.port));
  const more = Object.keys(r.antennas).filter((p) => r.antennas[p] === 'connected' && !set.has(Number(p))).map((p) => ({ port: Number(p), covers: [], tagged: 'item' }));
  return [...r.ports, ...more].sort((a, b) => a.port - b.port);
}
$('#add-reader').addEventListener('click', () => openReader());
$('#readers').addEventListener('click', (e) => { const r = data.readers.find((x) => x.id === e.target.dataset.reader); if (r) openReader(r); });

function openReader(r = null) {
  const row = (p) => `<div class="port-row"><input data-k="port" type="number" min="1" max="64" required aria-label="เลขเสา" value="${p.port}">
    <input data-k="covers" list="places" aria-label="โซนหรือช่องที่เสา ${p.port} เห็น" placeholder="เช่น F1 หรือ S1-01-01, S1-01-02" value="${esc(p.covers.join(', '))}">
    <select data-k="tagged" aria-label="แท็กติดที่">${Object.entries({ item: 'แท็กที่ชิ้น', pallet: 'แท็กที่พาเลท' }).map(([v, t]) => `<option value="${v}" ${v === p.tagged ? 'selected' : ''}>${t}</option>`).join('')}</select>
    <button type="button" data-drop aria-label="ลบเสานี้">×</button></div>`;
  const ports = r ? portsOf(r) : [1, 2, 3, 4].map((port) => ({ port, covers: [], tagged: 'item' }));
  const dialog = openDialog(`<h2>${r ? `เครื่องอ่าน ${esc(r.code)}` : 'เพิ่มเครื่องอ่าน'}</h2><form class="form">
    <label>ชื่อเครื่อง ตรงกับ code ในไฟล์ตั้งค่าของตัวรับ MQTT <input name="code" required maxlength="40" pattern="[A-Za-z0-9][A-Za-z0-9._\\-]*" placeholder="FX9600-1" value="${esc(r?.code ?? '')}"></label>
    <div class="port-row port-heads"><span>เสา</span><span>เห็นโซนหรือช่องไหน คั่นด้วย ,</span><span>นับจาก</span></div>
    <div class="port-rows">${ports.map(row).join('')}</div><div><button type="button" class="ghost" data-more>+ เพิ่มเสา</button></div>
    <p class="plain muted small">เสาที่เห็นช่องร่วมกันจะถูกเทียบเป็นบริเวณเดียว เช่น เสา 8 ต้นเหนือโซนพื้น ใส่รหัสโซนเดียวกันทุกต้น</p>
    <datalist id="places">${[...data.places.zones, ...data.places.cells].map((c) => `<option value="${esc(c)}">`).join('')}</datalist>
    <p class="msg err" role="alert"></p>
    <div class="dialog-actions">${r ? '<button type="button" class="danger" data-delete>ลบเครื่องนี้</button>' : ''}<button type="button" class="ghost" data-close>ยกเลิก</button><button>บันทึก</button></div></form>`);
  const rows = dialog.querySelector('.port-rows');
  const fail = (err) => { dialog.querySelector('.msg').textContent = err.message; };
  dialog.addEventListener('click', async (e) => {
    if (e.target.matches('[data-drop]')) e.target.parentElement.remove();
    if (e.target.matches('[data-more]')) {
      const last = Math.max(0, ...[...rows.querySelectorAll('[data-k="port"]')].map((i) => Number(i.value)));
      rows.insertAdjacentHTML('beforeend', row({ port: last + 1, covers: [], tagged: rows.lastElementChild?.querySelector('select').value ?? 'item' }));
    }
    if (e.target.matches('[data-delete]') && confirm(`ลบเครื่องอ่าน ${r.code}? ผลรอบเก่ายังอยู่`)) {
      try { await send('DELETE', url(`/readers/${r.id}`)); dialog.close(); await load(); } catch (err) { fail(err); }
    }
  });
  dialog.querySelector('form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const value = (el, k) => el.querySelector(`[data-k="${k}"]`).value;
    const body = { code: e.target.code.value, ports: [...rows.children].map((el) => ({ port: Number(value(el, 'port')), covers: value(el, 'covers').split(/[,\s]+/).filter(Boolean), tagged: value(el, 'tagged') })) };
    try { await send(r ? 'PUT' : 'POST', url(r ? `/readers/${r.id}` : '/readers'), body); dialog.close(); await load(); say('บันทึกแล้ว ใช้ตั้งแต่รอบถัดไป'); } catch (err) { fail(err); }
  });
}

// ───────────────────────── tags ─────────────────────────
const lastSeen = (t) => (t.seenAt ? `${esc(t.reader)} เสา ${t.port} · ${when(t.seenAt)}` : 'ยังไม่เคยอ่านได้');

function drawUnknown() {
  $('#unknown').hidden = data.unknown.length === 0;
  $('#unknown').innerHTML = `<header class="head"><h2>อ่านเจอแต่ยังไม่ลงทะเบียน <span class="muted">${fmt(data.unknown.length)} แท็กล่าสุด</span></h2><div><button type="button" class="ghost" data-all>เลือกทั้งหมด</button><button type="button" data-register>ลงทะเบียนที่เลือก</button></div></header>
    <div class="table-wrap"><table><tbody>${data.unknown.map((t) => `<tr><td><label class="check"><input type="checkbox" value="${t.epc}"> <span class="epc">${t.epc}</span></label></td><td class="muted">${lastSeen(t)}</td></tr>`).join('')}</tbody></table></div>`;
}
$('#unknown').addEventListener('click', (e) => {
  const boxes = [...$('#unknown').querySelectorAll('input')];
  if (e.target.matches('[data-all]')) for (const b of boxes) b.checked = true;
  if (e.target.matches('[data-register]')) openTags(boxes.filter((b) => b.checked).map((b) => b.value));
});

async function loadTags() {
  const asked = $('#tag-search').value;
  const { total, tags } = await api(`/api/rfid/tags?q=${encodeURIComponent(asked)}`);
  if (asked !== $('#tag-search').value) return;
  $('#tag-count').textContent = `${fmt(total)} แท็ก`;
  $('#tags').innerHTML = tags.length ? `<div class="table-wrap"><table><thead><tr><th>รหัสแท็ก</th><th>สินค้า</th><th>ติดที่</th><th>อ่านได้ล่าสุด</th><th></th></tr></thead><tbody>${tags.map((t) => `<tr><td class="epc">${t.epc}</td>
      <td>${esc(t.sku)} <span class="muted">${esc(t.name)}${t.lotNo ? ` · Lot ${esc(t.lotNo)}` : ''}</span></td><td class="nowrap">${t.qty === null ? 'พาเลท' : `${fmt(t.qty)} ${esc(t.uom)}`}</td><td class="muted">${lastSeen(t)}</td>
      <td><button type="button" class="link small" data-remove="${t.epc}" aria-label="ลบแท็ก ${t.epc}">ลบ</button></td></tr>`).join('')}</tbody></table></div>${total > tags.length ? `<p class="muted small">แสดง ${fmt(tags.length)} แท็กล่าสุด พิมพ์ค้นหาเพื่อดูตัวอื่น</p>` : ''}`
    : `<p class="plain muted">${asked ? 'ไม่พบแท็กที่ค้นหา' : 'ยังไม่มีแท็ก วางรายการรหัสแท็กได้ครั้งละ 2,000 ตัว'}</p>`;
}
let typing;
$('#tag-search').addEventListener('input', () => { clearTimeout(typing); typing = setTimeout(() => loadTags().catch((e) => say(esc(e.message), true)), 300); });
$('#tags').addEventListener('click', async (e) => {
  const epc = e.target.dataset.remove;
  if (!epc || !confirm(`ลบแท็ก ${epc}?`)) return;
  try { await send('POST', '/api/rfid/tags/remove', { epcs: [epc] }); await load(); } catch (err) { say(esc(err.message), true); }
});
$('#add-tags').addEventListener('click', () => openTags([]));

function openTags(epcs) {
  const dialog = openDialog(`<h2>ลงทะเบียนแท็ก</h2><form class="form">
    <label>รหัสแท็ก (EPC) บรรทัดละตัว วางจาก Excel หรือไฟล์ของเครื่องพิมพ์แท็กได้ <textarea name="epcs" required spellcheck="false">${epcs.join('\n')}</textarea></label>
    <label>สินค้า <input name="sku" required list="skus" autocomplete="off" placeholder="SKU"></label>
    <datalist id="skus">${products.map((p) => `<option value="${esc(p.sku)}">${esc(p.name)}</option>`).join('')}</datalist>
    <fieldset class="kinds"><label><input type="radio" name="kind" value="item" checked> ติดที่ชิ้น</label><label><input type="radio" name="kind" value="pallet"> ติดที่พาเลท</label></fieldset>
    <div class="row"><label>Lot <input name="lotNo" maxlength="40"></label><label data-qty><span>หนึ่งแท็กแทนกี่หน่วยนับหลัก</span> <input name="qty" type="number" min="0.001" step="any" value="1"></label></div>
    <p class="plain muted small">แท็กที่เคยลงทะเบียนแล้วจะย้ายมาเป็นสินค้านี้</p><p class="msg err" role="alert"></p>
    <div class="dialog-actions"><button type="button" class="ghost" data-close>ยกเลิก</button><button>ลงทะเบียน</button></div></form>`);
  const form = dialog.querySelector('form');
  form.addEventListener('change', () => { dialog.querySelector('[data-qty]').hidden = form.kind.value === 'pallet'; });
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const body = { epcs: form.epcs.value.split(/[\s,;]+/).filter(Boolean), sku: form.sku.value, lotNo: form.lotNo.value, qty: form.qty.value, pallet: form.kind.value === 'pallet' };
    try {
      const { created, changed } = await send('POST', '/api/rfid/tags', body);
      dialog.close();
      await load();
      say(`ลงทะเบียน ${fmt(created)} แท็ก${changed ? ` เปลี่ยนของเดิม ${fmt(changed)}` : ''} ใช้ตั้งแต่รอบถัดไป`);
    } catch (err) { dialog.querySelector('.msg').textContent = err.message; }
  });
}

if (page?.warehouse) {
  load().catch((e) => say(esc(e.message), true));
  api('/api/products').then((list) => { products = list; }).catch(() => {}); // the SKU can be typed without it
}
