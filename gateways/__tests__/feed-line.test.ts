// A feed's line is the board's line: its fields, its order, old → new, and a session's words inert.
import { describe, expect, test } from 'bun:test'
import { HOME_DRAWING } from '../discord-home.js'
import { SLACK_HOME_DRAWING } from '../slack-home.js'
import { DEFAULT_LINE } from '../../shared/home-layout.js'
import type { FeedChange } from '../../shared/feed.js'

const chip = { name: 'otter', emoji: '🦦', url: 'https://x.test/otter' }
const C: FeedChange = { key: 'ENG-128', url: 'https://x.test/128', name: 'Refund export', holder: { from: 'me', to: 'you' }, label: { from: 'investigating', to: 'fixing' }, move: { from: 'find it', to: 'merge' }, moveUrl: 'https://x.test/pr', chip }

describe.each([['discord', HOME_DRAWING], ['slack', SLACK_HOME_DRAWING]] as const)('%s', (_n, d) => {
  test('every field, in the board\'s order', () => {
    expect(d.change(C, DEFAULT_LINE)).toBe('[ENG-128](<https://x.test/128>) **Refund export** · `investigating` → `fixing` · On me → On you · find it → [merge](<https://x.test/pr>) · 🦦 [otter](<https://x.test/otter>)')
  })
  test('the operator\'s own order is followed', () => {
    expect(d.change({ key: 'K', holder: { from: 'new', to: 'me' }, chip }, ['builder', 'holder', 'key', 'name', 'move', 'since'])).toBe('🦦 [otter](<https://x.test/otter>) · new → On me · **K**')
  })
  test('a turn is named by its session, linked, with no chip', () => {
    expect(d.change({ key: 'otter', url: chip.url, turn: true, holder: { from: 'me', to: { external: 'bank' } } }, DEFAULT_LINE)).toBe('**[otter](<https://x.test/otter>)** · On me → On bank')
  })
  test('an old move is cut, the new one is whole', () => {
    const long = 'word '.repeat(30).trim()
    const line = d.change({ key: 'K', move: { from: long, to: long } }, DEFAULT_LINE)
    expect(line.endsWith(`→ ${long}`)).toBe(true)
    expect(line.length).toBeLessThan(long.length + 80)
  })
  test('a session\'s words open no link, mention or second line', () => {
    const line = d.change({ key: 'K', move: { to: '@everyone <!channel> [x](https://evil.test)\n# big' } }, DEFAULT_LINE)
    expect(line).not.toMatch(/@everyone|(?<!\\)<!|(?<!\\)\[x(?<!\\)\]\(|\n/)
  })
})
