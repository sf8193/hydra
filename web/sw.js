// What lets the Home Screen app open with no signal: the page itself, kept from the last time it came. Everything it reads under /api
// goes to hydra as before. Normal opens show the kept page at once and refresh it behind the screen; reloads and checks ask the network first.

const CACHE = 'hydra-page'
/** How long a weak signal is waited on before the kept page is shown instead. */
const SLOW_MS = 4000
/** Monotonic sequence numbers so an older response cannot overwrite a newer write or repopulate after a 403 delete. */
let seq = 0, latestWrite = 0, latestDelete = 0, deleting = Promise.resolve()

const fetchMode = req => req.mode !== 'navigate' ? 'sync'
  : req.isReloadNavigation || req.cache === 'reload' || req.cache === 'no-cache' || req.cache === 'no-store' ? 'reload' : 'swr'
const canWrite = id => id >= latestWrite && id >= latestDelete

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
  const id = ++seq, mode = fetchMode(e.request)
  const came = fetch(e.request)
  // Clone before the caller can read the body; buffer outside open/put so a slow body cannot overwrite a newer write.
  const stored = came.then(async res => {
    if (res.status === 403) {
      if (id > latestDelete) latestDelete = id
      deleting = deleting.then(() => caches.delete(CACHE)).catch(() => {})
      return deleting
    }
    if (!res.ok || !canWrite(id)) return
    const copy = res.clone()
    const bytes = await copy.arrayBuffer()
    await deleting
    if (!canWrite(id)) return
    const c = await caches.open(CACHE)
    if (!canWrite(id)) return
    latestWrite = id
    // arrayBuffer() already decompressed the body, so drop wire encoding and length headers before caching.
    const headers = new Headers(copy.headers)
    headers.delete('content-encoding')
    headers.delete('content-length')
    return c.put(pathname, new Response(bytes, { status: copy.status, statusText: copy.statusText, headers }))
  }).catch(() => {})
  e.waitUntil(stored)
  const kept = () => caches.match(pathname).catch(() => undefined)
  // Non-navigate fetches commit before resolving and pass through real 5xx/network errors without substituting stale cache.
  if (mode === 'sync') {
    e.respondWith(stored.then(() => came).catch(() => Response.error()))
    return
  }
  // Tailscale answers for a hydra that is down with a 5xx.
  const net = came.then(async res => res.status >= 500 ? await kept() ?? res : res, async () => await kept() ?? Response.error())
  if (mode === 'reload') {
    const committed = stored.then(() => net)
    let timer
    const slow = new Promise(done => { timer = setTimeout(done, SLOW_MS) }).then(kept)
    committed.finally(() => clearTimeout(timer))
    e.respondWith(Promise.race([committed, slow.then(hit => hit ?? committed)]))
    return
  }
  e.respondWith(kept().then(hit => hit ?? net))
})
