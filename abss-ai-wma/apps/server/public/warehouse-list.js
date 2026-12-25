// Every warehouse of the company, with the way into its 3D view and its layout.

import { $, esc, fmt } from './common.js';
import { openPlanImport } from './plan-import.js';
import { openPage } from './shell.js';
import { drawFloor, openForm, pageUrl } from './warehouses.js';

function draw(warehouses) {
  $('#warehouses').innerHTML = warehouses.map((w) => `
    <article class="card">
      <h2>${esc(w.name)} <span class="chip">${esc(w.code)}</span></h2>
      <div class="floor-preview">${drawFloor(w.width_mm, w.length_mm)}</div>
      <p class="muted">สูง ${fmt(w.height_mm / 1000)} ม.</p>
      <div class="actions">
        <a class="button" href="${pageUrl('/', w)}">ดู 3D</a>
        <a class="button ghost need-manager" href="${pageUrl('/layout.html', w)}">วางผัง 2D</a>
        <button type="button" class="need-manager" data-edit="${w.id}">แก้ไข</button>
      </div>
    </article>`).join('') || '<p class="card muted">ยังไม่มีคลัง</p>';
  $('#warehouses').addEventListener('click', (e) => {
    const { edit } = e.target.dataset;
    if (edit) openForm(warehouses.find((w) => w.id === edit));
  });
}

$('#add').addEventListener('click', () => openForm());
$('#import').addEventListener('click', openPlanImport);
const page = await openPage('warehouses');
if (page) draw(page.warehouses);
