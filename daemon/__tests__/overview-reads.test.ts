// Pattern 25 (docs/session-state-language.md): an item the operator holds reads as an act: a name, a verb-first move of one ask, a link. The check warns; an item with nothing to tap is refused.
import { afterEach, describe, expect, test } from 'bun:test'
import { rmSync } from 'fs'
import { join } from 'path'
import { readNotes } from '../../shared/overview-reads.js'
import { effectiveTurn, withTurn } from '../../infra/home-status.js'
import { applyProgress, parseProgress } from '../../app/progress.js'
import { EMPTY_CONFIG } from '../../config/load.js'
import { STATE_DIR } from '../../infra/config.js'
import { appendLog, DECISIONS_LOG } from '../../infra/decision-log.js'
import { _setHydraConfigForTesting } from '../../infra/hydra-config.js'
import { asked } from './decision-fixtures.js'
import { itemsFollowing, NO_TURN_YET, type SentItem } from '../../shared/home-board.js'
import { actFace } from '../../shared/acts.js'
import { linkFace } from '../../shared/link-icons.js'

// Each carries an act unless the test is about one: its absence is a warning of its own.
const item = (over: Partial<SentItem> & { key: string; move: string }): SentItem => ({ seen: 1, holder: 'you', act: { verb: 'check', via: 'page' }, ...over }) as SentItem
const PR = 'https://github.com/o/r/pull/1949'

describe('rows from a real board, with the builder named generically', () => {
  // Guards: "Your yes on the 4 names + 2 picks; review the builder's PR" on the operator's board: no verb first and two asks, with nothing to tap.
  test('"Your yes on the 4 names + 2 picks; review the builder\'s PR" draws two warnings, and its fix reads clean', () => {
    const bad = item({ key: 'NAMES-1', name: 'Name picks', act: undefined, move: "Your yes on the 4 names + 2 picks; review the builder's PR" })
    const notes = readNotes([bad])[0]!
    expect(notes).toContain('not an act')
    expect(notes).toContain('two asks')
    expect(notes).toContain('no move_url')
    const fixed = [item({ key: 'NAMES-1', name: 'Name picks', move: 'approve the 4 names and 2 picks', moveUrl: 'https://x.test/names' }), item({ key: 'NAMES-2', name: 'Builder PR', move: 'review the PR', moveUrl: PR })]
    expect(readNotes(fixed)).toEqual([])
  })
  test('a wait is not an act for the operator; a PR or ticket named without its link is flagged; "I", "my" and a condition on an answer are flagged', () => {
    expect(readNotes([item({ key: 'A', name: 'Bank call', act: undefined, move: 'waiting for the bank', moveUrl: PR })])[0]).toContain('not an act')
    expect(readNotes([item({ key: 'B', name: 'Merge fix', move: 'merge PR 2041', moveUrl: PR })])[0]).toContain('PR 2041 is named but not linked')
    expect(readNotes([item({ key: 'C', name: 'Merge fix', move: 'merge PR 1949', moveUrl: PR })])).toEqual([])
    expect(readNotes([item({ key: 'CASE-1', name: 'Wire', move: 'approve the wire in CASE-9', moveUrl: PR })])[0]).toContain('CASE-9 is named but not linked')
    expect(readNotes([item({ key: 'E', name: 'Pick tier', move: 'pick my favourite tier', moveUrl: PR })])[0]).toContain('only you know')
    expect(readNotes([item({ key: 'F', name: 'Ship it', move: 'ship it if the lead says yes', moveUrl: PR })])[0]).toContain('only you know')
  })
  // Guards: the warning asking for a verb first on an item whose act is the verb: the board draws "**Send Slack** the wire cancel answer to Ops", the move its object.
  test('with an act, the move is its object: no warning that it does not start with a verb', () => {
    const sent = item({ key: 'INC-1', name: 'Wire cancel', act: { verb: 'send', via: 'slack' }, move: 'the wire cancel answer to Ops', moveUrl: PR })
    expect(readNotes([sent])).toEqual([])
    expect(readNotes([{ ...sent, act: undefined }])[0]).toContain('not an act')
  })
  // Guards: a false warning (a verb the check did not know, another language, a version or hash read as a ticket) teaching agents to ignore the true ones. Each of these reads well and draws none.
  test('moves that read well draw no warning: any verb, another language, one ask joined by "and", a number that is no ticket or PR', () => {
    const ok = ['edit the wire template', 'push the branch to the fork', 'revisar el PR y aprobar el reembolso', 'aprobar el reembolso', '承認してください', 'approve the names and picks',
      'verify the UTF-8 handling', 'check the SHA-256 of the file', 'sign off phase I', 'approve step #2 of 3', 'rotate the key before 2026-12-31']
    for (const move of ok) expect(readNotes([item({ key: 'CASE-1', name: 'Wire check', move, moveUrl: PR })]), move).toEqual([])
  })
  test('what others or I hold is not held to the operator\'s act rules', () => {
    expect(readNotes([item({ key: 'G', holder: { external: 'legal' }, meanwhile: 'idle', move: 'waiting for legal to review' }), item({ key: 'H', holder: 'me', move: 'finish the script' })])).toEqual([])
  })
})

describe('the result of a report says so, and the overview is stored as sent', () => {
  test('parseProgress notes each item that reads badly, and keeps it', () => {
    const r = parseProgress({ in_flight: 'x', next: 'y', needs_you: [], holder: 'me', overview: { items: [{ key: 'K', move: 'Your yes on this', holder: 'you' }] } } as never, 5)
    expect(r.kind).toBe('set')
    if (r.kind !== 'set') return
    expect(r.note).toContain('item K reads badly')
    expect(r.progress.overview!.items).toHaveLength(1)
    expect(r.refused).toBeUndefined()
  })
})

describe('two items of one overview that share a key and a holder', () => {
  // Guards: a session that sent three steps under one case key, two held by "you": the board kept one, and the other ask never showed, with nothing said to the session.
  const sent = (items: unknown[]) => parseProgress({ in_flight: 'x', next: 'y', needs_you: [], holder: 'me', overview: { items } } as never, 1_000)
  const step = (key: string, move: string, holder: unknown) => ({ key, move, holder, move_url: 'https://x.test/a' })
  test('the reply names the key and says only the first is drawn, and the overview is kept as sent', () => {
    const r = sent([step('NOCF-108', 'send the draft', 'you'), step('NOCF-108', 'run the cancel task', 'you'), step('NOCF-109', 'merge the fix', 'you')])
    expect(r.kind).toBe('set')
    if (r.kind !== 'set') return
    expect(r.note).toContain('same key and holder (NOCF-108)')
    expect(r.note).toContain('only the first of each is drawn')
    expect(r.progress.overview!.items.map(i => i.move)).toEqual(['send the draft', 'run the cancel task', 'merge the fix'])
  })
  test('the same key with another holder, or in another case, is not a duplicate', () => {
    const r = sent([step('NOCF-108', 'send the draft', 'you'), step('nocf-108', 'terminate the workflows', { external: 'Harsohail' })])
    expect(r.kind === 'set' && r.note).not.toContain('same key and holder')
    const same = sent([step('NOCF-108', 'a', 'you'), step('nocf-108', 'b', 'you')])
    expect(same.kind === 'set' && same.note).toContain('same key and holder (nocf-108)')
  })
})


describe('a move that holds a link', () => {
  // Guards: a session writing `[text](url)` into move, which the board then drew as literal brackets inside the linked move, with nothing said to the session.
  const sent = (moves: string[]) => parseProgress({ in_flight: 'x', next: 'y', needs_you: [], holder: 'me', overview: { items: moves.map((move, i) => ({ key: `K-${i}`, move, holder: 'you' })) } } as never, 1_000)
  test('a markdown link or an autolink in a move is told to go in move_url, and the overview is kept as sent', () => {
    const r = sent(['approve [the refund](https://x.test/r)', 'open <https://x.test/t>', 'approve the refund'])
    expect(r.kind).toBe('set')
    if (r.kind !== 'set') return
    expect(r.note).toContain('a link inside the move of K-0, K-1')
    expect(r.note).toContain('put the URL in move_url')
    expect(r.progress.overview!.items.map(i => i.move)).toEqual(['approve [the refund](https://x.test/r)', 'open <https://x.test/t>', 'approve the refund'])
  })
  test('plain words, brackets without a URL and a bare URL are not told', () => {
    const r = sent(['approve the refund', 'check [the plan] first', 'see https://x.test/a'])
    expect(r.kind === 'set' && r.note).not.toContain('link inside the move')
  })
})

describe('a turn that moved while the overview stayed', () => {
  // Guards: a session whose next step moved on, its overview of hours ago still asking the operator for what is done, with nothing said to the session.
  const prior = parseProgress({ in_flight: 'x', next: 'run the dry runs', needs_you: [], holder: 'you', overview: { items: [{ key: 'K-1', move: 'Run the dry runs', holder: 'you' }] } } as never, 1_000)
  const stored = prior.kind === 'set' ? prior.progress : undefined
  const reply = (p: Record<string, unknown>) => parseProgress({ in_flight: 'x', needs_you: [], ...p } as never, 2_000, stored)
  test('a new turn that no stored item holds, sent with no overview, is told to re-send it, and is stored', () => {
    const r = reply({ next: 'wait for the merge', holder: 'me' })
    expect(r.kind === 'set' && r.note).toContain('your turn changed but your overview did not: re-send the overview')
    expect(r.kind).toBe('set')
  })
  test('a new turn that a stored item has (case and spacing apart), the same turn, or an overview sent, is not told', () => {
    const has = reply({ next: '  run THE   dry runs', holder: 'you', act: { verb: 'run', via: 'task' } })
    expect(has.kind === 'set' && has.note).toBeUndefined()
    const same = reply({ next: 'run the dry runs', holder: 'you', act: { verb: 'run', via: 'task' } })
    expect(same.kind === 'set' && same.note).toBeUndefined()
    const sent = reply({ next: 'wait', holder: 'me', overview: { items: [{ key: 'K-2', move: 'wait', holder: 'me' }] } })
    expect(sent.kind === 'set' && sent.note).toBeUndefined()
  })
})

describe('act: { verb, via }, a closed set of pairs', () => {
  const sent = (act: unknown) => parseProgress({ in_flight: 'x', next: 'y', needs_you: [], holder: 'me', overview: { items: [{ key: 'K-1', name: 'Wire cancel', move: 'send the answer to Ops', move_url: 'https://acme.slack.com/archives/C1/p2', holder: 'you', act }] } } as never, 5)
  test('a pair from the set is kept on the item', () => {
    const r = sent({ verb: 'send', via: 'slack' })
    expect(r.kind === 'set' && r.progress.overview!.items[0]!.act).toEqual({ verb: 'send', via: 'slack' })
  })
  test('a pair outside the set refuses the overview, naming the pairs', () => {
    for (const act of [{ verb: 'send', via: 'pr' }, { verb: 'ship', via: 'pr' }, 'send/slack']) {
      const r = sent(act)
      expect(r.kind === 'set' && r.refused).toMatch(/item K-1: act must be \{ verb, via \}, one of send\/slack, send\/email, run\/task, merge\/pr, review\/pr, decide\/card, approve\/thread, login\/page, check\/page, click\/website/)
    }
  })
  test('an item held by "you" with no act is warned about, the way a missing move_url is; one held by others is not', () => {
    expect(readNotes([item({ key: 'A', name: 'Wire cancel', move: 'send the answer', moveUrl: PR, act: undefined })])[0]).toContain('no act: say what kind of act it is, act: { verb, via }, one of send/slack')
    expect(readNotes([item({ key: 'B', holder: { external: 'ops' }, meanwhile: 'idle', move: 'send the answer', act: undefined })])).toEqual([])
  })
})

describe('an act is of the move that was sent', () => {
  // Guards: "**Merge PR** no turn yet": an item that follows a builder kept its act when its move became the builder's next, `with <key>` or no turn yet.
  test('an item that follows a builder keeps its act only while its move is the one it sent', () => {
    const act = { verb: 'merge', via: 'pr' } as const
    const sent = (key: string): SentItem => ({ key, move: 'merge the fix', builder: 'camel', seen: 1, act }) as SentItem
    const turn = (next: string) => new Map([['camel', { holder: 'you' as const, next, since: 2 }]]) as never
    const [took, second] = itemsFollowing([sent('K-1'), sent('K-2')], { name: 'pm', turns: turn('pick the tier') })
    expect([took!.item.move, took!.item.act, second!.item.move, second!.item.act]).toEqual(['pick the tier', undefined, 'with K-1', undefined])
    const [none] = itemsFollowing([sent('K-1')], { name: 'pm' })
    expect([none!.item.move, none!.item.act]).toEqual([NO_TURN_YET, undefined])
    const [kept] = itemsFollowing([sent('K-1')], { name: 'pm', turns: turn('') })
    expect([kept!.item.move, kept!.item.act]).toEqual(['merge the fix', act])
  })
  // Guards: a sessions file a later build wrote, read after a rollback, throwing on a pair this build does not know and taking /action_items down.
  test('a stored pair this build does not know draws as no act', () => {
    const unknown = { verb: 'ship', via: 'rocket' } as never
    expect(actFace(unknown, 'PR #1')).toBeUndefined()
    const url = 'https://github.com/o/r/pull/1'
    expect(linkFace({ url, label: 'PR #1' }, true, t => `[${t}](${url})`, unknown)).toBe(`[PR #1 ↗](${url})`)
  })
})

describe("a session's turn takes an act beside next", () => {
  const SLACK = { verb: 'send', via: 'slack' } as const
  const sent = (over: object) => parseProgress({ in_flight: 'x', next: 'to Ops: the wire cancel answer', needs_you: [], holder: 'you', ...over } as never, 5)
  // Guards: "to Denis: …" on the board with no verb: a turn had no way to say what kind of act its next is.
  test('a pair from the set is stored with the turn; outside the set it refuses the progress, as an item\'s refuses its overview', () => {
    const r = sent({ act: SLACK })
    expect(r.kind === 'set' && r.progress.act).toEqual(SLACK)
    expect(r.kind === 'set' && r.note).toBeUndefined()
    for (const act of [{ verb: 'send', via: 'pr' }, 'send/slack']) expect(sent({ act })).toEqual({ kind: 'invalid', why: expect.stringContaining('act must be { verb, via }, one of send/slack') })
    // An act with no next describes nothing: it is not kept.
    const empty = parseProgress({ in_flight: 'x', next: '', needs_you: [], holder: 'me', act: SLACK } as never, 5)
    expect(empty.kind === 'set' && empty.progress.act).toBeUndefined()
  })
  test('a turn of "you" with no act is warned about, and with none a next that is no verb; with an act, next is its object and draws no verb-first warning', () => {
    const bare = sent({ next: 'the wire cancel answer to Ops' })
    expect(bare.kind === 'set' && bare.note).toContain('your turn reads badly: next is not an act for the operator')
    expect(bare.kind === 'set' && bare.note).toContain('no act: say what kind of act next is')
    const mine = parseProgress({ in_flight: 'x', next: 'the tests', needs_you: [], holder: 'me' } as never, 5)
    expect(mine.kind === 'set' && mine.note).toBeUndefined()
  })
  // Guards: #1294's rule, extended: an item whose move becomes its builder's next draws the act of that next, not its own.
  test("an item that follows a builder draws the turn's act with the turn's next; its own act only while its move is its own", () => {
    const own = { verb: 'merge', via: 'pr' } as const
    const item = { key: 'K-1', move: 'merge the fix', builder: 'camel', seen: 1, act: own } as SentItem
    const turn = (t: object) => new Map([['camel', { holder: 'you' as const, since: 2, ...t }]]) as never
    const [took] = itemsFollowing([item], { name: 'pm', turns: turn({ next: 'to Denis: who builds the login move', act: SLACK }) })
    expect([took!.item.move, took!.item.act]).toEqual(['to Denis: who builds the login move', SLACK])
    const [old] = itemsFollowing([item], { name: 'pm', turns: turn({ next: 'pick the tier' }) })
    expect(old!.item.act).toBeUndefined()
    const [kept] = itemsFollowing([item], { name: 'pm', turns: turn({ next: '', act: SLACK }) })
    expect([kept!.item.move, kept!.item.act]).toEqual(['merge the fix', own])
  })
  test("a fact's turn has its own next and no act; the session's own word keeps its act", () => {
    const declared = { holder: 'you' as const, next: 'to Ops: the answer', act: SLACK, at: 1 }
    expect(effectiveTurn({ declared, threadUrl: 'https://t' }).act).toEqual(SLACK)
    const held = effectiveTurn({ declared, threadUrl: 'https://t', status: 'login_required' })
    expect([held.fact, held.act]).toEqual(['status', undefined])
    const p = { inFlight: 'x', next: 'to Ops: the answer', needsYou: [], at: 1, holder: 'you' as const, act: SLACK }
    expect(withTurn(p, held)!.act).toBeUndefined()
    expect(withTurn(p, effectiveTurn({ declared, threadUrl: 'https://t' }))!.act).toEqual(SLACK)
  })
  test('click/website is a pair: hand work on a website, drawn **Click on website** with 🖱️ and its link reading site', () => {
    expect(actFace({ verb: 'click', via: 'website' }, 'x')).toEqual({ label: 'Click on website', icon: '🖱️', word: 'site' })
  })
})

describe('complete items held by me and waits without meanwhile draw notes, not refusals', () => {
  test('an item with phase complete on all tracks still held by "me" draws a note; fixed, partial two-track, or another holder does not', () => {
    expect(readNotes([item({ key: 'K-1', holder: 'me', phase: ['complete'], move: 'done' })])[0]).toContain('complete (complete) while still held by "me"')
    expect(readNotes([item({ key: 'K-2', holder: 'me', phase: ['complete', 'complete'], move: 'done' })])[0]).toContain('complete (complete · complete) while still held by "me"')
    expect(readNotes([item({ key: 'K-3', holder: 'me', phase: ['fixed'], move: 'verify fix in prod' })])).toEqual([])
    expect(readNotes([item({ key: 'K-4', holder: 'me', phase: ['fixed', 'complete'], move: 'verify fix in prod' })])).toEqual([])
    expect(readNotes([item({ key: 'K-5', holder: 'me', phase: ['complete', 'deciding'], move: 'restore impact' })])).toEqual([])
    expect(readNotes([item({ key: 'K-6', holder: 'you', name: 'Wire', phase: ['complete'], move: 'confirm close', moveUrl: PR })])).toEqual([])
  })

  test('a wait (wait_until or an external holder) with no meanwhile draws a note on items and on the session turn; holder "you" without wait_until does not', () => {
    // Overview items
    expect(readNotes([item({ key: 'W-1', holder: 'me', waitUntil: 1000, move: 'recheck job' })])[0]).toContain('waiting with no meanwhile')
    expect(readNotes([item({ key: 'W-2', holder: { external: 'ops' }, move: 'wait on ops' })])[0]).toContain('waiting with no meanwhile')
    expect(readNotes([item({ key: 'W-3', holder: 'you', name: 'Wire', move: 'approve it', moveUrl: PR, waitUntil: 1000 })])[0]).toContain('waiting with no meanwhile')
    expect(readNotes([item({ key: 'W-3b', holder: 'you', name: 'Wire', move: 'approve it', moveUrl: PR })])).toEqual([])
    expect(readNotes([item({ key: 'W-4', holder: 'me', waitUntil: 1000, meanwhile: 'idle, nothing else to do', move: 'recheck job' })])).toEqual([])
    expect(readNotes([item({ key: 'W-5', holder: { external: 'ops' }, meanwhile: 'watching the queue', move: 'wait on ops' })])).toEqual([])
    // Builder-following and not_started items are not waits declared on the item itself.
    expect(readNotes([{ key: 'W-6', move: 'fallback', builder: 'worker', seen: 1 }])).toEqual([])
    expect(readNotes([{ key: 'W-7', move: 'queued', notStarted: true, seen: 1 }])).toEqual([])

    // Session's own turn
    const waitMe = parseProgress({ in_flight: 'waiting', next: 'check job', needs_you: [], holder: 'me', wait_until: '2026-12-25T17:45:00Z' }, 5)
    expect(waitMe.kind === 'set' && waitMe.note).toContain('waiting with no meanwhile')
    const ext = parseProgress({ in_flight: 'waiting', next: 'wait on legal', needs_you: [], holder: { external: 'legal' } }, 5)
    expect(ext.kind === 'set' && ext.note).toContain('waiting with no meanwhile')
    const youWait = parseProgress({ in_flight: 'waiting', next: 'approve it', needs_you: [], holder: 'you', act: { verb: 'approve', via: 'thread' }, wait_until: '2026-12-25T17:45:00Z' }, 5)
    expect(youWait.kind === 'set' && youWait.note).toContain('waiting with no meanwhile')
    const youPlain = parseProgress({ in_flight: 'waiting', next: 'approve it', needs_you: [], holder: 'you', act: { verb: 'approve', via: 'thread' } }, 5)
    expect(youPlain.kind === 'set' && youPlain.note).toBeUndefined()
    const ok = parseProgress({ in_flight: 'waiting', next: 'check job', needs_you: [], holder: 'me', wait_until: '2026-12-25T17:45:00Z', meanwhile: 'idle, nothing else to do' }, 5)
    expect(ok.kind === 'set' && ok.note).toBeUndefined()
  })
})

// Guards: "Approve …" on the operator's phone with no link, no card and only snooze buttons under it: an ask the operator could not answer, stored with a warning.
describe('an item held by "you" with nothing to tap is refused, and the last overview stays', () => {
  const APPROVE = { verb: 'approve', via: 'thread' }, DECIDE = { verb: 'decide', via: 'card' }
  const body = (over: object) => ({ in_flight: 'x', next: 'y', needs_you: [], holder: 'me', overview: { items: [{ key: 'K-1', name: 'Sign-in model', move: 'the sign-in model', holder: 'you', ...over }] } }) as never
  const refusal = (over: object, from = {}, prior?: Parameters<typeof parseProgress>[2]) => { const r = parseProgress(body(over), 5, prior, { decisions: true, ...from }); return r.kind === 'set' ? r.refused : r.kind }

  test('approve/thread needs a move_url, a url or the reply that carries it; links, which On you does not draw, do not count', () => {
    const prior = parseProgress(body({ act: APPROVE, move_url: PR }), 1)
    const last = prior.kind === 'set' ? prior.progress : undefined
    const r = parseProgress(body({ act: APPROVE }), 5, last, { decisions: true })
    expect(r.kind === 'set' && r.refused).toMatch(/the last one stays: item K-1: approve\/thread.*move_url.*decision tool/)
    expect(r.kind === 'set' && r.progress.overview).toEqual(last!.overview)
    expect(refusal({ act: APPROVE, move_url: 'javascript:alert(1)' })).toContain('add a move_url')
    expect(refusal({ act: APPROVE, links: [PR] })).toContain('add a move_url')
    for (const over of [{ move_url: PR }, { url: PR }, { url: PR, move_url: PR }]) expect(refusal({ act: APPROVE, ...over })).toBeUndefined()
    // The reply that carries it links it, and still does when the item is sent again with no message.
    const replied = parseProgress(body({ act: APPROVE }), 1, undefined, { askUrl: 'https://x.test/reply' })
    expect(replied.kind === 'set' && replied.refused).toBeUndefined()
    expect(refusal({ act: APPROVE }, {}, replied.kind === 'set' ? replied.progress : undefined)).toBeUndefined()
  })
  test('decide/card needs a card: no link stands in for one, and a session is not sent to a tool that is off', () => {
    expect(refusal({ act: DECIDE, move_url: PR }, { askUrl: 'https://x.test/reply' })).toContain('use the decision tool')
    expect(refusal({ act: DECIDE }, { decisions: false })).not.toContain('decision tool')
  })
  test('what someone else holds, and any other act with no link, is not refused', () => {
    expect(refusal({ act: APPROVE, holder: { external: 'legal' } })).toBeUndefined()
    expect(refusal({ act: { verb: 'run', via: 'task' } })).toBeUndefined()
  })

  describe('through the session record', () => {
    afterEach(() => { _setHydraConfigForTesting(undefined); rmSync(join(STATE_DIR, DECISIONS_LOG), { force: true }) })
    // Guards: a card of another thread, or of another case, passing for this item's.
    test('an open card of its own thread, filed under its key, backs the item', () => {
      _setHydraConfigForTesting({ ...EMPTY_CONFIG, decisions: { enabled: true } })
      const apply = () => { const r = applyProgress({ sessionId: 's-dead', tmuxName: 'otter', threadId: 't-dead', sessionType: 'thread_owner', createdAt: 1 } as never, body({ act: DECIDE })); return r.kind === 'set' ? r.refused : r.kind }
      const card = (id: string, thread: string, of: string) => appendLog(STATE_DIR, { ...asked, id, thread, case: of, expiresAt: '2099-01-01T00:00:00Z' })
      card('a000000001', 't-other', 'K-1'); card('a000000002', 't-dead', 'K-2')
      expect(apply()).toContain('no open decision card')
      card('a000000003', 't-dead', 'k-1')
      expect(apply()).toBeUndefined()
    })
  })
})
