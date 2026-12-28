import { expect, test } from 'bun:test'
import { windowItems } from '../store.js'

// Guards: a long chat drawn whole; unread replies left out; the line drawing hundreds at once; and what a reader has drawn going from above them.
test('draws the newest entries, reaching back to the unread line and to what a reader is up at', () => {
  const items = Array.from({ length: 400 }, (_, i) => ({ id: String(i) }))
  const drawn = (limit: number, line?: string, ...held: string[]) => {
    const { shown, hidden } = windowItems(items, limit, line, new Set(held))
    expect(shown.length + hidden).toBe(items.length)
    return [shown[0]!.id, shown.length]
  }
  expect(drawn(50)).toEqual(['350', 50])
  expect(drawn(50, '300')).toEqual(['300', 100])
  expect(drawn(50, '10')).toEqual(['250', 150])
  expect(drawn(200, '10')).toEqual(['200', 200])
  expect(drawn(50, undefined, '330')).toEqual(['330', 70])
  // The first one drawn has gone: the next still holds the rest.
  expect(drawn(50, undefined, 'gone', '331')).toEqual(['331', 69])
  expect(drawn(50, 'gone', 'gone')).toEqual(['350', 50])
  expect(windowItems(items, 0)).toEqual({ shown: [], hidden: items.length })
  expect(windowItems(items.slice(0, 3), 50)).toEqual({ shown: items.slice(0, 3), hidden: 0 })
})
