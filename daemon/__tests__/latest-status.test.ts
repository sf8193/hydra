import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import * as fs from 'fs'
import { join } from 'path'
import { claudeConfigDir } from '../../shared/constants.js'
import { engines } from '../../sessions/engine-instances.js'
import { _latestSettled, _resetLatestStatusForTesting, _restartLatestStatusForTesting, pollClosingStatus, shownClosing } from '../../app/latest-status.js'
import { _resetReplyGuardForTesting, clearPendingReply, notePendingReply } from '../../app/reply-guard.js'
import { _resetWordsSentForTesting, noteWordsSent } from '../../app/words-sent.js'
import { chatOf } from '../../app/web-chat.js'
import type { ClosingTurn } from '../../shared/closing-turn.js'
import { _setHydraConfigForTesting, currentHydraConfig } from '../../infra/hydra-config.js'
import { registry, threadRegistry, type SessionInfo } from '../../sessions/registry.js'
import { gateway } from '../../infra/config.js'
import { SlackGateway } from '../../gateways/slack.js'
import { AgyEngine } from '../../engines/agy-engine.js'

const real = { send: gateway.send, delete: gateway.delete, edit: gateway.edit, closingStatus: gateway.closingStatus }
const as = (closingStatus: typeof gateway.closingStatus) => { (gateway as any).closingStatus = closingStatus }
const SINCE = Date.parse('2026-01-01T00:00:00.000Z')
/** What each session's engine says: when its turn ended, and its closing words. */
const turns = new Map<string, ClosingTurn>()
let ends = 0
const engine = {
  turnEndedAt: (i: { sessionId: string }) => turns.has(i.sessionId) ? SINCE + ++ends : undefined,
  closingTurn: (r: { sessionId: string }) => turns.get(r.sessionId) ?? null,
} as unknown as SessionInfo['adapter']
const ids: string[] = []
const session = (id: string, over: Partial<SessionInfo> = {}, parent = 'mine') => {
  ids.push(id)
  registry.set(id, { sessionId: id, tmuxName: id, threadId: `${id}-thread`, engine: 'claude', sessionType: 'thread_owner', createdAt: 0, adapter: engine, ...over } as SessionInfo)
  threadRegistry.set(`${id}-thread`, { threadId: `${id}-thread`, parentChannelId: parent, sessionHistory: [] } as never)
}
const said = (id: string, text: string, over: Partial<ClosingTurn> = {}) => turns.set(id, { id: `${id}-${text}`, at: new Date(SINCE + 1000).toISOString(), text, ...over })
const poll = async () => { pollClosingStatus(SINCE); await _latestSettled() }
const place = (allow: 'anyone' | string[]) => ({ access: { allow, mention: false } })
const on = () => {
  as('repost')
  _setHydraConfigForTesting({
    ...currentHydraConfig(), latestStatus: true, operator: 'op',
    people: { op: { id: 'op', name: 'op', roles: [], addresses: ['discord:1'] } }, channels: { 'discord:mine': place(['op']), 'discord:shared': place('anyone') },
  } as never)
}
const sends = () => {
  const calls: unknown[][] = []
  let n = 0
  ;(gateway as any).send = async (_t: string, text: string, o: any) => { calls.push(['send', text.split('\n')[1], o.silent]); return { id: `m${++n}` } }
  ;(gateway as any).delete = async (_t: string, id: string) => { calls.push(['delete', id]) }
  ;(gateway as any).edit = async (_t: string, id: string, text: string) => { calls.push(['edit', id, text.split('\n')[1]]); return id }
  return calls
}
afterEach(() => {
  _resetLatestStatusForTesting(); _resetReplyGuardForTesting(); _resetWordsSentForTesting(); Object.assign(gateway, real); delete (gateway as any).defuseMentions; _setHydraConfigForTesting(undefined); turns.clear()
  for (const id of ids.splice(0)) { registry.delete(id); threadRegistry.delete(`${id}-thread`) }
})

describe('[threads] latest_status, posted as a message', () => {
  // Guards: a thread filling with status messages, or one that pings.
  test('one silent message per thread, posted at the bottom, the older one deleted, mentions defused', async () => {
    session('ls-own'); on()
    const calls = sends()
    said('ls-own', 'one @everyone'); await poll()
    said('ls-own', 'two'); await poll()
    await poll()   // the same words again: nothing
    expect(calls).toEqual([['send', 'one @\u200beveryone', true], ['send', 'two', true], ['delete', 'm1']])
  })

  // Guards: Slack pinging on every turn, or a second status after a restart.
  test('where only an edit is quiet: posted once, then edited in place, across a restart too', async () => {
    session('ls-own'); on(); as('edit')
    const calls = sends()
    said('ls-own', 'one'); await poll()
    said('ls-own', 'two'); await poll()
    _restartLatestStatusForTesting()
    said('ls-own', 'two'); await poll()
    said('ls-own', 'three'); await poll()
    expect(calls).toEqual([['send', 'one', true], ['edit', 'm1', 'two'], ['edit', 'm1', 'three']])
  })

  // Guards: a status deleted or too old to edit standing stale for good.
  test('a message that cannot be edited is posted anew, and the old one deleted', async () => {
    session('ls-own'); on(); as('edit')
    const calls = sends()
    said('ls-own', 'one'); await poll()
    ;(gateway as any).edit = async () => { throw new Error('edit_window_closed') }
    said('ls-own', 'two'); await poll()
    expect(calls).toEqual([['send', 'one', true], ['send', 'two', true], ['delete', 'm1']])
  })

  // Guards: one failed delete turning every later status into a new, pinging message.
  test('an old message that cannot be deleted does not stop the edits', async () => {
    session('ls-own'); on(); as('edit')
    const calls = sends()
    said('ls-own', 'one'); await poll()
    const edit = gateway.edit
    ;(gateway as any).edit = async () => { ;(gateway as any).edit = edit; throw new Error('cant_update_message') }
    ;(gateway as any).delete = async () => { throw new Error('ratelimited') }
    said('ls-own', 'two'); await poll()
    said('ls-own', 'three'); await poll()
    expect(calls).toEqual([['send', 'one', true], ['send', 'two', true], ['edit', 'm2', 'three']])
  })

  // Guards: terminal text reaching a thread other people read on the session's behalf.
  test('only a thread\'s own unconfined session, where the operator alone is heard', async () => {
    session('ls-own'); session('ls-guest', { sessionType: 'thread_guest' }); session('ls-shut', { policy: { restricted: true } as never }); session('ls-open', {}, 'shared')
    session('ls-let'); on()
    threadRegistry.get('ls-let-thread')!.allowedSenders = ['2']   // someone 👍-admitted into this thread
    const calls = sends()
    for (const id of ['ls-own', 'ls-guest', 'ls-shut', 'ls-open', 'ls-let']) said(id, id)
    await poll()
    expect(calls).toEqual([['send', 'ls-own', true]])
  })

  // Guards: a status beside the reply guard's relay, or beside the mod's (a reply that no log holds); main's words showing.
  test('words owed to the guard or already relayed are not posted again, nor main\'s ever', async () => {
    session('ls-own'); on()
    const calls = sends()
    notePendingReply('ls-own', { chat_id: 'ls-own-thread', message_id: '5', user: 'sam' })
    said('ls-own', 'first answer'); await poll()
    clearPendingReply('ls-own', 'ls-own-thread'); noteWordsSent('ls-own', SINCE + 2000)
    said('ls-own', 'relayed'); await poll()
    expect(calls).toEqual([])
    expect(shownClosing('ls-own-thread', 'main', undefined, () => turns.get('ls-own'))).toBeNull()
    said('ls-own', 'later', { at: new Date(SINCE + 3000).toISOString() }); await poll()
    expect(calls).toEqual([['send', 'later', true]])
  })

  // Guards: a restart posting every session's last turn again; the setting off posting at all.
  test('a turn from before this daemon started is not posted, nor anything with the setting off', async () => {
    session('ls-old'); on()
    const calls = sends()
    said('ls-old', 'old news', { at: new Date(SINCE - 1000).toISOString() }); await poll()
    _setHydraConfigForTesting({ ...currentHydraConfig(), latestStatus: undefined })
    said('ls-old', 'off'); await poll()
    expect(calls).toEqual([])
  })

  // Guards: a relaunch (a new record on the same log) posting words the last record already dealt with.
  test('words said before the session\'s record was made are not posted', async () => {
    session('ls-own', { createdAt: SINCE + 2000 }); on()
    const calls = sends()
    said('ls-own', 'relayed before the relaunch'); await poll()
    expect(calls).toEqual([])
  })

  // Guards: Slack's <!channel> in a session's words pinging the channel; Slack's escape corrupting HTML elsewhere.
  test('a channel-wide ping is broken on Slack only', async () => {
    session('ls-own'); on()
    const calls = sends()
    said('ls-own', '<!-- note --> <!DOCTYPE html>'); await poll()
    ;(gateway as any).defuseMentions = SlackGateway.prototype.defuseMentions
    said('ls-own', 'see <!channel> <!here>'); await poll()
    expect(calls.filter(c => c[0] === 'send').map(c => c[1])).toEqual(['<!-- note --> <!DOCTYPE html>', 'see <\u200b!channel> <\u200b!here>'])
  })

  // Guards: agy's whole-second times dropping a turn's words; that allowance re-posting an exact-time engine's pre-relaunch words.
  test.each([['exact', undefined, 0], ['agy', new AgyEngine({} as any).closingTimePrecisionMs, 1]])('words stamped 500 ms before the record was made (%s times)', async (_what, precision, posts) => {
    session('ls-own', { createdAt: SINCE + 1500, adapter: { ...engine!, turnEndedAt: () => SINCE + 2000, closingTimePrecisionMs: precision } }); on()
    const calls = sends()
    said('ls-own', 'x'); await poll()
    expect(calls.length).toBe(posts)
  })

  // Guards: a failed send recorded as shown.
  test('a failed send is tried again at the next turn end', async () => {
    session('ls-own'); on()
    const calls = sends()
    const send = gateway.send
    ;(gateway as any).send = async () => { (gateway as any).send = send; throw new Error('network') }
    said('ls-own', 'still waiting'); await poll()
    await poll()
    expect(calls).toEqual([['send', 'still waiting', true]])
  })

  // Guards: a platform that cannot post quietly getting a message anyway.
  // Guards: each lookup reading every status file, N x N reads a tick on the daemon's one thread.
  test('a pass reads each Claude status file once, though it looks each session up more than once', () => {
    on()
    const dir = join(claudeConfigDir(), 'sessions'); fs.mkdirSync(dir, { recursive: true })
    const names = ['ls-one', 'ls-two', 'ls-three']
    const files = names.map((n, i) => {
      session(n, { adapter: engines.claude })
      const f = join(dir, `ls-${i}.json`)
      fs.writeFileSync(f, JSON.stringify({ pid: process.pid, sessionId: `c-${n}`, status: 'idle', statusUpdatedAt: SINCE + 1, tmux: `${n}:@1.%${i}` }))
      return f
    })
    const reads = spyOn(fs, 'readFileSync')
    try {
      pollClosingStatus(SINCE)
      const ofStatus = reads.mock.calls.filter(([p]) => typeof p === 'string' && p.startsWith(dir)).length
      expect(ofStatus).toBe(fs.readdirSync(dir).filter(n => n.endsWith('.json')).length)
    } finally { reads.mockRestore(); for (const f of files) fs.rmSync(f, { force: true }) }
  })

  test('a platform that cannot, and one that draws the chat itself, get no message', async () => {
    session('ls-own'); on()
    const calls = sends()
    said('ls-own', 'x')
    for (const how of ['chat', 'none'] as const) { as(how); await poll() }
    expect(calls).toEqual([])
  })
})

describe('[threads] latest_status, on the page and in a thread', () => {
  const at = new Date(SINCE + 1000).toISOString()
  const record = (id: string, visitor?: true) => ({ sessionId: id, tmuxName: id, engine: 'claude' as const, startedAt: 0, ...(visitor && { visitor }) })
  /** What the page's chat adds for this turn, with the page's own wiring of the rule (app/web-server.ts). */
  const page = (id: string, turn: ClosingTurn, visitor?: true) => chatOf(`${id}-thread`, [record(id, visitor)], () => ({ chat: () => ({ messages: [], edits: [], deletes: [], closing: turn }), closingTurn: () => null, turnEndedAt: () => undefined }), undefined, new Map(),
    (read, r) => shownClosing(`${id}-thread`, r.sessionId, r.visitor, read)).messages

  // Guards: the page and a thread disagreeing on the same turn.
  test.each([
    ['plain', {}, true], ['posted', { posted: true as const }, false], ['timer', { timer: true as const }, false], ['cut', { interrupted: true as const }, false],
  ])('the same turn (%s) shows or hides on both', async (_what, over, show) => {
    session('ls-own'); on()
    said('ls-own', 'done', over)
    const calls = sends()
    await poll()
    as('chat')
    expect([calls.length > 0, page('ls-own', turns.get('ls-own')!).length > 0]).toEqual([show, show])
  })

  // Guards: an ended restricted or write-confined session's unposted words showing once its record is gone.
  test.each([
    ['plain', {}, true], ['restricted', { policy: { restricted: true } }, false], ['write-confined', { policy: { restricted: false, canOnlyWriteTo: ['/x'] } }, false], ['unknown', undefined, false],
  ])('an ended session (%s) is judged by its thread history', (_what, entry, show) => {
    session('ls-own'); on(); as('chat')
    registry.delete('ls-own')
    threadRegistry.get('ls-own-thread')!.sessionHistory = entry ? [{ sessionId: 'ls-own', ...entry } as never] : []
    expect(!!shownClosing('ls-own-thread', 'ls-own', undefined, () => ({ id: 't', at, text: 'done' }))).toBe(show)
  })

  // Guards: words after a reply hidden in a thread and shown on the page; the page changed with the setting off.
  test('with the setting on, words after a reply give way to the rule on the page', () => {
    session('ls-own'); on(); as('chat')
    const after = { id: 'a', at, from: { who: 'session' as const }, text: 'more', files: [], latest: true as const }
    const read = (closingStatus?: () => null) => chatOf('ls-own-thread', [record('ls-own')], () => ({ chat: () => ({ messages: [after], edits: [], deletes: [] }), closingTurn: () => null, turnEndedAt: () => undefined }), undefined, new Map(), closingStatus).messages.length
    expect([read(), read(() => null)]).toEqual([1, 0])
  })

  // Guards: a status on the page with the setting off, or a visitor's words as the chat's; an engine with no chat to read showing none.
  test('the page: a Status entry, none when off or for a visitor, and from an engine with no chat too', () => {
    session('ls-own'); on(); as('chat')
    const turn = { id: 't', at, text: 'done' }
    expect(page('ls-own', turn)).toEqual([{ id: 't', at, from: { who: 'session' }, text: 'done', files: [], latest: true }])
    expect(page('ls-own', turn, true)).toEqual([])
    const bare = chatOf('ls-own-thread', [record('ls-own')], () => ({ closingTurn: () => turn, turnEndedAt: () => undefined }), undefined, new Map(), (read, r) => shownClosing('ls-own-thread', r.sessionId, undefined, read))
    expect(bare.messages.map(m => m.text)).toEqual(['done'])
    _setHydraConfigForTesting(undefined)
    expect(page('ls-own', turn)).toEqual([])
  })
})
