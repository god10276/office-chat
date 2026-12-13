// 오피스 채팅 서비스 워커: 푸시 알림만 처리해요 (화면 캐시는 하지 않아요).
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));

self.addEventListener('push', e => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch (_) { d = { body: e.data && e.data.text() }; }
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(list => {
    // 채팅 화면을 지금 보고 있으면 알림은 띄우지 않아요 (테스트 알림은 예외)
    const watching = list.some(c => c.visibilityState === 'visible' && c.focused);
    if (watching && d.tag !== 'test') return;
    return self.registration.showNotification(d.title || '오피스 채팅', {
      body: d.body || '',
      icon: '/icon-192.png',
      badge: '/favicon-32.png',
      tag: d.tag || undefined,
      data: { url: d.url || '/' }
    });
  }));
});

self.addEventListener('notificationclick', e => {
  e.notification.close();
  const target = new URL((e.notification.data && e.notification.data.url) || '/', location.origin).href;
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(list => {
    for (const c of list) { if (new URL(c.url).origin === location.origin) return c.focus(); }
    return self.clients.openWindow(target);
  }));
});
