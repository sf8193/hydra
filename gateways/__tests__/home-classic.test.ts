import { expect, test } from 'bun:test'
import { registry, threadRegistry } from '../../sessions/registry.js'
import { _setDaemonStartedAtForTesting } from '../../sessions/occupancy.js'
import { __test as classic, classicTab } from '../../app/home-classic.js'
import { classicLinks } from '../../app/home-classic-links.js'
import { classicStatus, classicStatusAction, classicStatusLabel, classicStatusTone } from '../../shared/home-board-classic.js'

const probe = async () => ({ status: 'idle' as const, actionable: true, oauthUrl: null })

// Guards: the tab's row reading drifting: a description cut at 77 + "...", the parent's name, the rows cap with the rest counted.
test('rows: long descriptions are cut at 77 and "...", a parent is named, rows past the cap are counted', async () => {
  const mk = (i: number, over: Record<string, unknown> = {}) => ({ sessionId: `c${i}`, topic: `t${i}`, threadId: `th${i}`, createdAt: 0, lastActive: i, tmuxName: `n${i}`, listening: true, sessionType: 'thread_owner', ...over })
  const live = [mk(0, { description: 'x'.repeat(95) }), mk(1, { parentId: 'c0', description: 'y'.repeat(80) }), mk(2)]
  for (const s of live) registry.set(s.sessionId, s as never)
  const { rows, more } = await classic!.rowsOf(live as never, 2, probe)
  expect(more).toBe(1)
  expect(rows.map(r => r.desc)).toEqual(['x'.repeat(77) + '...', 'y'.repeat(80)])
  expect(rows[1]!.parent?.name).toBe('n0')
  const aged = mk(3, { createdAt: Date.now() - 3 * 3_600_000, lastActive: Date.now() })
  expect((await classic!.rowsOf([aged] as never, 1, probe)).rows[0]!.age).toBe('3h')
  for (const s of live) registry.delete(s.sessionId)
})

// Guards: which sessions the tab lists and in what order: newest first, at most 25 rows with the rest counted, and the key a publish
// compares to skip an unchanged tab (a status, whether pressing acts, the sign-in url).
test('classicTab: newest first, capped at 25, key names each status', async () => {
  const mk = (i: number) => ({ sessionId: `k${i}`, topic: `t${i}`, threadId: `kth${i}`, createdAt: Date.now(), lastActive: i, tmuxName: `kn${i}`, listening: true, sessionType: 'thread_owner', adapter: { liveness: () => 'alive', isConnected: () => i !== 25 } })
  const live = [...Array.from({ length: 27 }, (_, i) => mk(i)),
    { ...mk(90), lastActive: 90, lastReplyAt: 5, lastUserMessageAt: 9 }, { ...mk(91), lastActive: 91, lastReplyAt: 9, lastUserMessageAt: 5 }]
  for (const s of live) registry.set(s.sessionId, s as never)
  _setDaemonStartedAtForTesting(Date.now())
  try {
    const { board, key } = await classicTab()
    expect(board.sessions).toHaveLength(25)
    expect(board.more).toBe(4)
    expect(board.sessions[0]!.name).toBe('kn91')
    expect(key.split('|')).toHaveLength(25)
    expect(key).toContain('k90=idle:')
    expect(key).toContain('k91=your_turn:')
    expect(key).toContain('k26=idle:')
    expect(key).toContain('k25=disconnected:false:')
  } finally {
    _setDaemonStartedAtForTesting(undefined)
    for (const s of live) registry.delete(s.sessionId)
  }
})

// Guards: pressing a status acting when it should not: a stuck login not at its login prompt, a guest thread that cannot be recovered.
test('buttonTarget: actionable only when pressing can act', () => {
  const t = classic!.buttonTarget
  expect(t('disconnected', null, 'thread_owner', true).actionable).toBe(true)
  expect(t('disconnected', null, 'thread_guest', true).actionable).toBe(false)
  expect(t('disconnected', null, 'thread_owner', false).actionable).toBe(false)
  expect(t('login_required', { kind: 'login_required', loginStage: 'other' } as never, 'thread_owner', true).actionable).toBe(false)
})

// Guards: the words the tab shows for each status, and which ones are red or highlighted, and what pressing one says.
test('status words, tones and actions', () => {
  const en = String.fromCharCode(0x2002)
  expect((['disconnected', 'working', 'blocked', 'login_required', 'usage_limit', 'plan_mode', 'resume_prompt', 'unknown_dialog', 'your_turn', 'idle'] as const).map(classicStatusLabel)).toEqual(
    ['◌', '◑', '■', '■', '■', '■', '■', '■', '●', '○'].map((g, i) => g + en + ['Disconnected', 'Working', 'Blocked', 'Login needed', 'Usage limit', 'Plan approval', 'Resume prompt', 'Dialog open', 'Your turn', 'Parked'][i]))
  expect([classicStatusTone('blocked'), classicStatusTone('your_turn'), classicStatusTone('working')]).toEqual(['danger', 'primary', undefined])
  expect(classicStatusAction('unknown_dialog')).toEqual({ title: 'Cancel dialog?', text: 'Presses Esc. The dialog is cancelled, nothing is approved.', confirm: 'Press Esc' })
  expect(classicStatusAction('disconnected')).toEqual({ title: 'Recover session?', text: 'Same as typing resume in the thread: tries resume, then fork, then respawn.', confirm: 'Recover' })
  expect(classicStatusAction('plan_mode')).toEqual({ title: 'Approve plan?', text: 'Same as typing approve in the thread.', confirm: 'Approve' })
  expect(classicStatusAction('resume_prompt')).toEqual({ title: 'Resume from summary?', text: 'Presses Enter on the resume prompt.', confirm: 'Resume' })
  expect(classicStatusAction('usage_limit')).toEqual({ title: 'Dismiss usage limit?', text: 'Presses Esc on the usage-limit dialog. If the limit is still active it comes back.', confirm: 'Dismiss' })
  expect(classicStatusAction('login_required')).toEqual({ title: 'Send /login?', text: 'Sends /login and Enter to the session, the same keys auto-login sends.', confirm: 'Send /login' })
  expect(classicStatusAction('working')).toBeUndefined()
})

// Guards: Recent listing the wrong threads: only threads with an ended session, newest five, description cut at 60, model name shortened.
test('recent: ended threads only, newest five, description cut at 60, model shortened', () => {
  const thread = (i: number, ended: boolean) => ({
    threadId: `r${i}`, topic: `topic ${i}`, description: 'd'.repeat(70), createdAt: 0, lastActive: i, respawnCount: 0, totalMessages: 0,
    sessionHistory: [{ sessionId: `rs${i}`, tmuxName: `rn${i}`, startedAt: 1, ...(ended ? { endedAt: 60_001 } : {}), model: 'claude-opus-5-5[1m]' }],
  })
  const all = [0, 1, 2, 3, 4, 5, 6, 7].map(i => thread(i, i !== 7))
  for (const t of all) threadRegistry.set(t.threadId, t as never)
  const recent = classic!.recentCompleted([...threadRegistry.values()])
  expect(recent.map(r => r.name)).toEqual(['rn6', 'rn5', 'rn4', 'rn3', 'rn2'])
  expect(recent[0]).toMatchObject({ description: 'd'.repeat(60), model: 'opus-5-5', duration: '1m' })
  for (const t of all) threadRegistry.delete(t.threadId)
})

// Guards: the status button's link: a login sends the operator to the sign-in URL, other statuses do not carry one.
test('buttonTarget: only login_required carries the sign-in url', () => {
  const stuck = { kind: 'login_required', oauthUrl: 'https://claude.com/oauth' } as never
  expect(classic!.buttonTarget('login_required', stuck, 'thread_owner', true).oauthUrl).toBe('https://claude.com/oauth')
  expect(classic!.buttonTarget('plan_mode', stuck, 'thread_owner', true).oauthUrl).toBeNull()
})

// Guards: link labels changing: the old words ("Linear", "Incident"), and a PR seen as a watch and as an artifact under a different URL form showing once.
test('links: each service by its word, a PR under two URL forms once, at most 5 by default', () => {
  const links = classicLinks({
    watches: [{ prUrl: 'https://github.com/o/r/pull/8', prNumber: 8, lastCheckStatus: 'success' }],
    artifacts: ['https://github.com/o/r/pull/8/files'],
    contextLinks: ['https://linear.app/x/issue/BANK-1/t', 'https://a.incident.io/i', 'https://app.datadoghq.com/q', 'https://x.sentry.io/s', 'https://notion.so/n', 'https://a.pagerduty.com/p'],
    max: 20,
  })
  expect(links.map(l => ('label' in l ? l.label : l.name))).toEqual(['#8', 'Linear', 'Incident', 'Datadog', 'Sentry', 'Notion', 'PagerDuty'])
  expect(classicLinks({ watches: [], artifacts: [], contextLinks: ['https://a.com/1', 'https://b.com/2', 'https://c.com/3', 'https://d.com/4', 'https://e.com/5', 'https://f.com/6'] })).toHaveLength(5)
})

// Guards: the order status is decided in: disconnected beats a dialog, a dialog beats working, working beats blocked, blocked beats the turn words.
test('status priority', () => {
  const s = (o: object) => classicStatus({ connected: true, live: null, working: false, stuck: null, ...o })
  expect(s({ connected: false, stuck: 'plan_mode', working: true })).toBe('disconnected')
  expect(s({ stuck: 'plan_mode', working: true })).toBe('plan_mode')
  expect(s({ working: true, live: 'blocked' })).toBe('working')
  expect(s({ live: 'blocked', lastReplyAt: 5, lastUserMessageAt: 3 })).toBe('blocked')
  expect(s({ lastReplyAt: 5, lastUserMessageAt: 5 })).toBe('idle')
})

// Guards: a login row linking its status button to the session's thread instead of the sign-in page.
test('a login row: the status button goes to the sign-in url, the session link to its thread', () => {
  const row = { name: 'n', sessionId: 's', emoji: '🦬', desc: 'd', age: '1m', status: 'login_required', actionable: false, url: 'https://thread', oauthUrl: 'https://claude.com/oauth', watches: [], contextLinks: [], artifacts: [], now: 0 }
  const [s] = classic!.buildBoard([row] as never, 0, [], 0).sessions
  expect([s!.url, s!.status.url]).toEqual(['https://thread', 'https://claude.com/oauth'])
})

// Guards: the publish-skip key missing a change the tab shows (a status, whether pressing acts, the sign-in link), or changing when nothing
// shown did (the order of rows, a new reply moving a row's url).
test('statusKey: changes with status, actionable and sign-in url; not with row order or url', () => {
  const row = (sessionId: string, status: string, actionable = false, oauthUrl: string | null = null, url = 'u1') => ({ sessionId, status, actionable, oauthUrl, url })
  const key = (...rows: ReturnType<typeof row>[]) => classic!.statusKey(rows as never)
  const base = key(row('a', 'idle'), row('b', 'working'))
  expect(key(row('b', 'working'), row('a', 'idle'))).toBe(base)
  expect(key(row('a', 'idle', false, null, 'u2'), row('b', 'working'))).toBe(base)
  expect(key(row('a', 'your_turn'), row('b', 'working'))).not.toBe(base)
  expect(key(row('a', 'idle', true), row('b', 'working'))).not.toBe(base)
  expect(key(row('a', 'idle', false, 'https://claude.com/oauth'), row('b', 'working'))).not.toBe(base)
})
