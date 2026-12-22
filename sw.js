/* AIKF Capture Service Worker: App-Shell-Cache, Teilen-Ziel, Background Sync. */
'use strict';
const VERSION = '1.0.0';
const CACHE = 'aikf-capture-' + VERSION;
const SHELL = ['./', 'index.html', 'styles.css', 'core.js', 'app.js', 'manifest.webmanifest',
  'icons/icon-180.png', 'icons/icon-192.png', 'icons/icon-512.png', 'icons/icon-maskable-512.png', 'icons/icon.svg'];
importScripts('core.js');

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL.map((u) => new Request(u, { cache: 'reload' })))).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil((async () => {
    for (const k of await caches.keys()) if (k.startsWith('aikf-capture-') && k !== CACHE) await caches.delete(k);
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (url.origin !== self.location.origin) return; // Gateway-Aufrufe nie anfassen oder zwischenspeichern
  const share = new URL('share', self.registration.scope).pathname;
  if (e.request.method === 'POST' && url.pathname === share) return e.respondWith(receiveShare(e.request));
  if (e.request.method !== 'GET') return;
  e.respondWith((async () => {
    const cache = await caches.open(CACHE);
    if (e.request.mode === 'navigate' && url.href.startsWith(self.registration.scope)) {
      return (await cache.match('index.html')) || fetch(e.request);
    }
    return (await cache.match(e.request, { ignoreSearch: true })) || fetch(e.request);
  })());
});

/** Geteilte Inhalte nur ablegen. Gesendet wird erst, wenn du in der App bestätigst. */
async function receiveShare(request) {
  let ok = 1;
  try {
    const form = await request.formData();
    const files = [];
    for (const f of form.getAll('files')) {
      if (typeof f === 'string') continue;
      files.push({ name: f.name || '', type: f.type, size: f.size, buf: f.size <= AIKF.LIMITS.filesBytes ? await f.arrayBuffer() : null });
    }
    const text = ['title', 'text', 'url'].map((k) => String(form.get(k) || '').trim());
    await AIKF.addShared({ title: text[0], text: text[1], url: text[2], files });
  } catch (err) { ok = 0; }
  return Response.redirect(new URL('./?geteilt=' + ok, self.registration.scope).href, 303);
}

self.addEventListener('sync', (e) => {
  if (e.tag === 'aikf-queue') e.waitUntil(AIKF.processQueue(true));
});
