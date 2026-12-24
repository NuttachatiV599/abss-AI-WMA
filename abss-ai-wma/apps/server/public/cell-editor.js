// Changing one cell on the floor: its size and capacity, cutting it into parts, joining it with its neighbour, and back.
// The phone page and the 3D page show the same form. The server decides what a new size holds; a person may correct it.

import { calculate, goodsFields, measurable } from './capacity.js';
import { api, esc, fmt } from './common.js';

const TASKS = { size: 'ขนาด', split: 'แบ่ง', merge: 'รวม' };
const SIDES = [['widthMm', 'width_mm', 'กว้าง'], ['depthMm', 'depth_mm', 'ลึก'], ['heightMm', 'height_mm', 'สูง']];
const MAX_PARTS = 26;
const letter = (i) => String.fromCharCode(65 + i);
const list = (codes) => codes.map((c) => `<span class="nowrap">${esc(c)}</span>`).join(', ');

/** The last changes to a cell, folded away until someone asks. */
export function editsHtml(edits) {
  if (!edits?.length) return '';
  return `<details class="edits"><summary>ประวัติการแก้ช่อง ${edits.length} ครั้ง</summary><ol>${edits.map((e) => `<li>${esc(e.text)}
    <small>${new Date(e.at).toLocaleString('th-TH', { dateStyle: 'short', timeStyle: 'short' })}${e.actor ? ` · ${esc(e.actor)}` : ''}</small></li>`).join('')}</ol></details>`;
}

/**
 * Draws the form into `el`. `products` are those the capacity can be worked out for. `run(task)` shows errors and keeps other taps away while the server works; `close()` goes back
 * to the details; `done({ text, cells, labels })` gets the cells that stand there now, and whether they need new labels.
 */
export async function openCellEditor(el, cell, { products, run, close, done }) {
  const choices = await api(`/api/locations/${cell.id}/edit`);
  const uom = cell.capacity_uom ?? '';
  // the goods in the cell are the likely ones to work out its capacity for
  const inside = products.find((p) => p.sku === cell.stock[0]?.sku);
  const state = { task: 'size', fresh: true, axis: 'width', count: 2, parts: [], note: '', sku: uom && measurable(inside, uom) ? inside.sku : '', on: undefined };
  const send = (method, path, body) => api(`/api/locations/${path}`, { method, body: JSON.stringify(body) });
  const total = () => (state.axis === 'width' ? cell.width_mm : cell.depth_mm);

  const goodsHtml = () => (uom ? goodsFields(products, { sku: state.sku, on: state.on, uom }) : '');
  /** What cells of these sizes hold of the chosen product; null when none is chosen. */
  async function holds(sizes) {
    if (!uom || !state.sku.trim()) return null;
    const cells = sizes.map((size) => ({ widthMm: cell.width_mm, depthMm: cell.depth_mm, heightMm: cell.height_mm, maxWeightKg: cell.max_weight_kg, ...size }));
    return (await calculate({ sku: state.sku, on: state.on ?? el.querySelector('[name="fitOn"]').value, uom, maxStackLayers: cell.max_stack_layers, cells })).cells;
  }

  // ───────────── size and capacity ─────────────
  const sizeHtml = () => `<form class="form">
    <div class="row three">${SIDES.map(([name, column, what]) => `<label>${what} (มม.) <input name="${name}" type="number" inputmode="numeric" min="1" max="100000" step="1" required value="${cell[column]}"></label>`).join('')}</div>
    ${goodsHtml()}
    ${uom ? `<label>ความจุ (${esc(uom)}) <input name="capacityQty" type="number" inputmode="decimal" min="0.001" step="any" required value="${cell.capacity_qty ?? ''}"></label>` : ''}
    <p class="hint muted">${cell.stock.length && uom ? `มีของอยู่ ${fmt(cell.qty_in_capacity_uom)} ${esc(uom)} ความจุต้องไม่น้อยกว่านี้` : 'เลือกสินค้าเพื่อคิดความจุจากขนาดจริง ถ้าไม่เลือก ระบบคิดตามสัดส่วนเมื่อเปลี่ยนขนาด แก้เองได้'}</p>
    <button class="wide">บันทึก</button></form>`;
  const readSize = (form) => Object.fromEntries(SIDES.map(([name]) => [name, Number(form.elements[name].value)]));

  async function submitSize(form) {
    const size = readSize(form);
    const input = form.elements.capacityQty;
    if (!state.fresh) {
      const { capacityQty: inProportion } = await send('PATCH', cell.id, { ...size, preview: true }); // also refuses a size that has no room
      const [fit] = await holds([size]) ?? [];
      if (fit?.qty === 0) throw new Error(fit.text);
      const capacityQty = fit?.qty ?? inProportion;
      if (input) input.value = capacityQty ?? '';
      state.fresh = true;
      form.querySelector('.hint').textContent = fit ? `${fit.text} ถ้าวางจริงได้ไม่เท่านี้ แก้ตัวเลขก่อนบันทึก` : `ขนาดนี้น่าจะจุ ${fmt(capacityQty)} ${uom} คิดตามสัดส่วนจากขนาดเดิม ถ้าวางจริงได้ไม่เท่านี้ แก้ตัวเลขก่อนบันทึก`;
      form.querySelector('button').textContent = 'บันทึก';
      form.querySelector('button').scrollIntoView({ block: 'nearest' });
      return;
    }
    const { cells } = await send('PATCH', cell.id, { ...size, ...(input?.value ? { capacityQty: Number(input.value) } : {}) });
    await done({ text: `บันทึก ${cell.code} แล้ว`, cells, labels: false });
  }

  // ───────────── split ─────────────
  function splitHtml() {
    if (cell.sub_code) return `<p>${esc(cell.code)} แบ่งมาแล้ว ถ้าต้องการหลายส่วนขึ้น ให้รวมกลับก่อนแล้วแบ่งใหม่</p>`;
    if (cell.stock.length) return `<p>${esc(cell.code)} ยังมีของอยู่ ย้ายออกก่อนจึงแบ่งได้</p>`;
    const [before, after] = choices.beside[state.axis];
    return `<form class="form">
      <div class="row"><label>แบ่งเป็น <select name="count">${Array.from({ length: MAX_PARTS - 1 }, (_, i) => `<option value="${i + 2}" ${i + 2 === state.count ? 'selected' : ''}>${i + 2} ส่วน</option>`).join('')}</select></label>
        <label>ตามแนว <select name="axis"><option value="width">กว้าง (${fmt(cell.width_mm)} มม.)</option><option value="depth" ${state.axis === 'depth' ? 'selected' : ''}>ลึก (${fmt(cell.depth_mm)} มม.)</option></select></label></div>
      ${before || after ? `<p class="ends"><span>${before ? `ติด ${esc(before)}` : ''}</span><span>${after ? `ติด ${esc(after)}` : ''}</span></p>` : ''}
      ${goodsHtml()}
      <div class="cut" aria-hidden="true">${state.parts.map((p, i) => `<i style="flex-grow:${Math.max(p.sizeMm, 1)}">${letter(i)}</i>`).join('')}</div>
      ${state.parts.map((p, i) => `<div class="part"><b class="mono">-${letter(i)}</b>
        <label>${state.axis === 'width' ? 'กว้าง' : 'ลึก'} (มม.) <input data-part="${i}" type="number" inputmode="numeric" min="1" step="1" required value="${p.sizeMm}" ${i === state.parts.length - 1 ? 'readonly tabindex="-1"' : ''}></label>
        ${uom ? `<label>ความจุ (${esc(uom)}) <input data-holds="${i}" type="number" inputmode="decimal" min="0.001" step="any" required value="${p.capacityQty ?? ''}"></label>` : ''}</div>`).join('')}
      ${state.note}
      ${state.parts.length ? `<button class="wide">${splitButton()}</button>` : ''}</form>`;
  }
  const splitButton = () => (state.fresh ? `แบ่งเป็น ${state.parts.length} ช่อง` : 'คิดความจุใหม่');
  async function planSplit(cut) {
    const { parts } = await send('POST', `${cell.id}/split`, { axis: state.axis, ...cut, preview: true });
    const size = state.axis === 'width' ? 'widthMm' : 'depthMm';
    const fits = await holds(parts.map((p) => ({ [size]: p.sizeMm, ...(cell.max_weight_kg ? { maxWeightKg: (cell.max_weight_kg * p.sizeMm) / total() } : {}) })));
    fits?.forEach((fit, i) => { parts[i].capacityQty = fit.qty || null; }); // where it does not fit, the person decides
    const note = fits ? `<div class="hint muted">${fits.map((fit, i) => `<p><b class="mono">-${letter(i)}</b> ${esc(fit.text)}</p>`).join('')}</div>` : '';
    Object.assign(state, { parts, note, fresh: true });
    draw();
  }
  async function submitSplit() {
    const parts = state.parts.map((p) => ({ sizeMm: p.sizeMm }));
    if (!state.fresh) return planSplit({ parts });
    const { cells } = await send('POST', `${cell.id}/split`, { axis: state.axis, parts: state.parts.map((p) => ({ sizeMm: p.sizeMm, ...(uom ? { capacityQty: p.capacityQty } : {}) })) });
    await done({ text: `แบ่ง ${cell.code} เป็น ${cells.map((c) => c.code).join(', ')} แล้ว ติดป้ายใหม่ทุกช่อง`, cells, labels: true });
  }
  /** A new size for one part: the last part takes what is left. */
  function resizePart(input) {
    const { parts } = state;
    parts[Number(input.dataset.part)].sizeMm = Number(input.value);
    const last = parts.length - 1;
    parts[last].sizeMm = total() - parts.slice(0, last).reduce((sum, p) => sum + p.sizeMm, 0);
    el.querySelector(`[data-part="${last}"]`).value = parts[last].sizeMm;
    el.querySelectorAll('.cut i').forEach((bar, i) => { bar.style.flexGrow = Math.max(parts[i].sizeMm, 1); });
    state.fresh = false;
    el.querySelector('form > button').textContent = splitButton();
  }

  // ───────────── merge, and undo ─────────────
  function mergeHtml() {
    const { merges, restore } = choices;
    const back = restore && (restore.kind === 'split' ? `รวม ${list(restore.codes)} กลับเป็น ${list(restore.to)}` : `แยกกลับเป็น ${list(restore.to)}`);
    // the last two parts together are the whole cell again: that is one choice, not two
    const others = restore?.kind === 'split' && restore.codes.length === 2 ? [] : merges;
    return `${restore ? `<div class="taps"><button type="button" class="tap" data-restore ${restore.inTheWay.length ? 'disabled' : ''}><span>${back}</span></button></div>
        ${restore.inTheWay.length ? `<p class="muted">${list(restore.inTheWay)} ยังมีของหรือปิดอยู่ ทำให้ว่างและเปิดใช้ก่อน</p>` : ''}` : ''}
      ${others.length ? `<h3>รวมกับช่องที่ติดกัน</h3><div class="taps">${others.map((m) => `<button type="button" class="tap" data-merge="${m.id}"><b class="mono">${esc(m.code)}</b></button>`).join('')}</div>` : ''}
      ${!restore && !others.length ? `<p>${cell.stock.length ? `${esc(cell.code)} ยังมีของอยู่ ย้ายออกก่อนจึงรวมได้` : 'ไม่มีช่องติดกันที่รวมได้ตอนนี้ ช่องข้าง ๆ ต้องว่าง เปิดใช้อยู่ และขนาดเท่ากันด้านที่ติดกัน'}</p>` : ''}`;
  }
  async function merge(id) {
    const { cells } = await send('POST', 'merge', { a: cell.id, b: id });
    const other = choices.merges.find((m) => m.id === id).code;
    await done({ text: `รวม ${cell.code} กับ ${other} แล้ว ใช้ป้าย ${cells[0].code} ลอกอีกป้ายออก`, cells, labels: false });
  }
  async function restore() {
    const { cells } = await send('POST', `${cell.id}/restore`, {});
    await done({ text: `ตอนนี้เป็น ${cells.map((c) => c.code).join(', ')} ติดป้ายให้ตรงรหัส`, cells, labels: true });
  }

  // ───────────── the form ─────────────
  function draw() {
    el.innerHTML = `<div class="cell-editor">
      <div class="order-head"><div class="code">${esc(cell.code)}</div><button type="button" class="ghost" data-close>กลับ</button></div>
      <div class="tasks">${Object.entries(TASKS).map(([task, name]) => `<button type="button" data-task="${task}" aria-pressed="${task === state.task}">${name}</button>`).join('')}</div>
      <p class="editor-msg msg err" role="alert"></p>
      ${{ size: sizeHtml, split: splitHtml, merge: mergeHtml }[state.task]()}</div>`;
    const box = el.firstElementChild;
    box.addEventListener('click', onClick);
    box.addEventListener('input', onInput);
    box.addEventListener('submit', (e) => {
      e.preventDefault();
      e.stopPropagation();
      run(() => (state.task === 'size' ? submitSize(e.target) : submitSplit()));
    });
  }
  function onClick(e) {
    const button = e.target.closest('button');
    if (!button || button.type === 'submit') return;
    e.stopPropagation(); // the page's own taps are not for this form
    const { task, merge: id } = button.dataset;
    if ('close' in button.dataset) return close();
    if (task) {
      Object.assign(state, { task, fresh: true, note: '' });
      draw();
      if (task === 'split' && el.querySelector('form')) run(() => planSplit({ count: state.count }));
    } else if (id) {
      if (confirm(`รวม ${cell.code} กับ ${button.textContent.trim()} เป็นช่องเดียว?`)) run(() => merge(id));
    } else if ('restore' in button.dataset && confirm(`${button.textContent.trim()}?`)) run(restore);
  }
  function onInput(e) {
    e.stopPropagation();
    const { name, dataset, value } = e.target;
    const asked = name === 'fitSku' || name === 'fitOn';
    if (name === 'fitSku') state.sku = value;
    if (name === 'fitOn') state.on = value;
    if (state.task === 'size') {
      if (name === 'capacityQty') return;
      const size = readSize(e.target.form);
      const asBefore = SIDES.every(([side, column]) => size[side] === cell[column]);
      state.fresh = !uom || (asBefore && !(asked && state.sku.trim()));
      e.target.form.querySelector('button').textContent = state.fresh ? 'บันทึก' : 'คิดความจุใหม่';
    } else if (asked) {
      state.fresh = false;
      el.querySelector('form > button').textContent = splitButton();
    } else if (dataset.part) resizePart(e.target);
    else if (dataset.holds) state.parts[Number(dataset.holds)].capacityQty = Number(value);
    else {
      Object.assign(state, name === 'count' ? { count: Number(value) } : { axis: value });
      run(() => planSplit({ count: state.count }));
    }
  }
  draw();
}
