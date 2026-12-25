import { afterEach, describe, expect, test } from 'bun:test'
import { noteReportOwed, notePendingReply, _resetReplyGuardForTesting } from '../../app/reply-guard.js'
import { _latestSettled, postLatestStatus } from '../../app/latest-status.js'
import { getToolsForSession } from '../../sessions/tool-surface.js'
import { _setHydraConfigForTesting, currentHydraConfig } from '../../infra/hydra-config.js'
import { registry, threadRegistry, type SessionInfo } from '../../sessions/registry.js'
import { gateway } from '../../infra/config.js'

const real = { send: gateway.send, delete: gateway.delete }
const session = (id: string, over: Partial<SessionInfo> = {}, parent = 'mine') => {
  registry.set(id, { sessionId: id, tmuxName: id, threadId: `${id}-thread`, engine: 'claude', sessionType: 'thread_owner', ...over } as SessionInfo)
  threadRegistry.set(`${id}-thread`, { threadId: `${id}-thread`, parentChannelId: parent, sessionHistory: [] } as never)
}
const place = (allow: 'anyone' | string[]) => ({ access: { allow, mention: false } })
const offered = (id: string) => getToolsForSession(id).some(t => t.name === 'report_unposted')
const on = () => _setHydraConfigForTesting({
  ...currentHydraConfig(), operator: 'op',
  people: { op: { id: 'op', name: 'op', roles: [], addresses: ['discord:1'] } }, channels: { 'discord:mine': place(['op']), 'discord:shared': place('anyone') },
} as never)
afterEach(() => { _resetReplyGuardForTesting(); Object.assign(gateway, real); _setHydraConfigForTesting(undefined); for (const id of ['ls-own', 'ls-guest', 'ls-shut', 'ls-open', 'ls-owe']) { registry.delete(id); threadRegistry.delete(`${id}-thread`) } })

describe('[threads] latest_status', () => {
  // Guards: a spawned session that owes its spawner a report showed nothing in its own thread.
  test('a report owed still shows; a chat reply owed does not', async () => {
    session('ls-owe'); on()
    let sends = 0
    ;(gateway as any).send = async () => ({ id: `r${++sends}` })
    noteReportOwed(registry.get('ls-owe')!)
    postLatestStatus('ls-owe', 'waiting on CI'); await _latestSettled()
    expect(sends).toBe(1)
    notePendingReply('ls-owe', { chat_id: 'ls-owe-thread', message_id: '5', user: 'sam' })
    expect(postLatestStatus('ls-owe', 'answer')).toContain('owed')
  })

  // Guards: terminal text reaching a thread other people read on the session's behalf.
  test('offered unless turned off, and only to a thread\'s own unrestricted session', () => {
    session('ls-own'); session('ls-guest', { sessionType: 'thread_guest' }); session('ls-shut', { policy: { restricted: true } as never }); session('ls-open', {}, 'shared')
    on()
    expect(['ls-own', 'ls-guest', 'ls-shut', 'ls-open'].map(offered)).toEqual([true, false, false, false])
    _setHydraConfigForTesting({ ...currentHydraConfig(), latestStatus: false })
    expect(offered('ls-own')).toBe(false)
    _setHydraConfigForTesting({ ...currentHydraConfig(), latestStatus: undefined })
    threadRegistry.get('ls-own-thread')!.allowedSenders = ['2']   // someone 👍-admitted into this thread
    expect(offered('ls-own')).toBe(false)
  })

  // Guards: a thread filling with status messages, or one that pings.
  test('one silent message per thread, posted at the bottom, the older one deleted, mentions defused', async () => {
    session('ls-own'); on()
    const calls: unknown[] = []
    let n = 0
    ;(gateway as any).send = async (_t: string, text: string, o: any) => { calls.push(['send', text.split('\n')[1], o.silent]); return { id: `m${++n}` } }
    ;(gateway as any).delete = async (_t: string, id: string) => { calls.push(['delete', id]) }
    postLatestStatus('ls-own', 'one @everyone')
    postLatestStatus('ls-own', 'two')
    await _latestSettled()
    expect(calls).toEqual([['send', 'one @\u200beveryone', true], ['send', 'two', true], ['delete', 'm1']])
  })
})
