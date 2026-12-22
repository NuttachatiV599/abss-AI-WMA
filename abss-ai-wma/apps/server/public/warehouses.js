// Which warehouse the page works in: the switcher in the top bar, and the form that adds or edits one.
// The choice is in the URL (?warehouse=…), so a link or a second tab keeps its own; the last one used is
// remembered per company for the next visit.

import { $, api, esc, fmt } from './common.js';

const lastKey = (me) => `awm.warehouse.${me.company.id}`;
export const pageUrl = (path, warehouse) => `${path}?warehouse=${warehouse.id}`;

/** The one in the URL, else the last one used in this company, else the first; undefined when there is none. */
export function chooseWarehouse(warehouses, me) {
  const byId = (id) => warehouses.find((w) => w.id === id);
  const chosen = byId(new URLSearchParams(location.search).get('warehouse')) ?? byId(localStorage.getItem(lastKey(me))) ?? warehouses[0];
  if (chosen) localStorage.setItem(lastKey(me), chosen.id);
  return chosen;
}

/** Fills #warehouse in the top bar. `beforeLeave` finishes the page's own saving; if it throws, the page stays. */
export function showSwitcher({ warehouses, current, beforeLeave }) {
  const el = $('#warehouse');
  if (!current) { el.textContent = 'ยังไม่มีคลัง'; return; }
  const name = (w) => esc(`${w.code} · ${w.name}`);
  el.innerHTML = `
    ${warehouses.length > 1
      ? `<select aria-label="คลัง">${warehouses.map((w) => `<option value="${w.id}" ${w === current ? 'selected' : ''}>${name(w)}</option>`).join('')}</select>`
      : `<span>${name(current)}</span>`}
    <span class="muted size">${fmt(current.width_mm / 1000)} × ${fmt(current.length_mm / 1000)} ม.</span>`;
  const select = el.querySelector('select');
  select?.addEventListener('change', async () => {
    try { await beforeLeave(); } catch { select.value = current.id; return; }
    location.href = pageUrl(location.pathname, { id: select.value }) + location.hash;
  });
}

const metres = (mm) => (mm === undefined ? '' : mm / 1000);
const toMm = (input) => Math.round(Number(input.value) * 1000);

/** Edits `warehouse`, or with null asks for a new one and opens it in the Layout Editor. */
export function openForm(warehouse = null) {
  const dialog = document.createElement('dialog');
  dialog.id = 'warehouse-dialog';
  const size = (name, label, value, max) =>
    `<label>${label} <input name="${name}" type="number" min="1" max="${max}" step="0.001" inputmode="decimal" value="${metres(value)}" required></label>`;
  dialog.innerHTML = `<form class="form">
    <h2>${warehouse ? 'แก้ไขคลัง' : 'เพิ่มคลังใหม่'}</h2>
    <div class="row code-name">
      <label>รหัสคลัง <input name="code" required minlength="2" maxlength="10" pattern="[A-Za-z0-9][A-Za-z0-9\\-]+" title="ใช้ A-Z, 0-9 และขีดกลาง" placeholder="BKK2" value="${esc(warehouse?.code)}"></label>
      <label>ชื่อคลัง <input name="name" required maxlength="120" placeholder="คลังบางนา" value="${esc(warehouse?.name)}"></label>
    </div>
    <div class="row three">
      ${size('widthM', 'กว้าง (ม.)', warehouse?.width_mm, 500)}${size('lengthM', 'ยาว (ม.)', warehouse?.length_mm, 500)}${size('heightM', 'สูง (ม.)', warehouse?.height_mm, 60)}
    </div>
    <div class="floor-preview" aria-live="polite"></div>
    <p class="msg err" role="alert"></p>
    <div class="dialog-actions"><button type="button" class="ghost">ยกเลิก</button><button>${warehouse ? 'บันทึก' : 'สร้างคลังและไปวางผัง'}</button></div>
  </form>`;
  const form = dialog.querySelector('form');
  const [cancel, save] = dialog.querySelectorAll('.dialog-actions button');
  const preview = () => { dialog.querySelector('.floor-preview').innerHTML = drawFloor(toMm(form.widthM), toMm(form.lengthM)); };
  form.addEventListener('input', () => { dialog.querySelector('.msg').textContent = ''; preview(); });
  cancel.addEventListener('click', () => dialog.close());
  dialog.addEventListener('close', () => dialog.remove());
  form.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    save.disabled = true;
    const body = JSON.stringify({
      code: form.code.value, name: form.elements.name.value, widthMm: toMm(form.widthM), lengthMm: toMm(form.lengthM), heightMm: toMm(form.heightM),
    });
    try {
      const saved = warehouse
        ? await api(`/api/warehouses/${warehouse.id}`, { method: 'PUT', body })
        : await api('/api/warehouses', { method: 'POST', body });
      location.href = pageUrl(warehouse ? location.pathname : '/layout.html', saved);
    } catch (e) {
      dialog.querySelector('.msg').textContent = e.message;
      save.disabled = false;
    }
  });
  document.body.append(dialog);
  preview();
  dialog.showModal();
}

/** The floor in its true proportions, the same way up as in the Layout Editor. */
export function drawFloor(w, l) {
  if (!(w >= 1000 && l >= 1000)) return '<p class="muted small">ใส่กว้างและยาวเพื่อดูสัดส่วนพื้นที่</p>';
  const scale = Math.min(220 / w, 90 / l);
  const [pw, pl] = [w * scale, l * scale];
  return `<svg viewBox="0 0 300 120" aria-hidden="true">
      <rect x="${150 - pw / 2}" y="${50 - pl / 2}" width="${pw}" height="${pl}"/>
      <text x="150" y="${50 + pl / 2 + 16}" text-anchor="middle">กว้าง ${fmt(w / 1000)} ม.</text>
      <text x="${150 - pw / 2 - 6}" y="54" text-anchor="end">ยาว ${fmt(l / 1000)} ม.</text>
    </svg><p class="small">พื้นที่ ${fmt((w * l) / 1e6)} ตร.ม.</p>`;
}
