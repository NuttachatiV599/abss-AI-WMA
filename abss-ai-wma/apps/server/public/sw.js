// Keeps the backup page openable when the system is down. It only steps in when the network fails:
// with a working system every page, script and API answer comes from the server as if this file did not exist.

const PAGE = 'awm-backup-page'; // filled by offline-copy.js
const PATIENCE = 6000; // Wi-Fi that is up while the internet behind it is not never answers

addEventListener('install', () => skipWaiting());
addEventListener('activate', (event) => event.waitUntil(clients.claim()));

addEventListener('fetch', (event) => {
  const { request } = event;
  const url = new URL(request.url);
  if (request.method !== 'GET' || url.origin !== location.origin || /^\/(api|cdn-cgi)\//.test(url.pathname)) return;
  if (request.mode === 'navigate') event.respondWith(navigate(request, url));
  else event.respondWith(file(request, url));
});

async function navigate(request, url) {
  const isBackup = /^\/backup(\.html)?$/.test(url.pathname);
  if (isBackup) return withCopy(request, '/backup.html');
  try { return await fetch(request); } catch (error) {
    // any other page cannot work without the system, so it leads to the one that can
    if (await caches.match('/backup.html', { cacheName: PAGE })) return Response.redirect('/backup.html');
    throw error;
  }
}

async function file(request, url) {
  return (await caches.match(url.pathname, { cacheName: PAGE })) ? withCopy(request, url.pathname) : fetch(request);
}

/** The server's answer, or the copy when there is none, it is an error, or it takes too long. */
async function withCopy(request, path) {
  const copy = await caches.match(path, { cacheName: PAGE });
  if (!copy) return fetch(request);
  const late = new Promise((resolve) => { setTimeout(resolve, PATIENCE, copy); });
  const answer = fetch(request).then((res) => (res.status >= 500 ? copy : res), () => copy);
  return Promise.race([answer, late]);
}
