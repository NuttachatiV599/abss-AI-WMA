// "นำเข้าผัง": a warehouse drawn from a customer's floor plan, brought in as one file and opened as a draft.

import { api, esc, fmt } from './common.js';
import { drawFloor, pageUrl, siteAnswer, siteField, watchSite } from './warehouses.js';

export function openPlanImport(sites) {
  const dialog = document.createElement('dialog');
  document.body.append(dialog);
  dialog.addEventListener('close', () => dialog.remove());
  const say = (text) => { dialog.querySelector('.msg').textContent = text; };
  const cancel = () => dialog.querySelector('[data-cancel]').addEventListener('click', () => dialog.close());

  function askFile(error = '') {
    dialog.innerHTML = `<h2>นำเข้าผังคลังจากไฟล์</h2>
      <div class="drop">
        <p>ลากไฟล์ผัง .json มาวางที่นี่</p>
        <button type="button">เลือกไฟล์</button>
        <input type="file" accept=".json,application/json" hidden>
        <p class="muted small">ได้คลังพร้อมโซน แบบช่อง และตำแหน่งโครง เป็นร่างให้ตรวจก่อนเผยแพร่</p>
      </div>
      <p class="msg err" role="alert">${esc(error)}</p>
      <div class="dialog-actions"><button type="button" class="ghost" data-cancel>ยกเลิก</button></div>`;
    cancel();
    const drop = dialog.querySelector('.drop');
    const input = dialog.querySelector('input');
    drop.querySelector('button').addEventListener('click', () => input.click());
    input.addEventListener('change', () => input.files[0] && open(input.files[0]));
    drop.addEventListener('dragover', (e) => { e.preventDefault(); drop.classList.add('over'); });
    drop.addEventListener('dragleave', () => drop.classList.remove('over'));
    drop.addEventListener('drop', (e) => { e.preventDefault(); drop.classList.remove('over'); if (e.dataTransfer.files[0]) open(e.dataTransfer.files[0]); });
  }

  async function open(file) {
    try { review(JSON.parse(await file.text())); } catch { askFile('อ่านไฟล์นี้ไม่ได้ ต้องเป็นไฟล์ผังของ AWM (.json)'); }
  }

  function review(plan) {
    const { warehouse: w, zones, templates, areas, racks } = plan;
    const antennas = areas.filter((a) => a.kind === 'antenna').length;
    const cells = new Map(templates.map((t) => [t.code, t.bayWidthsMm.length * t.levelHeightsMm.length * (t.rows ?? 1)]));
    const placed = (code) => racks.filter((r) => r.template === code).length;
    dialog.innerHTML = `<h2>${esc(w.name)} <span class="chip">${esc(w.code)}</span></h2>
      <div class="floor-preview">${drawFloor(w.widthMm, w.lengthMm)}</div>
      <p>โซน: ${zones.map((z) => esc(`${z.code} · ${z.name}`)).join(', ')}</p>
      <ul>${templates.map((t) => `<li><b>${esc(t.code)}</b> ${fmt(placed(t.code))} จุด × ${fmt(cells.get(t.code))} ช่อง ช่องละ ${fmt(t.capacityQty)} ${esc(t.capacityUom)}</li>`).join('')}${antennas ? `<li>เสาอากาศ RFID ${fmt(antennas)} จุด</li>` : ''}</ul>
      <form class="form">${siteField(sites)}</form>
      <p class="msg err" role="alert"></p>
      <div class="dialog-actions"><button type="button" class="ghost" data-cancel>ยกเลิก</button><button type="button" data-save>นำเข้าและเปิดผัง</button></div>`;
    cancel();
    const form = dialog.querySelector('form');
    watchSite(form);
    form.addEventListener('submit', (e) => e.preventDefault());
    dialog.querySelector('[data-save]').addEventListener('click', async (e) => {
      if (!form.reportValidity()) return;
      // No answer leaves the site out: a corrected file for a warehouse that is here already does not take it off its site.
      const site = form.elements.site.value ? siteAnswer(form) : {};
      e.target.disabled = true;
      try {
        const { warehouse } = await api('/api/warehouses/import', { method: 'POST', body: JSON.stringify({ ...plan, warehouse: { ...w, ...site } }) });
        location.href = pageUrl('/layout.html', warehouse);
      } catch (err) { say(err.message); e.target.disabled = false; }
    });
  }

  askFile();
  dialog.showModal();
}
