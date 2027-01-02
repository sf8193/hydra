import { nowMs } from '../../shared/clock.js'
import { ranked } from '../frecency.js'
import { peekOf } from '../peek.js'
import { OPENED_HALF_LIFE_MS, withOpening, type Opened } from '../../shared/web-reader.js'
import { openedIn } from '../work.js'
import { lasted } from '../work.js'
import { typed } from '../keys.js'
import { ansiRuns } from '../ansi.js'
import { contrast, mix, type Paper, type Rgb } from '../shade.js'
import { describe, expect, it, test } from 'bun:test'
import { readdirSync, readFileSync } from 'fs'
import { join } from 'path'
import type { VNode } from 'preact'
import { troubleAskId, type BoardSession, type HomeBoard, type HomeStatus } from '../../shared/home-board.js'
import { buildPage } from '../build.js'
import { nextWaitDelay, waitCountdown } from '../chat.js'
import { ContextLinks, PrLinks, prsOf, type Pr } from '../links.js'
import { chatRefs } from '../chatrefs.js'
import { markdown } from '../markdown.js'
import { newestOf, previewsIn } from '../preview.js'
import { firstNew } from '../seen.js'
import { answeredCards, apply, askedBy, atWork, latestFromSession, whyStopped, finishLoad, kept, prependChat, settle, startLoad, timeline, unanswered, unshown, wholeChat, finishUnchanged } from '../store.js'
import { needVerb } from '../question.js'
import { boardOf } from '../board.js'
import type { Act, BoardResponse } from '../../shared/web-api.js'
import { grouped, rows, waiting } from '../tree.js'
import { cardAt } from '../cards.js'
import { zoomed } from '../zoom.js'
// @ts-expect-error the two checks are plain scripts that also run under node
import { check } from '../style/check-theme.mjs'
// @ts-expect-error as above
import { LINT_FILES, lint, sides } from '../style/lint-raw.mjs'

/** Every element drawn, as `tag` or `a href`. */
const elements = (node: unknown): string[] => {
  if (Array.isArray(node)) return node.flatMap(elements)
  if (!node || typeof node !== 'object') return []
  const { type, props } = node as VNode<{ href?: string; children?: unknown; dangerouslySetInnerHTML?: unknown }>
  expect(props.dangerouslySetInnerHTML).toBeUndefined()
  return [props.href ? `${String(type)} ${props.href}` : String(type), ...elements(props.children)]
}
/** Every word drawn, in order. */
const textOf = (node: unknown): string => Array.isArray(node) ? node.map(textOf).join('')
  : node && typeof node === 'object' ? textOf((node as VNode<{ children?: unknown }>).props.children)
  : typeof node === 'string' || typeof node === 'number' ? String(node) : ''

const msg = (id: string, at: string, text = id) => ({ id, at, from: { who: 'session' as const }, text, files: [] })

describe('page', () => {
  // Guards: a message from an agent or another person running script, loading a picture or linking to a script.
  it('draws message text as elements only, with no image and no unsafe link', () => {
    const hostile = '<img src=x onerror=alert(1)> [a](javascript:alert(1)) [b](data:text/html,x) ![p](https://x.test/p.png) [c](https://x.test)'
    expect(elements(markdown(hostile))).toEqual(['p', 'a https://x.test/p.png', 'a https://x.test'])
  })

  // Guards: a link on a row running script, or a PR someone only mentioned to a session passing for its own.
  it('links only a session\'s own pull requests, on the web', () => {
    const links = ['javascript:alert(1)//pull/1', 'https://x.test/a/pull/2'].map(url => ({ kind: 'watch', url })).concat({ kind: 'context', url: 'https://x.test/a/pull/100' })
    expect(elements(PrLinks({ prs: prsOf({ links } as unknown as BoardSession) })).filter(e => e.startsWith('a '))).toEqual(['a https://x.test/a/pull/2'])
  })

  // Guards: a fold-out of bare numbers, the oldest of them, a PR listed twice, or a long list with no word that there is more.
  it('lists a session\'s PRs by title, watched then newest, three of them', () => {
    const at = (n: number) => `https://github.com/o/hydra/pull/${n}`
    const s = { links: [
      { kind: 'watch', url: `${at(1)}/files`, label: 'Watched one', title: 'Watched one', check: 'success' },
      { kind: 'artifact', url: at(5), label: 'Newest one', title: 'Newest one' },
      { kind: 'artifact', url: at(4), label: 'hydra#4' },
    ], progress: { prs: [at(1), at(5), at(4), at(3), at(2)] } } as unknown as BoardSession
    expect(prsOf(s).map(p => [p.number, p.title, p.repo, p.check])).toEqual([
      ['1', 'Watched one', 'hydra', 'success'], ['5', 'Newest one', 'hydra', undefined], ['4', undefined, 'hydra', undefined], ['3', undefined, 'hydra', undefined], ['2', undefined, 'hydra', undefined],
    ])
    expect(textOf(PrLinks({ prs: prsOf(s) }))).toBe('PRWatched one (hydra #1) · checks passedNewest one (hydra #5)hydra #4+2 more')
    expect(PrLinks({ prs: [] })).toBeNull()
    // A merge asked for by the PR's /files page is that PR.
    const [row] = ContextLinks({ s, urls: [], merges: [at(5) + '/files'] }).props.children as unknown as [VNode<{ prs: Pr[] }>]
    expect(row.props.prs.map(p => p.number)).toEqual(['1', '4', '3', '2'])
    // Where its asks are done: the PR there is no room to list, one page once as first spelled, and two that differ only by their query told apart.
    const urls = [at(1), at(3), `${at(3)}/files`, 'https://x.test/a?id=1', 'https://x.test/a?to=https://y.test/']
    const gotos = (of: BoardSession | undefined) => elements(ContextLinks({ s: of, urls })).filter(e => e.startsWith('a '))
    expect(gotos(s)).toEqual([at(3), ...urls.slice(3)].map(u => `a ${u}`))
    expect(gotos(undefined)).toEqual([at(1), at(3), ...urls.slice(3)].map(u => `a ${u}`))
    // A comment in a PR is a page of its own, beside that PR or its merge; the PR is still one.
    const notes = [`${at(5)}#discussion_r1`, `${at(5)}#discussion_r2`]
    const linked = (merges: string[]) => elements(ContextLinks({ s: undefined, urls: [at(5), `${at(5)}/files`, ...notes], merges })).filter(e => e.startsWith('a '))
    expect([linked([]), linked([at(5)]), linked([notes[0]!])]).toEqual([[at(5), ...notes], notes, notes].map(all => all.map(u => `a ${u}`)))
    expect(prsOf({ links: [], progress: { prs: [at(5), ...notes] } } as unknown as BoardSession).map(p => p.url)).toEqual([at(5)])
    // Listed by a comment in it, the PR is still listed.
    const noted = { links: [], progress: { prs: [notes[0]] } } as unknown as BoardSession
    expect(elements(ContextLinks({ s: noted, urls: [at(5), notes[1]!] })).filter(e => e.startsWith('a '))).toEqual([`a ${notes[1]}`])
    expect(textOf(ContextLinks({ s: undefined, urls: urls.slice(3) }))).toBe('Linkx.test/a?id=1↗x.test/a?to=https://y.test/↗')
  })

  // Guards: one pasted message freezing the box a reader types in.
  it('draws a long run of openers with no closer quickly', () => {
    const start = performance.now()
    for (const run of ['[', '**', '|-', 'http://a.', '| ']) markdown(run.repeat(100_000))
    expect(performance.now() - start).toBeLessThan(2000)
  })

  // Guards: a slow read wiping what arrived while it was out, losing hydra's notices, or showing a late delivery out of order.
  it('keeps events that arrived during a read, and notices, in the order sent', () => {
    let chat = apply(startLoad(undefined), { type: 'notice', thread: 't', id: 'n', at: '2', text: 'handed off' })
    chat = apply(chat, { type: 'message', thread: 't', message: msg('c', '3') })
    chat = apply(chat, { type: 'edit', thread: 't', id: 'a', text: 'fixed' })
    chat = finishLoad(chat, { messages: [msg('a', '1'), msg('d', '4')], notices: [{ id: 'ended', at: '0', text: 'handed off before' }], activity: [] })
    expect(chat.entries.map(e => [e.id, e.text])).toEqual([['ended', 'handed off before'], ['a', 'fixed'], ['n', 'handed off'], ['c', 'c'], ['d', 'd']])
  })

  // Guards: a line a run's end struck staying on a page that was away for it.
  it('drops what a read says was struck', () => {
    const held = apply(startLoad(undefined), { type: 'notice', thread: 't', id: 'n', at: '2', text: 'is working' })
    expect(finishLoad(held, { messages: [], notices: [], activity: [], struck: ['n'] }).entries).toEqual([])
  })

  // Guards: an unchanged read redrawing the chat, or leaving it as still reading, which holds the unread line back.
  it('keeps what is shown when a read finds nothing new', () => {
    const chat = apply(startLoad(undefined), { type: 'message', thread: 't', message: msg('c', '3') })
    const done = finishUnchanged(chat)
    expect([done.entries === chat.entries, done.activity === chat.activity, done.pending, done.loaded]).toEqual([true, true, null, true])
  })

  // Guards: a delta drawn as the whole chat; what hydra no longer sends after the cursor staying.
  it('puts a delta after what was held up to its cursor', () => {
    const work = (id: string) => ({ id, from: id, to: id, ms: 0, did: [] })
    const held = { messages: [msg('a', '1'), msg('gone', '2')], activity: [work('x'), work('y')], notices: [], cursor: { after: 'a', afterAct: 'x', prefix: 'p', rev: 'r' } }
    const whole = wholeChat(held, { messages: [msg('b', '3')], activity: [work('z')], notices: [], incremental: true, cursor: held.cursor })
    expect([whole.messages.map(m => m.id), whole.activity.map(a => a.id)]).toEqual([['a', 'b'], ['x', 'z']])
  })

  // Guards: prepending an older page dropping live events/notices; a tail poll wiping prepended history; a windowed read pruning older sent items.
  it('prepends an older page without losing live events, keeps it across tail polls, and spares older sent items', () => {
    const work = (id: string) => ({ id, from: msg(id, id).at, to: msg(id, id).at, ms: 0, did: [] })
    const t = (sec: number) => `2026-01-01T00:00:0${sec}.000Z`
    const held = { messages: [msg('3', t(3))], notices: [{ id: 'n2', at: t(4), text: 'later' }], activity: [work(t(5))], more: 2, cursor: { after: '3', afterAct: '', prefix: 'p', rev: 'r', from: '3' } }
    let chat = finishLoad(startLoad(undefined), held)
    chat = apply(chat, { type: 'message', thread: 't', message: msg('live', t(6)) })
    const page = { messages: [msg('1', t(1))], notices: [{ id: 'n1', at: t(2), text: 'earlier' }], activity: [work(t(0))], more: 0 }
    const nextChat = prependChat(chat, page)
    expect(nextChat.entries.map(e => e.id)).toEqual(['1', 'n1', '3', 'n2', 'live'])
    expect(nextChat.activity.map(a => a.id)).toEqual([t(0), t(5)])
    expect(nextChat.more).toBeUndefined()
    // Tail poll keeping the same tail boundary preserves prepended history and `more`.
    const afterPoll = finishLoad(nextChat, { ...held, messages: [msg('3', t(3)), msg('7', t(7))] }, { beforeAt: Date.parse(t(3)), more: undefined })
    expect(afterPoll.entries.map(e => e.id)).toEqual(['1', 'n1', '3', 'n2', '7'])
    expect(afterPoll.activity.map(a => a.id)).toEqual([t(0), t(5)])
    expect(afterPoll.more).toBeUndefined()
    // On a windowed read, `settle` drops sends without open asks, marks sends with open asks `offWindow` (keeping `unanswered` accurate while `unshown` skips them), and spares just-sent items not yet in `sent`.
    const oldAsk = { key: 'ask', thread: 't', text: 'yes', state: 'sent' as const, id: '1', asks: ['q'], at: nowMs() }
    const oldCmd = { key: 'cmd', thread: 't', text: 'kill', state: 'sent' as const, id: '2' }
    const freshSent = { key: 'new', thread: 't', text: 'hi', state: 'sent' as const, id: '4' }
    const settled = settle([oldAsk, oldCmd, freshSent], [msg('3', t(3))], new Set(['ask', 'cmd']), true)
    expect(settled.map(o => [o.key, o.offWindow])).toEqual([['ask', true], ['new', undefined]])
    expect(unshown(settled, 't', [msg('3', t(3))]).map(o => o.key)).toEqual(['new'])
    expect(unanswered(settled, 't', [{ id: 'q' }])).toEqual([])
    expect(settle([{ ...oldAsk, offWindow: true }], [msg('1', t(1))], new Set(['ask']), true)[0]!.offWindow).toBeUndefined()
    // A surviving older live notice stays in oldest-first order when an older page is prepended.
    const afterReset = { entries: [{ notice: true as const, id: 'early-n', at: t(0), text: 'live' }, msg('3', t(3))], activity: [], pending: null, loaded: true, more: 1 }
    expect(prependChat(afterReset, { messages: [msg('1', t(1))], notices: [], activity: [], more: 0 }).entries.map(e => e.id)).toEqual(['early-n', '1', '3'])
  })

  // Guards: a sent message showing twice, once as sent by the page and once as hydra echoes it.
  it('stops showing a send once the chat holds its id', () => {
    const out = [{ key: 'k', thread: 't', text: 'x', state: 'sent' as const, id: '7' }]
    expect([unshown(out, 't', []).length, unshown(out, 't', [msg('7', '1')]).length, unshown(out, 'u', []).length]).toEqual([1, 0, 0])
  })

  // Guards: "Kill", "Sent" for good under a chat once a restart has made hydra forget it.
  it('drops a sent message that a read begun after it does not have', () => {
    const sent = { key: 'k', thread: 't', text: 'kill', state: 'sent' as const, id: '7' }
    expect(settle([sent], [], new Set(['k']))).toEqual([])
  })

  // Guards: a real message vanishing: one not yet marked sent when the read began, one not sent, and one only a log still holds.
  it('keeps what a read cannot speak for', () => {
    const out = (['held', 'sending', 'waiting', 'failed', 'unsure', 'sent'] as const).map(state => ({ key: state, thread: 't', text: 'x', state, id: state === 'sent' ? '7' : undefined }))
    expect(settle(out.slice(0, 5), [], new Set())).toEqual(out.slice(0, 5))
    expect(settle([out[5]!], [], new Set())).toEqual([out[5]!])
    expect(settle([out[5]!], [msg('7', '1')], new Set(['sent']))).toEqual([out[5]!])
  })

  // Guards: an old status line staying under the session's newer words.
  it('drops the latest-status line when the session says something later', () => {
    let chat = apply(startLoad(undefined), { type: 'message', thread: 't', message: { ...msg('1', '1'), latest: true } })
    chat = apply(chat, { type: 'message', thread: 't', message: { ...msg('2', '2'), from: { who: 'operator' } } })
    expect(chat.entries.map(e => e.id)).toEqual(['1', '2'])
    expect(apply(chat, { type: 'message', thread: 't', message: msg('3', '3') }).entries.map(e => e.id)).toEqual(['2', '3'])
  })

  // Guards: a reload forgetting what hydra may not have, or calling an unanswered send refused.
  it('keeps over a reload what is not known to be sent', () => {
    const out = (key: string, state: 'sending' | 'sent' | 'failed') => ({ key, thread: 't', text: key, state })
    expect(kept([out('a', 'sending'), out('b', 'sent'), out('c', 'failed')]).map(o => [o.key, o.state])).toEqual([['a', 'waiting'], ['c', 'failed']])
  })

  // Guards: no line at all once the last thing seen was a status, which goes when the session says more; a line in a chat never opened before.
  it('finds what is new by time when the last one seen is gone', () => {
    const entries = [msg('1', '1'), msg('2', '2'), msg('3', '3')]
    expect([firstNew(entries, { id: 'gone', at: msg('x', '1').at }), firstNew(entries, { id: '2', at: '' }), firstNew(entries, { id: '3', at: '' }), firstNew(entries, null)]).toEqual(['2', '3', undefined, undefined])
  })

  // Guards: a send that arrived showing again beside its "Couldn't confirm" copy after a reload.
  it('settles a send whose key the history carries', () => {
    const out = [{ key: 'k', thread: 't', text: 'x', state: 'unsure' as const }, { key: 'other', thread: 't', text: 'y', state: 'unsure' as const }]
    expect(settle(out, [{ ...msg('7', '1'), key: 'k' }]).map(o => [o.state, o.id])).toEqual([['sent', '7'], ['unsure', undefined]])
  })

  // Guards: a child drawn away from its parent, what needs the operator sinking below what does not, or a stuck session looking fine.
  const s = (name: string, state: HomeStatus, children?: BoardSession[], id = name) =>
    ({ sessionId: id, name, url: `u/${id}`, status: { state }, holds: state === 'needs_you', ...(children && { children }) }) as BoardSession
  const board = (sessions: BoardSession[], needs: HomeBoard['onYou'] = null) => ({ sessions, onYou: needs, recent: [{ name: 'birch', url: '', description: 'Fix the relaunch test' }] }) as unknown as HomeBoard
  const tree = board([s('quiet', 'working'), s('lead', 'working', [s('kid', 'idle'), s('asks', 'needs_you')]), s('stuck', 'login_required')])

  // Guards: an empty card beside every row, or a peek that says neither the step nor the count.
  test('a row with no step, no checklist and nothing waited for has no peek', () => {
    const [bare, busy] = rows(board([s('bare', 'working'), { ...s('busy', 'working'), progress: { inFlight: 'Running the specs', prs: [], ci: [] }, plan: { count: '3 of 6', at: nowMs() } }]), new Set())
    expect(peekOf(bare!)).toEqual([])
    // What it waits for is not said a second time as its step.
    expect(peekOf({ ...busy!, asks: ['Running the specs', 'And this'].map(text => ({ id: text, text })), need: 'Running the specs (+1 more)' })).toEqual(['Running the specs (+1 more)'])
    expect(peekOf(busy!)).toEqual(['Running the specs', '3 of 6'])
    // An old count says its age, as on Home.
    expect(peekOf({ ...busy!, s: { ...busy!.s, plan: { count: '3 of 6', at: nowMs() - 3 * 3_600_000 } } })[1]).toBe('3 of 6 (3h ago)')
  })

  // Guards: a stuck session's question reading as answerable, or its trouble hidden by the question.
  it('says both when a stuck session also asks', () => {
    const stuck = { ...s('otter', 'disconnected'), holds: true }
    expect(rows(board([stuck]), new Set()).map(r => [r.mark, r.need])).toEqual([['stuck', 'Disconnected · Needs you']])
  })

  // Guards: a stuck session's state listed twice under one id, which spends an alert's second try on the first failure.
  it('says a state once where the board lists it as a need too', () => {
    const askId = troubleAskId('otter', 'login_required')
    const b = board([s('otter', 'login_required')], { needs: [{ session: { name: 'otter', url: '', sessionId: 'otter' }, text: 'Send /login', since: 5, state: true as const, askId }], more: 0, pastDay: 0 })
    expect([waiting(b)[0]!.asks.map(a => a.id), rows(b, new Set())[0]!.asks.map(a => a.id)]).toEqual([[askId], [askId]])
  })

  // Guards: a question missing from the count or the question screen, which are this list, or the newest shown before the longest wait.
  it('queues every question once per session, the longest wait first', () => {
    const need = (sessionId: string, text: string, since: number) => ({ session: { name: sessionId, url: '', sessionId }, text, since })
    const got = waiting(board([s('lead', 'working', [s('kid', 'working')]), s('quiet', 'working'), s('stuck', 'blocked'), { ...s('said', 'working'), holds: true }],
      { needs: [need('kid', 'new', 9), need('ended', 'old', 1), need('kid', 'older', 5), need('lead', 'mid', 7)], more: 0, pastDay: 0 }))
    expect(got.map(w => [w.id, w.asks.map(a => a.text)])).toEqual([['ended', ['old']], ['kid', ['new', 'older']], ['lead', ['mid']], ['stuck', ['Blocked']], ['said', ['Needs you']]])
  })

  // Guards: an ask drawn with another's verb or link: a stuck session's status word, or two asks with the same words.
  it('pairs each ask with its own line', () => {
    const need = (text: string, key: string) => ({ session: { name: 'kid', url: '', sessionId: 'kid' }, text, key, since: 5 })
    const [w] = waiting(board([s('kid', 'blocked')], { needs: [need('Blocked', 'a'), need('Go', 'b'), need('Go', 'c')], more: 0, pastDay: 0 }))
    expect([w!.asks.map(a => a.text), w!.asks.map(a => a.need?.key)]).toEqual([['Blocked', 'Blocked', 'Go', 'Go'], [undefined, 'a', 'b', 'c']])
    // Nor does the word, or hydra's own line in the same words, which no reply asked, hide the one that did.
    const b = boardOf({ board: board([s('kid', 'blocked')], { needs: [{ ...need('Blocked', 'a'), askId: 'a-1' }, { ...need('Blocked', 's'), state: true as const }], more: 0, pastDay: 0 }), threads: { kid: 't' }, own: ['kid'], starting: [], crashed: [], mainThread: 'm', asks: [{ askId: 'a-1', contextMsgId: 'm1' }] } as unknown as BoardResponse)
    expect(b.askedWith(b.waiting[0]!)).toStrictEqual([{ id: 'm1' }])
  })

  // Guards: a line hydra has no reply for shown with whatever was said near it, a card filed under an item left standing once it is tapped, and
  // a merge's tap answering the session's other questions.
  it('knows which reply asked a question, and which questions a tap answers', () => {
    const need = (text: string, more: object = {}) => ({ session: { name: 'kid', url: '', sessionId: 'kid' }, text, since: 5, askId: text, ...more })
    const b = (askedIn: object, ...needs: ReturnType<typeof need>[]) => boardOf({ board: board([s('kid', 'working')], { needs, more: 0, pastDay: 0 }), threads: { kid: 't' }, own: ['kid'], starting: [], crashed: [], mainThread: 'm', asks: Object.entries(askedIn).map(([askId, contextMsgId]) => ({ askId, contextMsgId })) } as unknown as BoardResponse)
    const withOf = (x: ReturnType<typeof b>) => x.askedWith(x.waiting[0]!)
    expect(withOf(b({ 'Which?': 'm1' }, need('Which?')))).toEqual([{ id: 'm1' }])
    expect(withOf(b({ 'a-1': 'm2' }, need('Which one?', { askId: 'a-1' })))).toEqual([{ id: 'm2' }])
    expect(withOf(b({ 'Another?': 'm1' }, need('Which?')))).toEqual([undefined])
    expect(withOf(b({}, need('Which?', { decision: 'c1' })))).toEqual([{ near: 5 }])
    // With one card of several on screen, only what came with it.
    const two = b({ One: 'm1' }, need('One', { key: 'K', cards: ['c1'] }), need('Two', { decision: 'c2', since: 9 }))
    expect(['c1', 'c2'].map(c => two.askedWith(two.waiting[0]!, c))).toEqual([[{ id: 'm1' }], [{ near: 9 }]])
    // A reminder in a card's words is still its own.
    const alike = boardOf({ board: board([s('kid', 'working')], { needs: [need('Go?', { decision: 'c1' }), need('Go?')], more: 0, pastDay: 0 }), threads: { kid: 't' }, own: ['kid'], starting: [], crashed: [], mainThread: 'm', cards: { t: [{ id: 'c1', question: 'Go?', options: [] }] } } as unknown as BoardResponse)
    expect(alike.besideCards(alike.waiting[0]!).map(b => [b.text, b.need?.decision])).toEqual([['Go?', undefined]])
    const tap = (id: string) => ({ kind: 'answer' as const, id, choice: 'a' })
    const both = b({}, need('One', { key: 'K', cards: ['c1'] }), need('Two', { key: 'L', cards: ['c2', 'c3'] }))
    expect([both.answeredBy('t', tap('c1')), both.answeredBy('t', tap('c2'))]).toEqual([['One'], []])
    // An item goes with the last of its cards, and is back once any of them is.
    expect([['c2'], ['c2', 'c3'], ['c3']].map(ids => both.withoutTapped(both.waiting[0]!, new Set(ids)).map(a => a.id))).toEqual([['One', 'Two'], ['One'], ['One', 'Two']])
    expect(both.askedByCard('t', 'c3')).toEqual(['Two'])
    // Words under one card of a shared item answer that card; the item waits on for the other.
    const typed = [{ key: 'k', thread: 't', text: 'x', state: 'sending' as const, asks: ['Two'], card: 'c2' }]
    expect([[...answeredCards(typed)], unanswered(typed, 't', both.withoutTapped(both.waiting[0]!, answeredCards(typed))).map(a => a.id)]).toEqual([['c2'], ['One', 'Two']])
    expect(both.answeredBy('t', { kind: 'merge', askId: 'a-1' } as Act)).toEqual(['a-1'])
  })

  // Guards: a new session reading as broken, or starting hiding something that does need the operator.
  it('calls a starting session starting, and hides nothing but the disconnection', () => {
    const b = board([s('new', 'disconnected'), { ...s('asking', 'disconnected'), holds: true }, s('signin', 'login_required'), s('lost', 'disconnected')])
    const starting = new Set(['new', 'asking', 'signin'])
    expect(rows(b, new Set(), starting).map(r => [r.s.name, r.status, r.mark, r.need])).toEqual([
      ['asking', 'Starting', 'you', 'Needs you'], ['signin', 'Login needed', 'stuck', 'Login needed'], ['lost', 'Disconnected', 'stuck', 'Disconnected'], ['new', 'Starting', 'working', undefined]])
    expect(waiting(b, starting).map(w => w.name)).toEqual(['asking', 'signin', 'lost'])
  })

  // Guards: one question counted and asked twice, under the session that lists it and under the builder that owns it.
  it('counts a need listed under another\'s line once', () => {
    const at = (sessionId: string) => ({ session: { name: sessionId, url: '', sessionId }, text: 'approve the refund', since: 0 })
    const got = waiting(board([s('lead', 'working'), { ...s('builder', 'working'), holds: true }], { needs: [{ ...at('lead'), folded: [at('builder')] }], more: 0, pastDay: 0 }))
    expect(got.map(w => w.id)).toEqual(['lead'])
  })

  it('draws the server\'s tree, what needs the operator first', () => {
    expect(rows(tree, new Set()).map(r => [r.s.name, r.depth, r.mark])).toEqual(
      [['lead', 0, 'working'], ['asks', 1, 'you'], ['kid', 1, 'others'], ['stuck', 0, 'stuck'], ['quiet', 0, 'working']])
  })

  // Guards: two sessions of one name hiding or looping each other, since names are not ids.
  it('keeps sessions that share a name apart', () => {
    const twins = board([s('otter', 'working', [s('otter', 'needs_you', undefined, 'second')], 'first')])
    expect(rows(twins, new Set()).map(r => [r.s.sessionId, r.depth])).toEqual([['first', 0], ['second', 1]])
  })

  // Guards: folding a parent hiding that something under it needs the operator.
  it('says on a folded parent what is under it, and counts it still', () => {
    const asking = board([s('lead', 'needs_you', [s('asks', 'needs_you')]), s('calm', 'working', [s('stuck', 'blocked')])])
    expect(rows(asking, new Set(['lead', 'calm'])).map(r => [r.s.name, r.mark, r.need, r.hiddenNeeds])).toEqual(
      [['lead', 'you', 'Needs you', 1], ['calm', 'you', undefined, 1]])
    expect(waiting(asking).map(w => w.name)).toEqual(['lead', 'asks', 'stuck'])
  })

  // Guards: a question with no session row (an ended session's crash, one past the board's limit) never showing.
  it('lists the needs no row holds, and puts the others on their rows', () => {
    const need = (name: string, sessionId: string, text: string) => ({ session: { name, url: '', sessionId }, text, since: 0 })
    const got = waiting(board([s('otter', 'working')], { needs: [need('quiet', 'idle-a-day', 'still there?'), need('otter', 'otter', 'Merge?'), need('otter', 'an-ended-one', 'it crashed'), need('otter', 'otter', 'Also?'), need('birch', 'gone', 'it crashed too')], more: 0, pastDay: 0 }), new Set(), new Set(['an-ended-one', 'gone']))
    expect(got.map(w => [w.name, w.mark, w.asks.map(a => a.text), w.row ? w.row.need : w.work])).toEqual([
      ['otter', 'you', ['Merge?', 'Also?'], 'Merge? (+1 more)'], ['quiet', 'you', ['still there?'], 'not on the board'], ['otter', 'stuck', ['it crashed'], 'session ended'], ['birch', 'stuck', ['it crashed too'], 'Fix the relaunch test']])
  })

  // Guards: the page reaching another origin, or its own script being refused by the policy it ships with.
  it('is one file whose policy allows exactly its own script', async () => {
    const html = await buildPage()
    const script = html.slice(html.indexOf('<script type="module">') + 22, html.lastIndexOf('</script>'))
    expect(html).toContain(`script-src 'sha256-${new Bun.CryptoHasher('sha256').update(script).digest('base64')}'`)
    expect(script).not.toContain('</script')
    // The Home Screen's two links and the tab icon's are this server's own.
    expect(html).not.toMatch(/<link (?!rel="(manifest|apple-touch-icon|icon)" href="\/[a-z])|<script src=|url\(["']?https?:/)
    expect(html).toContain("font-family:'Geist Mono';")
  })

  // Guards: a theme that makes the page unreadable, or a colour written into the page where a theme cannot change it.
  it('has readable themes and no raw colour, font or corner', () => {
    const style = join(import.meta.dir, '../style')
    for (const theme of readdirSync(join(style, 'themes'))) expect([theme, check(readFileSync(join(style, 'themes', theme), 'utf8')).errs]).toEqual([theme, []])
    const read = (f: string) => readFileSync(join(style, f), 'utf8')
    expect(LINT_FILES.flatMap((f: string) => lint(f, read(f)))).toEqual([])
    // A look in the layout file, or a width rule in the look file, means a change has two files.
    expect(sides(read('layout.css'), read('components.css'))).toEqual([])
    expect(check(read('themes/tuned.css') + '</style>').errs).toContain('a theme may not hold "<"')
  })
})

// Guards: the terminal drawn in the wrong colours, or with its escape codes showing as text.
test('reads the colour codes and drops every other escape', () => {
  const black: Rgb = [22, 24, 29], solid: Paper = { back: black, text: [255, 255, 255], lightest: black }
  const runs = ansiRuns('a\x1b[1;31mred\x1b[0m\x1b[38;5;196mcube\x1b[48;2;1;2;3mtrue\x1b[0;7minv\x1b[m\x1b[2K\x1b]0;title\x07\x1b[58;5;1;2mdim\x1b(Bz', solid)
  expect(runs.map(r => r.text).join('')).toBe('aredcubetrueinvdimz')
  expect(runs.map(r => [r.text, r.look])).toEqual([
    ['a', {}], ['red', { color: 'rgb(224,108,117)', fontWeight: 'bold' }], ['cube', { color: 'rgb(255,0,0)' }],
    ['true', { color: 'rgb(255,0,0)', background: 'rgb(1,2,3)' }], ['inv', { color: 'rgb(22,24,29)', background: 'rgb(255,255,255)' }],
    ['dim', { opacity: 0.65 }], ['z', { opacity: 0.65 }],
  ])
  // Colon parts stay with their code: an underline style is not dim or a reset.
  expect(ansiRuns('\x1b[1;4:2ma\x1b[4:0;38:2::1:2:3mb', solid).map(r => r.look)).toEqual([{ fontWeight: 'bold' }, { fontWeight: 'bold', color: 'rgb(1,2,3)' }])
})

// Guards: words that vanish when something light passes behind a glass terminal, in any of the 256 colours; and a picture drawn in blocks recoloured.
test('keeps every terminal colour readable through glass with white behind it', () => {
  const rgb = (s: string) => s.match(/\d+/g)!.map(Number) as unknown as Rgb
  const glass: Paper = { back: [22, 24, 29], text: [255, 255, 255], lightest: [78, 80, 83] }
  for (let n = 0; n < 256; n++)
    for (const [codes, least] of [[`38;5;${n}`, 4.5], [`2;38;5;${n}`, 3], [`48;5;${n}`, 4.5], [`7;38;5;${n}`, 4.5], [`2;48;5;${n}`, 3], [`2;7;38;5;${n}`, 3]] as const) {
      const { color, background, opacity = 1 } = ansiRuns(`\x1b[${codes}mx`, glass)[0]!.look
      // As a browser draws it: opacity fades the block with its words.
      const faded = (c: string) => mix(rgb(c), glass.lightest, opacity)
      const seen = contrast(faded(color!), background ? faded(background) : glass.lightest)
      if (seen < least) throw new Error(`${codes}: ${seen.toFixed(2)}`)
    }
  expect(ansiRuns('\x1b[38;2;40;40;40;48;2;30;30;30mx', glass)[0]!.look).toEqual({ color: 'rgb(40,40,40)', background: 'rgb(30,30,30)' })
})

// Guards: Ctrl+C or Ctrl+D quitting a session, the browser's shortcuts being swallowed, and no way out of the terminal by keyboard.
test('leaves Cmd, Ctrl and Shift+Tab to the browser', () => {
  const press = (key: string, over: object = {}) => typed({ key, ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, isComposing: false, ...over })
  expect([press('c', { ctrlKey: true }), press('d', { ctrlKey: true }), press('v', { metaKey: true }), press('Tab', { shiftKey: true }), press('Shift'), press('F5')]).toEqual(Array(6).fill(undefined))
  expect([press('Enter', { shiftKey: true }), press('Enter', { altKey: true }), press('ArrowLeft', { altKey: true })]).toEqual(Array(3).fill(undefined))
  expect([press('a'), press(' '), press('@', { ctrlKey: true, altKey: true }), press('Tab'), press('ArrowDown')]).toEqual([{ text: 'a' }, { text: ' ' }, { text: '@' }, { key: 'Tab' }, { key: 'Down' }])
})

// Guards: a card answered elsewhere, or a new one, changing the card under the operator's finger, and an answer that leads back or nowhere.
test('keeps the decision card on screen, and goes to the next once it is answered', () => {
  const open = (ids: string) => [...ids].map(id => ({ id, question: id, options: [] }))
  const at = (ids: string, spot?: { id: string; before: string[] }) => cardAt(open(ids), spot)?.id
  const c = { id: 'c', before: ['a', 'b'] }
  expect([at('abcd'), at('abcd', c), at('bcde', c), at('abd', c), at('bde', c), at('ab', c), at('', c)]).toEqual(['a', 'c', 'c', 'd', 'd', 'b', undefined])
})

// Guards: a status line, or a message about something else, passed off as what a session said when it asked.
test('finds the message a question came with, or none', () => {
  const at = Date.parse('2026-01-01T12:00:00Z')
  const said = (id: string, seconds: number, more = {}) => ({ id, at: new Date(at + seconds * 1000).toISOString(), from: { who: 'session' as const }, text: id, files: [], ...more })
  const chat = { entries: [said('old', -600), said('before', -90), said('card', -2), said('status', 1, { latest: true }), said('later', 40)], activity: [], pending: null, loaded: true }
  expect(askedBy([{ id: 'before' }], chat)?.id).toBe('before')
  expect(askedBy([{ near: at }, { id: 'card' }], chat)?.id).toBe('card')
  // The last: two questions, each with a message of its own.
  expect([[], [undefined], [{ id: 'gone' }], [{ near: at + 600_000 }], [{ id: 'before' }, { near: at }], [{ id: 'before' }, undefined]].map(asked => askedBy(asked, chat))).toEqual(Array(6).fill(undefined))
  expect([latestFromSession(chat, 'me'), latestFromSession({ ...chat, entries: chat.entries.slice(0, 4) }, 'me'), latestFromSession(undefined, 'me')].map(m => m?.id)).toEqual(['later', 'card', undefined])
  // After a handoff the chat's last words are the session's before; one that crashed still has its own.
  const ended = (id: string) => ({ notice: true as const, id: `end-${id}`, ended: id, at: new Date(at + 50_000).toISOString(), text: 'ended' })
  const after = (who: string, ...more: ReturnType<typeof said>[]) => latestFromSession({ ...chat, entries: [...chat.entries, ended('before'), ...more] }, who)?.id
  expect([after('me'), after('me', said('mine', 60)), after('before')]).toEqual([undefined, 'mine', 'later'])
})

// Guards: a question answered in words that never comes back though its session still asks it, and one shown again while its answer is on its way.
test('leaves out an answered question for a while only', () => {
  const sent = (state: 'held' | 'sent' | 'waiting' | 'failed', ago: number) => [{ key: 'k', thread: 't', text: 'yes', asks: ['Which?'], state, at: Date.now() - ago }]
  const left = (...[state, ago]: Parameters<typeof sent>) => unanswered(sent(state, ago), 't', [{ id: 'Which?' }, { id: 'And?' }]).map(a => a.id)
  expect([left('held', 0), left('sent', 1000), left('waiting', 3_600_000)]).toEqual([['And?'], ['And?'], ['And?']])
  expect([left('failed', 0), left('sent', 180_000)]).toEqual([['Which?', 'And?'], ['Which?', 'And?']])
})

// Guards: an old version of a mock shown as the newest, the operator's own upload taking over Preview, and a file it can't show listed in it.
test('lists what a chat has for Preview, one of each name, the newest first', () => {
  const m = (id: string, files: string[], who: 'session' | 'operator' = 'session') => ({ id, at: `2026-01-01T00:0${id}:00Z`, from: { who }, text: '', files })
  const all = previewsIn([m('1', ['mock.html', 'numbers.csv']), m('2', ['plan.md', 'flow.svg']), m('3', ['mock.html']), m('4', ['mine.html'], 'operator')])
  expect(newestOf(all).map(f => f.key)).toEqual(['3/0', '2/1', '2/0'])
  expect(all.map(f => f.key)).toContain('1/0')
})

// Guards: a drawing that slides from under the finger as it grows, and one lost off its paper once it is whole again.
test('zooms about the point under the pointer, and comes back to the whole', () => {
  const at = (v: { scale: number; x: number }, px: number) => (px - v.x) / v.scale
  const two = zoomed({ scale: 1, x: 0, y: 0 }, 2, 100, 0), four = zoomed(two, 2, -30, 0)
  expect([at(two, 100), at(four, -30)]).toEqual([100, at(two, -30)])
  expect(zoomed(four, 0.01, 50, 50)).toEqual({ scale: 1, x: 0, y: 0 })
})

// Guards: a spinner that never ends on a turn that died, and one that blinks off as a turn starts.
test('a stop ends both the stretch under way and the wait, but only for what came before it', () => {
  const asked = { ...msg('q', '2026-01-01T00:00:10Z'), from: { who: 'operator' as const } }
  const stretch = { id: 'w', from: '2026-01-01T00:00:11Z', to: '2026-01-01T00:00:12Z', ms: 1000, did: [], running: true as const }
  const chat = (stoppedAt: string) => ({ entries: [asked], activity: [stretch], pending: null, loaded: true, stopped: { at: stoppedAt } })
  expect(atWork(chat('2026-01-01T00:00:13Z'), [])).toEqual({ running: undefined, waits: false })
  // The stop of the turn before: the new message's turn has not told the engine yet.
  expect(atWork(chat('2026-01-01T00:00:05Z'), [])).toEqual({ running: stretch, waits: true })
})

// Guards: a turn that died said to have answered nothing when it had, or an old error shown under a new message.
test('says why a turn stopped, and that a message went unanswered only when it did', () => {
  const asked = { ...msg('q', '2026-01-01T00:00:10Z'), from: { who: 'operator' as const } }
  const chat = (...entries: (typeof asked | ReturnType<typeof msg>)[]) => ({ entries: [asked, ...entries], activity: [], pending: null, loaded: true, stopped: { at: '2026-01-01T00:00:20Z', error: { words: 'API Error: it broke' } } })
  expect(whyStopped(chat(), [], 'reef')).toBe('reef stopped on an error: API Error: it broke. Your message was not answered.')
  expect(whyStopped(chat(msg('a', '2026-01-01T00:00:15Z')), [], 'reef')).toBe('reef stopped on an error: API Error: it broke')
  expect(whyStopped(chat({ ...asked, id: 'again', at: '2026-01-01T00:00:30Z' }), [], 'reef')).toBeUndefined()
  // A later turn, another chat's, answered here and ended: the error is under that answer, not after it.
  const later = chat(msg('done', '2026-01-01T00:00:25Z'))
  expect(whyStopped({ ...later, stopped: { ...later.stopped, at: '2026-01-01T00:00:40Z', errorAt: later.stopped.at } }, [], 'reef')).toBeUndefined()
})

// Guards: a command waited on as if a session would answer it, or one hiding why the last turn stopped.
test('a command waits for no session and leaves the last error up', () => {
  const command = { ...msg('c', '2026-01-01T00:00:30Z'), from: { who: 'operator' as const }, command: true as const }
  const chat = { entries: [command], activity: [], pending: null, loaded: true, stopped: { at: '2026-01-01T00:00:20Z', error: { words: 'boom' } } }
  expect(atWork(chat, []).waits).toBe(false)
  expect(whyStopped(chat, [], 'reef')).toBe('reef stopped on an error: boom')
})

// Guards: a stretch of work drawn under the reply it led to, or a wrong time on it.
test('puts work after the message that began it, and says how long', () => {
  const said = (id: string, at: string) => ({ id, at, from: { who: 'session' as const }, text: id, files: [] })
  const stretch = (id: string, from: string) => ({ id, from, to: from, ms: 0, did: [] })
  const drawn = timeline([said('asked', '2026-01-01T00:00:00Z'), said('answer', '2026-01-01T00:05:00Z')], [stretch('first', '2026-01-01T00:00:00.000Z'), stretch('now', '2026-01-01T00:06:00Z')])
  expect(drawn.map(e => e.id)).toEqual(['asked', 'first', 'answer', 'now'])
  expect([40_000, 12 * 60_000, 95 * 60_000, 120 * 60_000].map(lasted)).toEqual(['40 s', '12 min', '1 h 35 min', '2 h'])
})

// Guards: a bare number taken for this session's PR when it could be another's, a name linked in running text, and a code block whose
// copy is not exactly its code.
test('links only what is surely meant, and keeps a code block exact', () => {
  const pr = (repo: string) => ({ url: `https://github.com/o/${repo}/pull/7`, number: '7', check: 'success' as const })
  const refs = (prs: ReturnType<typeof pr>[]) => ({ key: 'k', prs, numbers: true, chats: new Map([['reef', '#/s/web-reef']]) })
  const drawn = (text: string, prs = [pr('a')]) => elements(markdown(text, refs(prs)))
  expect(drawn('see #7')).toEqual(['p', 'a https://github.com/o/a/pull/7', 'span'])
  expect(drawn('see #7', [pr('a'), pr('b')])).toEqual(['p'])
  expect(drawn('see #8, o/r#7 and a&#7;')).toEqual(['p'])
  // An address written out names its repo.
  const [said] = markdown('https://github.com/o/a/pull/7', refs([pr('a')])) as VNode<{ children: any[] }>[]
  expect((said!.props.children.find((c: any) => c?.type === 'a')).props.children[0]).toBe('a #7')
  // A link's own words stay, with the state beside them.
  const [p] = markdown('[the fix](https://github.com/o/a/pull/7)', refs([pr('a')])) as VNode<{ children: any[] }>[]
  expect((p!.props.children.find((c: any) => c?.type === 'a')).props.children[0]).toBe('the fix')
  const [table] = markdown('| n | took | x |\n|---|---|--:|\n| a | 212 s | b |') as VNode<any>[]
  expect(JSON.stringify(table, ['type', 'props', 'children', 'class']).match(/"class":"num"/g)).toHaveLength(4)
  expect(drawn('ask reef or `reef` or `reef x`')).toEqual(['p', 'a #/s/web-reef', 'code', 'code'])
  const [card] = markdown('```sh\n  echo "#7 **x**"\n\n```') as VNode<{ children: VNode<any>[] }>[]
  const [head, pre] = card!.props.children
  expect((head!.props as any).children[1].props.text).toBe('  echo "#7 **x**"\n')
  expect((pre!.props as any).children.props.children).toBe('  echo "#7 **x**"\n')
})

// Guards: a copy button giving the wrong text where backticks are nested or only look like a fence, and the whole history drawn again
// because two rows of the board changed places.
test('reads fences as they are written, and keys a message by what it links to, not by order', () => {
  const copied = (source: string) => (markdown(source) as VNode<any>[]).filter(n => n.props.class === 'card-code').map(n => n.props.children[0].props.children[1].props.text)
  expect(copied('````\n```js\nx\n```\n````')).toEqual(['```js\nx\n```'])
  expect(copied('```ls -la``` lists them\nnext')).toEqual([])
  expect(copied('```\n```js\nx\n```')).toEqual(['```js\nx'])
  expect(copied('- run:\n  ```\n  git log #7\n    deeper\n  ```')).toEqual(['git log #7\n  deeper'])
  expect(copied('- ```sh\n  ls\n  ```\nafter it')).toEqual(['ls'])
  expect(copied('- a\n1. ```\n   x\n   ```\n- b')).toEqual(['x'])
  expect(copied('```py\ns = """\n    ```\n"""\n```')).toEqual(['s = """\n    ```\n"""'])
  // Two items at one indent are side by side, whatever came before.
  expect(JSON.stringify(markdown('- a\n    - b\n  - c\n  - d'), ['type', 'props', 'children'])).not.toContain('"c",{"type":"ul"')
  const chats = [['a', '#/s/a'], ['b', '#/s/b']] as [string, string][]
  expect(chatRefs(undefined, new Map(chats)).key).toBe(chatRefs(undefined, new Map(chats.toReversed())).key)
})

// Guards: opening one "Worked for" list opening the one that ends where it starts.
test('a list is opened by a time of its own, not by the start of the next', () => {
  const first = { from: '2026-01-01T00:00:01Z', to: '2026-01-01T00:00:04Z' }, next = { from: first.to, to: '2026-01-01T00:00:09Z' }
  expect([openedIn([next.from], first), openedIn([next.from], next), openedIn([first.from], { from: first.from, to: first.from })]).toEqual([[], [next.from], [first.from]])
})

// Guards: ⌘K, Enter going somewhere other than the chat before this one; a chat used all last week staying above today's; and a chat
// shown again counted as opened again.
test('⌘K puts the chat before this one first, then what needs the operator, then the most used, and the open one last', () => {
  const day = OPENED_HALF_LIFE_MS / 3, now = 100 * day
  const open = (o: Opened, ...chats: [string, number][]) => chats.reduce((was, [t, at]) => withOpening(was, t, at), o)
  // `week` five times a week ago, `today` twice today, then `back`, then `here`.
  const opened = open({}, ...[0, 1, 2, 3, 4].flatMap((n): [string, number][] => [['week', now - 9 * day + n], ['other', now - 9 * day + n + 0.5]]), ['today', now - 40], ['x', now - 30], ['today', now - 20], ['back', now - 10], ['here', now - 5])
  expect(withOpening(opened, 'here', now)).toBe(opened)
  // A clock behind hydra's still leaves the newest opening newest.
  expect(withOpening(opened, 'week', now - day).week!.at).toBeGreaterThan(opened.here!.at)
  const items = ['week', 'never', 'today', 'asks', 'here', 'back'].map(thread => ({ thread, name: thread, need: thread === 'asks' }))
  const names = (typed: string, current: string | undefined) => ranked(items, typed, opened, current, now).map(i => i.name)
  expect(names('', 'here')).toEqual(['back', 'asks', 'today', 'week', 'never', 'here'])
  // On Home, or Fleet, the newest is first.
  expect(names('', undefined)[0]).toBe('here')
  // The open chat not counted yet (on screen under 2 seconds): Enter still goes to the last one that counted.
  expect(names('', 'never')[0]).toBe('here')
  // Typed: a name that starts with it, then one holding it, then the rest; the more used breaks a tie.
  expect(names('a', 'here').slice(0, 2)).toEqual(['asks', 'today'])
})

// Guards: a child listed apart from its root's group (starred out of it too), a put-off question counted as needing the operator in a
// folded group, or a folded parent hiding rows from its group's count.
test('groups a tree by its root, and counts what a folded group holds', () => {
  const s = (name: string, extra: Partial<BoardSession> = {}): BoardSession => ({ sessionId: name, name, emoji: '', description: '', url: '', age: '', status: { state: 'idle', actionable: false, url: '' }, links: [], holds: false, activeAt: 0, ...extra })
  const sessions = [s('lead', { group: 'a', children: [s('kid', { group: 'b', holds: true })] }), s('free')]
  const b = boardOf({ board: { sessions, recent: [], onYou: null }, threads: { lead: 'tl', kid: 'tk', free: 'tf' }, own: ['lead', 'kid', 'free'], starting: [], crashed: [], mainThread: 'm', quiet: { snoozedUntil: {}, mutedThreads: {} } } as unknown as BoardResponse)
  const of = (shown: ReturnType<typeof b.rows>, every = b.every) => grouped([{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }], shown, every).map(g => [g.id, g.rows.map(r => r.s.name), g.count, g.needs])
  expect(of(b.rows(new Set(['lead'])))).toEqual([['a', ['lead'], 2, 1], ['other', ['free'], 1, 0]])
  expect(of(b.every, b.every.map(r => ({ ...r, later: 1 })))).toEqual([['a', ['lead', 'kid'], 2, 0], ['other', ['free'], 1, 0]])
  const [starred, rest] = b.starredSplit(['tk'], new Set())
  expect([starred.map(r => r.s.name), of(rest, rest)]).toEqual([['kid'], [['a', ['lead'], 1, 0], ['other', ['free'], 1, 0]]])
})

// Guards: a countdown reading 4m a second after setting a 5m wait, sticking on 60m instead of 1h, dropping the calendar date past 7 days, omitting the past-due state, or leaving a stale wait after a delta clears it.
test('formats the quiet wait countdown and clears stale waits on delta merge', () => {
  const prev = { env: process.env.TZ, zone: Intl.DateTimeFormat().resolvedOptions().timeZone }
  const now = Date.UTC(2026, 0, 1, 12, 0, 0)
  const at = (ms: number) => now + ms
  try {
    process.env.TZ = 'UTC'
    expect(waitCountdown({ at: at(59_001), why: 'check CI' }, now)).toBe('in 1m (12:00 PM) — check CI')
    expect(waitCountdown({ at: at(59_999), why: 'check CI' }, now)).toBe('in 1m (12:00 PM) — check CI')
    expect(waitCountdown({ at: at(59_000), why: 'check CI' }, now)).toBe('in 59s (12:00 PM) — check CI')
    expect(waitCountdown({ at: at(45_000), why: 'check CI' }, now)).toBe('in 45s (12:00 PM) — check CI')
    expect(waitCountdown({ at: at(1_000), why: 'check CI' }, now)).toBe('in 1s (12:00 PM) — check CI')
    expect(waitCountdown({ at: at(500), why: 'check CI' }, now)).toBe('in 1s (12:00 PM) — check CI')
    expect(waitCountdown({ at: at(60_000), why: '' }, now)).toBe('in 1m (12:01 PM)')
    expect(waitCountdown({ at: at(5 * 60_000 - 1_000), why: 'poll PR' }, now)).toBe('in 5m (12:04 PM) — poll PR')
    expect(waitCountdown({ at: at(59 * 60_000 + 1_000), why: 'retry' }, now)).toBe('in 1h (12:59 PM) — retry')
    expect(waitCountdown({ at: at(90 * 60_000), why: 'deploy' }, now)).toBe('in 1h 30m (1:30 PM) — deploy')
    expect(waitCountdown({ at: at(25 * 3_600_000), why: 'follow up' }, now)).toBe('in 1d 1h (Fri 1:00 PM) — follow up')
    expect(waitCountdown({ at: at(14 * 86_400_000), why: 'renew cert' }, now)).toBe('in 14d (Thu Jan 15 12:00 PM) — renew cert')
    expect(waitCountdown({ at: now, why: 'check CI' }, now)).toBe('Checking… — check CI')
    expect(waitCountdown({ at: at(-5_000), why: '' }, now)).toBe('Checking…')
    expect([nextWaitDelay(0), nextWaitDelay(-1), nextWaitDelay(1), nextWaitDelay(500), nextWaitDelay(45_230), nextWaitDelay(45_000), nextWaitDelay(59_000), nextWaitDelay(59_999), nextWaitDelay(60_000), nextWaitDelay(60_001), nextWaitDelay(68_000), nextWaitDelay(120_000)]).toEqual([undefined, undefined, 1, 500, 230, 1_000, 1_000, 999, 1_000, 1, 8_000, 15_000])
  } finally {
    process.env.TZ = prev.zone
    if (prev.env === undefined) delete process.env.TZ
  }

  const wait = { at: at(300_000), why: 'check CI' }
  const held = { messages: [msg('1', '1')], notices: [], activity: [], wait, cursor: { after: '1', afterAct: '', prefix: 'p', rev: 'r1' } }
  const loaded = finishLoad(startLoad(undefined), held)
  expect(loaded.wait).toEqual(wait)
  const cleared = finishLoad(loaded, wholeChat(held, { messages: [], notices: [], activity: [], cursor: { after: '1', afterAct: '', prefix: 'p', rev: 'r2' }, incremental: true }))
  expect(cleared.wait).toBeUndefined()
})

// Guards: an ask of an item losing the word that says what kind it is, or a to-do getting one over its own.
test('an ask says its kind, and a to-do is in its own words', () => {
  const of = (ask: string) => needVerb(undefined, { kind: 'item', ask } as never)
  expect([of('answer'), of('merge'), of('do'), needVerb({ text: '', since: 0, act: { verb: 'send', via: 'slack' } }, undefined)]).toEqual(['Answer', 'Merge PR', undefined, 'Send Slack'])
})
