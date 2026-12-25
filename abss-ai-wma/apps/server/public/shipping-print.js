// Prints what goes with the goods: ?labels=<order ids> for the packages of packed orders, ?note=<shipment id> for the delivery notes.

import { $, api, fmt } from './common.js';
import { encode } from './encoder.js';
import { packageCode } from './packing.js';
import { openPage } from './shell.js';
import { deliveryNotes, labels } from './shipping-sheets.js';
import { pageUrl } from './warehouses.js';

const PAPER_KEY = 'awm.shipping-paper'; // the printer stays the same from day to day
const PAPERS = {
  a4: { size: 'A4 portrait', each: 4, hint: 'ในหน้าต่างพิมพ์ เลือก A4 แนวตั้ง และขนาดจริง 100% แล้วตัดตามเส้นประ' },
  roll: { size: '100mm 150mm', each: 1, hint: 'ในหน้าต่างพิมพ์ เลือกเครื่องพิมพ์ฉลาก กระดาษ 100 × 150 มม. และขนาดจริง 100%' },
};
const say = (text) => { $('#msg').className = 'msg err'; $('#msg').textContent = text; };
const params = new URLSearchParams(location.search);

/** `@page` cannot read CSS variables, so the paper is written here. */
function setPaper(size) {
  setPaper.style ??= document.head.appendChild(document.createElement('style'));
  setPaper.style.textContent = `@page { size: ${size}; margin: 0; }`;
}

async function showLabels(warehouse, ids) {
  const drawn = [];
  for (const id of ids) {
    const order = await api(`/api/warehouses/${warehouse.id}/packings/${encodeURIComponent(id)}`);
    if (order.status !== 'packed') throw new Error(`PICK-${order.no} ยังแพ็กไม่เสร็จ`);
    const symbols = [];
    for (const p of order.packages) symbols.push(await encode(packageCode(warehouse.code, order.no, p.no), 'qr'));
    drawn.push(...labels(order, symbols));
  }
  const paper = $('#paper');
  const draw = () => {
    const { size, each, hint } = PAPERS[paper.value];
    setPaper(size);
    const pages = [];
    for (let i = 0; i < drawn.length; i += each) pages.push(`<div class="label-page ${paper.value}">${drawn.slice(i, i + each).join('')}</div>`);
    $('#sheets').innerHTML = pages.join('');
    $('#hint').textContent = `${fmt(drawn.length)} ป้าย ${fmt(pages.length)} แผ่น · ${hint}`;
  };
  paper.value = localStorage.getItem(PAPER_KEY) in PAPERS ? localStorage.getItem(PAPER_KEY) : 'a4';
  paper.addEventListener('change', () => { localStorage.setItem(PAPER_KEY, paper.value); draw(); });
  paper.closest('label').hidden = false;
  draw();
}

async function showNotes(warehouse, id) {
  const shipment = await api(`/api/warehouses/${warehouse.id}/shipments/${encodeURIComponent(id)}`);
  if (shipment.status !== 'shipped') throw new Error(`SHIP-${shipment.no} ถูกยกเลิกแล้ว`);
  $('#sheets').innerHTML = deliveryNotes(shipment).join('');
  $('#hint').textContent = `${fmt(shipment.orders.length)} ใบ พิมพ์ 2 ชุดถ้าให้ผู้รับเก็บไว้ 1 ชุด`;
}

const page = await openPage('shipping');
if (page?.warehouse) {
  $('#back').href = pageUrl('/shipping.html', page.warehouse);
  try {
    if (params.has('note')) { $('h1').textContent = 'ใบส่งสินค้า'; document.title = 'AWM · ใบส่งสินค้า'; await showNotes(page.warehouse, params.get('note')); }
    else await showLabels(page.warehouse, (params.get('labels') ?? '').split(',').filter(Boolean));
    await document.fonts.ready;
    $('#print').disabled = false;
  } catch (e) { say(e.message); }
} else if (page) say('บริษัทนี้ยังไม่มีคลังสินค้า');
$('#print').addEventListener('click', () => print());
