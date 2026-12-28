import { expect, test } from 'bun:test'
import { readFileSync } from 'fs'
import { join } from 'path'

// Guards: an alert replacing an older one of its chat without a sound on Android; `renotify` with no tag throws there.
test('the service worker asks to be heard again only for a tagged alert', () => {
  const heard: Record<string, (e: unknown) => void> = {}, shown: object[] = []
  new Function('self', readFileSync(join(import.meta.dir, '../sw.js'), 'utf8'))({
    addEventListener: (type: string, on: (e: unknown) => void) => { heard[type] = on },
    registration: { showNotification: async (_title: string, options: object) => { shown.push(options) } },
  })
  for (const tag of ['chat', '']) heard.push!({ data: { json: () => ({ notification: { title: 't', body: 'b', tag, navigate: 'n' } }) }, waitUntil: () => {} })
  expect(shown).toStrictEqual([{ body: 'b', tag: 'chat', renotify: true, data: 'n' }, { body: 'b', data: 'n' }])
})
