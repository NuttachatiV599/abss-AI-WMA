// The frame around every AWM page: the side menu, who is signed in, and which warehouse is open.
//
// A page is an HTML file with <aside id="side" class="side">, <header class="bar"> with its <h1> and own
// tools, and <main>. Its script starts with `await openPage('<id in NAV>')`. To add a page: add its line to NAV.

import { drawBell, startBell } from './bell.js';
import { $, api, esc, COMPANY_KEY } from './common.js';
import { forgetCopies, keepCopies } from './offline-copy.js';
import { ROLE_TH, nameOf } from './roles.js';
import { chooseWarehouse, showSwitcher } from './warehouses.js';

// `need`: any one of these rights (roles.js) shows the item and opens the page; the API checks again on every request.
const NAV = [
  { items: [
    { id: 'kpi', href: '/kpi.html', label: 'Dashboard', need: 'kpi', icon: '<path d="M4 4v16h16"/><path d="M8.5 16v-4M12.5 16V8M16.5 16v-6"/>' },
  ] },
  { title: 'งานคลัง', items: [
    { id: 'twin', href: '/#cell', label: 'คลัง 3D', icon: '<path d="m12 3 8 4.5v9L12 21l-8-4.5v-9z"/><path d="m4 7.5 8 4.5 8-4.5M12 12v9"/>' },
    { id: 'phone', href: '/phone.html', label: 'สแกนด้วยมือถือ', icon: '<rect x="7" y="2.5" width="10" height="19" rx="2"/><path d="M10 8v5M12 8v5M14 8v5M11 18.5h2"/>' },
    { id: 'move', href: '/#move', label: 'รับ / เบิก / โอน', need: 'receive pick transfer', icon: '<path d="M7 4v16m0 0-3-3m3 3 3-3M17 20V4m0 0-3 3m3-3 3 3"/>' },
    { id: 'purchases', href: '/purchases.html', label: 'ใบสั่งซื้อ / รับเข้า', need: 'receive purchases', icon: '<path d="M2.5 6.5h11v10h-11zM13.5 10h4l4 3.5v3h-8z"/><circle cx="7" cy="18" r="1.8"/><circle cx="17.5" cy="18" r="1.8"/>' },
    { id: 'quality', href: '/quality.html', label: 'ตรวจ QC', need: 'receive quality', icon: '<circle cx="11" cy="11" r="7"/><path d="m16.2 16.2 4.3 4.3M8 11.2l2.2 2.2 3.8-4.2"/>' },
    { id: 'orders', href: '/orders.html', label: 'ใบเบิก', need: 'pick orders', icon: '<path d="M6 3h9l4 4v14H6z"/><path d="M15 3v4h4M9 12h7M9 16h4"/>' },
    { id: 'shipping', href: '/shipping.html', label: 'แพ็ก / จัดส่ง', need: 'ship ship_manage', icon: '<path d="M3.5 8 12 4l8.5 4v8.5L12 20.5l-8.5-4z"/><path d="M3.5 8 12 12l8.5-4M12 12v8.5M7.7 6l8.5 4v3.5"/>' },
    { id: 'layout', href: '/layout.html', label: 'วางผัง 2D', need: 'layout', icon: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 10h18M10 10v10"/>' },
    { id: 'labels', href: '/labels.html', label: 'พิมพ์ป้ายช่อง', need: 'receive pick transfer count layout', icon: '<path d="M7 9V3h10v6M7 17H4V9h16v8h-3"/><path d="M7 14h10v7H7z"/>' },
    { id: 'opening', href: '/opening.html', label: 'สต็อกตั้งต้น', need: 'count count_manage', icon: '<rect x="5" y="4" width="14" height="17" rx="2"/><path d="M9 4V2.8h6V4M8.5 12.5l2.4 2.4 4.6-4.9"/>' },
    { id: 'counts', href: '/counts.html', label: 'นับสต็อก', need: 'count count_manage', icon: '<path d="M20 11.5V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h5"/><path d="M8 9h8M8 13h4"/><circle cx="17" cy="17" r="3.2"/><path d="m19.4 19.4 2.1 2.1"/>' },
    { id: 'rfid', href: '/rfid.html', label: 'ตรวจด้วย RFID', need: 'rfid', icon: '<circle cx="12" cy="13" r="1.8"/><path d="M8.4 9.4a5 5 0 0 0 0 7.2M15.6 9.4a5 5 0 0 1 0 7.2M5.5 6.5a9 9 0 0 0 0 13M18.5 6.5a9 9 0 0 1 0 13"/>' },
    { id: 'alerts', href: '/alerts.html', label: 'แจ้งเตือนสต็อก', need: 'alerts', icon: '<path d="M12 4 2.8 20h18.4z"/><path d="M12 10v4.5M12 17.2v.2"/>' },
    { id: 'backup', href: '/backup.html', label: 'แผนสำรอง', icon: '<path d="M12 3 4.5 6v5.5c0 4.6 3.1 7.9 7.5 9.5 4.4-1.6 7.5-4.9 7.5-9.5V6z"/><path d="M12 8v4.5M12 15.8v.2"/>' },
  ] },
  { title: 'ข้อมูลหลัก', items: [
    { id: 'products', href: '/products.html', label: 'สินค้า', icon: '<path d="m3 12 9-9h8v8l-9 9z"/><circle cx="16" cy="8" r="1.3"/>' },
    { id: 'warehouses', href: '/warehouses.html', label: 'คลังสินค้า', icon: '<path d="M3 21V9l9-5 9 5v12"/><path d="M7 21v-8h10v8M7 17h10"/>' },
    { id: 'templates', href: '/templates.html', label: 'แบบช่องเก็บ', icon: '<path d="M4 3v18M20 3v18M4 7h16M4 13h16M4 19h16"/>' },
  ] },
  { title: 'ตรวจสอบและตั้งค่า', items: [
    { id: 'history', href: '/history.html', label: 'ประวัติการแก้ไข', need: 'history', icon: '<path d="M3.5 12a8.5 8.5 0 1 0 2.6-6.1L3.5 8.4M3.5 3.8v4.6h4.6"/><path d="M12 7.5V12l3 2"/>' },
    { id: 'connect', href: '/connect.html', label: 'เชื่อมระบบภายนอก', need: 'people', icon: '<path d="M9 3v5M15 3v5M6 8h12v3a6 6 0 0 1-12 0zM12 17v4"/>' },
    { id: 'files', href: '/files.html', label: 'รับไฟล์อัตโนมัติ', need: 'files', icon: '<path d="M3 6.5h6l2 2.5h10v10.5H3z"/><path d="M12 11.5v5m0 0-2-2m2 2 2-2"/>' },
    { id: 'api-doc', href: '/api-doc.html', label: 'API Doc', need: 'files people rfid', icon: '<path d="M12 6.5C10 5 7 4.5 3.5 4.5v13.5c3.5 0 6.5.5 8.5 2 2-1.5 5-2 8.5-2V4.5C17 4.5 14 5 12 6.5zM12 6.5V20"/>' },
    { id: 'people', href: '/people.html', label: 'ผู้ใช้และสิทธิ์', need: 'people', icon: '<circle cx="9" cy="8" r="3.5"/><path d="M2.5 20a6.5 6.5 0 0 1 13 0M16 4.8a3.5 3.5 0 0 1 0 6.4M18 14.2a6.5 6.5 0 0 1 3.5 5.8"/>' },
  ] },
];
const icon = (paths) => `<svg class="icon" viewBox="0 0 24 24" aria-hidden="true">${paths}</svg>`;
const MENU = '<path d="M4 6h16M4 12h16M4 18h16"/>';
const CLOSE = '<path d="m6 6 12 12M18 6 6 18"/>';
const LOGOUT = '<path d="M10 4H5v16h5M15 8l4 4-4 4M19 12H9"/>';

const RAIL_KEY = 'awm.rail';
const RIGHTS_KEY = 'awm.rights'; // only so the menu does not flicker between pages
const drawer = matchMedia('(max-width: 900px)');

/**
 * Draws the frame, signs in and picks the warehouse: { me, warehouses, warehouse }, or null after showing why not.
 * `beforeLeave` finishes the page's own saving before the menu goes elsewhere; if it throws, the page stays.
 * `onUnreachable` lets a page work without the system: it runs instead of the gate when nothing answers.
 */
export async function openPage(id, { beforeLeave = async () => {}, onUnreachable } = {}) {
  drawFrame(id, beforeLeave);
  try {
    const me = await signIn();
    if (!me) return null;
    showMe(me, beforeLeave);
    const need = NAV.flatMap((g) => g.items).find((i) => i.id === id).need?.split(' ');
    if (need && !can(...need)) return gate('เปิดหน้านี้ไม่ได้', `บัญชีนี้ไม่มีสิทธิ์ ${need.map((n) => `“${nameOf(n)}”`).join(' หรือ ')} ให้ผู้ดูแลระบบเปิดให้`, me), null;
    const warehouses = await api('/api/warehouses');
    const warehouse = chooseWarehouse(warehouses, me);
    if (can('files', 'alerts')) startBell(beforeLeave);
    if (warehouse) for (const a of document.querySelectorAll('#side a[href^="/"]')) a.search = `?warehouse=${warehouse.id}`;
    if ($('#warehouse')) showSwitcher({ warehouses, current: warehouse, beforeLeave });
    keepCopies(me, warehouse);
    return { me, warehouses, warehouse };
  } catch (e) {
    if (!unreachable(e)) return gate('เปิดหน้านี้ไม่ได้', e.message), null;
    if (onUnreachable) return onUnreachable(e), null;
    gate('เชื่อมต่อระบบไม่ได้', 'ลองโหลดหน้านี้ใหม่ ถ้ายังไม่ได้ ใช้สต็อกล่าสุดที่เก็บไว้ในเครื่องนี้ทำงานต่อบนกระดาษ');
    document.querySelector('.gate .card').insertAdjacentHTML('beforeend', '<p><a class="button" href="/backup.html">เปิดแผนสำรอง</a></p>');
    return null;
  }
}

/** No answer at all, or the server or its database is down; not a refusal. */
const unreachable = (e) => e.status === undefined || e.status >= 500;

/** Covers the page, not the menu, with a reason why it cannot be used. */
export function gate(title, text, me) {
  const el = document.createElement('div');
  el.className = 'gate';
  el.innerHTML = `<div class="card" role="alert"><h2>${esc(title)}</h2><p>${esc(text)}</p>
    ${me?.email ? `<p class="muted">เข้าสู่ระบบด้วย ${esc(me.email)}</p>` : ''}
    <p><a href="${esc(me?.logoutUrl ?? '/cdn-cgi/access/logout')}">ออกจากระบบ / ใช้บัญชีอื่น</a></p></div>`;
  document.querySelector('.gate')?.remove();
  document.body.append(el);
  document.body.classList.add('gated');
}

/** The signed-in person with a company to work in, or null after showing why not. */
async function signIn() {
  let me;
  try { me = await api('/api/me'); } catch (e) {
    if (unreachable(e)) throw e;
    setRights(null);
    return gate('เข้าสู่ระบบไม่สำเร็จ', e.status === 401 ? 'กรุณาเปิดผ่านลิงก์ที่มีการ login (Cloudflare Access) อีกครั้ง' : e.message), null;
  }
  if (me.userId && me.company) return me;
  setRights(null);
  gate(...(me.userId
    ? ['ยังไม่ได้อยู่ในบริษัทใด', 'แจ้งผู้ดูแลระบบของบริษัทให้เพิ่มอีเมลนี้']
    : ['ยังไม่มีสิทธิ์ใช้งาน', 'บัญชีนี้ login ได้แล้ว แต่ยังไม่ได้ถูกเพิ่มเข้าบริษัทใน AWM แจ้งผู้ดูแลระบบของบริษัทให้เพิ่มอีเมลนี้']), me);
  return null;
}

// ───────────────────────── rights ─────────────────────────
let held = [];
const opened = new CSSStyleSheet();
document.adoptedStyleSheets.push(opened);
/** Whether the person has any one of these rights. For what is only shown or hidden, write data-need="a b" in the HTML instead. */
export const can = (...rights) => rights.some((r) => held.includes(r));

/** null = nobody is signed in: everything with a data-need is hidden. */
function setRights(rights) {
  held = rights ?? [];
  opened.replaceSync(`[data-need]${held.map((r) => `:not([data-need~="${r}"])`).join('')} { display: none !important; }`);
  document.body.classList.toggle('knows-rights', rights !== null);
  localStorage.setItem(RIGHTS_KEY, JSON.stringify(rights));
}
const lastRights = () => { try { const r = JSON.parse(localStorage.getItem(RIGHTS_KEY)); return Array.isArray(r) ? r : null; } catch { return null; } };

/** The company and the person in the side menu, and what their rights let them see. */
export function showMe(me, beforeLeave = async () => {}) {
  setRights(me.company.rights);
  localStorage.setItem(COMPANY_KEY, me.company.id);
  const company = $('#company');
  company.innerHTML = me.companies.length > 1
    ? `<select aria-label="บริษัท">${me.companies.map((c) => `<option value="${c.id}" ${c.id === me.company.id ? 'selected' : ''}>${esc(c.name)}</option>`).join('')}</select>`
    : `<span>${esc(me.company.name)}</span>`;
  company.querySelector('select')?.addEventListener('change', async (e) => {
    try { await beforeLeave(); } catch { e.target.value = me.company.id; return; }
    localStorage.setItem(COMPANY_KEY, e.target.value);
    location.reload();
  });
  const name = me.displayName || me.email;
  $('#me').innerHTML = `
    <span class="avatar" aria-hidden="true" title="${esc(me.email)}">${esc([...name][0].toUpperCase())}</span>
    <span class="who"><b title="${esc(me.email)}">${esc(name)}</b><small>${ROLE_TH[me.company.role]}</small></span>
    <a href="${esc(me.logoutUrl)}" aria-label="ออกจากระบบ" title="ออกจากระบบ">${icon(LOGOUT)}</a>`;
}

// ───────────────────────── the menu ─────────────────────────
function drawFrame(id, beforeLeave) {
  setRights(lastRights());
  const item = (i) => {
    const [path, hash] = i.href.split('#');
    // on its own page the item only changes the tab, so the address keeps its ?warehouse=
    const href = path === location.pathname && hash ? `#${hash}` : i.href;
    return `<li ${i.need ? `data-need="${i.need}"` : ''}><a href="${href}" data-page="${i.id}" title="${i.label}">${icon(i.icon)}<span>${i.label}</span></a></li>`;
  };
  $('#side').innerHTML = `
    <div class="side-head">
      <a class="logo" href="/" title="AWM"><i aria-hidden="true"></i><span>AWM</span></a>
      <button type="button" class="icon-button" id="menu-close" aria-label="ปิดเมนู">${icon(CLOSE)}</button>
    </div>
    <div id="company" class="company"></div>
    <nav aria-label="เมนูหลัก" data-need="view">${NAV.map((g) => `
      <section ${g.items.every((i) => i.need) ? `data-need="${g.items.map((i) => i.need).join(' ')}"` : ''}>${g.title ? `<h2>${g.title}</h2>` : ''}<ul>${g.items.map(item).join('')}</ul></section>`).join('')}
    </nav>
    <div id="me" class="me"></div>`;
  $('.bar').insertAdjacentHTML('afterbegin', `<button type="button" class="icon-button" id="menu" aria-controls="side" aria-label="เมนู">${icon(MENU)}</button>`);
  drawBell();
  document.body.insertAdjacentHTML('beforeend', '<div id="scrim"></div>');
  markCurrent(id);
  $('#side [aria-current]')?.scrollIntoView({ block: 'nearest' }); // the menu can be longer than the screen

  // One button: narrows the menu to icons on a desk screen, slides it in on a small one.
  const saved = localStorage.getItem(RAIL_KEY);
  document.body.classList.toggle('rail', saved ? saved === '1' : innerWidth < 1360);
  const expanded = () => $('#menu').setAttribute('aria-expanded',
    String(drawer.matches ? document.body.classList.contains('menu-open') : !document.body.classList.contains('rail')));
  const openDrawer = (open) => {
    document.body.classList.toggle('menu-open', open);
    for (const el of [$('.bar'), $('main')]) el.inert = open;
    expanded();
    (open ? $('#menu-close') : $('#menu')).focus();
  };
  expanded();
  drawer.addEventListener('change', () => { if (document.body.classList.contains('menu-open')) openDrawer(false); expanded(); });
  $('#menu').addEventListener('click', () => {
    if (drawer.matches) return openDrawer(true);
    localStorage.setItem(RAIL_KEY, document.body.classList.toggle('rail') ? '1' : '0');
    expanded();
  });
  $('#menu-close').addEventListener('click', () => openDrawer(false));
  $('#scrim').addEventListener('click', () => openDrawer(false));
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && document.body.classList.contains('menu-open')) openDrawer(false); });

  $('#side').addEventListener('click', async (e) => {
    const a = e.target.closest('a');
    if (!a || e.ctrlKey || e.metaKey || e.shiftKey) return;
    if (document.body.classList.contains('menu-open')) openDrawer(false);
    if (a.getAttribute('href').startsWith('#')) return;
    e.preventDefault();
    try { await beforeLeave(); } catch { return; } // the page says why
    if (a.closest('#me')) await forgetCopies(); // signing out leaves no stock behind on this device
    location.href = a.href;
  });
}

/** Lights the menu item of the page (or tab) being shown. */
export function markCurrent(id) {
  for (const a of document.querySelectorAll('#side [data-page]')) {
    if (a.dataset.page === id) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current');
  }
}
