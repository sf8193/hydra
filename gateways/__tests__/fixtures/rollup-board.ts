/**
 * A session that sends an overview and the sessions under it: the board of its thread, as the operator reads it on a phone. Seven items
 * wait on the operator, two on others; two builders are named by items (one by two), one live session is named by none and holds a
 * need, one live session is named by none and holds none. `named: false` is the same work before items carried a `name` or a `builder`.
 */
import type { __test as DashboardTest } from '../../../app/dashboard.js'

type Row = Parameters<NonNullable<typeof DashboardTest>['buildBoard']>[0][number]

export const NOW = 1_786_503_000_000
const HOUR = 3_600_000
export const thread = (id: string) => `https://discord.com/channels/1350000000000000000/1582166272206970952/${id}`
export const pr = (n: number) => `https://github.com/o/r/pull/${n}`
const issue = (k: string) => `https://linear.app/x/issue/${k}`
const watch = (n: number, lastCheckStatus: string) => ({ prUrl: pr(n), prNumber: n, lastCheckStatus }) as Row['watches'][number]

export const row = (name: string, emoji: string, over: Partial<Row> = {}): Row => ({
  name, sessionId: name, emoji, desc: `${name}'s work`, lastActive: NOW - HOUR, status: 'working', actionable: false, url: thread(`${name}-thread`),
  oauthUrl: null, watches: [], contextLinks: [], artifacts: [], sessionType: 'thread_owner', openLines: true, now: NOW, ...over,
})

export function pmRows(named = true): Row[] {
  const it = (n: number, key: string, name: string, move: string, over: Record<string, unknown> = {}) =>
    ({ key, url: issue(key), ...(named ? { name } : {}), move, holder: 'you' as const, since: NOW - 2 * HOUR, seen: NOW - 2 * HOUR, ...over })
  const by = (builder: string) => (named ? { builder } : {})
  const items = [
    it(1, 'CASE-11', 'Refund approval', 'approve the refund', { ...by('frog'), links: [pr(1949), thread('frog-thread')] }),
    it(2, 'CASE-12', 'Wire cancellation', 'confirm the wire is stopped', { ...by('crab'), links: [pr(10229)] }),
    it(3, 'CASE-13', 'Vendor sign-off', 'sign the vendor form', { links: [thread('crab-thread')] }),
    it(4, 'CASE-14', 'Ledger backfill', 'pick the backfill window', by('frog')),
    it(5, 'CASE-15', 'Limit increase', 'approve the new limit', { links: [pr(2041)] }),
    it(6, 'CASE-16', 'Statement dispute', 'reply to the customer', { since: NOW - 3 * 24 * HOUR }),
    it(7, 'CASE-17', 'Audit request', 'send the audit export'),
    it(8, 'CASE-18', 'Bank callback', 'waiting for the bank to call back', { holder: { external: 'Acme Bank' } }),
    it(9, 'CASE-19', 'Legal review', 'waiting for legal to review', { holder: { external: 'legal' }, ...by('crab') }),
  ]
  const pm = row('pm', '🧭', {
    watches: [watch(1949, 'success'), watch(10229, 'failure'), watch(77, 'pending')],
    progress: { inFlight: 'working the open cases', next: 'check the backfill', needsYou: [], at: NOW - HOUR, overview: { at: NOW - HOUR, lead: 'CASE-11 first', items } as never },
  })
  const kid = (name: string, emoji: string, over: Partial<Row> = {}) => row(name, emoji, { parentId: 'pm', progress: { inFlight: 'building', next: 'testing', needsYou: [], at: NOW - HOUR }, ...over })
  return [
    pm,
    kid('frog', '🐸', { status: 'needs_you', watches: [watch(2041, 'success')], progress: { inFlight: 'building', next: 'testing', needsYou: ['pick the vendor tier'], at: NOW - HOUR } }),
    kid('crab', '🦀'),
    kid('squid', '🦑', { progress: { inFlight: 'migrating', next: 'verify', needsYou: ['approve the schema change'], at: NOW - HOUR }, status: 'needs_you' }),
    kid('owl', '🦉'),
  ]
}
