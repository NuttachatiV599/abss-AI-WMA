// What every AWM page shares: the API client and small helpers. The frame around a page is in shell.js.

export const $ = (sel) => document.querySelector(sel);
export const fmt = (n) => Number(n).toLocaleString('th-TH', { maximumFractionDigits: 2 });
/** A cell whose goods do not count in its unit: how full it is, going by their size. */
export const fullBySize = (cell) => `เต็มประมาณ ${fmt(Math.round(cell.fill_share * 100))}% คิดจากขนาดสินค้า`;
export const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** Stock that is there but may not be picked. */
export const HELD_TH = { qc_pending: 'รอตรวจ', damaged: 'ชำรุด', on_hold: 'พักไว้' };
/** What can be wrong with a picked order. */
export const ERROR_TH = { product: 'ผิดสินค้า', quantity: 'ผิดจำนวน', lot: 'ผิด Lot หรือวันหมดอายุ', damaged: 'ของเสียหาย', other: 'อื่นๆ' };
export const conditionChip = (condition) => (HELD_TH[condition] ? `<span class="chip held ${esc(condition)}">${HELD_TH[condition]}</span>` : '');

// The same number, written with 12 digits (UPC-A) or with a zero in front (EAN-13): scanners differ.
const digits = (code) => (/^0\d{12}$/.test(code ?? '') ? code.slice(1) : code);
/** The product and unit a scanned barcode or typed SKU names, or null. A pack's barcode names the pack. */
export function findProduct(products, code) {
  const scanned = digits(code);
  for (const product of products) {
    if (digits(product.barcode) === scanned || product.sku === code.toUpperCase()) return { product, uom: product.base_uom };
    const pack = product.packs.find((k) => digits(k.barcode) === scanned);
    if (pack) return { product, uom: pack.uom };
  }
  return null;
}
/** Base units in one `uom` of the product; undefined when it has no such unit. */
export const factorOf = (product, uom) => (uom === product.base_uom ? 1 : product.packs.find((k) => k.uom === uom)?.factor);

// x-tenant-id = the company picked in the side menu; the server only accepts one of the person's own companies.
export const COMPANY_KEY = 'awm.company';
export async function api(path, options = {}) {
  const company = localStorage.getItem(COMPANY_KEY);
  const headers = { 'content-type': 'application/json', ...(company ? { 'x-tenant-id': company } : {}) };
  const res = await fetch(path, { headers, ...options });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(body.error ?? res.statusText), { details: body.details, status: res.status });
  return body;
}

/** A wide dialog, gone from the page once closed; [data-close] closes it. */
export function openDialog(html) {
  const dialog = document.createElement('dialog');
  dialog.className = 'wide';
  dialog.innerHTML = html;
  dialog.querySelector('[data-close]').addEventListener('click', () => dialog.close());
  dialog.addEventListener('close', () => dialog.remove());
  document.body.append(dialog);
  dialog.showModal();
  return dialog;
}
