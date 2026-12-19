// The IRC Phone app's service worker (app/phone, lib/phone/push.ts): shows
// the notifications IRC sends — a text, a call, a voicemail — and opens the
// conversation when one is tapped. Nothing is cached: the app always loads
// fresh from the server.

self.addEventListener('install', () => self.skipWaiting())
self.addEventListener('activate', event => event.waitUntil(self.clients.claim()))

self.addEventListener('push', event => {
  let msg = {}
  try { msg = event.data ? event.data.json() : {} } catch { msg = { title: 'IRC Phone', body: event.data ? event.data.text() : '' } }
  const title = msg.title || 'IRC Phone'
  const options = {
    body: msg.body || '',
    tag: msg.tag || undefined,
    renotify: !!msg.tag,
    requireInteraction: !!msg.urgent,
    icon: '/phone-icon-192.png',
    badge: '/phone-icon-192.png',
    data: { url: msg.url || '/phone' },
  }
  event.waitUntil(Promise.all([
    self.registration.showNotification(title, options),
    // The app icon's badge: how many conversations are waiting (iOS 16.4+)
    self.navigator && self.navigator.setAppBadge
      ? fetch('/api/phone/conversations', { credentials: 'include' })
          .then(r => r.ok ? r.json() : null)
          .then(d => { if (d) { const n = d.conversations.filter(c => c.unread > 0).length; return n ? self.navigator.setAppBadge(n) : self.navigator.clearAppBadge() } })
          .catch(() => {})
      : Promise.resolve(),
    // An open app refreshes itself
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(list => list.forEach(c => c.postMessage({ type: 'phone-push' }))),
  ]))
})

self.addEventListener('notificationclick', event => {
  event.notification.close()
  const url = new URL((event.notification.data && event.notification.data.url) || '/phone', self.location.origin).href
  event.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(list => {
    for (const c of list) {
      if (c.url.includes('/phone') && 'focus' in c) {
        c.postMessage({ type: 'phone-open', url })
        return c.focus()
      }
    }
    return self.clients.openWindow(url)
  }))
})
