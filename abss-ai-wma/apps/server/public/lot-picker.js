// The list under a Lot box: the Lots that can be picked, the one FIFO takes first on top. Typing narrows it, and
// anything may still be typed. One popover serves every line; it floats, so nothing on the page moves when it opens.

import { esc } from './common.js';

/**
 * `list` holds the lines (`.line` with an `input[data-k="lotNo"]`). `lotsFor(row)` gives its Lots, or null when they could
 * not be fetched; `amount(row, free)` writes a quantity. Choosing fills the box and fires its input event.
 */
export function lotPicker({ list, popover, lotsFor, amount }) {
  let input = null;  // the box the popover belongs to
  let active = -1;
  const isLot = (el) => el.matches?.('input[data-k="lotNo"]');
  const options = () => [...popover.querySelectorAll('[role="option"]')];

  async function open(box, all = false) {
    input = box;
    const row = box.closest('.line');
    const lots = await lotsFor(row);
    if (input !== box || !box.isConnected) return; // moved on while it was loading
    const typed = all ? '' : box.value.trim().toLowerCase();
    const found = (lots ?? []).map((l, i) => ({ ...l, rank: i + 1 })).filter((l) => l.lotNo.toLowerCase().includes(typed));
    popover.innerHTML = lots === null ? '<p class="small muted">โหลดรายการ Lot ไม่ได้ พิมพ์เองได้</p>'
      : lots.length === 0 ? '<p class="small muted">ไม่มี Lot ที่เบิกได้ในคลังนี้</p>'
      : found.length === 0 ? '<p class="small muted">ไม่มี Lot ที่ตรงกับที่พิมพ์</p>'
      : `${typed ? '' : `<div role="option" id="lot-0" data-lot=""><span class="rank">–</span><b>ไม่ระบุ</b><span></span><span class="small muted">ระบบเลือก Lot ตาม FIFO ให้</span></div>`}
        ${found.map((l) => `<div role="option" id="lot-${l.rank}" data-lot="${esc(l.lotNo)}" aria-selected="${l.lotNo === box.value.trim()}"><span class="rank">${l.rank}</span><span><b>${esc(l.lotNo)}</b>${l.rank === 1 ? '<span class="chip">ออกก่อน</span>' : ''}</span><span>${esc(amount(row, l.free))}</span>
          <span class="small muted">รับ ${l.receivedDate}${l.expiryDate ? ` · หมดอายุ ${l.expiryDate}` : ''}${l.cells > 1 ? ` · ${l.cells} ช่อง` : ''}</span></div>`).join('')}`;
    active = -1;
    if (!popover.matches(':popover-open')) popover.showPopover();
    box.setAttribute('aria-expanded', 'true');
    box.removeAttribute('aria-activedescendant');
    place();
  }
  /** Under the box, or above it when there is more room there; always inside the window. */
  function place() {
    const at = input.getBoundingClientRect();
    const { offsetWidth: w, offsetHeight: h } = popover;
    const below = innerHeight - at.bottom;
    popover.style.left = `${Math.max(8, Math.min(at.right - w, innerWidth - w - 8))}px`;
    popover.style.top = `${below < h + 8 && at.top > below ? Math.max(8, at.top - h - 4) : at.bottom + 4}px`;
  }
  function close() {
    if (popover.matches(':popover-open')) popover.hidePopover();
    input?.setAttribute('aria-expanded', 'false');
    input?.removeAttribute('aria-activedescendant');
    input = null;
  }
  function choose(option) {
    const box = input;
    close();
    box.value = option.dataset.lot;
    box.dispatchEvent(new Event('input', { bubbles: true }));
    close(); // the input event opened it again
  }
  function move(step) {
    const all = options();
    if (all.length === 0) return;
    all[active]?.classList.remove('active');
    active = (active + step + all.length + (active < 0 && step < 0 ? 1 : 0)) % all.length;
    all[active].classList.add('active');
    all[active].scrollIntoView({ block: 'nearest' });
    input.setAttribute('aria-activedescendant', all[active].id);
  }

  list.addEventListener('focusin', (e) => { if (isLot(e.target)) open(e.target, true); });
  list.addEventListener('click', (e) => { if (isLot(e.target) && !input) open(e.target, true); });
  list.addEventListener('input', (e) => { if (isLot(e.target)) open(e.target); });
  list.addEventListener('focusout', (e) => { if (e.target === input) close(); });
  list.addEventListener('scroll', () => { if (input) place(); });
  addEventListener('resize', () => { if (input) place(); });
  list.addEventListener('keydown', (e) => {
    if (!isLot(e.target)) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (input) move(e.key === 'ArrowDown' ? 1 : -1); else open(e.target, true);
    } else if (e.key === 'Enter' && input && active >= 0) {
      e.preventDefault();
      choose(options()[active]);
    } else if (e.key === 'Escape' && input) {
      e.preventDefault(); // closes the list, not the whole form
      close();
    }
  });
  popover.addEventListener('pointerdown', (e) => e.preventDefault()); // the box keeps the focus
  popover.addEventListener('mousedown', (e) => e.preventDefault());
  popover.addEventListener('click', (e) => { const option = e.target.closest('[role="option"]'); if (option && input) choose(option); });
}
