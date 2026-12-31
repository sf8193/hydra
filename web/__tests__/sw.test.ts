import { expect, test } from 'bun:test'
import { readFileSync } from 'fs'
import { join } from 'path'

const SW_SOURCE = readFileSync(join(import.meta.dir, '../sw.js'), 'utf8')

function loadSw(opts: {
  shown?: object[]
  cached?: Map<string, Response>
  onFetch?: (req: Request) => Promise<Response>
  onTimer?: (fn: () => void, ms: number, id: number) => void
  onOpen?: () => Promise<void>
  onPut?: (res: Response, key: string) => Promise<void>
  onKeys?: () => Promise<void>
  onDelete?: () => Promise<void>
  onMatch?: () => Promise<void>
  /** An icon of another version is kept, as `icon`. */
  iconKept?: boolean
} = {}) {
  const heard: Record<string, (e: unknown) => void> = {}
  const store = opts.cached ?? new Map<string, Response>()
  const cleared: number[] = []
  let deleted = 0, nextTimer = 0
  const cache = {
    put: async (key: string, res: Response) => { await opts.onPut?.(res, key); store.set(key, res) },
    match: async (key: string) => store.get(key)?.clone(),
    keys: async () => { await opts.onKeys?.(); return [...store.keys()].map(key => ({ url: `https://hydra.test${key}` })) },
    delete: async (req: { url: string }) => store.delete(req.url.slice('https://hydra.test'.length)),
  }
  const caches = {
    open: async () => { await opts.onOpen?.(); return cache },
    match: async (key: string, how?: { ignoreSearch?: boolean }) => { await opts.onMatch?.(); return store.get(how?.ignoreSearch && opts.iconKept ? 'icon' : key)?.clone() },
    delete: async () => { deleted++; await opts.onDelete?.(); store.clear(); return true },
  }
  const fetch = (req: Request) => opts.onFetch!(req)
  const setTimeout = (fn: () => void, ms: number) => { const id = ++nextTimer; opts.onTimer?.(fn, ms, id); return id }
  const clearTimeout = (id: number) => { cleared.push(id) }
  new Function('self', 'caches', 'fetch', 'setTimeout', 'clearTimeout', SW_SOURCE)({
    addEventListener: (type: string, on: (e: unknown) => void) => { heard[type] = on },
    registration: { showNotification: async (_title: string, options: object) => { opts.shown?.push(options) } },
  }, caches, fetch, setTimeout, clearTimeout)
  const dispatch = (req: { url?: string; method?: string; mode?: string; cache?: string; isReloadNavigation?: boolean } = {}) => {
    let response: Promise<Response> | undefined
    const waited: Promise<unknown>[] = []
    heard.fetch!({
      request: { url: 'https://hydra.test/', method: 'GET', mode: 'navigate', cache: 'default', ...req },
      respondWith: (p: Promise<Response>) => { response = p },
      waitUntil: (p: Promise<unknown>) => { waited.push(p) },
    })
    return { response: response!, waitAll: () => Promise.all(waited) }
  }
  return { heard, dispatch, deleted: () => deleted, cleared }
}

function deferred<T>() {
  let resolve!: (v: T) => void
  const promise = new Promise<T>(res => { resolve = res })
  return { promise, resolve }
}

function streamedResponse(status = 200) {
  let ctrl!: ReadableStreamDefaultController<Uint8Array>
  const body = new ReadableStream<Uint8Array>({ start(c) { ctrl = c } })
  const encoder = new TextEncoder()
  return {
    response: new Response(body, { status }),
    finish: (text: string) => { ctrl.enqueue(encoder.encode(text)); ctrl.close() },
  }
}

// Guards: an alert replacing an older one of its chat without a sound on Android; `renotify` with no tag throws there.
test('the service worker asks to be heard again only for a tagged alert', () => {
  const shown: object[] = []
  const { heard } = loadSw({ shown })
  for (const tag of ['chat', '']) heard.push!({ data: { json: () => ({ notification: { title: 't', body: 'b', tag, navigate: 'n' } }) }, waitUntil: () => {} })
  expect(shown).toStrictEqual([{ body: 'b', tag: 'chat', renotify: true, data: 'n' }, { body: 'b', data: 'n' }])
})

// Guards: cold PWA open waiting up to 4 s on the network instead of painting the kept page and refreshing behind it.
test('normal navigation serves cache immediately while refreshing it in the background', async () => {
  const net = deferred<Response>()
  const cached = new Map([['/', new Response('old')]])
  const timers: number[] = []
  const sw = loadSw({ cached, onFetch: () => net.promise, onTimer: (_fn, ms) => timers.push(ms) })
  const { response, waitAll } = sw.dispatch()
  expect(await (await response).text()).toBe('old')
  expect(timers).toEqual([])
  net.resolve(new Response('new', { status: 200 }))
  await waitAll()
  expect(await cached.get('/')!.clone().text()).toBe('new')
})

// Guards: a revoked device continuing to paint the kept page on future opens after a background 403.
test('background 403 on a cache-hit navigation deletes the cache for the next open', async () => {
  const net = deferred<Response>()
  const cached = new Map([['/', new Response('old')]])
  const sw = loadSw({ cached, onFetch: () => net.promise })
  const first = sw.dispatch()
  expect(await (await first.response).text()).toBe('old')
  net.resolve(new Response('revoked', { status: 403 }))
  await first.waitAll()
  expect(sw.deleted()).toBe(1)
  expect(cached.size).toBe(0)
})

// Guards: first-ever open or post-403 open failing to wait for network, cache 200, or return 5xx/error on miss.
test('cache miss on navigation waits for network, caches ok responses, and passes through failures', async () => {
  const net = deferred<Response>()
  const cached = new Map<string, Response>()
  const sw = loadSw({ cached, onFetch: () => net.promise })
  const { response, waitAll } = sw.dispatch()
  let settled = false
  void response.then(() => { settled = true })
  await Promise.resolve()
  expect(settled).toBe(false)
  net.resolve(new Response('fresh', { status: 200 }))
  expect(await (await response).text()).toBe('fresh')
  await waitAll()
  expect(await cached.get('/')!.clone().text()).toBe('fresh')

  const down = loadSw({ onFetch: async () => new Response('down', { status: 502 }) })
  expect((await down.dispatch().response).status).toBe(502)
  const off = loadSw({ onFetch: async () => { throw new Error('offline') } })
  expect((await off.dispatch().response).type).toBe('error')
})

// Guards: manual reloads (no-cache, reload, no-store, isReloadNavigation) resolving before commit, leaking timers, or keeping cache on 403.
test('fresh navigations commit before resolving, clear SLOW_MS timer, and delete cache on 403', async () => {
  for (const req of [
    { cache: 'no-cache' },
    { cache: 'reload' },
    { cache: 'no-store' },
    { cache: 'default', isReloadNavigation: true },
  ]) {
    const cached = new Map([['/', new Response('old')]])
    const timerIds: number[] = []
    const sw = loadSw({ cached, onFetch: async () => new Response('fresh', { status: 200 }), onTimer: (_fn, _ms, id) => timerIds.push(id) })
    const reload = sw.dispatch(req)
    expect(await (await reload.response).text()).toBe('fresh')
    expect(await cached.get('/')!.clone().text()).toBe('fresh')
    await Promise.resolve()
    expect(sw.cleared).toEqual(timerIds)
  }

  const cached = new Map([['/', new Response('old')]])
  const rev = loadSw({ cached, onFetch: async () => new Response('revoked', { status: 403 }) })
  expect((await rev.dispatch({ cache: 'no-cache' }).response).status).toBe(403)
  expect(cached.size).toBe(0)
})

// Guards: fresh navigations failing to fall back to cache on 5xx, offline, or SLOW_MS (and hanging on cache miss).
test('fresh navigations fall back to cache on 5xx, rejection, and SLOW_MS', async () => {
  const cached502 = new Map([['/', new Response('kept')]])
  const down = loadSw({ cached: cached502, onFetch: async () => new Response('bad gateway', { status: 502 }) })
  expect(await (await down.dispatch({ cache: 'no-cache' }).response).text()).toBe('kept')

  const cachedOff = new Map([['/', new Response('kept')]])
  const off = loadSw({ cached: cachedOff, onFetch: async () => { throw new Error('offline') } })
  expect(await (await off.dispatch({ cache: 'reload' }).response).text()).toBe('kept')

  const cachedSlow = new Map([['/', new Response('kept')]])
  const pending = deferred<Response>()
  let triggerSlow!: () => void, seenMs = 0
  const slowSw = loadSw({ cached: cachedSlow, onFetch: () => pending.promise, onTimer: (fn, ms) => { triggerSlow = fn; seenMs = ms } })
  const slow = slowSw.dispatch({ cache: 'reload' })
  expect(seenMs).toBe(4000)
  triggerSlow()
  expect(await (await slow.response).text()).toBe('kept')
  pending.resolve(new Response('late', { status: 200 }))
  await slow.waitAll()
  expect(await cachedSlow.get('/')!.clone().text()).toBe('late')

  // On a cache miss, SLOW_MS firing continues waiting for the network.
  const missPending = deferred<Response>()
  let triggerMissSlow!: () => void
  const missSw = loadSw({ onFetch: () => missPending.promise, onTimer: fn => { triggerMissSlow = fn } })
  const miss = missSw.dispatch({ cache: 'reload' })
  triggerMissSlow()
  missPending.resolve(new Response('arrived', { status: 200 }))
  expect(await (await miss.response).text()).toBe('arrived')
})

// Guards: non-navigate checks arming SLOW_MS or receiving stale cached HTML instead of real errors.
test('non-navigate checks commit before resolving and pass through errors without SLOW_MS', async () => {
  const cached = new Map([['/', new Response('old')]])
  const timers: number[] = []
  const okSw = loadSw({ cached, onFetch: async () => new Response('v2', { status: 200 }), onTimer: (_fn, ms) => timers.push(ms) })
  expect(await (await okSw.dispatch({ mode: 'cors', cache: 'no-store' }).response).text()).toBe('v2')
  expect(await cached.get('/')!.clone().text()).toBe('v2')
  expect(timers).toEqual([])

  const downSw = loadSw({ cached, onFetch: async () => new Response('bad gateway', { status: 502 }) })
  expect((await downSw.dispatch({ mode: 'cors', cache: 'no-store' }).response).status).toBe(502)

  const offSw = loadSw({ cached, onFetch: async () => { throw new Error('offline') } })
  expect((await offSw.dispatch({ mode: 'cors', cache: 'no-store' }).response).type).toBe('error')
})

// Guards: cache storage failures breaking responses on any branch.
test('rejected cache operations never fail the fetch response', async () => {
  const failOpen = loadSw({ onFetch: async () => new Response('ok', { status: 200 }), onOpen: async () => { throw new Error('open failed') } })
  expect(await (await failOpen.dispatch({ cache: 'reload' }).response).text()).toBe('ok')

  const failPut = loadSw({ onFetch: async () => new Response('ok', { status: 200 }), onPut: async () => { throw new Error('quota') } })
  expect(await (await failPut.dispatch({ mode: 'cors', cache: 'no-store' }).response).text()).toBe('ok')

  const failDelete = loadSw({ onFetch: async () => new Response('revoked', { status: 403 }), onDelete: async () => { throw new Error('delete failed') } })
  expect((await failDelete.dispatch({ mode: 'cors', cache: 'no-store' }).response).status).toBe(403)

  const failMatch = loadSw({ onFetch: async () => new Response('ok', { status: 200 }), onMatch: async () => { throw new Error('match failed') } })
  expect(await (await failMatch.dispatch().response).text()).toBe('ok')
})

// Guards: a slow chunked v1 body finishing after v2 and overwriting the newer cached page.
test('slow response body cannot overwrite a newer cached write', async () => {
  const cached = new Map([['/', new Response('v0')]])
  const slowV1 = streamedResponse(200)
  const queue = [Promise.resolve(slowV1.response), Promise.resolve(new Response('v2', { status: 200 }))]
  const sw = loadSw({ cached, onFetch: () => queue.shift()! })
  const nav = sw.dispatch()
  await nav.response
  const newer = sw.dispatch({ mode: 'cors', cache: 'no-store' })
  expect(await (await newer.response).text()).toBe('v2')
  expect(await cached.get('/')!.clone().text()).toBe('v2')
  slowV1.finish('v1')
  await nav.waitAll()
  expect(await cached.get('/')!.clone().text()).toBe('v2')
})

// Guards: an older write pausing in caches.open while a newer 403 deletes CACHE and then repopulating it.
test('post-open guard skips older write after a newer 403 delete', async () => {
  const cached = new Map([['/', new Response('v0')]])
  const openStarted = deferred<void>(), openGate = deferred<void>()
  let opens = 0
  const queue = [Promise.resolve(new Response('v1', { status: 200 })), Promise.resolve(new Response('revoked', { status: 403 }))]
  const sw = loadSw({ cached, onFetch: () => queue.shift()!, onOpen: async () => { if (++opens === 1) { openStarted.resolve(); await openGate.promise } } })
  const nav = sw.dispatch()
  await nav.response
  await openStarted.promise
  const rev = sw.dispatch({ mode: 'cors', cache: 'no-store' })
  expect((await rev.response).status).toBe(403)
  expect(cached.size).toBe(0)
  openGate.resolve()
  await nav.waitAll()
  expect(cached.size).toBe(0)
})

// Guards: a rapid re-add 200 opening CACHE before an in-flight 403 delete finishes unlinking it.
test('re-add 200 waits for an in-flight 403 delete before opening CACHE', async () => {
  const cached = new Map([['/', new Response('v0')]])
  const delStarted = deferred<void>(), delGate = deferred<void>()
  const events: string[] = []
  const queue = [Promise.resolve(new Response('revoked', { status: 403 })), Promise.resolve(new Response('v3', { status: 200 }))]
  const sw = loadSw({
    cached,
    onFetch: () => queue.shift()!,
    onDelete: async () => { events.push('del-start'); delStarted.resolve(); await delGate.promise; events.push('del-end') },
    onOpen: async () => { events.push('open') },
  })
  const rev = sw.dispatch({ mode: 'cors', cache: 'no-store' })
  await delStarted.promise
  const readd = sw.dispatch({ mode: 'cors', cache: 'no-store' })
  // Wait for readd's arrayBuffer() to settle so it reaches `await deleting` before checking events.
  await new Promise(done => setTimeout(done, 0))
  expect(events).toEqual(['del-start'])
  delGate.resolve()
  await Promise.all([rev.response, readd.response])
  expect(events).toEqual(['del-start', 'del-end', 'open'])
  expect(await cached.get('/')!.clone().text()).toBe('v3')
})

// Guards: caching decompressed arrayBuffer() bytes with content-encoding: gzip / content-length causes ERR_CONTENT_DECODING_FAILED, or mutating immutable fetch headers throws.
test('cached response copies immutable headers and strips content-encoding and content-length', async () => {
  const cached = new Map<string, Response>()
  const rawHeaders = new Headers({ 'content-type': 'text/html', 'Content-Encoding': 'gzip', 'Content-Length': '42' })
  const immutable = Object.assign(rawHeaders, { delete: () => { throw new TypeError('Headers are immutable') } })
  const sw = loadSw({
    cached,
    onFetch: async () => {
      const res = new Response('plain html', { status: 200 })
      const clone = () => ({ status: 200, statusText: 'OK', ok: true, headers: immutable, arrayBuffer: async () => new TextEncoder().encode('plain html').buffer })
      return Object.assign(res, { clone })
    },
  })
  const { response, waitAll } = sw.dispatch()
  await response
  await waitAll()
  const stored = cached.get('/')!
  expect(stored.headers.get('content-encoding')).toBeNull()
  expect(stored.headers.get('content-length')).toBeNull()
  expect(stored.headers.get('content-type')).toBe('text/html')
})

// Guards: an icon that did not come (hydra went down just after the page did) losing the one kept before it.
test('answers the icon with the last one kept while hydra does not answer', async () => {
  const cached = new Map([['icon', new Response('last')]])
  for (const onFetch of [async () => { throw new Error('down') }, async () => new Response('bad gateway', { status: 502 })]) {
    const { dispatch } = loadSw({ onFetch, cached, iconKept: true })
    expect(await (await dispatch({ url: 'https://hydra.test/icon-192.png?v=new', mode: 'no-cors' }).response).text()).toBe('last')
  }
})

/** Two page loads whose work on the icon overlaps, the older page naming `older` and the newer one `newer`. */
function overlapping(older: string, newer: string, held: Parameters<typeof loadSw>[0]) {
  const pages = [older, newer], cached = new Map<string, Response>()
  const sw = loadSw({ ...held, cached, onFetch: async req => new Response(typeof req === 'string' ? req : `<meta name="hydra-icon" content="/icon-192.png?v=${pages.shift()}">`) })
  const load = async () => { const { response, waitAll } = sw.dispatch({ mode: 'cors' }); await response; return waitAll }
  return { load, icons: () => [...cached.keys()].filter(key => key !== '/') }
}

// Guards: an older page load, held up while it looks for the last icon, putting its own in place of the newer page's.
test('an older page load does not put its icon in place of a newer one', async () => {
  const looking = deferred<void>(), gate = deferred<void>()
  let looks = 0
  const { load, icons } = overlapping('1', '2', { onKeys: async () => { if (++looks === 1) { looking.resolve(); await gate.promise } } })
  const older = await load()
  await looking.promise
  await (await load())()
  gate.resolve()
  await older()
  expect(icons()).toEqual(['/icon-192.png?v=2'])
})

// Guards: two page loads that name one icon leaving none, as the newer takes the older's for the last one and deletes it.
test('two page loads that name one icon keep it', async () => {
  const putting = deferred<void>(), put = deferred<void>(), looking = deferred<void>(), look = deferred<void>()
  let puts = 0, looks = 0
  const { load, icons } = overlapping('1', '1', {
    onPut: async (_res, key) => { if (key !== '/' && ++puts === 1) { putting.resolve(); await put.promise } },
    onKeys: async () => { if (++looks === 2) { looking.resolve(); await look.promise } },
  })
  const older = await load()
  await putting.promise
  const newer = await load()
  await looking.promise
  put.resolve()
  await older()
  look.resolve()
  await newer()
  expect(icons()).toEqual(['/icon-192.png?v=1'])
})
