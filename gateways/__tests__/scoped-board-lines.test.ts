import { describe, expect, test } from 'bun:test'
import type { APIEmbed } from 'discord.js'
import { discordHomePages, onYouFits } from '../discord-home.js'
import { __test as dashboardTest } from '../../app/dashboard.js'
import { NEEDS_LAYOUT } from '../../shared/home-layout.js'
import { itemAskKey } from '../../shared/home-board.js'

// The scoped /action_items board (no tree): every ask is one line, oldest first, the session or builder it came from the chip at its end.
type Row = Parameters<NonNullable<typeof dashboardTest>['buildBoard']>[0][number]
type Item = { key: string; move: string; holder?: 'you' | 'me' | { external: string }; since: number; builder?: string; moveUrl?: string; act?: { verb: string; via: string }; phase?: string[]; label?: string }
const NOW = 600_000
const url = (i: number) => `https://discord.com/channels/1350000000000000000/${1582166272206970952n + BigInt(i)}/${1582166310195036234n + BigInt(i)}`
const session = (id: string, items: Item[], over: Partial<Row> = {}, i = 0): Row => ({
  name: id, sessionId: id, emoji: '🧭', desc: `${id} work`, lastActive: NOW - 60_000, status: 'working', actionable: false, url: url(i), oauthUrl: null,
  watches: [], contextLinks: [], artifacts: [], sessionType: 'thread_owner', openLines: true, now: NOW,
  progress: { inFlight: 'on it', next: 'go on', needsYou: [], at: 0, ...(items.length ? { overview: { at: 0, items: items.map(i => ({ seen: 1, ...i })) } as never } : {}) },
  ...over,
})
const scoped = (rows: Row[], own: string, agent?: string) => discordHomePages(dashboardTest!.buildBoard(rows, 0, [], { at: NOW, scope: { own }, title: `${own}'s board`, fits: onYouFits, layout: NEEDS_LAYOUT, ...(agent ? { agent } : {}) }))
const textOf = (pages: APIEmbed[][]) => pages.flat().map(e => e.description ?? '').join('\n')
const group = (pages: APIEmbed[][], head: RegExp) => (textOf(pages).split(/\n\n(?=## )/).find(m => head.test(m))?.split('\n\n')[0] ?? '').split('\n').slice(1)

// The PM's board: its own items carry no chip, a child's item ends in the child, an item naming a builder ends in that builder.
const pm = session('pm', [
  { key: 'K-1', move: 'approve the plan', holder: 'you', since: 100_000 },
  { key: 'K-2', move: 'merge the fix', holder: 'me', since: 150_000, builder: 'camel' },
  { key: 'K-3', move: 'sign the form', holder: { external: 'legal' }, since: 120_000 },
  { key: 'K-4', move: 'review the diff', holder: { external: 'owl' }, since: 130_000 },
], {}, 0)
const camel = session('camel', [{ key: 'K-5', move: 'pick the tier', holder: 'you', since: 200_000 }], { parentId: 'pm' }, 1)
const owl = session('owl', [{ key: 'K-6', move: 'send the report', holder: 'me', since: 250_000 }], { parentId: 'pm' }, 2)

describe('the scoped board with no tree reads as one line per ask', () => {
  // Guards: the whole drawing of a scoped no-tree board with two child sessions, one item held by a sibling and one builder chip.
  test('golden render', () => {
    const pages = scoped([pm, camel, owl], 'pm')
    expect(textOf(pages).split('\n\n').slice(0, 3).join('\n\n')).toBe([
      '## 🫵 On you · 2',
      '- **K-1** · approve the plan',
      `- **K-5** · pick the tier · [camel](<${url(1)}>)`,
      '',
      '## 🤖 On me (pm) · 3',
      `- **K-4** · review the diff · [owl](<${url(2)}>)`,
      `- **K-2** · merge the fix · [camel](<${url(1)}>)`,
      `- **K-6** · send the report · [owl](<${url(2)}>)`,
      '',
      '## 🤼 On others · 1',
      '- **K-3** · **legal** · sign the form',
    ].join('\n'))
  })

  // Guards: a session heading (its name over a run of lines) coming back inside a holder group.
  test('no session heading inside a group: every line is one ask', () => {
    const pages = scoped([pm, camel, owl], 'pm')
    expect(textOf(pages)).not.toMatch(/\*\*\[(camel|owl)\]/)
    for (const head of [/On you/, /On me/, /On others/]) for (const l of group(pages, head).filter(l => !l.startsWith('_'))) expect(l).toMatch(/^- /)
  })

  // Guards: a line with no chip for the scoped session, or a child's ask losing the chip that says whose it is.
  test('the chip is the builder when the item names one, else the sending session; the scoped session\'s own carry none', () => {
    const pages = scoped([pm, camel, owl], 'pm')
    expect(group(pages, /On you/)).toEqual(['- **K-1** · approve the plan', `- **K-5** · pick the tier · [camel](<${url(1)}>)`])
    expect(group(pages, /On me/)).toContain(`- **K-6** · send the report · [owl](<${url(2)}>)`)
  })

  // Guards: "me" naming the bot on a board that is one session's.
  test('On me names the scoped session; an unscoped board keeps the agent name', () => {
    expect(textOf(scoped([pm, camel, owl], 'pm', 'hydra-bot'))).toContain('On me (pm)')
    const all = discordHomePages(dashboardTest!.buildBoard([pm, camel, owl], 0, [], { at: NOW, fits: onYouFits, layout: NEEDS_LAYOUT, agent: 'hydra-bot' }))
    expect(textOf(all)).toContain('On me (hydra-bot)')
  })

  // Guards: a chip drawn as plain text, so the reader cannot open the session it names.
  test('every chip links its session\'s thread', () => {
    const text = textOf(scoped([pm, camel, owl], 'pm'))
    const chips = [...text.matchAll(/ · \[(camel|owl)\]\(<([^>]*)>\)/g)]
    expect(chips.length).toBeGreaterThan(0)
    for (const [, name, href] of chips) expect(href).toBe(name === 'camel' ? url(1) : url(2))
  })

  // Guards: a step moved to On me by rule 4 losing the name of the session that holds it.
  test('a step held by a live session ends in the holder\'s chip, even when the item names another builder; the builder\'s own chip when it is the holder', () => {
    const p = session('pm', [
      { key: 'K-7', move: 'check the logs', holder: { external: 'owl' }, since: 100_000, builder: 'camel' },
      { key: 'K-8', move: 'wait on camel', holder: { external: 'camel' }, since: 110_000, builder: 'camel' },
    ], {}, 0)
    const t = group(scoped([p, camel, owl], 'pm'), /On me/)
    expect(t).toContain(`- **K-7** · check the logs · [owl](<${url(2)}>)`)
    expect(t).toContain(`- **K-8** · wait on camel · [camel](<${url(1)}>)`)
  })

  // Guards: a step a live sibling holds drawn in On others, as if a person or a system outside hydra had it.
  test('a step held by a live session is hydra\'s: On me, not On others', () => {
    const pages = scoped([pm, camel, owl], 'pm')
    expect(group(pages, /On others/).join('\n')).not.toContain('K-4')
    expect(group(pages, /On me/).join('\n')).toContain('K-4')
    const gone = scoped([pm, camel], 'pm')
    expect(group(gone, /On others/).join('\n')).toContain('K-4')   // owl is not on the board: its name is an outside holder
  })
})

describe('a parent\'s item and its builder\'s same-key item are one line', () => {
  // Guards: camel's item and the PM's item, both NOCF-113, the PM's naming camel as builder, drawn twice while an outside person holds them.
  test('held by someone outside hydra: one line, the parent\'s', () => {
    const parent = session('pm', [{ key: 'NOCF-113', move: 'chase the vendor', holder: { external: 'Sam' }, since: 100_000, builder: 'camel' }], {}, 0)
    const kid = session('camel', [{ key: 'NOCF-113', move: 'waiting on Sam', holder: { external: 'Sam' }, since: 110_000 }], { parentId: 'pm' }, 1)
    const t = textOf(scoped([parent, kid], 'pm'))
    expect(t.match(/NOCF-113/g)).toHaveLength(1)
    expect(t).toContain('chase the vendor')
    expect(t).not.toContain('waiting on Sam')
  })

  // Guards: the live shape: the PM's item sends no holder and follows camel's turn, which camel declared as waiting on an outside person, and camel's own overview carries the key too.
  test('the parent follows the builder\'s turn and the builder\'s own overview has the key: one line', () => {
    const parent = session('pm', [{ key: 'NOCF-113', move: 'chase the vendor', since: 100_000, builder: 'camel' }], {}, 0)
    const kid = session('camel', [{ key: 'NOCF-113', move: 'waiting on Sam', holder: { external: 'Sam' }, since: 110_000 }], { parentId: 'pm', progress: { inFlight: 'x', next: 'wait for Sam', needsYou: [], at: 105_000, holder: { external: 'Sam' } } as never }, 1)
    const pages = scoped([parent, kid], 'pm')
    expect(textOf(pages).match(/NOCF-113/g)).toHaveLength(1)
  })
  // Guards: the live shape: the PM's item names camel and sends its own holder (so it takes no turn), camel's own item carries the key, and camel's declared turn is the same ask: the turn drew a second line.
  test('the builder\'s declared turn that its own item says is not a second line', () => {
    const parent = session('pm', [{ key: 'NOCF-113', move: 'Answer: keep closed or reopen', holder: { external: 'Sam' }, since: 100_000, builder: 'camel' }], {}, 0)
    const kid = session('camel', [{ key: 'NOCF-113', move: 'Answer: keep closed or reopen', holder: { external: 'Sam' }, since: 110_000 }], { parentId: 'pm', progress: { inFlight: 'x', next: 'Answer: keep closed or reopen', needsYou: [], at: 105_000, holder: { external: 'Sam' }, overview: { at: 0, items: [{ seen: 1, key: 'NOCF-113', move: 'Answer: keep closed or reopen', holder: { external: 'Sam' }, since: 110_000 }] } } as never }, 1)
    expect(textOf(scoped([parent, kid], 'pm')).match(/Answer: keep closed or reopen/g)).toHaveLength(1)
  })
  test('the same, with the key on the builder only as its declared turn and a sibling\'s mirror', () => {
    const parent = session('pm', [{ key: 'NOCF-113', move: 'chase the vendor', since: 100_000, builder: 'camel' }], {}, 0)
    const kid = session('camel', [], { parentId: 'pm', progress: { inFlight: 'x', next: 'wait for Sam', needsYou: [], at: 105_000, holder: { external: 'Sam' } } as never }, 1)
    expect(textOf(scoped([parent, kid], 'pm')).match(/chase the vendor|wait for Sam/g)).toHaveLength(1)
  })
})

describe('a decision card folds into the item it is about', () => {
  const CARD = 'https://discord.com/channels/1350000000000000000/1582166272206970952/1582166399999999999'
  const card = (id: string, question: string, over: { case?: string } = {}) => ({ id, question, since: 50_000, url: CARD, ...over })
  const asked = (cards: ReturnType<typeof card>[]) => session('pm', [], { decisions: cards, status: 'needs_you' }, 0)
  const child = session('camel', [{ key: 'NOCF-127', move: 'approve the sweep', holder: 'you', since: 200_000, moveUrl: 'https://x.test/task/127' }], { parentId: 'pm' }, 1)
  // Guards: the operator asked the same thing twice, once as the card and once as the child's item.
  test('a card whose case is the key of an item held by you, from any session, is not a line of its own', () => {
    const t = group(scoped([asked([card('d1', 'Cancel the workflows?', { case: 'nocf-127' })]), child], 'pm'), /On you/)
    // The act links the card, where its buttons are; the item's own move_url is its direct link, right after it.
    expect(t).toEqual([`- **NOCF-127** · [approve the sweep](<${CARD}>) · [x.test ↗](<https://x.test/task/127>) · [camel](<${url(1)}>)`])
  })
  // Guards: the folded line losing its way to the card when the item sends no link.
  test('an item with no link of its own links the card too', () => {
    const bare = session('camel', [{ key: 'NOCF-127', move: 'approve the sweep', holder: 'you', since: 200_000 }], { parentId: 'pm' }, 1)
    const t = group(scoped([asked([card('d1', 'Cancel the workflows?', { case: 'NOCF-127' })]), bare], 'pm'), /On you/)
    expect(t).toEqual([`- **NOCF-127** · [approve the sweep](<${CARD}>) · [camel](<${url(1)}>)`])
  })
  // Guards: a card with no matching key vanishing.
  test('a card with no matching key stays a line', () => {
    const t = group(scoped([asked([card('d1', 'Cancel the workflows?', { case: 'NOCF-999' }), card('d2', 'Retire the job?')]), child], 'pm'), /On you/)
    expect(t).toHaveLength(3)
    expect(t.join('\n')).toContain('Cancel the workflows?')
    expect(t.join('\n')).toContain('Retire the job?')
  })
  // Guards: the pm's row drawing the folded card again below the top block.
  test('the row does not draw the folded card again', () => {
    const pages = scoped([asked([card('d1', 'Cancel the workflows?', { case: 'NOCF-127' })]), child], 'pm')
    expect(textOf(pages)).not.toContain('Cancel the workflows?')
  })
})

// Guards: an item whose explaining reply is known still linking a bare page, or the direct link dropped.
describe('an item with the reply that carried it and a move_url: the act opens the reply, the direct link follows it', () => {
  const REPLY = 'https://discord.com/channels/1/2/101'
  const TASK = 'https://ops.example.com/maintenance_tasks/ui/tasks/CatchUp'
  const withReply = (items: Item[]) => {
    const r = session('pm', items, {}, 0)
    return { ...r, progress: { ...r.progress!, askUrls: Object.fromEntries(items.map(i => [itemAskKey(i.key, i.move), REPLY])) } } as Row
  }
  test('on you and on others alike, named for what the direct link opens; a Slack link and a task draw their icon before the link and no ↗', () => {
    const pages = scoped([withReply([
      { key: 'K-1', move: 'start the dry run', holder: 'you', since: 100_000, moveUrl: TASK },
      { key: 'K-2', move: 'send the reply', holder: { external: 'ops' }, since: 120_000, moveUrl: 'https://acme.slack.com/archives/C1/p2' },
    ])], 'pm')
    expect(group(pages, /On you/)).toEqual([`- **K-1** · [start the dry run](<${REPLY}>) · ⚙️ [task](<${TASK}>)`])
    expect(group(pages, /On others/)).toEqual([`- **K-2** · **ops** · [send the reply](<${REPLY}>) · 🔗 [Slack](<https://acme.slack.com/archives/C1/p2>)`])
  })
})

describe('an item with an act: its label in bold before the move, its icon and word on the direct link', () => {
  const REPLY = 'https://discord.com/channels/1/2/101'
  const SLACK = 'https://acme.slack.com/archives/C1/p2'
  test('Send Slack: the act opens the reply, then 🔗 draft where it is sent; with no act, the line is as before', () => {
    const r = session('pm', [
      { key: 'K-1', move: 'the wire cancel answer to Ops', holder: 'you', since: 100_000, moveUrl: SLACK, act: { verb: 'send', via: 'slack' } },
      { key: 'K-2', move: 'send the reply', holder: 'you', since: 120_000, moveUrl: SLACK },
    ], {}, 0)
    const withReply = { ...r, progress: { ...r.progress!, askUrls: { [itemAskKey('K-1', 'the wire cancel answer to Ops')]: REPLY, [itemAskKey('K-2', 'send the reply')]: REPLY } } } as Row
    expect(group(scoped([withReply], 'pm'), /On you/)).toEqual([
      `- **K-1** · **Send Slack** [the wire cancel answer to Ops](<${REPLY}>) · 🔗 [draft](<${SLACK}>)`,
      `- **K-2** · [send the reply](<${REPLY}>) · 🔗 [Slack](<${SLACK}>)`,
    ])
  })
})

describe('an item with a phase: its dot, then its tag', () => {
  test('one phase, two tracks (the dot of the one behind), and a label with no phase as before', () => {
    const r = session('pm', [
      { key: 'INC-1', move: 'pick the fix', holder: 'you', since: 100_000, phase: ['fixed', 'deciding'] },
      { key: 'INC-2', move: 'check the login', holder: 'you', since: 110_000, phase: ['investigating'] },
      { key: 'INC-3', move: 'merge it', holder: 'you', since: 120_000, label: 'cause found' },
    ], {}, 0)
    const lines = group(scoped([r], 'pm'), /On you/)
    expect(lines[0]).toStartWith('- **INC-1** · 🟠 `fixed · deciding` · ')
    expect(lines[1]).toStartWith('- **INC-2** · 🔴 `investigating` · ')
    expect(lines[2]).toStartWith('- **INC-3** · `cause found` · ')
  })
})
