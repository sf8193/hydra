import { afterEach, expect, test } from 'bun:test'
import { loadNewer } from '../newer.js'

const g = globalThis as Record<string, unknown>
const kept: Record<string, unknown> = {}

function page(mine: string, shown: string) {
  const store = new Map<string, string>()
  let reloads = 0
  for (const key of ['document', 'sessionStorage', 'location', 'fetch', 'HTMLInputElement', 'HTMLTextAreaElement']) kept[key] ??= g[key]
  g.HTMLInputElement = class {}
  g.HTMLTextAreaElement = class {}
  g.document = { hidden: false, activeElement: null, querySelector: () => ({ content: mine }) }
  g.sessionStorage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k) }
  g.location = { reload: () => { reloads++ } }
  g.fetch = async () => ({ text: async () => `<meta name="hydra-page" content="${shown}">` })
  return { reloads: () => reloads, store }
}

afterEach(() => { for (const [key, value] of Object.entries(kept)) g[key] = value })

test('loads again when the page that comes carries the mark the server serves', async () => {
  const seen = page('abc12345', 'abc')
  await loadNewer('abc')
  expect([seen.reloads(), seen.store.get('hydra.reloaded')]).toEqual([1, 'abc'])
})

// Guards: the default mark being a prefix of a custom one, so a kept page of the old name passed for the new one.
test('does not take a kept page whose mark only begins with the served one', async () => {
  const seen = page('zzz', 'abc12345')
  await loadNewer('abc')
  expect(seen.reloads()).toBe(0)
})
