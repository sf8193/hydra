import { describe, expect, test } from 'bun:test'
import { clearReplied, decisionsByThread, homeStatus, homeStatusRank, needsOperator, parseHomeStatusClick, markAttention, markUserMessaged, markReplied, replyGist, updateReplyGist, standingProgress, type HomeStatusInputs } from '../../infra/home-status.js'
import type { Asked, Entry } from '../../infra/decision-log.js'
import { __test as dashboardTest } from '../../app/dashboard.js'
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
    expect(needsOperator({ progress: progress(['pick a name'], 200), lastOperatorMessageAt: 100 }, [])).toBe(true)
    expect(needsOperator({ progress: progress(['pick a name'], 200) }, [])).toBe(true)
  })
  test('no need named, or no Progress: nothing waits on the operator', () => {
    expect(needsOperator({ progress: progress([], 200) }, [])).toBe(false)
    expect(needsOperator({}, [])).toBe(false)
  })
  test("the operator's message since answers it, until the session names a need again", () => {
    const info: Info = { threadId: 't1', progress: progress(['pick a name'], 200) }
    markUserMessaged(info, true, 300)
    expect(needsOperator(info, [])).toBe(false)
    info.progress = progress(['and a colour'], 400)
    expect(needsOperator(info, [])).toBe(true)
  })
  // Guards: a teammate's message in a listening thread clearing the row while the operator had still not answered.
  test("anyone else's message answers nothing", () => {
    // A record this build makes starts at 0 (doSpawnSession); only an older build's has no mark, and is answered by anyone's, below.
    const info: Info = { threadId: 't1', progress: progress(['pick a name'], 200), lastOperatorMessageAt: 0 }
    markUserMessaged(info, false, 300)
    expect(info.lastUserMessageAt).toBe(300)
    expect(needsOperator(info, [])).toBe(true)
  })
  // Guards: a stalled Codex turn or a silent session, which hydra tells the operator about, showing as plain Idle.
  test("hydra's own call for attention waits on the operator until they write", () => {
    const info: Info = { threadId: 't1' }
    expect(markAttention(info, 't1', 500)).toBe(true)
    expect(needsOperator(info, [])).toBe(true)
    markUserMessaged(info, true, 600)
    expect(needsOperator(info, [])).toBe(false)
  })
  // Guards: a session that recovered by itself still showing Needs you until the operator wrote.
  test('a call for attention ends when the session replies, with no need named', () => {
    const info: Info & { lastReplyAt?: number; lastReplyHeadId?: string } = { threadId: 't1' }
    markAttention(info, 't1', 500)
    markReplied(info, 't1', { headId: 'm1' }, 700)
    expect(needsOperator(info, [])).toBe(false)
  })
  // Guards: a Needs you the session already replied past coming back when that reply is deleted (app/router.ts clears lastReplyAt).
  test('a call for attention the session replied past stays ended when the reply is deleted', () => {
    const info: Info & { lastReplyAt?: number; lastReplyHeadId?: string } = { threadId: 't1' }
    markAttention(info, 't1', 500)
    markReplied(info, 't1', { headId: 'm1' }, 700)
    clearReplied(info, 't1', 'm1')
    expect(info.lastReplyAt).toBeUndefined()
    expect(info.attentionAt).toBeUndefined()
    expect(needsOperator(info, [])).toBe(false)
    // A reply in the same moment is the call itself (markAttention stamps both): it stands.
    markAttention(info, 't1', 900)
    expect(needsOperator(info, [])).toBe(true)
  })
  test('a call for attention in another chat marks nothing', () => {
    const info: Info = { threadId: 't1' }
    expect(markAttention(info, 'elsewhere', 500)).toBe(false)
    expect(needsOperator(info, [])).toBe(false)
  })
  // Guards: deploy day, when no record has lastOperatorMessageAt yet, lighting up every need ever answered.
  test('a record from before lastOperatorMessageAt is answered by its last message from anyone', () => {
    expect(needsOperator({ progress: progress(['pick a name'], 200), lastUserMessageAt: 300 }, [])).toBe(false)
    expect(needsOperator({ progress: progress(['pick a name'], 400), lastUserMessageAt: 300 }, [])).toBe(true)
    // Once the operator has written under this build, only their messages count.
    expect(needsOperator({ progress: progress(['pick a name'], 400), lastUserMessageAt: 500, lastOperatorMessageAt: 300 }, [])).toBe(true)
  })
})

// Guards: two decision cards open about 15 hours on a session whose Progress named no need, its row Idle, nothing on Home showing them.
// Open is openDecisions' alone: asked, not closed (answered, withdrawn, expired, voided), not past expiresAt.
describe('decisionsByThread: the decision cards waiting on the operator, by thread', () => {
  const H = 3_600_000
  const NOW = Date.parse('2026-12-15T12:00:00Z')
  const iso = (ms: number) => new Date(ms).toISOString()
  const ask = (id: string, thread: string, at: number, extra = {}): Entry =>
    ({ event: 'asked', kind: 'ask', id, session: 'kid', thread, messageId: `m-${id}`, question: `Q ${id}?`, options: ['x', 'y'], pick: 'a', at: iso(at), ...extra }) as Entry
  const close = (id: string, how: string): Entry => ({ event: 'closed', id, how, by: 'hydra', evidence: { text: how, at: iso(NOW - H) }, at: iso(NOW - H) }) as Entry
  const ids = (cards: Asked[] | undefined) => cards?.map(a => a.id)

  test('a thread with open cards: each of them, oldest first', () => {
    expect(ids(decisionsByThread([ask('d1', 'T', NOW - 15 * H), ask('d2', 'T', NOW - 2 * H), ask('d3', 'U', NOW - H)], NOW).get('T'))).toEqual(['d1', 'd2'])
  })

  test('a closed, voided or expired card waits on no one', () => {
    const log = [
      ask('answered', 'T', NOW - 9 * H), close('answered', 'tap'),
      ask('voided', 'T', NOW - 8 * H), close('voided', 'voided'),
      ask('expired-written', 'T', NOW - 7 * H), close('expired-written', 'expired'),
      ask('past-expiry', 'T', NOW - 6 * H, { expiresAt: iso(NOW - H) }),
      ask('open', 'T', NOW - 3 * H),
    ]
    expect(ids(decisionsByThread(log, NOW).get('T'))).toEqual(['open'])
    expect(decisionsByThread(log.slice(0, -1), NOW).size).toBe(0)
  })

  test('an act waits on no one', () => {
    const act = { event: 'acted', id: 'a1', session: 'kid', thread: 'T', messageId: 'm-a1', did: 'did it', rule: 'r', at: iso(NOW - H) } as Entry
    expect(decisionsByThread([act], NOW).size).toBe(0)
  })

  test('a session with an open card and no Progress need waits on the operator, whatever it was last told', () => {
    const info = { lastOperatorMessageAt: NOW }
    expect(needsOperator(info, [])).toBe(false)
    expect(needsOperator(info, [ask('d1', 'T', NOW - 15 * H) as Asked])).toBe(true)
  })
})

describe('homeStatusRank: what wants the operator, then working, then idle', () => {
  test.each([
    ['needs_you', 0], ['disconnected', 0], ['blocked', 0], ['login_required', 0], ['usage_limit', 0], ['plan_mode', 0], ['resume_prompt', 0], ['unknown_dialog', 0],
    ['working', 1], ['idle', 2],
  ] as const)('%s sorts in group %d', (status, rank) => { expect(homeStatusRank(status)).toBe(rank) })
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
    const info: { threadId: string; lastReplyAt?: number; lastReplyHeadId?: string; lastReplyGist?: string } = { threadId: 't1' }
    expect(markReplied(info, 'other', { headId: 'm0', text: 'nope' }, 100)).toBe(false)
    expect(info.lastReplyAt).toBeUndefined()
    expect(info.lastReplyHeadId).toBeUndefined()
    expect(info.lastReplyGist).toBeUndefined()
    expect(markReplied(info, 't1', { headId: 'm1', text: '**Shipped** fix' }, 200)).toBe(true)
    expect(info.lastReplyAt).toBe(200)
    expect(info.lastReplyHeadId).toBe('m1')
    expect(info.lastReplyGist).toBe('Shipped fix')
    // A file-only reply keeps headId for a later edit and clears any stale older gist.
    expect(markReplied(info, 't1', { headId: 'm2' }, 300)).toBe(true)
    expect(info.lastReplyHeadId).toBe('m2')
    expect(info.lastReplyGist).toBeUndefined()
    markReplied(info, 't1', { headId: 'm3', text: 'Another reply' }, 400)
    expect(markAttention(info, 't1', 500)).toBe(true)
    expect(info.lastReplyHeadId).toBeUndefined()
    expect(info.lastReplyGist).toBeUndefined()
  })

  // Guards: stale gist surviving an edit of the head chunk, a tail chunk overwriting the gist, or edits leaking from another chat.
  test('updateReplyGist updates or clears only when editing the head message in the session thread', () => {
    const info: { threadId: string; lastReplyHeadId?: string; lastReplyGist?: string } = { threadId: 't1' }
    expect(updateReplyGist(info, 't1', 'm1', 'pre-upgrade')).toBe(false)
    markReplied(info, 't1', { headId: 'm1', text: 'Original' }, 100)
    expect(updateReplyGist(info, 'other', 'm1', 'nope')).toBe(false)
    expect(updateReplyGist(info, 't1', 'm2', 'tail edit')).toBe(false)
    expect(info.lastReplyGist).toBe('Original')
    expect(updateReplyGist(info, 't1', 'm1', '**Updated**')).toBe(true)
    expect(info.lastReplyGist).toBe('Updated')
    expect(updateReplyGist(info, 't1', 'm1', '   ')).toBe(true)
    expect(info.lastReplyGist).toBeUndefined()
  })

  // Guards: deleting the head message failing to clear ReplyMarks, or deleting a non-head, wrong-chat, pre-upgrade, or pre-attention message wiping live reply marks.
  test('clearReplied clears ReplyMarks only when deleting the head message in the session thread', () => {
    type Rec = { threadId: string; lastReplyHeadId?: string; lastReplyAt?: number; lastReplyGist?: string; attentionAt?: number }
    const single: Rec = { threadId: 't1', lastReplyHeadId: 'm1', lastReplyAt: 1, lastReplyGist: 'hi' }
    expect(clearReplied(single, 'other', 'm1')).toBe(false)
    expect(clearReplied(single, 't1', 'm0')).toBe(false)
    expect(clearReplied(single, 't1', 'm1')).toBe(true)
    expect(single).toEqual({ threadId: 't1' })
    // Multi-chunk tail delete leaves live head reply marks intact.
    const multi: Rec = { threadId: 't1', lastReplyHeadId: 'm1', lastReplyAt: 1, lastReplyGist: 'hi' }
    expect(clearReplied(multi, 't1', 'm2')).toBe(false)
    expect(multi).toEqual({ threadId: 't1', lastReplyHeadId: 'm1', lastReplyAt: 1, lastReplyGist: 'hi' })
    // Pre-upgrade record with no lastReplyHeadId leaves lastReplyAt intact.
    const legacy: Rec = { threadId: 't1', lastReplyAt: 1 }
    expect(clearReplied(legacy, 't1', 'm1')).toBe(false)
    expect(legacy).toEqual({ threadId: 't1', lastReplyAt: 1 })
    // Deleting the pre-attention reply after markAttention leaves attention's lastReplyAt intact.
    const attn: Rec = { threadId: 't1' }
    markReplied(attn, 't1', { headId: 'm1', text: 'old' }, 100)
    markAttention(attn, 't1', 200)
    expect(clearReplied(attn, 't1', 'm1')).toBe(false)
    expect(attn).toEqual({ threadId: 't1', lastReplyAt: 200, attentionAt: 200 })
  })
})

// Guards: unread reply gists leaking raw Markdown, blank lead lines, or overlong text onto Home.
describe('replyGist', () => {
  test('extracts a clean first non-empty line, strips markdown, caps length, and returns undefined when empty', () => {
    expect(replyGist('Plain reply')).toBe('Plain reply')
    expect(replyGist('\n\n  First line\nSecond line')).toBe('First line')
    expect(replyGist('See [PR #1452](https://github.com/org/repo/pull/1452) — **merged** with `bun test` and _docs_')).toBe('See PR #1452 — merged with bun test and docs')
    expect(replyGist('See [Wiki](https://en.wikipedia.org/wiki/Foo_(bar))')).toBe('See Wiki')
    expect(replyGist('See [doc](<https://example.com/a b>)')).toBe('See doc')
    expect(replyGist('![diagram](https://example.com/a.png)')).toBe('diagram')
    expect(replyGist('```ts\nconst x = 1\n```')).toBe('const x = 1')
    expect(replyGist('~~old~~ new')).toBe('old new')
    expect(replyGist('⚠️'.repeat(65))!.endsWith('⚠️…')).toBe(true)
    expect(replyGist('## Heading\nBody')).toBe('Heading')
    expect(replyGist('> Quoted `snake_case`\nBody')).toBe('Quoted snake_case')
    expect(replyGist('> \nReal line')).toBe('Real line')
    expect(replyGist('a'.repeat(120))).toBe('a'.repeat(120))
    const capped = replyGist('a'.repeat(125))!
    expect(capped.length).toBe(120)
    expect(capped.endsWith('…')).toBe(true)
    expect(replyGist('word '.repeat(30))!.endsWith(' …')).toBe(false)
    expect(replyGist('')).toBeUndefined()
    expect(replyGist('   \n\t\n  ')).toBeUndefined()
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
    expect(needsOperator({ progress: prog(), lastOperatorMessageAt: 50 }, [])).toBe(true)
    expect(needsOperator({ progress: prog(), lastOperatorMessageAt: 100 }, [])).toBe(false)
    for (const over of [{ holder: 'me' }, { holder: { external: 'legal' } }, { holder: undefined }, { next: '' }]) expect(needsOperator({ progress: prog(over), lastOperatorMessageAt: 0 }, [])).toBe(false)
    expect(needsOperator({ progress: prog({ needsYou: ['pick one'] }), lastOperatorMessageAt: 50 }, [])).toBe(true)
  })
})
