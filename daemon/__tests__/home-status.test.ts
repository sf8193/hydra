import { describe, expect, test } from 'bun:test'
import { homeStatus, homeStatusRank, needsOperator, parseHomeStatusClick, markAttention, markUserMessaged, markReplied, standingProgress, type HomeStatusInputs } from '../../infra/home-status.js'
import type { HomeStatus } from '../../shared/home-board.js'
import { __test as dashboardTest } from '../../app/dashboard.js'
import { homeStatusAccessory, slackHomeBlocks } from '../../gateways/slack-home.js'
import { gateway } from '../../infra/config.js'
import { sessionUrl } from '../../sessions/anchor-state.js'
import { HOME_STATUS_ACTION_PREFIX } from '../../shared/constants.js'

const idle: HomeStatusInputs = { connected: true, live: 'idle', working: false, stuck: null, waitsOnOperator: false }

describe('homeStatus', () => {
  test('idle with nothing waiting on you', () => {
    expect(homeStatus(idle)).toBe('idle')
  })

  test('needs you: its Progress names a need', () => {
    expect(homeStatus({ ...idle, waitsOnOperator: true })).toBe('needs_you')
  })

  test('working beats needs you: a session mid-turn is not waiting on you', () => {
    expect(homeStatus({ ...idle, live: 'working', working: true, waitsOnOperator: true })).toBe('working')
  })

  test('blocked comes from the provider status and beats needs you', () => {
    expect(homeStatus({ ...idle, live: 'blocked', waitsOnOperator: true })).toBe('blocked')
  })

  test('disconnected beats everything', () => {
    expect(homeStatus({ ...idle, connected: false, working: true, live: 'blocked', stuck: 'usage_limit', waitsOnOperator: true })).toBe('disconnected')
  })

  test('a stuck screen beats working, blocked and needs you', () => {
    expect(homeStatus({ ...idle, live: 'working', working: true, stuck: 'login_required', waitsOnOperator: true })).toBe('login_required')
    expect(homeStatus({ ...idle, live: 'blocked', stuck: 'plan_mode' })).toBe('plan_mode')
  })
})

// Guards: "Your turn" on every session that had replied last, which said nothing: a session idle nine days and one with a question
// waiting looked the same. Now only a need the session named, or hydra's own call for attention, unanswered by the operator, waits on them.
describe('needsOperator', () => {
  const progress = (needsYou: string[], at: number) => ({ inFlight: 'x', next: 'y', needsYou, at })
  type Info = { threadId: string; progress?: ReturnType<typeof progress>; lastUserMessageAt?: number; lastOperatorMessageAt?: number; attentionAt?: number }
  test('a need in its Progress, said after the operator last wrote to it', () => {
    expect(needsOperator({ progress: progress(['pick a name'], 200), lastOperatorMessageAt: 100 })).toBe(true)
    expect(needsOperator({ progress: progress(['pick a name'], 200) })).toBe(true)
  })
  test('no need named, or no Progress: nothing waits on the operator', () => {
    expect(needsOperator({ progress: progress([], 200) })).toBe(false)
    expect(needsOperator({})).toBe(false)
  })
  test("the operator's message since answers it, until the session names a need again", () => {
    const info: Info = { threadId: 't1', progress: progress(['pick a name'], 200) }
    markUserMessaged(info, true, 300)
    expect(needsOperator(info)).toBe(false)
    info.progress = progress(['and a colour'], 400)
    expect(needsOperator(info)).toBe(true)
  })
  // Guards: a teammate's message in a listening thread clearing the row while the operator had still not answered.
  test("anyone else's message answers nothing", () => {
    // A record this build makes starts at 0 (doSpawnSession); only an older build's has no mark, and is answered by anyone's, below.
    const info: Info = { threadId: 't1', progress: progress(['pick a name'], 200), lastOperatorMessageAt: 0 }
    markUserMessaged(info, false, 300)
    expect(info.lastUserMessageAt).toBe(300)
    expect(needsOperator(info)).toBe(true)
  })
  // Guards: a stalled Codex turn or a silent session, which hydra tells the operator about, showing as plain Idle.
  test("hydra's own call for attention waits on the operator until they write", () => {
    const info: Info = { threadId: 't1' }
    expect(markAttention(info, 't1', 500)).toBe(true)
    expect(needsOperator(info)).toBe(true)
    markUserMessaged(info, true, 600)
    expect(needsOperator(info)).toBe(false)
  })
  // Guards: a session that recovered by itself still showing Needs you until the operator wrote.
  test('a call for attention ends when the session replies, with no need named', () => {
    const info: Info & { lastReplyAt?: number } = { threadId: 't1' }
    markAttention(info, 't1', 500)
    markReplied(info, 't1', 700)
    expect(needsOperator(info)).toBe(false)
  })
  // Guards: a Needs you the session already replied past coming back when that reply is deleted (app/router.ts clears lastReplyAt).
  test('a call for attention the session replied past stays ended when the reply is deleted', () => {
    const info: Info & { lastReplyAt?: number } = { threadId: 't1' }
    markAttention(info, 't1', 500)
    markReplied(info, 't1', 700)
    info.lastReplyAt = undefined
    expect(info.attentionAt).toBeUndefined()
    expect(needsOperator(info)).toBe(false)
    // A reply in the same moment is the call itself (markAttention stamps both): it stands.
    markAttention(info, 't1', 900)
    expect(needsOperator(info)).toBe(true)
  })
  test('a call for attention in another chat marks nothing', () => {
    const info: Info = { threadId: 't1' }
    expect(markAttention(info, 'elsewhere', 500)).toBe(false)
    expect(needsOperator(info)).toBe(false)
  })
  // Guards: deploy day, when no record has lastOperatorMessageAt yet, lighting up every need ever answered.
  test('a record from before lastOperatorMessageAt is answered by its last message from anyone', () => {
    expect(needsOperator({ progress: progress(['pick a name'], 200), lastUserMessageAt: 300 })).toBe(false)
    expect(needsOperator({ progress: progress(['pick a name'], 400), lastUserMessageAt: 300 })).toBe(true)
    // Once the operator has written under this build, only their messages count.
    expect(needsOperator({ progress: progress(['pick a name'], 400), lastUserMessageAt: 500, lastOperatorMessageAt: 300 })).toBe(true)
  })
})

describe('homeStatusRank: what wants the operator, then working, then idle', () => {
  test.each([
    ['needs_you', 0], ['disconnected', 0], ['blocked', 0], ['login_required', 0], ['usage_limit', 0], ['plan_mode', 0], ['resume_prompt', 0], ['unknown_dialog', 0],
    ['working', 1], ['idle', 2],
  ] as const)('%s sorts in group %d', (status, rank) => { expect(homeStatusRank(status)).toBe(rank) })
})

describe('homeStatusAccessory', () => {
  test.each(['disconnected', 'plan_mode', 'resume_prompt', 'unknown_dialog', 'usage_limit', 'login_required'] as const)(
    '%s is an action: no link, a confirm dialog, and the shown state as its value', (status) => {
      const button = homeStatusAccessory(status, 's1', 'https://slack/p1') as { url?: string; value?: string; confirm?: { title: { text: string }; text: { text: string } } }
      expect(button.url).toBeUndefined()
      expect(button.value).toBe(status)
      expect(button.confirm?.title.text.length).toBeLessThanOrEqual(100)
      expect(button.confirm?.text.text.length).toBeLessThanOrEqual(300)
    })

  test('a state the server cannot act on is a plain link', () => {
    const button = homeStatusAccessory('login_required', 's1', 'https://claude.com/oauth', false) as { url?: string; value?: string; confirm?: object }
    expect(button.url).toBe('https://claude.com/oauth')
    expect(button.value).toBeUndefined()
    expect(button.confirm).toBeUndefined()
  })

  test.each(['working', 'blocked', 'needs_you', 'idle'] as const)('%s stays a link to the thread with no value', (status) => {
    const button = homeStatusAccessory(status, 's1', 'https://slack/p1') as { url?: string; value?: string }
    expect(button.url).toBe('https://slack/p1')
    expect(button.value).toBeUndefined()
  })

  test('a link button to the last message, with an action id unique to the session', () => {
    expect(homeStatusAccessory('needs_you', 's1', 'https://slack/p1')).toEqual({
      type: 'button',
      action_id: `${HOME_STATUS_ACTION_PREFIX}s1`,
      text: { type: 'plain_text', text: `●${String.fromCharCode(0x2002)}Needs you`, emoji: true },
      style: 'primary',
      url: 'https://slack/p1',
    })
  })

  test('green for needs you, red for blocked and disconnected, plain otherwise', () => {
    const style = (s: Parameters<typeof homeStatusAccessory>[0]) => (homeStatusAccessory(s, 's1', '') as { style?: string }).style
    expect(style('needs_you')).toBe('primary')
    expect(style('blocked')).toBe('danger')
    expect(style('disconnected')).toBe('danger')
    expect(style('working')).toBeUndefined()
    expect(style('idle')).toBeUndefined()
  })

  test.each([
    ['needs_you', '●'], ['blocked', '■'], ['disconnected', '◌'], ['working', '◑'], ['idle', '○'],
  ] as const)('%s leads with %s and a label', (status, glyph) => {
    const text = (homeStatusAccessory(status, 's1', '') as { text: { text: string } }).text.text
    expect(text.startsWith(glyph + String.fromCharCode(0x2002))).toBe(true)
    expect(text.length).toBeGreaterThan(2)
  })

  test.each([
    ['login_required', 'Login needed'], ['usage_limit', 'Usage limit'], ['plan_mode', 'Plan approval'],
    ['resume_prompt', 'Resume prompt'], ['unknown_dialog', 'Dialog open'],
  ] as const)('stuck on %s shows a red ■ %s', (status, label) => {
    const button = homeStatusAccessory(status, 's1', '') as { text: { text: string }; style?: string }
    expect(button.text.text).toBe(`■${String.fromCharCode(0x2002)}${label}`)
    expect(button.style).toBe('danger')
  })

  test('no url: the button still shows the state but carries no link', () => {
    expect(homeStatusAccessory('working', 's1', '')).not.toHaveProperty('url')
  })
})

describe('Home tab change detection', () => {
  const row = (sessionId: string, status: HomeStatus | null, actionable = false, oauthUrl: string | null = null, url = '') => ({ sessionId, status, actionable, oauthUrl, url }) as Parameters<NonNullable<typeof dashboardTest>['statusKey']>[0][number]

  test('a status change on any shown row changes the key, and row order does not', () => {
    const { statusKey } = dashboardTest!
    const base = statusKey([row('a', 'idle'), row('b', 'working')])
    expect(statusKey([row('a', 'needs_you'), row('b', 'working')])).not.toBe(base)
    expect(statusKey([row('b', 'working'), row('a', 'idle')])).toBe(base)
  })

  test('a button turning from action to link, or changing link, changes the key', () => {
    const { statusKey } = dashboardTest!
    const base = statusKey([row('a', 'login_required', true)])
    expect(statusKey([row('a', 'login_required', false)])).not.toBe(base)
    expect(statusKey([row('a', 'login_required', false, 'https://claude.com/oauth')])).not.toBe(base)
    expect(statusKey([row('a', 'login_required', false, 'https://claude.com/oauth2')])).not.toBe(statusKey([row('a', 'login_required', false, 'https://claude.com/oauth')]))
  })

  test('a new reply moving a row\'s link does not change the key, login rows included', () => {
    const { statusKey } = dashboardTest!
    expect(statusKey([row('a', 'working', false, null, 'https://acme.slack.com/archives/D1/p2?thread_ts=1&cid=D1')])).toBe(statusKey([row('a', 'working', false, null, 'https://acme.slack.com/archives/D1/p1?thread_ts=1&cid=D1')]))
    expect(statusKey([row('a', 'login_required', false, null, 'https://acme.slack.com/archives/D1/p2?thread_ts=1&cid=D1')])).toBe(statusKey([row('a', 'login_required', false, null, 'https://acme.slack.com/archives/D1/p1?thread_ts=1&cid=D1')]))
  })
})

describe('Home tab link consolidation', () => {
  type Row = Parameters<NonNullable<typeof dashboardTest>['buildBoard']>[0][number]
  const slack = (rows: Row[]) => slackHomeBlocks(dashboardTest!.buildBoard(rows, 0, [], { at: 120_000, fits: () => true }))
  const makeRow = (over: Partial<Row>): Row => ({
    name: 'bison',
    sessionId: 's1',
    emoji: '🦬',
    desc: 'consolidate home links',
    lastActive: 0,
    openLines: true,
    status: 'needs_you',
    actionable: false,
    url: 'https://acme.slack.com/archives/D1/p1786503000000100?thread_ts=1786502966.648539&cid=D1',
    oauthUrl: null,
    watches: [],
    contextLinks: [],
    artifacts: [],
    sessionType: 'thread_owner',
    now: 0,
    ...over,
  })

  test('session link and status button share the same message URL', () => {
    const row = makeRow({ status: 'needs_you' })
    const blocks = slack([row])
    // The first section is the board-wide On you.
    const section = blocks.filter(b => b.type === 'section')[1] as { type: 'section'; text: { text: string }; accessory?: { url?: string } }
    expect(section.text.text).toContain(`<${row.url}|${row.name}>`)
    expect(section.accessory?.url).toBe(row.url)
  })

  // Guards: the links section showing beside progress, a long field pushing Slack's limits, a session's `<`/`*` breaking the mrkdwn, a PR the session names
  // linking nowhere, and the watched PRs' CI marks lost under it.
  test('a row with progress shows it in place of its links: clipped, escaped before PRs are linked, then one CI line for its watches', () => {
    const pr = 'https://github.com/o/r/pull/12'
    const row = makeRow({
      progress: { inFlight: `fixing <b> *now* in #12 ${'y'.repeat(150)}`, next: 'merge', needsYou: ['a name'], at: 0 }, now: 120_000,
      watches: [{ prUrl: pr, prNumber: 12, lastCheckStatus: 'failure' }] as any, artifacts: ['https://claude.ai/artifact/x'], contextLinks: ['https://example.com/doc'],
    })
    const context = slack([row]).find(b => b.type === 'context') as { elements: { text: string }[] }
    const lines = context.elements[0]!.text.split('\n')
    expect(lines[0]).toStartWith(`• fixing &lt;b&gt; now in <${pr}|#12> yyy`)
    expect(lines[0]).toEndWith('y… · next: merge')
    expect(lines[0]!.length).toBe('• '.length + 140 - 'fixing <b> *now* in #12 '.length + `fixing &lt;b&gt; now in <${pr}|#12> `.length + ' · next: merge'.length)
    expect(lines.slice(1)).toEqual([`✗ <${pr}|#12>`])
  })

  // Guards: escaping and PR links growing full progress past Slack's 3000 characters for one context element, which fails the whole publish.
  test('progress whose every field is full of escapes and owned PR numbers still fits one context element, the stale flag last', () => {
    const watches = Array.from({ length: 20 }, (_, i) => ({ prUrl: `https://github.com/o/r/pull/${i + 1}`, prNumber: i + 1, lastCheckStatus: 'success' }))
    const field = '&#1 '.repeat(35)
    const row = makeRow({ status: 'working', progress: { inFlight: field, next: field, needsYou: Array(5).fill(field), at: 0 }, now: 3 * 3_600_000, lastActive: 3 * 3_600_000, watches: watches as any })
    const context = slack([row]).find(b => b.type === 'context') as { elements: { text: string }[] }
    const text = context.elements[0]!.text
    expect(text.length).toBeLessThanOrEqual(3000)
    expect(text).toStartWith('• &amp;<https://github.com/o/r/pull/1|#1>')
    expect(text).toEndWith('\n_⚠ progress last updated 3h ago_')
  })

  test('login_required with an OAuth URL overrides only the button URL', () => {
    const row = makeRow({ status: 'login_required', actionable: false, oauthUrl: 'https://claude.com/oauth' })
    const blocks = slack([row])
    // The first section is the board-wide On you.
    const section = blocks.filter(b => b.type === 'section')[1] as { type: 'section'; text: { text: string }; accessory?: { url?: string } }
    expect(section.text.text).toContain(`<${row.url}|${row.name}>`)
    expect(section.accessory?.url).toBe('https://claude.com/oauth')
  })
})

describe('sessionUrl', () => {
  const withMessageUrl = (fn: typeof gateway.getMessageUrl, run: () => void) => {
    const orig = gateway.getMessageUrl
    gateway.getMessageUrl = fn
    try { run() } finally { gateway.getMessageUrl = orig }
  }

  test('uses the latest reply URL when available, falling back to threadUrl or empty string', () => {
    withMessageUrl((threadId, ts) => (ts === 'm1' ? `https://chat/${threadId}/${ts}` : ''), () => {
      expect(sessionUrl({ threadId: 't1', lastReplyId: 'm1', threadUrl: 'https://chat/t1' })).toBe('https://chat/t1/m1')
      expect(sessionUrl({ threadId: 't1', lastReplyId: 'm2', threadUrl: 'https://chat/t1' })).toBe('https://chat/t1')
      expect(sessionUrl({ threadId: 't1', threadUrl: 'https://chat/t1' })).toBe('https://chat/t1')
      expect(sessionUrl({ threadId: 't1' })).toBe('')
    })
  })
})

describe('reply marker', () => {
  test("a reply in the session's thread is its latest reply; one elsewhere is not", () => {
    const info: { threadId: string; lastReplyAt?: number } = { threadId: 't1' }
    expect(markReplied(info, 'other', 100)).toBe(false)
    expect(info.lastReplyAt).toBeUndefined()
    expect(markReplied(info, 't1', 200)).toBe(true)
    expect(info.lastReplyAt).toBe(200)
  })
})

describe('dashboard publish coalescing', () => {
  const setup = () => {
    const runs: boolean[] = []
    const gates: (() => void)[] = []
    const request = dashboardTest!.coalesced(onlyIfStatusChanged => {
      runs.push(onlyIfStatusChanged)
      return new Promise<void>(resolve => gates.push(resolve))
    })
    const finishNext = async () => { gates.shift()!(); await Promise.resolve(); await Promise.resolve() }
    return { runs, request, finishNext }
  }

  test('a full refresh asked for during a status-only publish runs once it ends', async () => {
    const { runs, request, finishNext } = setup()
    const first = request(true)
    void request(false)
    void request(false)
    await finishNext()
    await finishNext()
    await first
    expect(runs).toEqual([true, false])
  })

  test('a status tick during a publish is dropped', async () => {
    const { runs, request, finishNext } = setup()
    const first = request(false)
    void request(true)
    await finishNext()
    await first
    expect(runs).toEqual([false])
  })

  test('a failed publish does not wedge later requests', async () => {
    let calls = 0
    const request = dashboardTest!.coalesced(async () => { calls++; if (calls === 1) throw new Error('boom') })
    const saved = process.stderr.write
    process.stderr.write = (() => true) as any
    try {
      await request(false)
      await request(false)
    } finally { process.stderr.write = saved }
    expect(calls).toBe(2)
  })
})

describe('parseHomeStatusClick', () => {
  const id = `${HOME_STATUS_ACTION_PREFIX}s1`
  test('an allowed user clicking an action button', () => {
    expect(parseHomeStatusClick(id, 'plan_mode', 'U1', ['U1'])).toEqual({ sessionId: 's1', shown: 'plan_mode' })
  })
  test.each([
    ['a link button (no value)', id, undefined, 'U1'],
    ['a user not in allowFrom', id, 'plan_mode', 'U2'],
    ['no user', id, 'plan_mode', undefined],
    ['another action id', 'home:spawn', 'plan_mode', 'U1'],
  ])('ignores %s', (_name, actionId, value, userId) => {
    expect(parseHomeStatusClick(actionId, value, userId, ['U1'])).toBeNull()
  })
})

describe('dashboard buttonTarget', () => {
  const target = (...args: Parameters<NonNullable<typeof dashboardTest>['buttonTarget']>) => dashboardTest!.buttonTarget(...args)
  const login = (loginStage: 'login-blocked' | 'oauth_url', oauthUrl: string | null = null) => ({ kind: 'login_required' as const, planPath: null, loginStage, oauthUrl })
  test('Recover is offered for a thread owner but not a guest', () => {
    expect(target('disconnected', null, 'thread_owner', true).actionable).toBe(true)
    expect(target('disconnected', null, 'thread_guest', true).actionable).toBe(false)
  })
  test('Recover is not offered while the probe sees a stuck screen: that screen has its own fix', () => {
    const resume = { kind: 'resume_prompt' as const, planPath: null, loginStage: null, oauthUrl: null }
    expect(target('disconnected', resume, 'thread_owner', true).actionable).toBe(false)
  })
  test('Recover is not offered right after a daemon restart: bridges are still reconnecting', () => {
    expect(target('disconnected', null, 'thread_owner', false).actionable).toBe(false)
  })
  test('login: blocked is an action, the OAuth URL stage links to the URL', () => {
    expect(target('login_required', login('login-blocked'), 'thread_owner', true)).toEqual({ actionable: true, oauthUrl: null })
    expect(target('login_required', login('oauth_url', 'https://claude.com/oauth'), 'thread_owner', true)).toEqual({ actionable: false, oauthUrl: 'https://claude.com/oauth' })
  })
  test('a Disconnected row never links to an OAuth URL', () => {
    expect(target('disconnected', login('oauth_url', 'https://claude.com/oauth'), 'thread_owner', true).oauthUrl).toBeNull()
  })
  test('a dialog whose Esc ends the session is not an action', () => {
    const dialog = { kind: 'unknown_dialog' as const, planPath: null, loginStage: null, oauthUrl: null, escEndsSession: true }
    expect(target('unknown_dialog', dialog, 'thread_owner', true).actionable).toBe(false)
  })
})

// Guards: a row saying "On you" of a question the operator already answered.
describe('standingProgress', () => {
  const p = (holder?: unknown) => ({ inFlight: 'f', next: 'n', needsYou: [], at: 100, ...(holder ? { holder } : {}) }) as never
  test('a declared "you" ends when the operator answers; the rest of the progress stays', () => {
    expect(standingProgress({ progress: p('you'), lastOperatorMessageAt: 50 })).toMatchObject({ holder: 'you', next: 'n' })
    const answered = standingProgress({ progress: p('you'), lastOperatorMessageAt: 100 })!
    expect(answered).toMatchObject({ next: 'n', at: 100 })
    expect(answered).not.toHaveProperty('holder')
  })
  test('"me", an outside holder and no holder are not the operator\'s to answer: kept as sent', () => {
    for (const h of ['me', { external: 'legal' }, undefined]) { const prog = p(h); expect(standingProgress({ progress: prog, lastOperatorMessageAt: 500 })).toBe(prog) }
    expect(standingProgress({})).toBeUndefined()
  })
})

// Guards: a declared "you" with an empty needs_you leaving the session Idle, out of 🫵 On you and the headline, and unmarked on a folded child.
describe('a declared turn of "you" is a need', () => {
  const prog = (over: Record<string, unknown> = {}) => ({ inFlight: 'f', next: 'sign the form', needsYou: [], at: 100, holder: 'you', ...over }) as never
  test('it waits on the operator until they answer, and not when another holds the turn or needs_you already speaks', () => {
    expect(needsOperator({ progress: prog(), lastOperatorMessageAt: 50 })).toBe(true)
    expect(needsOperator({ progress: prog(), lastOperatorMessageAt: 100 })).toBe(false)
    for (const over of [{ holder: 'me' }, { holder: { external: 'legal' } }, { holder: undefined }, { next: '' }]) expect(needsOperator({ progress: prog(over), lastOperatorMessageAt: 0 })).toBe(false)
    expect(needsOperator({ progress: prog({ needsYou: ['pick one'] }), lastOperatorMessageAt: 50 })).toBe(true)
  })
})
