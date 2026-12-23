import { describe, expect, test } from 'bun:test'
import type { APIEmbed } from 'discord.js'
import { discordHomePages, onYouFits } from '../discord-home.js'
import { __test as dashboardTest } from '../../app/dashboard.js'
import { NEEDS_LAYOUT } from '../../shared/home-layout.js'
import { itemAskKey } from '../../shared/home-board.js'

// `[home.discord] size = "small"`: /action_items draws each case as a block of numbered steps, as a small hand-off feed draws it.
type Row = Parameters<NonNullable<typeof dashboardTest>['buildBoard']>[0][number]
type Item = { key: string; move: string; holder?: 'you' | 'me' | { external: string }; since: number; builder?: string; moveUrl?: string; url?: string; name?: string; act?: { verb: string; via: string }; phase?: string[]; label?: string }
const DAY = 86_400_000
const NOW = 3 * DAY
const url = (i: number) => `https://discord.com/channels/1350000000000000000/${1582166272206970952n + BigInt(i)}/${1582166310195036234n + BigInt(i)}`
const session = (id: string, items: Item[], over: Partial<Row> = {}, i = 0): Row => ({
  name: id, sessionId: id, emoji: '🧭', desc: `${id} work`, lastActive: NOW - 60_000, status: 'working', actionable: false, url: url(i), oauthUrl: null,
  watches: [], contextLinks: [], artifacts: [], sessionType: 'thread_owner', openLines: true, now: NOW,
  progress: { inFlight: 'on it', next: 'go on', needsYou: [], at: 0, ...(items.length ? { overview: { at: 0, items: items.map(i => ({ seen: 1, ...i })) } as never } : {}) },
  ...over,
})
const board = (rows: Row[], size?: 'small') => discordHomePages(dashboardTest!.buildBoard(rows, 0, [], { at: NOW, scope: { own: 'pm' }, title: "pm's board", fits: onYouFits, layout: { ...NEEDS_LAYOUT, ...(size ? { size } : {}) } }))
const textOf = (pages: APIEmbed[][]) => pages.flat().map(e => e.description ?? '').join('\n')

const SLACK = 'https://grid-angellist.enterprise.slack.com/archives/C0123/p1734567890123456'
const PAGE = 'https://ops.example.com/incidents/6001'
const TOOL = 'https://tools.example.com/fees/7'
const REPLY = (n: number) => `${url(20 + n)}`
const items: Item[] = [
  { key: 'INC-6001', name: 'Wire cancel', url: PAGE, phase: ['fixed', 'deciding'], move: 'pick the refund path', holder: 'you', since: NOW - 2 * DAY, act: { verb: 'decide', via: 'card' }, moveUrl: url(9) },
  { key: 'INC-6001·2', move: 'send the cancel answer to Ops', holder: 'you', since: NOW - 3_600_000, act: { verb: 'send', via: 'slack' }, moveUrl: SLACK },
  { key: 'TAG-1734567890.123456', name: 'Fee question', move: 'answer the fee question', holder: 'you', since: NOW - 7_200_000, moveUrl: TOOL },
  { key: 'INC-6002', name: 'Bank file', phase: ['investigating'], move: 'confirm the file was sent', holder: { external: 'Thomas' }, since: NOW - 5_000 },
  { key: 'INC-6003', name: 'Ledger fix', label: 'cause found', move: 'review the ledger fix', holder: { external: 'camel' }, since: NOW - 9_000, builder: 'camel' },
]
// Each step held by "you" was asked in a reply: the move links there, and its move_url is where it is done (the ➢ link).
const askUrls = Object.fromEntries(items.filter(i => i.holder === 'you').map((i, n) => [itemAskKey(i.key, i.move), REPLY(n)]))
const pm = session('pm', items, {}, 0)
pm.progress = { ...pm.progress!, askUrls } as never
const camel = session('camel', [], { parentId: 'pm' }, 1)

const lines = (pages: APIEmbed[][]) => textOf(pages).split('\n')
const R = (n: number) => `<${REPLY(n)}>`

describe('a small /action_items', () => {
  // Guards: the whole small drawing: a case's block (head, then numbered steps), an act's label and icon, a Slack tag's key, the wait, the builder, and On others by person.
  test('golden render', () => {
    expect(textOf(board([pm, camel], 'small')).split('\n\n').slice(0, 3).join('\n\n')).toBe([
      '## 🫵 On you · 2 cases',
      `[INC-6001](<${PAGE}>) **Wire cancel** · 🟠 \`fixed · deciding\``,
      `⠀⠀◦ ❶ **Decide** [pick the refund path](${R(0)}) ➢ 🗳️ [card](<${url(9)}>) · ⚠ 2d`,
      `⠀⠀◦ ❷ **Send Slack** [send the cancel answer to Ops](${R(1)}) ➢ 🔗 [draft](<${SLACK}>)`,
      'Slack ask **Fee question**',
      `⠀⠀◦ ❶ [answer the fee question](${R(2)}) ➢ [link ↗](<${TOOL}>)`,
      '',
      '## 🤖 On me (pm) · 1 case',
      `INC-6003 **Ledger fix** · \`cause found\` · [camel](<${url(1)}>)`,
      '⠀⠀◦ ❶ review the ledger fix',
      '',
      '## 🤼 On others · 1 case',
      '🌐 `External` **Thomas** ›',
      '⠀⠀INC-6002 **Bank file** · 🔴 `investigating`',
      '⠀⠀⠀⠀◦ ❶ confirm the file was sent',
    ].join('\n'))
  })

  // Guards: the switch reaching a board that did not ask for it.
  test('without size the board draws a line per item, as before', () => {
    const plainLines = lines(board([pm, camel])).filter(l => /^⠀|◦/.test(l))
    expect(plainLines).toEqual([])
    expect(lines(board([pm, camel]))).toContain('## 🫵 On you · 3')
  })

  // Guards: a raw host drawn as a link's name, which is what the operator saw for an Enterprise Grid Slack link.
  test('no link is named by its host', () => {
    expect(textOf(board([pm, camel], 'small'))).not.toMatch(/\[[\w.-]+\.(com|net|io)[^\]]*\]/)
  })

  // Guards: a need with no key (a session's line) lost, or drawn under another case.
  test('a need with no key is a block of its own: its line, its wait and the session it is in', () => {
    const asker = session('owl', [], { parentId: 'pm', progress: { inFlight: 'on it', next: 'say which bank', needsYou: [], at: NOW - 2 * DAY, holder: 'you' } as never }, 3)
    const text = lines(board([pm, camel, asker], 'small'))
    expect(text).toContain('## 🫵 On you · 3 cases')
    expect(text.find(l => l.includes('say which bank'))).toMatch(/^\[say which bank\]\(<.+>\) · ⚠ 2d · \[owl\]\(<.+>\)$/)
  })

  // Guards: a needs_you line drawn at the left edge with no emoji before it, read by Discord as a heading, subtext or a list.
  test('a line that starts with session text draws as written, never as a heading, subtext or list', () => {
    const own = session('pm', [], { progress: { inFlight: 'on it', next: 'go on', needsYou: ['# Approve the wire', '-# tiny', '1. pick the tier', '- the bank'], at: 0 } as never }, 0)
    const text = lines(board([own], 'small'))
    for (const raw of ['# Approve the wire', '-# tiny', '1. pick the tier', '- the bank']) {
      const line = text.find(l => l.includes(raw.replace(/^\W+|^\d+\.\s/, '').slice(0, 6)))!
      expect(line).not.toMatch(/^(#{1,3} |-# |- |\d+\. )/)
    }
    expect(['\\# Approve the wire', '\\-# tiny', '1\\. pick the tier', '\\- the bank'].map(start => text.some(l => l.startsWith(start)))).toEqual([true, true, true, true])
  })

  // Guards: two sessions that each use the key K-1 drawn as one case, one's steps under the other's head.
  test('the same key in two sessions is two cases', () => {
    const a = session('pm', [{ key: 'K-1', name: 'Wire', move: 'approve the wire', holder: 'you', since: NOW - 5_000 }], {}, 0)
    const b = session('owl', [{ key: 'K-1', name: 'Fee', move: 'pick the fee', holder: 'you', since: NOW - 4_000 }], { parentId: 'pm' }, 3)
    const text = lines(board([a, b], 'small'))
    expect(text).toContain('## 🫵 On you · 2 cases')
    expect(text.filter(l => /^K-1 /.test(l))).toEqual(['K-1 **Wire**', `K-1 **Fee** · [owl](<${url(3)}>)`])
  })

  // Guards: a case whose steps two people hold counted once per person in On others' title.
  test('On others counts a case once, however many people hold its steps', () => {
    const own = session('pm', [
      { key: 'INC-7', name: 'Bank file', move: 'confirm the file was sent', holder: { external: 'Thomas' }, since: NOW - 5_000 },
      { key: 'INC-7·2', move: 'sign the form', holder: { external: 'legal' }, since: NOW - 4_000 },
    ], {}, 0)
    const text = lines(board([own], 'small'))
    expect(text).toContain('## 🤼 On others · 1 case')
    expect(text.filter(l => l.includes('INC-7'))).toHaveLength(2)
  })
})
