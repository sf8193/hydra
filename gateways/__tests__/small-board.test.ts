import { describe, expect, test } from 'bun:test'
import type { APIEmbed } from 'discord.js'
import { discordHomePages, onYouFits } from '../discord-home.js'
import { slackHomeBlocks } from '../slack-home.js'
import { __test as dashboardTest } from '../../app/dashboard.js'
import { NEEDS_LAYOUT, SESSIONS_LAYOUT } from '../../shared/home-layout.js'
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
      `🧭 [INC-6001](<${PAGE}>) **Wire cancel** · 🟠 \`fixed · deciding\``,
      `⠀⠀◦ ❶ **Decide** [pick the refund path](${R(0)}) ➢ 🗳️ [card](<${url(9)}>) · ⚠ 2d`,
      `⠀⠀◦ ❷ **Send Slack** [send the cancel answer to Ops](${R(1)}) ➢ 🔗 [draft](<${SLACK}>)`,
      '🧭 Slack ask **Fee question**',
      `⠀⠀◦ ❶ [answer the fee question](${R(2)}) ➢ [link ↗](<${TOOL}>)`,
      '',
      '## 🤖 On me (pm) · 1 case',
      `🧭 INC-6003 **Ledger fix** · \`cause found\` · [camel](<${url(1)}>)`,
      '⠀⠀◦ ❶ review the ledger fix',
      '',
      '## 🤼 On others · 1 case',
      '🌐 `External` **Thomas** ›',
      '⠀⠀🧭 INC-6002 **Bank file** · 🔴 `investigating`',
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
    expect(text.find(l => l.includes('say which bank'))).toMatch(/^🧭 \[say which bank\]\(<.+>\) · ⚠ 2d · \[owl\]\(<.+>\)$/)
  })

  // Guards: a needs_you line drawn at the left edge with no emoji before it, read by Discord as a heading, subtext or a list.
  test('a line that starts with session text draws as written, never as a heading, subtext or list', () => {
    const own = session('pm', [], { emoji: undefined, progress: { inFlight: 'on it', next: 'go on', needsYou: ['# Approve the wire', '-# tiny', '1. pick the tier', '- the bank'], at: 0 } as never }, 0)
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
    expect(text.filter(l => /^🧭 K-1 /.test(l))).toEqual(['🧭 K-1 **Wire**', `🧭 K-1 **Fee** · [owl](<${url(3)}>)`])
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
  // Guards: a block head with no emoji, where the feed's starts with its builder's (🐺 [NOCF-142]).
  test("a case's head starts with the emoji of the session it rolls up to", () => {
    const a = session('pm', [{ key: 'NOCF-9', name: 'Reply', move: 'send the reply', holder: { external: 'wolf' }, since: NOW - 5_000, builder: 'wolf' }], { emoji: '🧭' }, 0)
    const w = session('wolf', [], { parentId: 'pm', emoji: '🐺' }, 4)
    expect(lines(board([a, w], 'small'))).toContain(`🐺 NOCF-9 **Reply** · [wolf](<${url(4)}>)`)
  })

  // Guards: one case drawn as two blocks, as the operator saw: the PM's item on a builder and the builder's own steps of that case.
  test("a PM's item on a builder and the builder's own steps are one case; the PM's restatement gives way to the builder's own words", () => {
    const pmOf = (move: string) => session('pm', [{ key: 'NOCF-143', name: 'Reply', move, holder: 'you', since: NOW - 9_000, builder: 'deer', act: { verb: 'send', via: 'slack' } }], {}, 0)
    const deer = (items: Item[]) => session('deer', items, { parentId: 'pm', emoji: '🦌' }, 5)
    // The builder says the ask under a step key, in its own words: the PM's restatement is dropped.
    const said = lines(board([pmOf('to Michael: the drafted reply'), deer([{ key: 'NOCF-143·2', move: 'Send the drafted reply to Michael', holder: 'you', since: NOW - 5_000, moveUrl: SLACK }])], 'small'))
    expect(said).toContain('## 🫵 On you · 1 case')
    expect(said.filter(l => l.includes('NOCF-143'))).toHaveLength(1)
    expect(said.filter(l => /drafted reply/.test(l))).toEqual([`⠀⠀◦ ❶ [Send the drafted reply to Michael](<${SLACK}>)`])
    // The builder's item of the PM's own key, which the PM's stood for, is drawn in its place beside the builder's other step.
    const folded = lines(board([pmOf('to Michael: the drafted reply'), deer([
      { key: 'NOCF-143', name: 'Reply', move: 'Send the drafted reply to Michael', holder: 'you', since: NOW - 5_000 },
      { key: 'NOCF-143·2', move: 'close the ticket', holder: 'you', since: NOW - 4_000 },
    ])], 'small'))
    expect(folded.filter(l => l.includes('NOCF-143'))).toHaveLength(1)
    expect(folded.filter(l => l.startsWith('⠀⠀◦'))).toEqual(['⠀⠀◦ ❶ Send the drafted reply to Michael', '⠀⠀◦ ❷ close the ticket'])
  })

  // Guards: a decision card loose on the board, far from its case, or drawn as a bare question with no way to answer it.
  test("a card is a Decide step under its case; a card with no case is in a last block, Decisions", () => {
    const card = (id: string, question: string, extra: object = {}) => ({ id, question, since: NOW - 5_000, url: url(30), ...extra })
    const own = session('pm', [{ key: 'INC-9', name: 'Wire', move: 'review the ledger fix', holder: { external: 'Thomas' }, since: NOW - 9_000 }], {}, 0)
    const owl = session('owl', [], { parentId: 'pm', emoji: '🦉', decisions: [card('d1', 'Refund the fee?', { case: 'NOCF-1' }), card('d2', 'Chase the bank?')] } as never, 3)
    const text = lines(board([own, owl], 'small'))
    const from = text.indexOf('## 🫵 On you · 2 cases')
    expect(text.slice(from + 1, from + 5)).toEqual([
      `🦉 **NOCF-1** · [owl](<${url(3)}>)`,
      `⠀⠀◦ ❶ **Decide** Refund the fee? ➢ 🗳️ [card](<${url(30)}>)`,
      '🗳️ **Decisions**',
      `⠀⠀◦ ❶ **Decide** Chase the bank? ➢ 🗳️ [card](<${url(30)}>) · [owl](<${url(3)}>)`,
    ])
  })

  // Guards: Discord drawing the escape of an underscore inside a word as a literal "\_" (DRY\_RUN=1).
  test('an underscore inside a word is drawn as written, not escaped', () => {
    const own = session('pm', [{ key: 'K-2', name: 'Dry run', move: 'run it with DRY_RUN=1 and dry_run on', holder: 'you', since: NOW - 5_000, moveUrl: TOOL }], {}, 0)
    const text = textOf(board([own], 'small'))
    expect(text).toContain('DRY_RUN=1 and dry_run on')
    expect(text).not.toContain('\\_')
  })
  // Guards: a session's turn drawn with no verb ("to Denis: …"), on its row and on the item that follows it.
  test("a turn's act is drawn on the session's row and on the item that follows it", () => {
    const act = { verb: 'send', via: 'slack' } as const
    const next = 'to Denis: who builds the login move'
    const lead = session('pm', [{ key: 'NOCF-95', name: 'Watchlist call', move: 'ask Denis', since: NOW - 5_000, builder: 'reef', act: { verb: 'merge', via: 'pr' } }], {}, 0)
    const reef = session('reef', [], { parentId: 'pm', emoji: '🪸', lender: { sessionId: 'reef', name: 'reef', parentId: 'pm', turn: { holder: 'you', next, act, since: NOW - 5_000 } }, progress: { inFlight: 'on it', next, needsYou: [], at: NOW - 5_000, holder: 'you', act } as never }, 6)
    const rows = [lead, reef]
    const small = lines(board(rows, 'small'))
    expect(small.filter(l => l.includes(next))).toEqual([`⠀⠀◦ ❶ **Send Slack** ${next}`])
    const own = { ...reef, progress: { ...reef.progress!, holder: 'you' } } as Row
    const row = dashboardTest!.buildBoard([own], 0, [], { at: NOW, fits: onYouFits, layout: SESSIONS_LAYOUT })
    expect(textOf(discordHomePages(row))).toMatch(/- On you · \*\*Send Slack\*\* \[?to Denis: who builds the login move/)
    expect(JSON.stringify(slackHomeBlocks(row))).toMatch(/• On you · \*Send Slack\* <?[^"]*to Denis: who builds the login move/)
    // A stored turn from a later build, with a pair this build does not know, draws as no act.
    const later = { ...own, progress: { ...own.progress!, act: { verb: 'ship', via: 'rocket' } } } as unknown as Row
    expect(textOf(discordHomePages(dashboardTest!.buildBoard([later], 0, [], { at: NOW, fits: onYouFits, layout: SESSIONS_LAYOUT })))).toContain('- On you · [to Denis')
  })

  // Guards: a builder's phase (one or two tracks) not drawn on the item that follows it or on the builder's own row.
  test("a builder's phase (one and two tracks) is drawn on the item that follows it and on its own row", () => {
    const lead = session('pm', [
      { key: 'CASE-1', name: 'Wire cancel', move: 'fallback', since: NOW - 9_000, builder: 'w1' },
      { key: 'CASE-2', name: 'Ledger fix', move: 'fallback', since: NOW - 5_000, builder: 'w2' },
    ], {}, 0)
    const w1 = session('w1', [], {
      parentId: 'pm', emoji: '🧭',
      lender: { sessionId: 'w1', name: 'w1', parentId: 'pm', turn: { holder: 'you', next: 'pick the refund path', phase: ['fixed', 'deciding'], act: { verb: 'decide', via: 'card' }, since: NOW - 9_000 } as never },
      progress: { inFlight: 'waiting on pick', next: 'pick the refund path', needsYou: [], at: NOW - 9_000, holder: 'you', phase: ['fixed', 'deciding'], act: { verb: 'decide', via: 'card' } } as never,
    }, 7)
    const w2 = session('w2', [], {
      parentId: 'pm', emoji: '🛠',
      lender: { sessionId: 'w2', name: 'w2', parentId: 'pm', turn: { holder: 'me', next: 'verify the backfill', phase: ['fixing'], since: NOW - 5_000 } as never },
      progress: { inFlight: 'backfilling', next: 'verify the backfill', needsYou: [], at: NOW - 5_000, holder: 'me', phase: ['fixing'] } as never,
    }, 8)

    const small = textOf(board([lead, w1, w2], 'small'))
    expect(small).toContain('🧭 CASE-1 **Wire cancel** · 🟠 `fixed · deciding`')
    expect(small).toContain('🛠 CASE-2 **Ledger fix** · 🟡 `fixing`')

    const normal = textOf(board([lead, w1, w2]))
    expect(normal).toContain('CASE-1 **Wire cancel** · 🟠 `fixed · deciding`')
    expect(normal).toContain('CASE-2 **Ledger fix** · 🟡 `fixing`')

    const rowBoard = dashboardTest!.buildBoard([w1], 0, [], { at: NOW, fits: onYouFits, layout: SESSIONS_LAYOUT })
    expect(textOf(discordHomePages(rowBoard))).toContain('- 🟠 `fixed · deciding` · On you · **Decide**')
    expect(JSON.stringify(slackHomeBlocks(rowBoard))).toContain('• 🟠 `fixed · deciding` · On you · *Decide*')

    // Rollback safety: an unknown stored phase on a session's own progress is skipped, never thrown on.
    const unknown = { ...w1, progress: { ...w1.progress!, phase: ['shipped'] } } as unknown as Row
    expect(textOf(discordHomePages(dashboardTest!.buildBoard([unknown], 0, [], { at: NOW, fits: onYouFits, layout: SESSIONS_LAYOUT })))).toContain('- On you · **Decide**')

    // Standalone session hit by a status fact keeps both its trouble label and its phase on On you (normal and small).
    const stuck = session('solo', [], { emoji: '🔧', status: 'login_required', progress: { inFlight: 'fixing', next: 'push', needsYou: [], at: NOW - 5_000, holder: 'me', phase: ['fixing'] } as never }, 9)
    const stuckSmall = textOf(discordHomePages(dashboardTest!.buildBoard([stuck], 0, [], { at: NOW, fits: onYouFits, layout: { ...NEEDS_LAYOUT, size: 'small' } })))
    expect(stuckSmall).toContain('🟡 `⚠ Login needed · fixing`')
  })
})
