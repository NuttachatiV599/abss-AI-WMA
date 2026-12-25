// The latest stock of the warehouse, kept on this device for when the system is down.
//
// Every AWM page refreshes the copy while people work, so nobody has to remember it. The backup page and what it
// loads are kept next to it, and sw.js serves them when the network does not. Needs https (or localhost).

import { api } from './common.js';

const COPIES = 'awm-copies';
const PAGE = 'awm-backup-page'; // sw.js reads it
const FILES = [
  '/backup.html', '/backup.js', '/backup.css', '/backup-sheets.js', '/style.css', '/shell.js', '/bell.js', '/alert-text.js', '/common.js', '/roles.js', '/warehouses.js', '/offline-copy.js', '/spreadsheet.js',
  ...['thai-400', 'thai-600', 'latin-400', 'latin-600'].map((f) => `/fonts/plex-thai-${f}.woff2`),
];
const MAX_AGE = 30 * 60_000;
const CHECK_EVERY = 5 * 60_000;
const supported = 'caches' in globalThis && 'serviceWorker' in navigator;

const urlOf = (companyId, warehouseId) => `/copy/${companyId}/${warehouseId}`;

/** The warehouse from the system, also put on this device. `signal` gives up on a network that does not answer. */
export async function fetchCopy(company, warehouse, signal) {
  const copy = { ...await api(`/api/warehouses/${warehouse.id}/backup`, { signal }), company: { id: company.id, name: company.name } };
  if (supported) await (await caches.open(COPIES)).put(urlOf(company.id, warehouse.id), Response.json(copy)).catch(console.warn);
  return copy;
}

/** Every copy on this device, newest first. */
export async function savedCopies() {
  if (!supported) return [];
  const cache = await caches.open(COPIES);
  const copies = await Promise.all((await cache.keys()).map(async (key) => (await cache.match(key)).json()));
  return copies.sort((a, b) => b.takenAt.localeCompare(a.takenAt));
}

/** Removes the copies from this device; with `keep`, only those of companies not in it. */
export async function forgetCopies(keep = []) {
  if (!supported) return;
  const cache = await caches.open(COPIES);
  for (const key of await cache.keys()) if (!keep.includes(new URL(key.url).pathname.split('/')[2])) await cache.delete(key);
}

/** Keeps the copy of the open warehouse fresh for as long as the page is in use. It never disturbs the page. */
export async function keepCopies(me, warehouse) {
  if (!supported) return;
  const refresh = async () => {
    if (document.hidden) return;
    const saved = (await savedCopies()).find((c) => c.warehouse.id === warehouse.id && c.company.id === me.company.id);
    if (saved && Date.now() - Date.parse(saved.takenAt) < MAX_AGE) return;
    await fetchCopy(me.company, warehouse);
    await keepPage();
  };
  try {
    await forgetCopies(me.companies.map((c) => c.id)); // someone who left a company, or another person on this device
    await navigator.serviceWorker.register('/sw.js');
    if (!warehouse) return;
    if (!(await caches.has(PAGE))) await keepPage();
    await refresh();
  } catch (e) { console.warn('offline copy', e); }
  if (warehouse) setInterval(() => refresh().catch((e) => console.warn('offline copy', e)), CHECK_EVERY);
}

/** All files or none: a page from one release never runs with scripts from another. */
async function keepPage() {
  const files = await Promise.all(FILES.map(async (path) => {
    const res = await fetch(path, { cache: 'no-cache' });
    if (!res.ok) throw new Error(`${path} ${res.status}`);
    // A new Response, because the host answers /backup.html with a redirect and a browser refuses to open a redirected copy.
    return [path, new Response(await res.blob(), { headers: { 'content-type': res.headers.get('content-type') } })];
  }));
  const cache = await caches.open(PAGE);
  for (const [path, res] of files) await cache.put(path, res);
}
