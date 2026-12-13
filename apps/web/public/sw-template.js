async function precache() {
  const cache = await caches.open(CACHE);
  for (const delay of [150,500,1500]) {
    try {
      await cache.addAll(ASSETS);
      return;
    } catch {
      // A network switch aborts the whole batch. Retry while this worker is installing.
      await new Promise(resolve => setTimeout(resolve,delay));
    }
  }
  await cache.addAll(ASSETS);
}

self.addEventListener('install', event => {
  event.waitUntil(precache().then(() => self.skipWaiting()));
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
const titles = {
  term_results_revising:'Закључне оцене се преиспитују',grade:'Нова оцена',absence:'Нови изостанак',login_alert:'Нова пријава',
  security_incident:'Безбедносно обавештење',transfer_guardian_disabled:'Проверите приступ старатеља',
  class_teacher_changed:'Промењен разредни старешина',
};
const staffNotices = new Set(['login_alert','security_incident','transfer_guardian_disabled','class_teacher_changed']);
self.addEventListener('push', event => {
  let payload = {};
  try { payload = event.data?.json() ?? {}; } catch { /* Use generic copy. */ }
  event.waitUntil(self.registration.showNotification(titles[payload.type] || 'Ново обавештење', {
    body:'Отворите Дневник3 да бисте видели промене.', icon:'/icon-192.png', tag:payload.id || 'dnevnik3-update',
    data:{ path:staffNotices.has(payload.type) ? '/#security' : '/?plane=parent' },
  }));
});
self.addEventListener('notificationclick', event => {
  event.notification.close();
  event.waitUntil(self.clients.openWindow(event.notification.data?.path || '/'));
});
