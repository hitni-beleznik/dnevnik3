self.addEventListener('install', event => {
  event.waitUntil(caches.open(CACHE).then(cache => cache.addAll(ASSETS)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', event => {
  event.waitUntil(Promise.all([
    caches.keys().then(keys => Promise.all(keys.filter(key => key.startsWith('register-') && key !== CACHE)
      .map(key => caches.delete(key)))),
    self.clients.claim(),
  ]));
});
self.addEventListener('fetch', event => {
  const request = event.request;
  const url = new URL(request.url);
  if (request.method !== 'GET' || url.origin !== self.location.origin) return;
  if (request.mode === 'navigate' && url.pathname === '/') {
    event.respondWith(fetch(request).catch(() => caches.match('/')));
  } else if (ASSETS.includes(url.pathname) && url.pathname !== '/') {
    event.respondWith(caches.match(url.pathname).then(hit => hit || fetch(request)));
  }
});
self.addEventListener('push', event => {
  let payload = {};
  try { payload = event.data?.json() ?? {}; } catch { /* Use generic copy. */ }
  event.waitUntil(self.registration.showNotification(payload.title || 'Ново обавештење', {
    body:'Отворите регистар да бисте видели промене.', icon:'/icon-192.png', tag:payload.id || 'register-update',
  }));
});
self.addEventListener('notificationclick', event => {
  event.notification.close();
  event.waitUntil(self.clients.openWindow('/?plane=parent'));
});
