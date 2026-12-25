// The page for when the system is down: the day's stock file, the paper to work with, and a search that needs no network.
// With the system it shows the stock of this moment; without it, the copy this device kept (offline-copy.js).

import { $, api, esc } from './common.js';
import { amount, byProduct, EXPORT_COLUMNS, exportRows, notToPick, SHEETS, today, when } from './backup-sheets.js';
import { fetchCopy, savedCopies } from './offline-copy.js';
import { openPage } from './shell.js';
import { writeXlsx } from './spreadsheet.js';

const PATIENCE = 8000;
const FOUND_SHOWN = 30;
const state = { copy: null, page: null }; // page: who is signed in and where; null without the system
const say = (text, kind = 'err') => { $('#msg').className = `msg ${kind}`; $('#msg').textContent = text; };
const zone = () => state.copy.warehouse.timezone;

// ───────────────────────── the copy being shown ─────────────────────────
function show(copy) {
  state.copy = copy;
  $('#as-of').innerHTML = `${esc(copy.warehouse.code)} ณ <b>${esc(when(copy.takenAt, zone()))}</b><br>${amount(copy.stock.length)} รายการ`;
  showExport(copy.lastExport);
  for (const [id, { count, unit }] of Object.entries(SHEETS)) if (count) $(`#kinds [data-count="${id}"]`).textContent = `${amount(count(copy))} ${unit}`;
  $('#work').hidden = false;
  drawSheets();
  drawFound();
}
function showExport(last) {
  const el = $('#last-export');
  const done = last && today(zone(), new Date(last.at)) === today(zone());
  el.className = `small ${done ? 'muted' : 'due'}`;
  el.textContent = `${done ? '' : 'วันนี้ยังไม่ได้ดาวน์โหลด · '}${last ? `ล่าสุด ${when(last.at, zone())} โดย ${last.actor}` : 'ยังไม่เคยดาวน์โหลด'}`;
}

/** The stock of this moment, if the system answers; else what is on the screen stays. */
async function refresh() {
  if (!state.page) return;
  try { show(await fetchCopy(state.page.me.company, state.page.warehouse, AbortSignal.timeout(PATIENCE))); } catch (e) {
    say(`ดึงสต็อกล่าสุดไม่ได้ ใช้ข้อมูล ณ ${when(state.copy.takenAt, zone())}`);
  }
}

// ───────────────────────── the day's file ─────────────────────────
$('#download').addEventListener('click', async (e) => {
  e.target.disabled = true;
  try {
    say('');
    await refresh();
    const { copy, page } = state;
    const stamp = new Date(copy.takenAt).toLocaleString('sv-SE', { timeZone: zone(), dateStyle: 'short', timeStyle: 'short' }).replace(' ', '-').replace(':', '');
    const a = Object.assign(document.createElement('a'), {
      href: URL.createObjectURL(writeXlsx('สต็อก', EXPORT_COLUMNS, exportRows(copy))), download: `AWM-stock-${copy.warehouse.code}-${stamp}.xlsx`,
    });
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 60_000);
    if (page) showExport(await api(`/api/warehouses/${copy.warehouse.id}/backup/exported`, { method: 'POST', body: JSON.stringify({ takenAt: copy.takenAt }) }));
  } catch (err) { say(err.message); } finally { e.target.disabled = false; }
});

// ───────────────────────── paper ─────────────────────────
const form = $('#choices');
$('#kinds').innerHTML = Object.entries(SHEETS).map(([id, { name, count }]) => `<label><input type="checkbox" name="${id}" checked> <span>${name}${count ? ` <small class="muted" data-count="${id}"></small>` : ''}</span>
  ${id === 'form' ? '<span class="copies"><input name="copies" type="number" min="1" max="50" value="3" aria-label="จำนวนแผ่นของแบบฟอร์ม"> แผ่น</span>' : ''}</label>`).join('');
function drawSheets() {
  const copies = Math.min(50, Math.max(1, Math.trunc(Number(form.elements.copies.value)) || 1));
  $('#sheets').innerHTML = Object.entries(SHEETS).filter(([id]) => form.elements[id].checked)
    .map(([id, { draw }]) => draw(state.copy).repeat(id === 'form' ? copies : 1)).join('');
}
form.addEventListener('input', drawSheets);
form.addEventListener('submit', async (e) => { e.preventDefault(); say(''); await refresh(); print(); });

// ───────────────────────── finding goods ─────────────────────────
function drawFound() {
  const q = $('#find').value.trim().toLowerCase();
  if (!q) { $('#found').innerHTML = ''; return; }
  const day = today(zone());
  const has = (v) => v?.toLowerCase().includes(q);
  const hits = byProduct(state.copy).flatMap((p) => p.stock.filter((s) => has(p.sku) || has(p.name) || has(s.lotNo) || has(s.code)).map((s) => ({ p, s })));
  $('#found').innerHTML = hits.length === 0 ? '<p class="muted">ไม่พบในสำเนานี้</p>' : `<ul>${hits.slice(0, FOUND_SHOWN).map(({ p, s }) => {
    const why = notToPick(s, day);
    return `<li><div><b class="mono">${esc(s.code)}</b> <span>${esc(p.name)}</span>
      <small class="muted">${esc([p.sku, s.lotNo && `Lot ${s.lotNo}`, `รับ ${s.receivedDate}`, s.expiryDate && `หมดอายุ ${s.expiryDate}`].filter(Boolean).join(' · '))}</small>
      ${why ? `<small class="due">ห้ามหยิบ: ${esc(why)}</small>` : ''}</div><b class="num">${amount(s.qty)} ${esc(p.uom)}</b></li>`; }).join('')}</ul>
    ${hits.length > FOUND_SHOWN ? `<p class="muted small">แสดง ${FOUND_SHOWN} จาก ${amount(hits.length)} รายการ พิมพ์ให้เจาะจงขึ้น</p>` : ''}`;
}
$('#find').addEventListener('input', drawFound);

// ───────────────────────── boot ─────────────────────────
async function withoutSystem() {
  const copies = await savedCopies();
  const banner = $('#offline');
  banner.hidden = false;
  banner.innerHTML = `<div><b>ติดต่อระบบไม่ได้</b><p>${copies.length ? 'กำลังใช้สำเนาที่เก็บไว้ในเครื่องนี้ ของที่ขยับหลังเวลานี้ยังไม่อยู่ในสำเนา' : 'เครื่องนี้ยังไม่มีสำเนาสต็อก ลองเครื่องอื่นที่ใช้ AWM อยู่ หรือเปิดไฟล์ Excel ล่าสุด'}</p></div>
    ${copies.length > 1 ? `<select aria-label="สำเนา">${copies.map((c, i) => `<option value="${i}">${esc(`${c.company.name} · ${c.warehouse.code} · ${when(c.takenAt, c.warehouse.timezone)}`)}</option>`).join('')}</select>` : ''}
    <button type="button" class="ghost">ลองเชื่อมต่อใหม่</button>`;
  banner.querySelector('button').addEventListener('click', () => location.reload());
  banner.querySelector('select')?.addEventListener('change', (e) => show(copies[e.target.value]));
  if (copies.length) show(copies[0]);
}
async function start(page) {
  if (!page.warehouse) return say('บริษัทนี้ยังไม่มีคลังสินค้า');
  try {
    const copy = await fetchCopy(page.me.company, page.warehouse, AbortSignal.timeout(PATIENCE));
    state.page = page;
    show(copy);
  } catch (e) {
    if (e.status && e.status < 500) return say(e.message);
    await withoutSystem();
  }
}
const page = await openPage('backup', { onUnreachable: withoutSystem });
if (page) await start(page);
