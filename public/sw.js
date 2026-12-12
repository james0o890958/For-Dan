/* Minimal Web Push Service Worker (no fetch/offline caching) */

const DEFAULT_NOTIFICATION_URL = '/notifications';

function sanitizeNotificationClickUrl(rawUrl) {
  if (typeof rawUrl !== 'string') return DEFAULT_NOTIFICATION_URL;
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.startsWith('//') || /[\r\n\0\\]/.test(trimmed)) {
    return DEFAULT_NOTIFICATION_URL;
  }

  try {
    const resolved = new URL(trimmed, self.location.origin);
    if (resolved.origin !== self.location.origin) {
      return DEFAULT_NOTIFICATION_URL;
    }
    return `${resolved.pathname}${resolved.search}${resolved.hash}`;
  } catch {
    return DEFAULT_NOTIFICATION_URL;
  }
}

self.addEventListener('push', (event) => {
  let title = 'Zoomex Notification';
  let body = 'You have a new account update.';
  let url = DEFAULT_NOTIFICATION_URL;

  if (event.data) {
    try {
      const parsed = event.data.json();
      if (parsed && typeof parsed === 'object') {
        if (typeof parsed.title === 'string' && parsed.title.trim()) {
          title = parsed.title.trim();
        }
        if (typeof parsed.body === 'string' && parsed.body.trim()) {
          body = parsed.body.trim();
        }
        url = sanitizeNotificationClickUrl(parsed.url);
      }
    } catch {
      try {
        const text = event.data.text();
        if (typeof text === 'string' && text.trim()) {
          body = text.trim();
        }
      } catch {
        // Use generic fallback copy
      }
    }
  }

  event.waitUntil(
    self.registration.showNotification(title, {
      body,
      icon: '/pwa-192x192.png',
      badge: '/pwa-192x192.png',
      data: { url },
    })
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const targetPath = sanitizeNotificationClickUrl(
    event.notification && event.notification.data ? event.notification.data.url : DEFAULT_NOTIFICATION_URL
  );
  const targetUrl = new URL(targetPath, self.location.origin).href;

  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(async (windowClients) => {
      for (const client of windowClients) {
        try {
          const clientUrl = new URL(client.url);
          if (clientUrl.origin === self.location.origin && 'focus' in client) {
            await client.focus();
            if ('navigate' in client) {
              await client.navigate(targetUrl);
            }
            return;
          }
        } catch {
          // Ignore malformed client URL and continue searching
        }
      }
      if (self.clients.openWindow) {
        await self.clients.openWindow(targetUrl);
      }
    })
  );
});
