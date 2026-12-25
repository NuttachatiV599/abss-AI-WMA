// Why stock is adjusted, and the small form that sets one balance right. The rules are in src/adjust.ts.

import { api, esc, fmt } from './common.js';

export const REASON_TH = {
  unknown: 'ยังไม่ทราบสาเหตุ', lost: 'ของหาย', found: 'พบของเพิ่ม', damaged: 'ชำรุด ทิ้งแล้ว', expired: 'หมดอายุ ทิ้งแล้ว', returned: 'คืนผู้ขาย', entry: 'คีย์ผิดหรือลืมคีย์', other: 'อื่นๆ',
};
export const reasonOptions = (chosen = '') => Object.entries(REASON_TH).map(([id, text]) => `<option value="${id}" ${id === chosen ? 'selected' : ''}>${text}</option>`).join('');

/** `cell` and `stock` as /api/locations/:id gives them; `done` gets the sentence that says what changed; `first` fills in the form. */
export function openAdjust(warehouse, cell, stock, done, first = {}) {
  const dialog = document.createElement('dialog');
  dialog.innerHTML = `<form class="form">
    <h2>ปรับยอด</h2>
    <p class="plain"><b>${esc(stock.sku)}</b>${stock.lot_no ? ` Lot ${esc(stock.lot_no)}` : ''} ในช่อง <b>${esc(cell.code)}</b><br>ในระบบมี ${fmt(stock.qty)} ${esc(stock.base_uom)}</p>
    <label>ยอดจริง (${esc(stock.base_uom)}) <input name="qty" type="number" min="0" step="any" inputmode="decimal" required></label>
    <p class="plain muted" data-diff aria-live="polite"></p>
    <label>เหตุผล <select name="reason" required><option value="">เลือก…</option>${reasonOptions(first.reason)}</select></label>
    <label>หมายเหตุ <input name="note" maxlength="200" autocomplete="off"></label>
    <p class="msg err" role="alert"></p>
    <div class="dialog-actions"><button type="button" class="ghost">ยกเลิก</button><button>ปรับยอด</button></div>
  </form>`;
  const form = dialog.querySelector('form');
  const [close, save] = dialog.querySelectorAll('.dialog-actions button');
  const showDiff = () => {
    const diff = Math.round((Number(form.qty.value) - stock.qty) * 1000) / 1000;
    dialog.querySelector('[data-diff]').textContent = form.qty.value === '' || diff === 0 ? '' : `${diff > 0 ? 'เพิ่ม' : 'ลด'} ${fmt(Math.abs(diff))} ${stock.base_uom}`;
  };
  form.qty.value = first.qty ?? '';
  showDiff();
  form.qty.addEventListener('input', showDiff);
  form.reason.addEventListener('change', () => { form.note.required = form.reason.value === 'other'; });
  close.addEventListener('click', () => dialog.close());
  dialog.addEventListener('close', () => dialog.remove());
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    save.disabled = true;
    try {
      const { sku, before, after, uom } = await api(`/api/warehouses/${warehouse.id}/adjust`, {
        method: 'POST', body: JSON.stringify({ balanceId: stock.id, version: stock.version, ...Object.fromEntries(new FormData(form)) }),
      });
      dialog.close();
      done(`ปรับยอด ${sku} จาก ${fmt(before)} เป็น ${fmt(after)} ${uom} แล้ว`);
    } catch (err) { dialog.querySelector('.msg').textContent = err.message; save.disabled = false; }
  });
  document.body.append(dialog);
  dialog.showModal();
}
