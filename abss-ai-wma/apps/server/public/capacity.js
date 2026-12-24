// Capacity from the size of a product: the two fields that ask which product and what it stands on, and the call.
// The cell editor and the new-template form both use it; the server does the arithmetic and says how it got there.

import { api, esc, factorOf } from './common.js';

const BASES = [['1200x1200', 'พาเลท 1.2 × 1.2 ม.'], ['1200x1000', 'พาเลท 1.2 × 1.0 ม.'], ['1100x1100', 'พาเลท 1.1 × 1.1 ม.'], ['floor', 'วางตรง ไม่ใช้พาเลท']];

/** Can a capacity in `uom` be worked out for it? Without `uom`, any product with its three sizes will do. */
export const measurable = (p, uom) => Boolean(p?.width_mm && p.depth_mm && p.height_mm && (!uom || factorOf(p, uom)));

export const goodsFields = (products, { sku = '', on = BASES[0][0], uom = '' } = {}) => `<div class="row goods-fit">
  <label>คิดความจุจากสินค้า <input name="fitSku" list="fit-products" autocomplete="off" autocapitalize="characters" placeholder="SKU" value="${esc(sku)}"></label>
  <label>วางบน <select name="fitOn">${BASES.map(([value, name]) => `<option value="${value}" ${value === on ? 'selected' : ''}>${name}</option>`).join('')}</select></label>
  <datalist id="fit-products">${products.filter((p) => measurable(p, uom)).map((p) => `<option value="${esc(p.sku)}">${esc(p.name)}</option>`).join('')}</datalist></div>`;

/** `cells`: sizes in mm. Answers `{ uom, cells: [{ qty, layers, text }] }`; qty 0 means it does not fit, and text says why. */
export const calculate = ({ sku, on, uom, maxStackLayers, cells }) =>
  api('/api/capacity', { method: 'POST', body: JSON.stringify({ sku, on, uom, maxStackLayers, cells }) });
