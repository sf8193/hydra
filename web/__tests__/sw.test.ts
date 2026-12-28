import { expect, test } from 'bun:test'
import { readFileSync } from 'fs'
import { join } from 'path'

const SW_SOURCE = readFileSync(join(import.meta.dir, '../sw.js'), 'utf8')

function loadSw(opts: {
  shown?: object[]
  cached?: Map<string, Response>
  onFetch?: (req: Request) => Promise<Response>
  onTimer?: (fn: () => void, ms: number) => void
} = {}) {
  const heard: Record<string, (e: unknown) => void> = {}
  const store = opts.cached ?? new Map<string, Response>()
  let deleted = 0
  const cache = { put: async (key: string, res: Response) => { store.set(key, res) } }
  const caches = {
    open: async () => cache,
    match: async (key: string) => store.get(key)?.clone(),
    delete: async () => { deleted++; store.clear(); return true },
  }
  const fetch = (req: Request) => opts.onFetch!(req)
  const setTimeout = (fn: () => void, ms: number) => { opts.onTimer?.(fn, ms) }
  new Function('self', 'caches', 'fetch', 'setTimeout', 'clearTimeout', SW_SOURCE)({
    addEventListener: (type: string, on: (e: unknown) => void) => { heard[type] = on },
    registration: { showNotification: async (_title: string, options: object) => { opts.shown?.push(options) } },
  }, caches, fetch, setTimeout, () => {})
  const dispatch = (req: { url: string; method?: string; mode?: string; cache?: string }) => {
    let response: Promise<Response> | undefined
    const waited: Promise<unknown>[] = []
    heard.fetch!({
      request: { method: 'GET', mode: 'navigate', cache: 'default', ...req },
      respondWith: (p: Promise<Response>) => { response = p },
      waitUntil: (p: Promise<unknown>) => { waited.push(p) },
    })
    return { response: response!, waitAll: () => Promise.all(waited) }
  }
  return { heard, dispatch, store, deleted: () => deleted }
}

function deferred<T>() {
  let resolve!: (v: T) => void
  let reject!: (e: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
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

// Guards: first-ever open or post-403 open failing to wait for the network and keep a good reply.
test('cache miss on navigation waits for network and caches ok responses', async () => {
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
})

// Guards: manual reloads (Chrome emits `no-cache`, other browsers `reload`) missing cache fallback or resolving before commit, and loadNewer receiving stale HTML on error.
test('fresh navigations fall back to cache; non-navigate checks commit and pass through errors', async () => {
  const cached = new Map([['/', new Response('old')]])
  for (const cache of ['no-cache', 'reload']) {
    const okSw = loadSw({ cached, onFetch: async () => new Response(`reloaded-${cache}`, { status: 200 }) })
    const reload = okSw.dispatch({ url: 'https://hydra.test/', mode: 'navigate', cache })
    expect(await (await reload.response).text()).toBe(`reloaded-${cache}`)
    // Committed before the fresh response resolves (no waitAll()).
    expect(await cached.get('/')!.clone().text()).toBe(`reloaded-${cache}`)
  }

  // Non-navigate fetch (loadNewer) does not arm SLOW_MS and reports real 5xx / network errors.
  const syncTimers: number[] = []
  const downSw = loadSw({ cached, onFetch: async () => new Response('bad gateway', { status: 502 }), onTimer: (_fn, ms) => syncTimers.push(ms) })
  expect((await downSw.dispatch({ url: 'https://hydra.test/', mode: 'cors', cache: 'no-store' }).response).status).toBe(502)
  expect(syncTimers).toEqual([])
  const syncOffSw = loadSw({ cached, onFetch: async () => { throw new Error('offline') } })
  expect((await syncOffSw.dispatch({ url: 'https://hydra.test/', mode: 'cors', cache: 'no-store' }).response).type).toBe('error')

  // Navigate reload falls back to cache on 502, rejection, and SLOW_MS.
  const navDownSw = loadSw({ cached, onFetch: async () => new Response('bad gateway', { status: 502 }) })
  expect(await (await navDownSw.dispatch({ url: 'https://hydra.test/', mode: 'navigate', cache: 'no-cache' }).response).text()).toBe('reloaded-reload')
  const offSw = loadSw({ cached, onFetch: async () => { throw new Error('offline') } })
  const off = offSw.dispatch({ url: 'https://hydra.test/', mode: 'navigate', cache: 'reload' })
  expect(await (await off.response).text()).toBe('reloaded-reload')
  await off.waitAll()

  const pending = deferred<Response>()
  let triggerSlow!: () => void, seenMs = 0
  const slowSw = loadSw({ cached, onFetch: () => pending.promise, onTimer: (fn, ms) => { triggerSlow = fn; seenMs = ms } })
  const slow = slowSw.dispatch({ url: 'https://hydra.test/', mode: 'navigate', cache: 'reload' })
  expect(seenMs).toBe(4000)
  triggerSlow()
  expect(await (await slow.response).text()).toBe('reloaded-reload')
  pending.resolve(new Response('late', { status: 200 }))
  await slow.waitAll()
  expect(await cached.get('/')!.clone().text()).toBe('late')
})

// Guards: a slow background navigation completing after a newer write or 403 delete rolling back the cache.
test('older concurrent responses never overwrite a newer write or undo a 403 delete', async () => {
  const cached = new Map([['/', new Response('v0')]])
  const first = deferred<Response>(), second = deferred<Response>()
  const queue = [first.promise, second.promise]
  const sw = loadSw({ cached, onFetch: () => queue.shift()! })

  const nav = sw.dispatch({ url: 'https://hydra.test/', mode: 'navigate', cache: 'default' })
  expect(await (await nav.response).text()).toBe('v0')
  const newer = sw.dispatch({ url: 'https://hydra.test/', mode: 'cors', cache: 'no-store' })
  second.resolve(new Response('v2', { status: 200 }))
  expect(await (await newer.response).text()).toBe('v2')
  expect(await cached.get('/')!.clone().text()).toBe('v2')
  first.resolve(new Response('v1', { status: 200 }))
  await nav.waitAll()
  expect(await cached.get('/')!.clone().text()).toBe('v2')

  const preRevoke = deferred<Response>(), revoke = deferred<Response>()
  queue.push(preRevoke.promise, revoke.promise)
  const nav2 = sw.dispatch({ url: 'https://hydra.test/', mode: 'navigate', cache: 'default' })
  await nav2.response
  const check = sw.dispatch({ url: 'https://hydra.test/', mode: 'cors', cache: 'no-store' })
  revoke.resolve(new Response('revoked', { status: 403 }))
  expect((await check.response).status).toBe(403)
  expect(cached.size).toBe(0)
  preRevoke.resolve(new Response('stale-ok', { status: 200 }))
  await nav2.waitAll()
  expect(cached.size).toBe(0)
})
