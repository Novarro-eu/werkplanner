// Draait op de achtergrond: toont pushmeldingen en houdt de pagina beschikbaar zonder internet.
const CACHE = 'werkplanner-1';
const FILES = ['./', 'index.html', 'style.css', 'app.js', 'logic.js', 'ics.js', 'config.js', 'vendor/supabase.js', 'manifest.webmanifest', 'icons/icon-192.png'];
self.addEventListener('install', (e) => e.waitUntil(caches.open(CACHE).then((c) => c.addAll(FILES)).then(() => self.skipWaiting())));
self.addEventListener('activate', (e) => e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim())));
self.addEventListener('fetch', (e) => { // altijd eerst de nieuwste versie, anders de bewaarde
  const u = new URL(e.request.url);
  if (e.request.method !== 'GET' || u.origin !== location.origin) return;
  e.respondWith((async () => {
    const cache = await caches.open(CACHE);
    try {
      const r = await fetch(e.request, { cache: 'no-cache', signal: AbortSignal.timeout(5000) });
      if (r.ok) cache.put(e.request, r.clone());
      return r;
    } catch (err) {
      const hit = await cache.match(e.request, { ignoreSearch: true }) || (e.request.mode === 'navigate' && await cache.match('./'));
      if (hit) return hit; throw err;
    }
  })());
});
self.addEventListener('push', (e) => {
  let p = {}; try { p = e.data.json(); } catch { /* lege melding */ }
  const task = p.task ? { task: p.task, due: p.due } : null;
  e.waitUntil(self.registration.showNotification(p.title || 'Werkplanner', {
    body: p.body || '', tag: p.tag || 'werkplanner', renotify: true, requireInteraction: !!task, icon: 'icons/icon-192.png', lang: 'nl', data: { ...p },
    actions: task ? [{ action: 'done', title: 'Gedaan' }, { action: 'snooze', title: 'Over 10 min' }] : [],
  }));
});
self.addEventListener('notificationclick', (e) => {
  const d = e.notification.data || {}; e.notification.close();
  const hash = d.task && e.action ? `doe=${e.action}|${d.task}|${d.due}` : d.hash || 'vandaag';
  e.waitUntil((async () => {
    const open = (await self.clients.matchAll({ type: 'window', includeUncontrolled: true }))[0];
    if (open) { open.postMessage({ hash }); return open.focus().catch(() => {}); }
    return self.clients.openWindow(`./#${hash}`);
  })());
});
