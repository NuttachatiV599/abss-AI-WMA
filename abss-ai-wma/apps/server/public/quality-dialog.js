// What QC decides about one balance: usable, damaged or to be looked at, and where it goes. The rules are in src/quality.ts.

import { HELD_TH, api, esc, fmt } from './common.js';

const RESULT = { good: 'ผ่าน ใช้ได้', damaged: 'ไม่ผ่าน ชำรุด', qc_pending: 'รอตรวจ ห้ามเบิก' };

/** `stock`: { id, version, code, sku, lotNo, uom, free, condition }. `result` is chosen beforehand; `done` gets the sentence that says what changed. */
export function openDecision(warehouse, stock, done, result = stock.condition === 'good' ? 'qc_pending' : '') {
  const dialog = document.createElement('dialog');
  dialog.innerHTML = `<form class="form">
    <h2>${stock.condition === 'good' ? 'กักของไม่ให้เบิก' : 'ผลตรวจ'}</h2>
    <p class="plain"><b>${esc(stock.sku)}</b>${stock.lotNo ? ` Lot ${esc(stock.lotNo)}` : ''} ในช่อง <b>${esc(stock.code)}</b><br>${HELD_TH[stock.condition] ?? 'ใช้ได้'} ${fmt(stock.free)} ${esc(stock.uom)}</p>
    <div class="row">
      <label>ผล <select name="condition" required><option value="">เลือก…</option>${Object.entries(RESULT).filter(([id]) => stock.condition !== 'good' || id !== 'good').map(([id, text]) => `<option value="${id}" ${id === result ? 'selected' : ''}>${text}</option>`).join('')}</select></label>
      <label>จำนวน (${esc(stock.uom)}) <input name="qty" type="number" min="0.001" max="${stock.free}" step="any" inputmode="decimal" required value="${stock.free}"></label>
    </div>
    <p class="plain muted" data-rest aria-live="polite"></p>
    <label>ย้ายไปช่อง <input name="toCode" autocomplete="off" autocapitalize="characters" placeholder="เว้นว่าง: อยู่ช่องเดิม"></label>
    <label>หมายเหตุ <input name="note" maxlength="200" autocomplete="off"></label>
    <p class="msg err" role="alert"></p>
    <div class="dialog-actions"><button type="button" class="ghost">ยกเลิก</button><button>บันทึก</button></div>
  </form>`;
  const form = dialog.querySelector('form');
  const [close, save] = dialog.querySelectorAll('.dialog-actions button');
  form.qty.addEventListener('input', () => {
    const rest = Math.round((stock.free - Number(form.qty.value)) * 1000) / 1000;
    dialog.querySelector('[data-rest]').textContent = rest > 0 && form.qty.value ? `อีก ${fmt(rest)} ${stock.uom} คงสถานะเดิม` : '';
  });
  close.addEventListener('click', () => dialog.close());
  dialog.addEventListener('close', () => dialog.remove());
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    save.disabled = true;
    try {
      const r = await api(`/api/warehouses/${warehouse.id}/quality`, {
        method: 'POST', body: JSON.stringify({ balanceId: stock.id, version: stock.version, ...Object.fromEntries(new FormData(form)) }),
      });
      dialog.close();
      done(`${r.sku} ${fmt(r.qty)} ${r.uom}: ${RESULT[r.condition]} อยู่ช่อง ${r.code}`);
    } catch (err) { dialog.querySelector('.msg').textContent = err.message; save.disabled = false; }
  });
  document.body.append(dialog);
  dialog.showModal();
}
