// Rack templates of the company: sizes of every bay and level. A save regenerates the racks already placed.

import { $, api, esc, fmt } from './common.js';
import { gate, openPage } from './shell.js';

const RACK_TH = { floor_bulk: 'กองพื้น', selective: 'ชั้นวางพาเลท', shelving: 'ชั้นวางสินค้า' };

async function loadTemplates() {
  const list = await api('/api/templates');
  const floor = (t) => t.rack_type === 'floor_bulk';
  $('#templates').innerHTML = list.map((t) => `
    <form class="tpl card form" data-id="${t.id}">
      <header><b>${esc(t.code)}</b><span class="muted">${RACK_TH[t.rack_type] ?? t.rack_type} · ใช้อยู่ ${t.rack_count} โครง (รวมทุกคลัง) · v${t.version}</span></header>
      <label>ความกว้างแต่ละ bay (มม.) <input name="bays" value="${t.bay_widths_mm.join(', ')}"></label>
      <label>ความสูงแต่ละชั้น (มม.) <input name="levels" value="${t.level_heights_mm.join(', ')}"></label>
      <div class="row">
        <label>${floor(t) ? 'ความลึกต่อแถว' : 'ความลึก'} (มม.) <input name="depth" type="number" value="${t.depth_mm}"></label>
        <label>ตำแหน่งต่อช่อง <select name="positions">${[1, 2].map((n) => `<option ${n === t.positions_per_cell ? 'selected' : ''}>${n}</option>`).join('')}</select></label>
      </div>
      ${floor(t) ? `<div class="row">
        <label>จำนวนแถว <input name="rows" type="number" min="1" max="50" value="${t.rows}" required></label>
        <label>ระยะห่างระหว่างแถว (มม.) <input name="rowGap" type="number" min="0" max="20000" value="${t.row_gap_mm}" required></label>
      </div>` : ''}
      <button class="need-manager" ${t.tenant_id ? '' : 'disabled'}>บันทึก และอัปเดต Rack ที่ใช้อยู่ทันที</button>
      <p class="msg" role="status"></p>
    </form>`).join('');
  for (const form of document.querySelectorAll('.tpl')) {
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const nums = (s) => s.split(/[\s,]+/).filter(Boolean).map(Number);
      const msg = form.querySelector('.msg');
      try {
        const r = await api(`/api/templates/${form.dataset.id}`, { method: 'PUT', body: JSON.stringify({
          bayWidthsMm: nums(form.bays.value), levelHeightsMm: nums(form.levels.value),
          depthMm: Number(form.depth.value), positionsPerCell: Number(form.positions.value),
          ...(form.rows ? { rows: Number(form.rows.value), rowGapMm: Number(form.rowGap.value) } : {}),
        }) });
        await loadTemplates();
        const done = $(`.tpl[data-id="${form.dataset.id}"] .msg`); // the list was drawn again
        done.className = 'msg ok';
        done.textContent = `อัปเดต ${r.racks} โครง: สร้าง ${r.created} · แก้ ${r.updated} · ปลด ${r.retired} · คงเดิม ${r.unchanged}`;
      } catch (err) {
        msg.className = 'msg err';
        msg.textContent = err.details?.length ? `${err.message}: ${err.details.map((c) => `${c.code} (${fmt(c.stockQty)})`).join(', ')}` : err.message;
      }
    });
  }
}

if (await openPage('templates')) loadTemplates().catch((e) => gate('โหลดแบบช่องไม่สำเร็จ', e.message));
