// Every warehouse of the company, site by site, with the way into its 3D view and its layout.

import { $, api, esc, fmt } from './common.js';
import { openPlanImport } from './plan-import.js';
import { openPage } from './shell.js';
import { bySite, drawFloor, openForm, pageUrl } from './warehouses.js';

let warehouses = [];
let sites = [];

const card = (w) => `
  <article class="card">
    <h2>${esc(w.name)} <span class="chip">${esc(w.code)}</span></h2>
    <div class="floor-preview">${drawFloor(w.width_mm, w.length_mm)}</div>
    <p class="muted">สูง ${fmt(w.height_mm / 1000)} ม.</p>
    <div class="actions">
      <a class="button" href="${pageUrl('/', w)}">ดู 3D</a>
      <a class="button ghost" data-need="layout" href="${pageUrl('/layout.html', w)}">วางผัง 2D</a>
      <button type="button" data-need="layout" data-edit="${w.id}">แก้ไข</button>
    </div>
  </article>`;

const siteSection = (s, list) => `
  <section class="site">
    <header>
      <div><h2>${esc(s.name)}</h2><p class="muted">${[`${fmt(list.length)} คลัง`, s.address].filter(Boolean).map(esc).join(' · ')}</p></div>
      <div class="actions" data-need="layout">
        <button type="button" data-edit-site="${s.id}">แก้ไขไซต์</button>
        <button type="button" data-add-to="${s.id}">+ เพิ่มคลังในไซต์นี้</button>
      </div>
    </header>
    <div class="cards">${list.map(card).join('') || '<p class="card muted">ยังไม่มีคลังในไซต์นี้</p>'}</div>
  </section>`;

function draw() {
  const alone = warehouses.filter((w) => !w.site_id);
  const cards = `<div class="cards">${alone.map(card).join('')}</div>`;
  if (warehouses.length + sites.length === 0) $('#warehouses').innerHTML = '<p class="card muted">ยังไม่มีคลัง</p>';
  else if (sites.length === 0) $('#warehouses').innerHTML = cards;
  else {
    const inSite = new Map(bySite(warehouses));
    $('#warehouses').innerHTML = sites.map((s) => siteSection(s, inSite.get(s.name) ?? [])).join('')
      + (alone.length ? `<section class="site"><header><div><h2>ไม่ระบุไซต์</h2><p class="muted" data-need="layout">กดแก้ไขที่คลังเพื่อเลือกไซต์</p></div></header>${cards}</section>` : '');
  }
}

function openSite(site) {
  const dialog = document.createElement('dialog');
  const empty = !warehouses.some((w) => w.site_id === site.id);
  dialog.innerHTML = `<form class="form">
    <h2>แก้ไขไซต์</h2>
    <label>ชื่อไซต์ <input name="siteName" required maxlength="120" value="${esc(site.name)}"></label>
    <label>ที่อยู่ <input name="address" maxlength="300" value="${esc(site.address)}"></label>
    <p class="msg err" role="alert"></p>
    <div class="dialog-actions">
      ${empty ? '<button type="button" class="ghost" data-delete>ลบไซต์</button>' : ''}
      <button type="button" class="ghost" data-cancel>ยกเลิก</button><button>บันทึก</button>
    </div>
  </form>`;
  const form = dialog.querySelector('form');
  const send = async (options) => {
    try {
      await api(`/api/sites/${site.id}`, options);
      dialog.close();
      await load();
    } catch (e) { dialog.querySelector('.msg').textContent = e.message; }
  };
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    send({ method: 'PUT', body: JSON.stringify({ name: form.elements.siteName.value, address: form.elements.address.value }) });
  });
  dialog.querySelector('[data-cancel]').addEventListener('click', () => dialog.close());
  dialog.querySelector('[data-delete]')?.addEventListener('click', () => send({ method: 'DELETE' }));
  dialog.addEventListener('close', () => dialog.remove());
  document.body.append(dialog);
  dialog.showModal();
}

async function load() {
  [warehouses, sites] = await Promise.all([api('/api/warehouses'), api('/api/sites')]);
  draw();
}

$('#warehouses').addEventListener('click', (e) => {
  const { edit, editSite, addTo } = e.target.dataset;
  if (edit) openForm(warehouses.find((w) => w.id === edit));
  else if (editSite) openSite(sites.find((s) => s.id === editSite));
  else if (addTo) openForm(null, { siteId: addTo });
});
$('#add').addEventListener('click', () => openForm());
$('#import').addEventListener('click', () => openPlanImport(sites));
const page = await openPage('warehouses');
if (page) {
  warehouses = page.warehouses;
  sites = await api('/api/sites');
  draw();
}
