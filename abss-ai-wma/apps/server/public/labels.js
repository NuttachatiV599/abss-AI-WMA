// The page that prints location labels: choose the rows and the kind of label, see the sheets, print them.
// The code on a label is the Location code and nothing else, which is what the phone page and hand scanners read.

import { $, api, esc, fmt } from './common.js';
import { cellText, drawSheets, LIMITS, PAPERS, SIZES } from './label.js';
import { openPage } from './shell.js';

const VENDOR = '/vendor/zxing';
const FORMATS = {
  qr: { format: 'QRCode', options: 'ecLevel=Q' }, // still reads with a quarter of it worn off
  code128: { format: 'Code128' },
};
const HINTS = {
  a4: 'ในหน้าต่างพิมพ์ เลือก A4 แนวตั้ง และขนาดจริง 100% แล้วตัดตามเส้นประ',
  roll: 'ในหน้าต่างพิมพ์ เลือกเครื่องพิมพ์ฉลาก ตั้งขนาดกระดาษให้ตรงกับป้าย และขนาดจริง 100%',
};
const CHOICES_KEY = 'awm.labels'; // the printer stays the same from day to day
const form = $('#choices');
const state = { warehouse: null, locations: [], zoneNames: new Map(), floorRacks: new Set() };

const rowKey = (l) => `${l.zone_code}.${l.row_no}`;
const say = (text) => { $('#msg').className = 'msg err'; $('#msg').innerHTML = text; };

// ───────────────────────── which cells ─────────────────────────
function drawRows() {
  const zones = new Map();
  for (const l of state.locations) {
    if (!zones.has(l.zone_code)) zones.set(l.zone_code, new Map());
    const rows = zones.get(l.zone_code);
    rows.set(l.row_no, (rows.get(l.row_no) ?? 0) + 1);
  }
  $('#rows').innerHTML = [...zones].map(([zone, rows]) => `<fieldset>
    <label><input type="checkbox" data-zone checked> <b>โซน ${esc(zone)}</b> ${esc(state.zoneNames.get(zone))}</label>
    <div class="chips">${[...rows].map(([row, count]) => `<label><input type="checkbox" value="${esc(zone)}.${row}" checked> แถว ${row} <span class="muted">${fmt(count)}</span></label>`).join('')}</div>
  </fieldset>`).join('');
}
function markZones() {
  for (const zone of document.querySelectorAll('#rows fieldset')) {
    const rows = [...zone.querySelectorAll('.chips input')], ticked = rows.filter((r) => r.checked).length;
    Object.assign(zone.querySelector('[data-zone]'), { checked: ticked === rows.length, indeterminate: ticked > 0 && ticked < rows.length });
  }
}
/** Typed codes choose by themselves; without them the ticked rows do. */
function chosen() {
  const words = form.codes.value.toUpperCase().split(/[\s,]+/).filter(Boolean);
  if (words.length > 0) return state.locations.filter((l) => words.some((w) => l.code.startsWith(w)));
  const rows = new Set([...document.querySelectorAll('#rows .chips input:checked')].map((i) => i.value));
  return state.locations.filter((l) => rows.has(rowKey(l)));
}

// ───────────────────────── what kind of label ─────────────────────────
function restoreChoices() {
  let saved = {};
  try { saved = JSON.parse(localStorage.getItem(CHOICES_KEY)) ?? {}; } catch { /* start from the defaults */ }
  form.paper.innerHTML = Object.entries(PAPERS).map(([id, p]) => `<option value="${id}">${p.name}</option>`).join('');
  form.size.innerHTML = `${SIZES.map((s) => `<option value="${s}">${s.replace('x', ' × ')} มม.</option>`).join('')}<option value="custom">กำหนดเอง</option>`;
  for (const side of ['width', 'height']) [form.elements[side].min, form.elements[side].max] = LIMITS[side];
  const defaults = { paper: 'a4', size: SIZES[0], kind: 'qr', width: 100, height: 50 };
  for (const [name, value] of Object.entries(defaults)) {
    form.elements[name].value = saved[name] ?? value;
    if (!form.elements[name].value) form.elements[name].value = value; // a choice that no longer exists
  }
}
function readChoices() {
  const [paper, size, kind, width, height] = ['paper', 'size', 'kind', 'width', 'height'].map((n) => form.elements[n].value);
  localStorage.setItem(CHOICES_KEY, JSON.stringify({ paper, size, kind, width, height }));
  const [w, h] = size === 'custom' ? [Number(width), Number(height)] : size.split('x').map(Number);
  return { paper, kind, width: w, height: h };
}

// ───────────────────────── drawing ─────────────────────────
let encoder = null;
function loadEncoder() {
  encoder ??= import(`${VENDOR}/es/writer/index.js`).then(async (zxing) => {
    await zxing.prepareZXingModule({ overrides: { locateFile: () => `${VENDOR}/writer/zxing_writer.wasm` }, fireImmediately: true });
    return zxing;
  }).catch((e) => { encoder = null; throw new Error('โหลดตัวสร้างโค้ดไม่ได้ ตรวจสัญญาณ แล้วโหลดหน้าใหม่', { cause: e }); });
  return encoder;
}
const symbols = new Map();
async function encode(code, kind) {
  const key = `${kind} ${code}`;
  if (!symbols.has(key)) {
    const { symbol, error } = await (await loadEncoder()).writeBarcode(code, FORMATS[kind]);
    if (error) throw new Error(`สร้างโค้ดของ ${code} ไม่ได้ (${error})`);
    symbols.set(key, symbol);
  }
  return symbols.get(key);
}

const FONT = '600 100px "IBM Plex Sans Thai"';
const widths = new Map();
function measure(text) {
  if (!widths.has(text)) {
    measure.pen ??= document.createElement('canvas').getContext('2d');
    measure.pen.font = FONT;
    widths.set(text, measure.pen.measureText(text).width / 100);
  }
  return widths.get(text);
}

/** The paper the browser prints on. `@page` cannot read CSS variables, so its rule is written here. */
function setPaper({ width, height }) {
  setPaper.style ??= document.head.appendChild(document.createElement('style'));
  setPaper.style.textContent = `@page { size: ${width}mm ${height}mm; margin: 0; } .sheets { --paper-width: ${width}mm; --paper-height: ${height}mm; }`;
}

let latest = 0;
async function draw() {
  const turn = ++latest;
  const choices = readChoices();
  $('#custom').hidden = form.size.value !== 'custom';
  $('#rows').inert = form.codes.value.trim() !== '';
  $('#hint').textContent = HINTS[choices.paper];
  $('#print').disabled = true; // until the sheets on the screen match the choices
  try {
    const labels = [];
    for (const l of chosen()) {
      const about = { warehouse: state.warehouse, zoneName: state.zoneNames.get(l.zone_code), isFloor: state.floorRacks.has(l.rack_id) };
      labels.push({ cell: cellText(l, about), symbol: await encode(l.code, choices.kind) });
    }
    if (turn !== latest) return; // something else was chosen meanwhile
    const { sheet, sheets } = drawSheets(labels, choices, measure);
    setPaper(sheet);
    $('#sheets').style.setProperty('--shown', choices.paper === 'a4' ? '480px' : '320px');
    $('#sheets').innerHTML = sheets.join('');
    $('#count').className = '';
    $('#count').textContent = labels.length === 0 ? 'ยังไม่ได้เลือกช่อง' : `${fmt(labels.length)} ป้าย${choices.paper === 'a4' ? ` · ${fmt(sheets.length)} แผ่น` : ''}`;
    $('#print').disabled = labels.length === 0;
  } catch (e) {
    if (turn !== latest) return;
    $('#sheets').innerHTML = '';
    $('#count').className = 'err';
    $('#count').textContent = e.message;
  }
}

// ───────────────────────── boot ─────────────────────────
form.addEventListener('input', (e) => {
  if (e.target.matches('[data-zone]')) for (const row of e.target.closest('fieldset').querySelectorAll('.chips input')) row.checked = e.target.checked;
  markZones();
  draw();
});
form.addEventListener('submit', (e) => { e.preventDefault(); if (!$('#print').disabled) print(); });

async function start({ warehouse }) {
  if (!warehouse) return say('บริษัทนี้ยังไม่มีคลังสินค้า <a href="/warehouses.html">เพิ่มคลังก่อน</a>');
  const [scene] = await Promise.all([api(`/api/warehouses/${warehouse.id}/scene`), document.fonts.load(FONT, 'Aก')]);
  if (scene.locations.length === 0) return say('คลังนี้ยังไม่มีช่องเก็บ วางผังแล้วกดเผยแพร่ก่อน จึงพิมพ์ป้ายได้');
  Object.assign(state, {
    warehouse,
    locations: scene.locations.sort((a, b) => (a.code < b.code ? -1 : 1)), // numbers in a code have two digits, so this is walking order
    zoneNames: new Map(scene.zones.map((z) => [z.code, z.name ?? ''])),
    floorRacks: new Set(scene.racks.filter((r) => r.rack_type === 'floor_bulk').map((r) => r.id)),
  });
  restoreChoices();
  drawRows();
  form.codes.value = new URLSearchParams(location.search).get('cell') ?? ''; // "พิมพ์ป้าย" on the 3D page
  $('#work').hidden = false;
  await draw();
}
const page = await openPage('labels');
if (page) start(page).catch((e) => say(esc(`เปิดหน้าพิมพ์ป้ายไม่ได้: ${e.message}`)));
