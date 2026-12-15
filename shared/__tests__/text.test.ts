import { describe, expect, test } from 'bun:test'
import { cutAtWord } from '../text.js'

// Guards: Recent and session rows cut mid-word ("…slash command. Au", "…investigate the daemon pu").
describe('cutAtWord', () => {
  test('text that fits is whole', () => {
    expect(cutAtWord('a finished review', 60)).toBe('a finished review')
    expect(cutAtWord('x'.repeat(60), 60)).toBe('x'.repeat(60))
  })
  test('longer text ends at a word, its trailing punctuation dropped, then …', () => {
    expect(cutAtWord('Add the /home slash command. Authority from the operator', 32)).toBe('Add the /home slash command…')
    expect(cutAtWord('investigate the daemon pulling stale state', 30)).toBe('investigate the daemon…')
  })
  test('one long word is cut inside it rather than to nothing', () => {
    expect(cutAtWord(`ab ${'y'.repeat(40)}`, 20)).toBe(`ab ${'y'.repeat(16)}…`)
  })
  test('never longer than asked, and never splits an emoji', () => {
    for (const t of ['🦬'.repeat(50), 'word '.repeat(40), 'a, b; c: d. e — f '.repeat(10)]) {
      const out = cutAtWord(t, 25)
      expect(Array.from(out).length).toBeLessThanOrEqual(25)
      expect(out).not.toMatch(/[\uD800-\uDBFF]…$/)
    }
  })
})
