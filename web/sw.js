// What lets the Home Screen app open with no signal: the page itself, kept from the last time it came. Everything it reads under /api
// goes to hydra as before. The network is asked first, so a new version takes over on the next open.

const CACHE = 'hydra-page'
/** How long a weak signal is waited on before the kept page is shown instead. */
const SLOW_MS = 4000

self.addEventListener('install', e => {
  self.skipWaiting()
  e.waitUntil(caches.open(CACHE).then(c => c.add('/')))
})
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()))

// For Android. iOS 18.4 and later shows hydra's alerts by itself, as they are declarative, and does not ask this.
self.addEventListener('push', e => {
  const { title, body, tag, navigate } = e.data.json().notification
  e.waitUntil(self.registration.showNotification(title, { body, ...(tag && { tag, renotify: true }), data: navigate }))
})
self.addEventListener('notificationclick', e => {
  e.notification.close()
  e.waitUntil(self.clients.matchAll({ type: 'window' }).then(async ([app]) => {
    if (!app) return self.clients.openWindow(e.notification.data)
    await app.focus()
    return app.navigate(e.notification.data)
  }))
})
self.addEventListener('fetch', e => {
  const { pathname } = new URL(e.request.url)
  if (e.request.method !== 'GET' || pathname !== '/') return
  const came = fetch(e.request).then(async res => {
    // Whatever the cache does, the reply that came is shown. A device taken off the list keeps no page.
    const copy = res.ok ? res.clone() : undefined
    e.waitUntil((res.status === 403 ? caches.delete(CACHE) : copy ? caches.open(CACHE).then(c => c.put(pathname, copy)) : Promise.resolve()).catch(() => {}))
    return res
  })
  const kept = () => caches.match(pathname).catch(() => undefined)
  const slow = new Promise(done => setTimeout(done, SLOW_MS)).then(kept)
  // Tailscale answers for a hydra that is down with a 5xx.
  const net = came.then(async res => res.status >= 500 ? await kept() ?? res : res, async () => await kept() ?? Response.error())
  e.respondWith(Promise.race([net, slow.then(hit => hit ?? net)]))
  e.waitUntil(came.catch(() => {}))
})
