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
  onPut?: (res: Response) => Promise<void>
  onDelete?: () => Promise<void>
  onMatch?: () => Promise<void>
} = {}) {
  const heard: Record<string, (e: unknown) => void> = {}
  const store = opts.cached ?? new Map<string, Response>()
  const cleared: number[] = []
  let deleted = 0, nextTimer = 0
  const cache = { put: async (key: string, res: Response) => { await opts.onPut?.(res); store.set(key, res) } }
  const caches = {
    open: async () => { await opts.onOpen?.(); return cache },
    match: async (key: string) => { await opts.onMatch?.(); return store.get(key)?.clone() },
    delete: async () => { deleted++; await opts.onDelete?.(); store.clear(); return true },
  }
  const fetch = (req: Request) => opts.onFetch!(req)
  const setTimeout = (fn: () => void, ms: number) => { const id = ++nextTimer; opts.onTimer?.(fn, ms, id); return id }
  const clearTimeout = (id: number) => { cleared.push(id) }
  new Function('self', 'caches', 'fetch', 'setTimeout', 'clearTimeout', SW_SOURCE)({
    addEventListener: (type: string, on: (e: unknown) => void) => { heard[type] = on },
    registration: { showNotification: async (_title: string, options: object) => { opts.shown?.push(options) } },
  }, caches, fetch, setTimeout, clearTimeout)
  const dispatch = (req: { url: string; method?: string; mode?: string; cache?: string; isReloadNavigation?: boolean }) => {
    let response: Promise<Response> | undefined
    const waited: Promise<unknown>[] = []
    heard.fetch!({
      request: { method: 'GET', mode: 'navigate', cache: 'default', ...req },
      respondWith: (p: Promise<Response>) => { response = p },
      waitUntil: (p: Promise<unknown>) => { waited.push(p) },
    })
    return { response: response!, waitAll: () => Promise.all(waited) }
  }
  return { heard, dispatch, store, deleted: () => deleted, cleared }
}

function deferred<T>() {
  let resolve!: (v: T) => void
  let reject!: (e: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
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
  const { response, waitAll } = sw.dispatch({ url: 'https://hydra.test/', mode: 'navigate', cache: 'default' })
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
  const first = sw.dispatch({ url: 'https://hydra.test/', mode: 'navigate', cache: 'default' })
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
  const { response, waitAll } = sw.dispatch({ url: 'https://hydra.test/', mode: 'navigate', cache: 'default' })
  let settled = false
  void response.then(() => { settled = true })
  await Promise.resolve()
  expect(settled).toBe(false)
  net.resolve(new Response('fresh', { status: 200 }))
  expect(await (await response).text()).toBe('fresh')
  await waitAll()
  expect(await cached.get('/')!.clone().text()).toBe('fresh')

  const down = loadSw({ onFetch: async () => new Response('down', { status: 502 }) })
  expect((await down.dispatch({ url: 'https://hydra.test/', mode: 'navigate', cache: 'default' }).response).status).toBe(502)
  const off = loadSw({ onFetch: async () => { throw new Error('offline') } })
  expect((await off.dispatch({ url: 'https://hydra.test/', mode: 'navigate', cache: 'default' }).response).type).toBe('error')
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
    const reload = sw.dispatch({ url: 'https://hydra.test/', mode: 'navigate', ...req })
    expect(await (await reload.response).text()).toBe('fresh')
    expect(await cached.get('/')!.clone().text()).toBe('fresh')
    await Promise.resolve()
    expect(sw.cleared).toEqual(timerIds)
  }

  const cached = new Map([['/', new Response('old')]])
  const rev = loadSw({ cached, onFetch: async () => new Response('revoked', { status: 403 }) })
  expect((await rev.dispatch({ url: 'https://hydra.test/', mode: 'navigate', cache: 'no-cache' }).response).status).toBe(403)
  expect(cached.size).toBe(0)
})

// Guards: fresh navigations failing to fall back to cache on 5xx, offline, or SLOW_MS (and hanging on cache miss).
test('fresh navigations fall back to cache on 5xx, rejection, and SLOW_MS', async () => {
  const cached502 = new Map([['/', new Response('kept')]])
  const down = loadSw({ cached: cached502, onFetch: async () => new Response('bad gateway', { status: 502 }) })
  expect(await (await down.dispatch({ url: 'https://hydra.test/', mode: 'navigate', cache: 'no-cache' }).response).text()).toBe('kept')

  const cachedOff = new Map([['/', new Response('kept')]])
  const off = loadSw({ cached: cachedOff, onFetch: async () => { throw new Error('offline') } })
  expect(await (await off.dispatch({ url: 'https://hydra.test/', mode: 'navigate', cache: 'reload' }).response).text()).toBe('kept')

  const cachedSlow = new Map([['/', new Response('kept')]])
  const pending = deferred<Response>()
  let triggerSlow!: () => void, seenMs = 0
  const slowSw = loadSw({ cached: cachedSlow, onFetch: () => pending.promise, onTimer: (fn, ms) => { triggerSlow = fn; seenMs = ms } })
  const slow = slowSw.dispatch({ url: 'https://hydra.test/', mode: 'navigate', cache: 'reload' })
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
  const miss = missSw.dispatch({ url: 'https://hydra.test/', mode: 'navigate', cache: 'reload' })
  triggerMissSlow()
  missPending.resolve(new Response('arrived', { status: 200 }))
  expect(await (await miss.response).text()).toBe('arrived')
})

// Guards: non-navigate checks arming SLOW_MS or receiving stale cached HTML instead of real errors.
test('non-navigate checks commit before resolving and pass through errors without SLOW_MS', async () => {
  const cached = new Map([['/', new Response('old')]])
  const timers: number[] = []
  const okSw = loadSw({ cached, onFetch: async () => new Response('v2', { status: 200 }), onTimer: (_fn, ms) => timers.push(ms) })
  expect(await (await okSw.dispatch({ url: 'https://hydra.test/', mode: 'cors', cache: 'no-store' }).response).text()).toBe('v2')
  expect(await cached.get('/')!.clone().text()).toBe('v2')
  expect(timers).toEqual([])

  const downSw = loadSw({ cached, onFetch: async () => new Response('bad gateway', { status: 502 }) })
  expect((await downSw.dispatch({ url: 'https://hydra.test/', mode: 'cors', cache: 'no-store' }).response).status).toBe(502)

  const offSw = loadSw({ cached, onFetch: async () => { throw new Error('offline') } })
  expect((await offSw.dispatch({ url: 'https://hydra.test/', mode: 'cors', cache: 'no-store' }).response).type).toBe('error')
})

// Guards: cache storage failures breaking responses on any branch.
test('rejected cache operations never fail the fetch response', async () => {
  const failOpen = loadSw({ onFetch: async () => new Response('ok', { status: 200 }), onOpen: async () => { throw new Error('open failed') } })
  expect(await (await failOpen.dispatch({ url: 'https://hydra.test/', mode: 'navigate', cache: 'reload' }).response).text()).toBe('ok')

  const failPut = loadSw({ onFetch: async () => new Response('ok', { status: 200 }), onPut: async () => { throw new Error('quota') } })
  expect(await (await failPut.dispatch({ url: 'https://hydra.test/', mode: 'cors', cache: 'no-store' }).response).text()).toBe('ok')

  const failDelete = loadSw({ onFetch: async () => new Response('revoked', { status: 403 }), onDelete: async () => { throw new Error('delete failed') } })
  expect((await failDelete.dispatch({ url: 'https://hydra.test/', mode: 'cors', cache: 'no-store' }).response).status).toBe(403)

  const failMatch = loadSw({ onFetch: async () => new Response('ok', { status: 200 }), onMatch: async () => { throw new Error('match failed') } })
  expect(await (await failMatch.dispatch({ url: 'https://hydra.test/', mode: 'navigate', cache: 'default' }).response).text()).toBe('ok')
})

// Guards: slow chunked v1 body, delayed caches.open, or in-flight 403 delete allowing an older write to win.
test('overlapping bodies, caches.open, and 403 deletes preserve newest cache state', async () => {
  // Slow body for id=1 finishes after id=2 already wrote v2.
  const cached1 = new Map([['/', new Response('v0')]])
  const slowV1 = streamedResponse(200)
  const queue1 = [Promise.resolve(slowV1.response), Promise.resolve(new Response('v2', { status: 200 }))]
  const sw1 = loadSw({ cached: cached1, onFetch: () => queue1.shift()! })
  const nav1 = sw1.dispatch({ url: 'https://hydra.test/', mode: 'navigate', cache: 'default' })
  await nav1.response
  const newer1 = sw1.dispatch({ url: 'https://hydra.test/', mode: 'cors', cache: 'no-store' })
  expect(await (await newer1.response).text()).toBe('v2')
  expect(await cached1.get('/')!.clone().text()).toBe('v2')
  slowV1.finish('v1')
  await nav1.waitAll()
  expect(await cached1.get('/')!.clone().text()).toBe('v2')

  // id=1 pauses in caches.open while id=2 completes a 403 delete; post-open guard skips id=1 put.
  const cached2 = new Map([['/', new Response('v0')]])
  const openStarted = deferred<void>(), openGate = deferred<void>()
  let opens = 0
  const queue2 = [Promise.resolve(new Response('v1', { status: 200 })), Promise.resolve(new Response('revoked', { status: 403 }))]
  const sw2 = loadSw({ cached: cached2, onFetch: () => queue2.shift()!, onOpen: async () => { if (++opens === 1) { openStarted.resolve(); await openGate.promise } } })
  const nav2 = sw2.dispatch({ url: 'https://hydra.test/', mode: 'navigate', cache: 'default' })
  await nav2.response
  await openStarted.promise
  const rev2 = sw2.dispatch({ url: 'https://hydra.test/', mode: 'cors', cache: 'no-store' })
  expect((await rev2.response).status).toBe(403)
  expect(cached2.size).toBe(0)
  openGate.resolve()
  await nav2.waitAll()
  expect(cached2.size).toBe(0)

  // id=2 200 waits for an in-flight id=1 403 delete before opening CACHE.
  const cached3 = new Map([['/', new Response('v0')]])
  const delStarted = deferred<void>(), delGate = deferred<void>()
  const events: string[] = []
  const queue3 = [Promise.resolve(new Response('revoked', { status: 403 })), Promise.resolve(new Response('v3', { status: 200 }))]
  const sw3 = loadSw({
    cached: cached3,
    onFetch: () => queue3.shift()!,
    onDelete: async () => { events.push('del-start'); delStarted.resolve(); await delGate.promise; events.push('del-end') },
    onOpen: async () => { events.push('open') },
  })
  const rev3 = sw3.dispatch({ url: 'https://hydra.test/', mode: 'cors', cache: 'no-store' })
  await delStarted.promise
  const readd3 = sw3.dispatch({ url: 'https://hydra.test/', mode: 'cors', cache: 'no-store' })
  for (let i = 0; i < 10; i++) await Promise.resolve()
  expect(events).toEqual(['del-start'])
  delGate.resolve()
  await Promise.all([rev3.response, readd3.response])
  expect(events).toEqual(['del-start', 'del-end', 'open'])
  expect(await cached3.get('/')!.clone().text()).toBe('v3')
})

// Guards: caching decompressed arrayBuffer() bytes with content-encoding: gzip / content-length causes ERR_CONTENT_DECODING_FAILED in browsers.
test('cached response strips content-encoding and content-length headers', async () => {
  const cached = new Map<string, Response>()
  const sw = loadSw({
    cached,
    onFetch: async () => new Response('plain html', { status: 200, headers: { 'content-type': 'text/html', 'content-encoding': 'gzip', 'content-length': '42' } }),
  })
  const { response, waitAll } = sw.dispatch({ url: 'https://hydra.test/', mode: 'navigate', cache: 'default' })
  await response
  await waitAll()
  const stored = cached.get('/')!
  expect(stored.headers.get('content-encoding')).toBeNull()
  expect(stored.headers.get('content-length')).toBeNull()
  expect(stored.headers.get('content-type')).toBe('text/html')
})
