// Bringing a file in, the same way on every page: read it here in the browser, let the server say what each row
// would do, then save the good rows.

import { api, esc, fmt } from './common.js';
import { readTable } from './spreadsheet.js';

const ACTION = { create: 'เพิ่มใหม่', update: 'แก้ไข', same: 'เหมือนเดิม' };
const PREVIEW = 300;

/**
 * `read(table)` turns the sheet into `{ rows, problems, ignored }`; `url` takes `{ rows, save }` and answers with one verdict
 * per row (`action`, `error`, `warning`) and the values of `columns`. `template` is the HTML of a link or button that
 * gives people a file to start from (`onTemplate` handles the button). `done(message)` runs after saving.
 */
export function openImportDialog({ title, hint, template, onTemplate, read, url, columns, done }) {
  const dialog = document.createElement('dialog');
  dialog.className = 'wide';
  document.body.append(dialog);
  dialog.addEventListener('close', () => dialog.remove());
  const cancel = () => dialog.querySelector('[data-cancel]').addEventListener('click', () => dialog.close());

  function askFile(error = '') {
    dialog.innerHTML = `<h2>${esc(title)}</h2>
      <div class="drop">
        <p>ลากไฟล์ .xlsx หรือ .csv มาวางที่นี่</p>
        <button type="button">เลือกไฟล์</button>
        <input type="file" accept=".xlsx,.csv" hidden>
        <p class="muted small">${esc(hint)}</p>
      </div>
      <p class="msg err" role="alert">${esc(error)}</p>
      <div class="dialog-actions"><span class="template">${template}</span><button type="button" class="ghost" data-cancel>ยกเลิก</button></div>`;
    cancel();
    const drop = dialog.querySelector('.drop');
    const input = dialog.querySelector('input');
    dialog.querySelector('.template button')?.addEventListener('click', async (e) => {
      e.target.disabled = true;
      try { await onTemplate(); } catch (err) { dialog.querySelector('.msg').textContent = err.message; }
      e.target.disabled = false;
    });
    dialog.querySelector('.drop button').addEventListener('click', () => input.click());
    input.addEventListener('change', () => input.files[0] && open(input.files[0]));
    drop.addEventListener('dragover', (e) => { e.preventDefault(); drop.classList.add('over'); });
    drop.addEventListener('dragleave', () => drop.classList.remove('over'));
    drop.addEventListener('drop', (e) => { e.preventDefault(); drop.classList.remove('over'); if (e.dataTransfer.files[0]) open(e.dataTransfer.files[0]); });
  }

  async function open(file) {
    dialog.querySelector('.msg').textContent = '';
    dialog.querySelector('.drop p').textContent = `กำลังอ่าน ${file.name}…`;
    try {
      const { rows, problems, ignored } = read(await readTable(file));
      const { rows: results } = await api(url, { method: 'POST', body: JSON.stringify({ rows }) });
      review(file.name, rows, ignored, results.map((r) => (problems.has(r.row) ? { ...r, action: 'error', error: problems.get(r.row) } : r)));
    } catch (e) { askFile(e.message); }
  }

  function review(fileName, rows, ignored, results, error = '') {
    const count = (action) => results.filter((r) => r.action === action).length;
    const bad = count('error');
    const warned = results.filter((r) => r.action !== 'error' && r.warning).length;
    const changes = count('create') + count('update');
    const rank = (r) => (r.action === 'error' ? 0 : r.warning ? 1 : 2);
    const shown = [...results].sort((a, b) => rank(a) - rank(b)).slice(0, PREVIEW);
    const verdict = (r) => r.error ?? [ACTION[r.action], r.warning].filter(Boolean).join(' · ');
    dialog.innerHTML = `<h2>ตรวจก่อนนำเข้า</h2>
      <p class="muted small">${esc(fileName)}${ignored.length ? ` · ไม่ใช้คอลัมน์: ${ignored.map(esc).join(', ')}` : ''}</p>
      <div class="tally"><span>เพิ่มใหม่ <b>${fmt(count('create'))}</b></span><span>แก้ไข <b>${fmt(count('update'))}</b></span><span>เหมือนเดิม <b>${fmt(count('same'))}</b></span>${warned ? `<span class="warned">ควรดู <b>${fmt(warned)}</b></span>` : ''}${bad ? `<span class="bad">ผิด <b>${fmt(bad)}</b></span>` : ''}</div>
      <div class="rows"><table><thead><tr><th class="num">แถว</th>${columns.map((c) => `<th class="${c.num ? 'num' : ''}">${c.title}</th>`).join('')}<th>ผล</th></tr></thead><tbody>
        ${shown.map((r) => `<tr><td class="num">${r.row}</td>${columns.map((c) => `<td class="${c.num ? 'num' : ''}">${esc(r[c.key])}</td>`).join('')}<td class="${r.action === 'error' ? 'error' : r.warning ? 'warned' : ''}">${esc(verdict(r))}</td></tr>`).join('')}
      </tbody></table></div>
      ${results.length > PREVIEW ? `<p class="muted small">แสดง ${PREVIEW} จาก ${fmt(results.length)} แถว (แถวที่ผิดอยู่บนสุด)</p>` : ''}
      <p class="msg err" role="alert">${esc(error)}</p>
      <div class="dialog-actions"><button type="button" class="ghost" data-back>เลือกไฟล์อื่น</button><button type="button" class="ghost" data-cancel>ยกเลิก</button>
        <button type="button" data-save ${changes ? '' : 'disabled'}>${changes ? `นำเข้า ${fmt(changes)} รายการ${bad ? ` (ข้าม ${fmt(bad)} แถวที่ผิด)` : ''}` : 'ไม่มีอะไรให้นำเข้า'}</button></div>`;
    cancel();
    dialog.querySelector('[data-back]').addEventListener('click', () => askFile());
    dialog.querySelector('[data-save]').addEventListener('click', async (e) => {
      e.target.disabled = true;
      e.target.textContent = 'กำลังนำเข้า…';
      const good = rows.filter((_, i) => results[i].action !== 'error');
      try {
        await api(url, { method: 'POST', body: JSON.stringify({ rows: good, save: true }) });
        dialog.close();
        await done(`นำเข้าแล้ว: เพิ่มใหม่ ${fmt(count('create'))} · แก้ไข ${fmt(count('update'))}${bad ? ` · ข้าม ${fmt(bad)} แถว` : ''}`);
      } catch (err) {
        // something changed since the preview: show the new verdicts on those rows
        const fresh = new Map((err.details ?? []).map((r) => [r.row, r]));
        review(fileName, rows, ignored, results.map((r) => fresh.get(r.row) ?? r), err.message);
      }
    });
  }

  askFile();
  dialog.showModal();
}
