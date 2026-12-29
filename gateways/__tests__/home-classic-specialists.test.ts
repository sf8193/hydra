import { afterEach, beforeEach, expect, setSystemTime, spyOn, test } from 'bun:test'
import { mkdirSync, rmSync, writeFileSync } from 'fs'
import { dirname } from 'path'
import { STATE_DIR } from '../../infra/config.js'
import { daemonFile, jobsToml } from '../../shared/jobs.js'
import { registry, threadRegistry } from '../../sessions/registry.js'
import { claudeEngine } from '../../sessions/engine-instances.js'
import { _setDaemonStartedAtForTesting } from '../../sessions/occupancy.js'
import { setSpecialistThread } from '../../sessions/specialists.js'
import { _setHydraConfigForTesting } from '../../infra/hydra-config.js'
import { __test as classic, classicTab } from '../../app/home-classic.js'
import { slackClassicHomeBlocks } from '../slack-home-classic.js'
import type { ClassicSession, ClassicSpecialist, ClassicStatus } from '../../shared/home-board-classic.js'

const NOW = Date.parse('2026-12-26T20:00:00Z')
const HOUR = 3_600_000
const LA = 'America/Los_Angeles'

const decl = (id: string, over: object = {}) => ({ id, workdir: '/srv/x', kickoff: 'k', reachableBy: [], sessions: 'per-conversation', maxSessions: 20, renamedFrom: [], restricted: false, ...over })
const schedule = (id: string, target: string, cron: string, over: object = {}) => ({ id, target, cron, message: 'm', runner: 'daemon', timezone: LA, ...over })
const config = (specialists: ReturnType<typeof decl>[], schedules: ReturnType<typeof schedule>[] = []) => _setHydraConfigForTesting({
  operator: 'op', connectors: {}, gateways: {}, slackApps: {}, places: {}, rules: [], people: { op: { id: 'op', addresses: ['slack:U1'], roles: [], name: 'op' } },
  specialists: Object.fromEntries(specialists.map(s => [s.id, s])), schedules: Object.fromEntries(schedules.map(s => [s.id, s])),
} as never)

const live = (name: string, over: object = {}) => registry.set(name, {
  sessionId: name, topic: name, threadId: `t-${name}`, threadUrl: `https://t/${name}`, createdAt: NOW, lastActive: NOW, tmuxName: name, listening: true, sessionType: 'thread_owner',
  adapter: { liveness: () => 'alive', isConnected: () => true }, ...over,
} as never)
const thread = (name: string, startedAt: number, over: object = {}, entry: object = {}) => threadRegistry.set(`t-${name}`, {
  threadId: `t-${name}`, threadUrl: `https://t/${name}`, topic: name, respawnCount: 0, createdAt: startedAt, lastActive: startedAt, totalMessages: 0,
  sessionHistory: [{ sessionId: name, tmuxName: name, originType: 'spawn', startedAt, endedAt: startedAt + 1, messageCount: 0, engine: 'claude', ...entry }], ...over,
} as never)
const of = (specialist: string, id = 'clock:1') => ({ conversation: { specialist, id } })

const clear = () => {
  for (const s of [...registry.values()]) registry.delete(s.sessionId)
  registry.threadToSession.clear()
  for (const t of [...threadRegistry.values()]) threadRegistry.delete(t.threadId)
}
beforeEach(() => { clear(); setSystemTime(new Date(NOW)); _setDaemonStartedAtForTesting(NOW) })
afterEach(() => { clear(); setSystemTime(); _setDaemonStartedAtForTesting(undefined); _setHydraConfigForTesting(undefined) })

// Guards: a specialist's session (either kind) listed or counted under Active Sessions or Recent, and a session that is not one hidden with them:
// a child a specialist spawned, a protocol guest in its thread, or a session of a specialist hydra.toml no longer declares.
test('specialist sessions are on their specialist\'s row alone; their children and undeclared ones stay in Active Sessions', async () => {
  config([decl('digest'), decl('ops', { sessions: 'shared' })])
  setSpecialistThread('ops', 't-desk')
  live('digest-w52', of('digest'))
  live('ops', { policy: { specialist: 'ops', restricted: false } })
  live('child', { parentId: 'digest-w52' })
  live('critic', { threadId: 't-desk', sessionType: 'thread_guest' })
  live('orphan', { policy: { specialist: 'gone', restricted: false } })
  thread('digest-w51', NOW - 48 * HOUR, {}, of('digest'))
  thread('plain', NOW - HOUR)
  const { board } = await classicTab()
  expect(board.sessions.map(s => s.name).sort()).toEqual(['child', 'critic', 'orphan'])
  expect(board.sessions.find(s => s.name === 'child')!.parent?.name).toBe('digest-w52')
  expect(board.more).toBe(0)
  expect(board.specialists.map(s => [s.name, s.sessions.map(c => c.name)])).toEqual([['digest', ['digest-w52']], ['ops', ['ops']]])
  expect(board.recent.map(r => r.name)).toEqual(['plain'])
})

// Guards: a next run read in the wrong zone, from another specialist's schedule or a paused one, or not the soonest; a specialist with no schedule or no run losing its row.
test('next run: the soonest of its own unpaused schedules, in their zone', async () => {
  config([decl('digest'), decl('paused'), decl('crm')], [
    schedule('late', 'digest', '0 18 * * *'), schedule('daily', 'digest', '0 9 * * *'), schedule('off', 'digest', '30 12 * * *', { paused: true }),
    schedule('p', 'paused', '0 9 * * *', { paused: true }), schedule('m', 'main', '1 12 * * *'),
  ])
  const at = async () => (await classicTab()).board.specialists.map(s => s.next)
  expect(await at()).toEqual([Date.parse('2026-12-27T02:00:00Z'), 'paused', undefined])
  setSystemTime(new Date('2026-12-27T03:00:00Z'))
  expect(await at()).toEqual([Date.parse('2026-12-27T17:00:00Z'), 'paused', undefined])
})

// Guards: a cron that never comes round throwing, so the whole tab stops, and, while jobs.toml is what the clock runs, hydra.toml's schedules shown as coming or its own jobs (one that names a specialist by its old id or as specialist:<name> too) left out, also when only the clock's last good copy still reads.
test('next run: none for a cron with no slot; from jobs.toml while that is the clock\'s source', async () => {
  config([decl('digest')], [schedule('never', 'digest', '0 0 30 2 *')])
  const next = async () => (await classicTab()).board.specialists[0]!.next
  expect(await next()).toBeUndefined()
  config([decl('digest', { renamedFrom: ['news'] })], [schedule('daily', 'digest', '0 9 * * *')])
  expect(await next()).toBeNumber()
  try {
    writeFileSync(jobsToml(STATE_DIR), '')
    expect(await next()).toBeUndefined()
    for (const [target, minutes] of [['digest', 5], ['news', 6], ['specialist:digest', 10], ['main', 0], ['1234', 0]] as const) {
      writeFileSync(jobsToml(STATE_DIR), `[brief]\nschedule = "*/${minutes || 1} * * * *"\nto = "${target}"\nprompt = "go"\n`)
      expect(await next()).toBe(minutes ? NOW + minutes * 60_000 : undefined)
    }
    mkdirSync(dirname(daemonFile(STATE_DIR)), { recursive: true })
    writeFileSync(daemonFile(STATE_DIR), JSON.stringify({ lastGoodConfig: '[brief]\nschedule = "*/12 * * * *"\nto = "digest"\nprompt = "go"\n' }))
    writeFileSync(jobsToml(STATE_DIR), 'not toml [')
    expect(await next()).toBe(NOW + 12 * 60_000)
  } finally { rmSync(jobsToml(STATE_DIR), { force: true }); rmSync(daemonFile(STATE_DIR), { force: true }) }
})

// Guards: a reply in an old run's thread passing for the last run; a shared specialist's thread dated by a revive or by its idle session's end instead of its last message; and an older thread, which never recorded that, left without a time.
test('last run: the newest conversation by its start; a shared specialist by the last message sent to it', async () => {
  config([decl('digest'), decl('ops', { sessions: 'shared' }), decl('new')])
  thread('digest-w51', NOW - 48 * HOUR, { lastActive: NOW }, of('digest', 'clock:1'))
  threadRegistry.get('t-digest-w51')!.sessionHistory.push({ sessionId: 'again', tmuxName: 'digest-w51', originType: 'resurrect', startedAt: NOW - HOUR, messageCount: 0, engine: 'claude' })
  thread('digest-w52', NOW - 3 * HOUR, {}, of('digest', 'clock:2'))
  thread('ops', NOW - 90 * HOUR, { lastActive: NOW - 90 * HOUR }, { endedAt: NOW - 80 * HOUR, policy: { specialist: 'ops', restricted: false } })
  threadRegistry.get('t-ops')!.sessionHistory.push({ sessionId: 'ops-2', tmuxName: 'ops', originType: 'resurrect', startedAt: NOW - 2 * HOUR, endedAt: NOW - HOUR, messageCount: 0, engine: 'claude', policy: { specialist: 'ops', restricted: false } as never })
  expect((await classicTab()).board.specialists.map(s => s.last)).toEqual([
    { kind: 'run', at: NOW - 3 * HOUR, url: 'https://t/digest-w52' },
    { kind: 'active', at: NOW - HOUR, url: 'https://t/ops' },
    undefined,
  ])
  live('ops', { policy: { specialist: 'ops', restricted: false }, lastActive: NOW - 60_000 })
  registry.threadToSession.set('t-ops', 'ops')
  const active = async () => (await classicTab()).board.specialists[1]!.last!.at
  expect(await active()).toBe(NOW - 60_000)
  threadRegistry.get('t-ops')!.lastHeard = NOW - 72 * HOUR
  expect(await active()).toBe(NOW - 72 * HOUR)
  registry.delete('ops')
  expect(await active()).toBe(NOW - 72 * HOUR)
})

// Guards: the tab reading Claude's whole status folder once for every session it lists, at every refresh.
test('the sessions of each list are read within one shared read', async () => {
  config([decl('digest')])
  let open = false, reads = 0
  const seen: boolean[] = []
  const shared = spyOn(claudeEngine, 'withOneRead').mockImplementation(fn => { open = true; reads++; try { return fn() } finally { open = false } })
  const adapter = { liveness: () => 'alive', isConnected: () => true, turn: () => { seen.push(open); return null } }
  for (const n of [1, 2, 3]) { live(`digest-w${n}`, { ...of('digest', `c${n}`), adapter }); live(`plain${n}`, { adapter }) }
  try { await classicTab() } finally { shared.mockRestore() }
  expect([seen, reads]).toEqual([Array(6).fill(true), 2])
})

// Guards: a status check that skips the publish when a specialist's session changed status, a run passed or a new one began, its name, emoji or kind was edited, or a shared one's newest thread is another; and a publish at every message to a shared one.
test('the publish key changes with a specialist\'s status, emoji, next run and last run, not with a shared one\'s activity', async () => {
  config([decl('digest')], [schedule('daily', 'digest', '0 9 * * *')])
  const keys = [(await classicTab()).key]
  live('digest-w52', of('digest')); keys.push((await classicTab()).key)
  live('digest-w52', { ...of('digest'), lastReplyAt: 5 }); keys.push((await classicTab()).key)
  thread('digest-w52', NOW, {}, of('digest')); keys.push((await classicTab()).key)
  setSystemTime(new Date('2026-12-27T18:00:00Z')); keys.push((await classicTab()).key)
  expect(new Set(keys).size).toBe(5)
  config([decl('ops', { sessions: 'shared' })])
  thread('ops', NOW, {}, { policy: { specialist: 'ops', restricted: false } })
  const before = (await classicTab()).key
  thread('ops', NOW, { lastActive: NOW + HOUR }, { policy: { specialist: 'ops', restricted: false } })
  expect((await classicTab()).key).toBe(before)
  thread('ops-2', NOW + 1, { lastHeard: NOW + 2 * HOUR }, { policy: { specialist: 'ops', restricted: false } })
  const moved = (await classicTab()).key
  expect(moved).not.toBe(before)
  config([decl('ops', { sessions: 'shared', emoji: '🔐' })])
  const redrawn = (await classicTab()).key
  expect(redrawn).not.toBe(moved)
  config([decl('ops', { emoji: '🔐' })])
  expect((await classicTab()).key).not.toBe(redrawn)
  config([decl('new')])
  const named = (await classicTab()).key
  config([decl('renamed')])
  expect((await classicTab()).key).not.toBe(named)
})

const session = (name: string, state: ClassicStatus, needs: string[] = []): ClassicSession => ({
  sessionId: name, name, emoji: '📰', url: `https://t/${name}`, description: 'd', age: '2h', status: { state, actionable: true, url: `https://t/${name}` },
  ...(needs.length ? { progress: { fields: needs.map(text => ({ label: 'Needs you' as const, text })), prs: [], ci: [], age: '1m ago' } } : {}), links: [],
})
const specialist = (name: string, sessions: ClassicSession[] = [], over: Partial<ClassicSpecialist> = {}): ClassicSpecialist => ({ name, emoji: '📰', sessions, more: 0, ...over })
const drawn = (specialists: ClassicSpecialist[]) => slackClassicHomeBlocks(classic!.buildBoard([], 0, [], NOW, specialists)).slice(3, -4) as { type: string; text: { text: string }; accessory?: { value?: string; url?: string } }[]

// Guards: the tab saying nothing runs above a specialist's running session.
test('with only specialists\' sessions live, no other session is running', () => {
  const said = (specialists: ClassicSpecialist[]) => JSON.stringify(slackClassicHomeBlocks(classic!.buildBoard([], 0, [], NOW, specialists)))
  expect(said([specialist('digest', [session('digest-w52', 'idle')]), specialist('crm')])).toContain('_No other sessions running._')
  expect(said([specialist('digest')])).toContain('_No sessions running._')
})

// Guards: a specialist's session in trouble or asking for the operator drawn without its button or its ask, and which session a button belongs to when several run.
test('one session: its button and asks are on the row; several: a row each', () => {
  const at = Date.parse('2026-12-27T17:00:00Z')
  const [head, one, two, a, b] = drawn([
    specialist('digest', [session('digest-w52', 'login_required', ['pick <a>'])], { next: at, last: { kind: 'run', at: NOW, url: 'https://t/digest-w52' } }),
    specialist('crm', [session('crm-1', 'plan_mode'), session('crm-2', 'idle', ['a name'])], { next: 'paused', more: 2 }),
  ])
  expect(head!.text.text).toBe('Specialists (2)')
  expect(one!.text.text).toBe(`📰 *<https://t/digest-w52|digest>* · next run: <!date^${at / 1000}^{date_short_pretty} at {time}|2026-12-27 17:00 UTC> · last run: <!date^${NOW / 1000}^{date_short_pretty} at {time}^https://t/digest-w52|2026-12-26 20:00 UTC>\n• 🙋 *Needs you:* pick &lt;a&gt;`)
  expect(one!.accessory?.value).toBe('login_required')
  expect([two!.text.text, two!.accessory]).toEqual(['📰 *crm* · schedule paused · no run on record · +2 more running', undefined])
  expect([a!.text.text, a!.accessory?.value]).toEqual(['↳ 📰 *<https://t/crm-1|crm-1>* — d · _2h_', 'plan_mode'])
  expect([b!.text.text, b!.accessory?.url]).toEqual(['↳ 📰 *<https://t/crm-2|crm-2>* — d · _2h_\n• 🙋 *Needs you:* a name', 'https://t/crm-2'])
})

// Guards: an ask losing its PR link or bringing the other progress lines along, a button that acts or drops its link when it cannot act, and a shared specialist's activity called a run.
test('an ask links its PR; a button that cannot act is a link; a shared specialist was last active', () => {
  const s = session('ops', 'login_required')
  const [, row] = drawn([specialist('ops', [{ ...s, status: { ...s.status, actionable: false, url: 'https://login' }, progress: { fields: [{ label: 'Next', text: 'n' }, { label: 'Needs you', text: 'merge #12' }], prs: ['https://github.com/o/r/pull/12'], ci: [], age: '' } }], { last: { kind: 'active', at: NOW + 999, url: '' } })])
  expect(row!.text.text).toContain(` · last active: <!date^${NOW / 1000}^`)
  expect(row!.text.text.split('\n').slice(1)).toEqual(['• 🙋 *Needs you:* merge <https://github.com/o/r/pull/12|#12>'])
  expect([row!.accessory?.value, row!.accessory?.url]).toEqual([undefined, 'https://login'])
})

// Guards: Slack refusing the whole tab for one row past 3000 characters: asks that name many PRs grow by a link each.
test('asks past Slack\'s text limit are dropped from the end', () => {
  const prs = Array.from({ length: 12 }, (_, i) => `https://github.com/some-owner/some-repo/pull/${1000 + i}`)
  const s = session('digest-w52', 'idle', Array(5).fill(prs.map((_, i) => `#${1000 + i}`).join(' ')))
  const fields = [{ label: 'Needs you' as const, text: 'first ask' }, ...s.progress!.fields]
  const asking = { ...s, progress: { ...s.progress!, fields, prs } }
  const [, only, , one, two] = drawn([specialist('digest', [asking]), specialist('crm', [asking, asking])])
  for (const row of [only, one, two]) {
    expect(row!.text.text.length).toBeLessThanOrEqual(3000)
    expect(row!.text.text.split('\n')[1]).toBe('• 🙋 *Needs you:* first ask')
  }
})

// Guards: the sessions past the cap being the ones that want the operator.
test('a specialist shows five sessions, trouble first, then an ask, then the operator\'s turn', () => {
  const row = (name: string, status: ClassicStatus, needsYou: string[] = []) => ({ name, sessionId: name, emoji: 'e', desc: 'd', age: '1m', status, actionable: true, url: '', oauthUrl: null, watches: [], contextLinks: [], artifacts: [], now: 0, progress: { inFlight: '', next: '', needsYou, at: 0 } })
  const rows = [row('i1', 'idle'), row('i2', 'idle'), row('w', 'working'), row('turn', 'your_turn'), row('ask', 'idle', ['x']), row('dead', 'disconnected'), row('i3', 'idle')]
  const [s] = classic!.withSessions([{ name: 'crm', emoji: 'e' }], new Map([['crm', rows]]) as never)
  expect([s!.sessions.map(c => c.name), s!.more]).toEqual([['dead', 'ask', 'turn', 'i1', 'i2'], 2])
  expect(classic!.withSessions([{ name: 'crm', emoji: 'e' }], new Map())[0]!.more).toBe(0)
})

// Guards: rows of specialists with nothing running pushing a running one off a full tab, which then says nothing runs.
test('when specialists do not fit, one with a session stays before those with none', async () => {
  config(Array.from({ length: 41 }, (_, i) => decl(`s${i}`)))
  live('s40-1', of('s40'))
  const { board } = await classicTab()
  expect([board.specialists.at(-1)!.name, board.specialists.length, board.moreSpecialists]).toEqual(['s40', 40, 1])
  expect(JSON.stringify(slackClassicHomeBlocks(board))).toContain('_No other sessions running._')
})

// Guards: a full tab dropping the one specialist whose session needs the operator, wherever hydra.toml lists it, or not saying how many it left out.
test('when specialists do not fit, one that wants the operator stays and the rest are counted', async () => {
  config(Array.from({ length: 9 }, (_, i) => decl(`s${i}`)))
  for (let i = 0; i < 8; i++) for (let k = 0; k < 6; k++) live(`s${i}-${k}`, of(`s${i}`, `c${k}`))
  for (let k = 0; k < 5; k++) live(`s8-${k}`, { ...of('s8', `c${k}`), lastReplyAt: 5 })
  for (let i = 0; i < 30; i++) live(`plain${i}`)
  const { board } = await classicTab()
  expect(board.specialists.map(s => s.name)).toEqual(['s0', 's1', 's2', 's3', 's4', 's8'])
  expect(board.specialists[0]!.more).toBe(1)
  expect([board.moreSpecialists, board.sessions.length, board.more]).toEqual([3, 16, 14])
  const text = JSON.stringify(slackClassicHomeBlocks(board))
  expect(text).toContain('Specialists (9)')
  expect(text).toContain('_+3 more not shown_')
})

// Guards: Slack refusing the whole tab at 101 blocks once specialists share it with 25 sessions and 5 recent.
test.each([0, 1, 2, 10, 60])('%i specialists: the fullest tab stays within 100 blocks', n => {
  const all = Array.from({ length: n }, (_, i) => specialist(`s${i}`, i % 2 ? [session('a', 'idle'), session('b', 'idle')] : []))
  const { shown, sessionLimit } = classic!.fitSpecialists(all)
  const row = { name: 'n', sessionId: 's', emoji: 'e', desc: 'd', age: '1m', status: 'idle', actionable: false, url: '', oauthUrl: null, watches: [], contextLinks: [], artifacts: [], now: 0, progress: { inFlight: 'x', next: 'y', needsYou: [], at: 0 } }
  const recent = Array.from({ length: 5 }, () => ({ name: 'r', description: 'd', duration: '1h', model: '', url: '' }))
  const blocks = slackClassicHomeBlocks(classic!.buildBoard(Array(sessionLimit).fill(row), 3, recent, NOW, shown, n - shown.length))
  expect(blocks.length).toBeLessThanOrEqual(100)
  expect(sessionLimit).toBe(n < 10 ? 25 : n === 10 ? 21 : 15)
})
