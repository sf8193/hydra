import { afterEach, expect, test } from 'bun:test'
import { loadNewer, reloadNow } from '../newer.js'

const g = globalThis as Record<string, unknown>
const kept: Record<string, unknown> = {}

function page(mine: string, shown: string) {
  const store = new Map<string, string>()
  const fetches: [unknown, unknown][] = []
  let reloads = 0
  for (const key of ['document', 'sessionStorage', 'location', 'fetch', 'HTMLInputElement', 'HTMLTextAreaElement']) kept[key] ??= g[key]
  g.HTMLInputElement = class {}
  g.HTMLTextAreaElement = class {}
  g.document = { hidden: false, activeElement: null, querySelector: () => ({ content: mine }) }
  g.sessionStorage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k) }
  g.location = { reload: () => { reloads++ } }
  g.fetch = async (url: unknown, init: unknown) => { fetches.push([url, init]); return { text: async () => `<meta name="hydra-page" content="${shown}">` } }
  return { reloads: () => reloads, store, fetches }
}

afterEach(() => { for (const [key, value] of Object.entries(kept)) g[key] = value })

test('loads again when the page that comes carries the mark the server serves', async () => {
  const seen = page('abc12345', 'abc')
  await loadNewer('abc')
  expect(seen.fetches).toEqual([['/', { cache: 'no-store' }]])
  expect([seen.reloads(), seen.store.get('hydra.reloaded')]).toEqual([1, 'abc'])
})

// Guards: the default mark being a prefix of a custom one, so a kept page of the old name passed for the new one.
test('does not take a kept page whose mark only begins with the served one', async () => {
  const seen = page('zzz', 'abc12345')
  await loadNewer('abc')
  expect(seen.reloads()).toBe(0)
})

// Guards: r.text() throwing mid-body becoming an unhandled rejection, blocked sessionStorage causing a loadNewer reload loop, or reloadNow failing on blocked sessionStorage.
test('loadNewer handles mid-body rejection and blocked sessionStorage; reloadNow survives blocked sessionStorage', async () => {
  const seen = page('old', 'new')
  g.fetch = async () => ({ text: async () => { throw new Error('dropped') } })
  await expect(loadNewer('new')).resolves.toBeUndefined()
  expect(seen.reloads()).toBe(0)

  const blocked = page('old', 'new')
  g.sessionStorage = { getItem: () => { throw new Error('blocked') }, setItem: () => { throw new Error('blocked') }, removeItem: () => { throw new Error('blocked') } }
  await loadNewer('new')
  expect(blocked.reloads()).toBe(0)

  const blockedSet = page('old', 'new')
  g.sessionStorage = { getItem: () => null, setItem: () => { throw new Error('blocked') }, removeItem: () => { throw new Error('blocked') } }
  await loadNewer('new')
  expect(blockedSet.reloads()).toBe(0)

  reloadNow()
  expect(blockedSet.reloads()).toBe(1)
})
