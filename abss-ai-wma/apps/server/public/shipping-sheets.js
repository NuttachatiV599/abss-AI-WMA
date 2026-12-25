// What is printed for shipping: a label for every package and a delivery note for every order. Data in, HTML out.
// Sizes are in millimetres (shipping-print.css).

import { esc } from './common.js';
import { pathOf } from './label.js';
import { countKinds, KIND_TH } from './packing.js';

const CONTENTS_SHOWN = 4;
const amount = (n) => Number(n).toLocaleString('en', { maximumFractionDigits: 3 });
const DOT = 25.4 / 203; // mm: one dot of a common label printer
const QR_ROOM = 32;     // mm

/** A QR in whole printer dots, with the four empty modules a scanner needs around it. */
function qr(symbol) {
  const size = symbol.width + 8;
  const side = Math.floor(QR_ROOM / size / DOT) * DOT * size;
  return `<svg class="qr" style="width:${side}mm;height:${side}mm" viewBox="-4 -4 ${size} ${size}" role="img" aria-label="QR"><path d="${pathOf(symbol)}"/></svg>`;
}
/** Long names and addresses are printed smaller, so that all of it is on the label. */
const fit = (text, sizes) => sizes.find(([max]) => [...text].length <= max)?.[1] ?? sizes.at(-1)[1];

/** `order`: GET /packings/:id; `symbols[i]`: the encoded code of its package i. */
export function labels(order, symbols) {
  const { sender, packages } = order;
  return packages.map((p, i) => {
    const more = p.lines.length - CONTENTS_SHOWN;
    return `<article class="ship-label">
      <div class="from"><small>ผู้ส่ง</small> <b>${esc(sender.company)}</b><div>${esc(sender.address ?? sender.name)}</div></div>
      <div class="to"><small>ผู้รับ</small>
        <h2 style="font-size:${fit(order.recipient, [[34, 22], [70, 17], [160, 11.5]])}pt">${esc(order.recipient)}</h2>
        ${order.address ? `<p style="font-size:${fit(order.address, [[110, 15], [220, 11.5], [400, 8.5]])}pt">${esc(order.address)}</p>` : ''}
        ${order.phone ? `<p class="phone">โทร ${esc(order.phone)}</p>` : ''}</div>
      <div class="what"><b>PICK-${order.no}${order.refDoc ? ` · ${esc(order.refDoc)}` : ''}</b>
        <ul>${p.lines.slice(0, more > 0 ? CONTENTS_SHOWN - 1 : CONTENTS_SHOWN).map((l) => `<li><span>${esc(l.sku)} ${esc(l.name)}</span> <b>${amount(l.qty)} ${esc(l.uom)}</b></li>`).join('')}${more > 0 ? `<li>และอีก ${more + 1} รายการ</li>` : ''}</ul></div>
      <div class="foot">${qr(symbols[i])}<div><div class="count">${p.no}<span>/${packages.length}</span></div>
        <div>${KIND_TH[p.kind]}${p.weightKg ? ` · ${amount(p.weightKg)} กก.` : ''}</div>${order.carrier ? `<div class="carrier">${esc(order.carrier)}</div>` : ''}</div></div>
    </article>`;
  });
}

const day = (date) => (date ? date.split('-').reverse().join('/') : '–');

/** One delivery note per order of a shipment (GET /shipments/:id): the driver takes it along and brings it back signed. */
export function deliveryNotes(shipment) {
  const { sender } = shipment;
  const at = new Date(shipment.shippedAt).toLocaleDateString('th-TH', { dateStyle: 'long', timeZone: sender.timezone });
  return shipment.orders.map((o) => {
    const rows = o.goods.flatMap((g) => g.lots.map((lot) => ({ ...g, ...lot })));
    const weighed = o.packages.every((p) => p.weightKg);
    return `<section class="sheet note">
      <header><div><h2>ใบส่งสินค้า</h2><p>${esc(sender.company)}</p><p>${esc(sender.address ?? `${sender.code} ${sender.name}`)}</p></div>
        <p class="as-of"><b>SHIP-${shipment.no} / PICK-${o.no}</b><br>${o.refDoc ? `อ้างอิง ${esc(o.refDoc)}<br>` : ''}วันที่ส่ง ${esc(at)}</p></header>
      <div class="parties"><div><small>ผู้รับ</small><b>${esc(o.recipient)}</b>${o.address ? `<p>${esc(o.address)}</p>` : ''}${o.phone ? `<p>โทร ${esc(o.phone)}</p>` : ''}</div>
        <div><small>ขนส่ง</small><b>${esc(shipment.carrier)}</b>${[['ทะเบียนรถ', shipment.plate], ['คนขับ', shipment.driver], ['เลขติดตาม', shipment.trackingNo]].map(([name, value]) => `<p>${name} ${value ? esc(value) : '<span class="line"></span>'}</p>`).join('')}</div></div>
      <table><thead><tr><th class="tick">ลำดับ</th><th>สินค้า</th><th>Lot</th><th>หมดอายุ</th><th class="num">จำนวน</th><th class="tick">ตรวจรับ</th></tr></thead>
        <tbody>${rows.map((r, i) => `<tr><td class="tick">${i + 1}</td><td><b>${esc(r.sku)}</b> ${esc(r.name)}</td><td>${esc(r.lotNo || '–')}</td><td class="num">${day(r.expiryDate)}</td><td class="num">${amount(r.qty)} ${esc(r.uom)}</td><td class="tick"><i></i></td></tr>`).join('')}</tbody></table>
      <p class="total"><b>รวม ${amount(o.packages.length)} ชิ้น</b> (${countKinds(o.packages)})${weighed ? ` · น้ำหนัก ${amount(o.packages.reduce((sum, p) => sum + p.weightKg, 0))} กก.` : ''}</p>
      ${o.note || shipment.note ? `<p>หมายเหตุ ${esc([o.note, shipment.note].filter(Boolean).join(' · '))}</p>` : ''}
      <div class="signs">${['ผู้ส่งของ', 'ผู้ขนส่ง', 'ผู้รับของ'].map((who) => `<div><span class="line"></span><p>${who}</p><p>วันที่ <span class="line brief"></span> เวลา <span class="line brief"></span></p></div>`).join('')}</div>
    </section>`;
  });
}
