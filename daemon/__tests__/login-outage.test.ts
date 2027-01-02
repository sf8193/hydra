import { describe, it, expect, beforeEach, afterEach } from 'bun:test'
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import {
  _openOutagesForTesting, _resetLoginOutageForTesting, _resetLoginOutageIO, _setLoginOutageIO,
  continueNotice, fallbackNotice, FALLBACK_REPEAT_MS, forgetDelivered, noteDelivered, noteLoginClear, noteLoginExpiring, noteLoginLost, noteLoginRenewedElsewhere, REMOTE_SETTLE_MS, renewLogin, returnToLogin, takeLoginWord,
  type Delivery, type FallbackSession, type SessionRef, type SignInRelaunch, type PausedSession,
} from '../../app/login-outage.js'
import { CLAUDE_LOGIN, detectBlockingState, OAUTH_URL_RE } from '../../engines/claude-blocking.js'
import type { LoginFallback, LoginRenewal } from '../../engines/engine-adapter.js'
import { stillFailedOnLogin } from '../../engines/claude-engine.js'
import { claudeEngine } from '../../sessions/engine-instances.js'
import { readTail } from '../../infra/usage.js'
import type { HostName } from '../../shared/host-protocol.js'
import { loginFailedTurn, readLoginFailedTurn, type LoginFailedTurn } from '../../engines/claude-transcript.js'

// ---------------------------------------------------------------------------
// Fixtures from a real outage (2026-12-03): Claude Code 2.1.335's screens and transcript entries, trimmed.
// ---------------------------------------------------------------------------

const TURN_FAILED_TAIL = `←  discord · operator:  cool get to work!

⏺ Login reached its time limit · Please run /login

⏺ hydra: plugin.json changed — reloaded (modules: hooks/register.ts unchanged)
────────────────────────────────────────────────────────────────────────────────
❯
────────────────────────────────────────────────────────────────────────────────
  ctx: 26%`

const RENEWED_TAIL = `⏺ Login reached its time limit · Please run /login

❯ /login
  ⎿  Login successful
✶ Shimmying… (13s · thinking)
────────────────────────────────────────────────────────────────────────────────
❯
  ctx: 26%`

const MENU_TAIL = `  Login

  Claude Code can be used with your Claude subscription or billed based on API usage through your Console account.

  Select login method:

  ❯ 1. Claude account with subscription · Individual, Team, or Enterprise
    2. Anthropic Console account · API usage billing
    3. 3rd-party platform · Bedrock, Microsoft Foundry, Google Vertex AI

  Esc to cancel`

const URL_TAIL = `  Login

  Browser didn't open? Use the URL below to sign in (c to copy)

  https://claude.ai/oauth/authorize?code=true&client_id=abc&state=xyz

  Paste code here if prompted`

const SUCCESS_TAIL = `  Login

  Logged in as someone@example.com
  ✔ Login successful. Press Enter to continue`

const channelPrompt = (messageId: string) => JSON.stringify({
  type: 'user', isMeta: true, timestamp: '2026-12-03T17:32:10.250Z',
  message: { role: 'user', content: `<channel source="plugin:discord:discord" chat_id="t1" message_id="${messageId}" user="op" ts="2026-12-03T17:32:10.132Z">\ncool get to work!\n</channel>` },
})
const failure = JSON.stringify({
  type: 'assistant', uuid: 'f-1', timestamp: '2026-12-03T17:32:10.343Z', isApiErrorMessage: true, error: 'authentication_failed',
  message: { model: '<synthetic>', role: 'assistant', stop_reason: 'stop_sequence', content: [{ type: 'text', text: 'Login reached its time limit · Please run /login' }] },
})
const toolUse = JSON.stringify({ type: 'assistant', timestamp: '2026-12-03T17:32:05Z', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'x', name: 'Bash', input: {} }] } })
const toolResult = JSON.stringify({ type: 'user', timestamp: '2026-12-03T17:32:06Z', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'x', content: 'ok' }] } })
const answer = JSON.stringify({ type: 'assistant', timestamp: '2026-12-03T17:33:06Z', message: { role: 'assistant', content: [{ type: 'text', text: 'on it' }] } })
const system = JSON.stringify({ type: 'system', subtype: 'informational', timestamp: '2026-12-03T17:32:10.523Z' })
const queueOp = JSON.stringify({ type: 'queue-operation', operation: 'enqueue' })

describe('loginFailedTurn (transcript)', () => {
  it('reads a turn that failed on login right after a channel message: no work, its message id', () => {
    expect(loginFailedTurn([queueOp, channelPrompt('m1'), failure, system, system]))
      .toEqual({ id: 'f-1', at: '2026-12-03T17:32:10.343Z', didWork: false, messageId: 'm1' })
  })

  it('marks a turn that ran a tool before it failed as having done work', () => {
    expect(loginFailedTurn([channelPrompt('m1'), toolUse, toolResult, failure])?.didWork).toBe(true)
  })

  it('a typed or scheduled prompt has no message id', () => {
    const scheduled = JSON.stringify({ type: 'user', isMeta: true, message: { role: 'user', content: 'hourly groom tick' } })
    expect(loginFailedTurn([scheduled, failure])).toEqual({ id: 'f-1', at: '2026-12-03T17:32:10.343Z', didWork: false, messageId: null })
  })

  it('is null once the session answered after the failure (the /login session retries its own turn)', () => {
    expect(loginFailedTurn([channelPrompt('m1'), failure, system, answer])).toBeNull()
  })

  it('a prompt after the failure does not clear it until something answers', () => {
    expect(loginFailedTurn([channelPrompt('m1'), failure, channelPrompt('m2')])?.id).toBe('f-1')
  })

  it('reads further back when the first tail starts inside a long failed turn', () => {
    const lines = [channelPrompt('m1'), toolUse, ...Array.from({ length: 2000 }, () => toolResult), failure]
    const file = lines.join('\n')
    const reads: number[] = []
    const turn = readLoginFailedTurn('t.jsonl', (_p, bytes) => { reads.push(bytes); return file.slice(Math.max(0, file.length - bytes)) })
    expect(turn).toEqual({ id: 'f-1', at: '2026-12-03T17:32:10.343Z', didWork: true, messageId: 'm1' })
    expect(reads.length).toBeGreaterThan(1)
  })

  it('reads a dead token (a fallback that no longer signs in) as a login failure: the entry claude 2.1.346 wrote for a bad token', () => {
    const deadToken = failure.replace('Login reached its time limit · Please run /login', 'Failed to authenticate. API Error: 401 OAuth access token is invalid.')
    expect(loginFailedTurn([channelPrompt('m1'), deadToken])?.id).toBe('f-1')
  })

  it('ignores other API errors (a network failure is not a login)', () => {
    const network = failure.replace('authentication_failed', 'unknown').replace('Login reached its time limit · Please run /login', "API Error: Can't reach the API server")
    expect(loginFailedTurn([channelPrompt('m1'), network])).toBeNull()
  })

  it('skips a partial first line from a tail read and sidechain entries', () => {
    const side = JSON.stringify({ type: 'assistant', isSidechain: true, message: { content: [{ type: 'text', text: 'x' }] } })
    expect(loginFailedTurn(['{"type":"assis', channelPrompt('m1'), failure, side])?.messageId).toBe('m1')
  })
})

describe('a failed turn counts only while the login is still lapsed', () => {
  // The live case: main's turn failed at 17:28:44, another session renewed the login at 17:33 and answered, and main
  // has been idle since. Main must not read as stopped (no alert, no refused handoff or delivery, no keys typed).
  const saved = process.env.CLAUDE_CONFIG_DIR
  let dir = ''
  const entry = (o: object) => JSON.stringify(o) + '\n'
  const failAt = (ts: string, uuid: string) => entry({ type: 'assistant', uuid, timestamp: ts, isApiErrorMessage: true, error: 'authentication_failed', message: { content: [{ type: 'text', text: 'Login reached its time limit · Please run /login' }] } })
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'hydra-login-'))
    process.env.CLAUDE_CONFIG_DIR = dir
    mkdirSync(join(dir, 'projects', '-work'), { recursive: true })
  })
  afterEach(() => {
    if (saved === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = saved
    rmSync(dir, { recursive: true, force: true })
  })

  it('main failed at 17:28, another session answered at 17:33: main is not stopped, by the transcript or its pane', () => {
    const mainPath = join(dir, 'projects', '-work', 'main-1.jsonl')
    const otherPath = join(dir, 'projects', '-work', 'other-1.jsonl')
    writeFileSync(mainPath, channelPrompt('m1') + '\n' + failAt('2026-01-02T17:28:44.000Z', 'main-fail'))
    writeFileSync(otherPath, failAt('2026-01-02T17:32:10.000Z', 'other-fail'))
    const turn = readLoginFailedTurn(mainPath, readTail)
    expect(turn?.at).toBe('2026-01-02T17:28:44.000Z')
    const main = { tmuxName: 'no-such-pane-login-test', claudeSessionId: 'main-1' } as never
    // Before anything answered, the lapse is live: main is stopped.
    expect(stillFailedOnLogin(turn, 1)).toBe(true)
    expect(claudeEngine.detectBlockingState(main, TURN_FAILED_TAIL)?.loginStage).toBe('login-blocked')

    // The other session renewed and answered at 17:33:47; main sat idle, its transcript still ending on the failure.
    appendFileSync(otherPath, entry({ type: 'assistant', timestamp: '2026-01-02T17:33:47.000Z', message: { content: [{ type: 'text', text: 'done' }] } }))
    expect(stillFailedOnLogin(turn, Date.now() + 60_000)).toBe(false)   // past the short reuse of the last "still lapsed"
    // The transcript's verdict overrides the stale error line on main's pane.
    expect(claudeEngine.detectBlockingState(main, TURN_FAILED_TAIL)).toBeNull()
  })

  it('an answer from before the failure, or another failure after it, does not count as the login coming back', () => {
    const mainPath = join(dir, 'projects', '-work', 'main-2.jsonl')
    writeFileSync(mainPath, entry({ type: 'assistant', timestamp: '2026-01-03T09:00:00.000Z', message: { content: [{ type: 'text', text: 'earlier' }] } }) + failAt('2026-01-03T10:00:00.000Z', 'f2'))
    writeFileSync(join(dir, 'projects', '-work', 'other-2.jsonl'), failAt('2026-01-03T10:05:00.000Z', 'f3'))
    expect(stillFailedOnLogin(readLoginFailedTurn(mainPath, readTail), 1)).toBe(true)
  })
})

describe('detectBlockingState: a turn that failed on login', () => {
  it('detects the new wording under a live prompt (the old gate called it stale)', () => {
    expect(detectBlockingState(TURN_FAILED_TAIL)).toEqual({ kind: 'login_required', planPath: null, loginStage: 'login-blocked', oauthUrl: null })
  })

  it("detects a dead token's failed turn on the screen too (no transcript to say so)", () => {
    expect(detectBlockingState('⏺ Failed to authenticate. API Error: 401 OAuth access token is invalid.\n\n────\n❯\n────\n  ctx: 4%')?.loginStage).toBe('login-blocked')
    expect(detectBlockingState('⏺ Failed to authenticate. API Error: 500 Internal server error\n❯\n  ctx: 4%')).toBeNull()
  })

  it('does not detect it once /login succeeded under it', () => {
    expect(detectBlockingState(RENEWED_TAIL)).toBeNull()
  })

  it('does not read a session quoting the error in prose as the error itself', () => {
    expect(detectBlockingState('⏺ The pane showed "Login reached its time limit" earlier.\n❯\n  ctx: 3%')).toBeNull()
    expect(detectBlockingState('  the line was: Login reached its time limit · Please run /login\n❯\n  ctx: 3%')).toBeNull()
  })

  it("the transcript's verdict wins over the pane in both directions", () => {
    expect(detectBlockingState(TURN_FAILED_TAIL, { turnFailedOnLogin: false })).toBeNull()
    expect(detectBlockingState('all good\n❯\n  ctx: 3%', { turnFailedOnLogin: true })?.loginStage).toBe('login-blocked')
  })

  it('a later login screen still reads as its own stage, not as the failed turn', () => {
    expect(detectBlockingState(SUCCESS_TAIL, { turnFailedOnLogin: true })?.loginStage).toBe('success')
    expect(detectBlockingState(URL_TAIL, { turnFailedOnLogin: true })?.loginStage).toBe('oauth_url')
  })

  it('reads the claude.ai sign-in URL as well as the older claude.com one', () => {
    expect(URL_TAIL.match(OAUTH_URL_RE)?.[0]).toBe('https://claude.ai/oauth/authorize?code=true&client_id=abc&state=xyz')
    expect('https://claude.com/cai/oauth/authorize?code=1'.match(OAUTH_URL_RE)?.[0]).toBe('https://claude.com/cai/oauth/authorize?code=1')
  })
})

// ---------------------------------------------------------------------------
// The outage
// ---------------------------------------------------------------------------

const MAIN = 'main-channel'
const sent: Array<{ channelId: string; text: string }> = []
const edits: Array<{ channelId: string; messageId: string; text: string }> = []
const keys: Array<{ tmuxName: string; keys: string }> = []
const idle = new Map<string, number | number[]>()   // seconds quiet; 60 unless set; a list is read in turn, its last value stays
const redelivered: Array<{ sessionId: string; delivery: Delivery }> = []
const notified: Array<{ sessionId: string; chatId: string; text: string }> = []
const cleared: string[] = []
const panes = new Map<string, string[]>()     // each read takes the next screen; the last one stays
const failed = new Map<string, LoginFailedTurn | null>()
const sessions = new Map<string, any>()

/** The latest alert in main, as last edited. */
function alert(): string {
  const i = sent.findLastIndex(m => m.channelId === MAIN)
  return edits.filter(e => e.messageId === `id-${i + 1}`).at(-1)?.text ?? sent[i]?.text ?? ''
}

function paused(tmuxName: string, sessionId: string, threadId: string, isMain = false, login: LoginRenewal = CLAUDE_LOGIN): PausedSession {
  return { tmuxName, sessionId, threadId, isMain, login, lostTurn: () => failed.get(tmuxName) ?? null }
}
function addSession(tmuxName: string, sessionId: string, threadId: string, login: LoginRenewal = CLAUDE_LOGIN): PausedSession {
  sessions.set(tmuxName, { tmuxName, sessionId, threadId })
  return paused(tmuxName, sessionId, threadId, false, login)
}
const MAIN_PAUSED = () => paused('discord-byte', 'main', MAIN, true)
const CONTINUE = continueNotice('Claude')
const outageOpen = () => _openOutagesForTesting() > 0

beforeEach(() => {
  for (const a of [sent, edits, keys, redelivered, notified, cleared] as unknown[][]) a.length = 0
  idle.clear()
  panes.clear(); failed.clear(); sessions.clear()
  _resetLoginOutageForTesting()
  let now = 1_000_000
  _setLoginOutageIO({
    capturePaneTail: async (name) => { const q = panes.get(name); if (!q?.length) return null; return q.length > 1 ? q.shift()! : q[0] },
    sendKeys: async (name, ...k) => { keys.push({ tmuxName: name, keys: k.join(' ') }); return true },
    idleSeconds: async (name) => { const v = idle.get(name); return Array.isArray(v) ? (v.length > 1 ? v.shift()! : v[0]) : v ?? 60 },
    send: async (channelId, text) => { sent.push({ channelId, text }); return [`id-${sent.length}`] },
    edit: async (channelId, messageId, text) => { edits.push({ channelId, messageId, text }) },
    findSession: (name) => sessions.get(name),
    loginFailedTurn: (p) => failed.get(p.tmuxName) ?? null,
    redeliver: (sessionId, delivery) => { redelivered.push({ sessionId, delivery }) },
    notify: (sessionId, chatId, text) => { notified.push({ sessionId, chatId, text }) },
    clearPendingReply: (sessionId) => { cleared.push(sessionId) },
    operator: () => 'op-1',
    defaultChannel: () => MAIN,
    sleep: async () => {},
    now: () => now += 1_000,
  })
})

afterEach(() => { _resetLoginOutageIO(); _resetLoginOutageForTesting() })

describe('login outage', () => {
  // Guards: one machine's lapse or renewal taken for another's, or a /login typed into a session whose login is not the one that lapsed.
  describe('each machine has its own login', () => {
    const MINI2 = 'mini2' as HostName
    const onMini2 = (tmuxName: string, sessionId: string, threadId: string): PausedSession => {
      const p = addSession(tmuxName, sessionId, threadId)
      sessions.set(tmuxName, { ...sessions.get(tmuxName), host: MINI2 })
      return { ...p, host: MINI2 }
    }
    it('a lapse on each: two alerts, the other machine named; a renewal by hand there recovers only its sessions', async () => {
      await noteLoginLost(addSession('vale', 's1', 't1'))
      await noteLoginLost(onMini2('fern', 's2', 't2'))
      await noteLoginLost(onMini2('moss', 's3', 't3'))
      expect(sent.map(m => m.text.split('\n')[0])).toEqual(['> 🔑 <@op-1> Claude login expired · paused: **vale**', '> 🔑 <@op-1> Claude login on mini2 expired · paused: **fern**'])
      expect(alert()).toContain('paused: **fern**, **moss**')
      expect(await noteLoginRenewedElsewhere('fern', CLAUDE_LOGIN, MINI2)).toBe(true)
      expect(notified.map(n => n.sessionId)).toEqual(['s3'])
      expect(alert()).toContain('Claude login on mini2 renewed (in **fern**)')
      expect(_openOutagesForTesting()).toBe(1)
      expect(await noteLoginRenewedElsewhere('fern', CLAUDE_LOGIN, MINI2)).toBe(false)
    })
    it('"login" renews every open one, each in a session of its own machine', async () => {
      await noteLoginLost(addSession('vale', 's1', 't1'))
      await noteLoginLost(onMini2('fern', 's2', 't2'))
      for (const n of ['vale', 'fern']) panes.set(n, [TURN_FAILED_TAIL, SUCCESS_TAIL])
      const reacted = Promise.withResolvers<string>()
      expect(takeLoginWord(MAIN, 'login', reacted.resolve)).toBe(true)
      expect(await reacted.promise).toBe('✅')
      expect(keys.filter(k => k.keys.startsWith('/login')).map(k => k.tmuxName).sort()).toEqual(['fern', 'vale'])
      expect(outageOpen()).toBe(false)
    })
    it('a warning on each: one does not silence the other', async () => {
      await noteLoginExpiring('vale', CLAUDE_LOGIN)
      onMini2('fern', 's2', 't2')
      await noteLoginExpiring('fern', CLAUDE_LOGIN, MINI2)
      await noteLoginExpiring('fern', CLAUDE_LOGIN, MINI2)
      expect(sent).toHaveLength(2)
      expect(alert()).toContain('Claude login on mini2 expires soon (seen in **fern**)')
    })
    it('a name that now belongs to a session here, or to none, gets no keys for the other machine\'s login', async () => {
      await noteLoginLost(onMini2('fern', 's2', 't2'))
      await noteLoginLost(onMini2('moss', 's3', 't3'))
      for (const n of ['fern', 'moss']) panes.set(n, [TURN_FAILED_TAIL, SUCCESS_TAIL])
      addSession('fern', 's9', 't9')   // ended there, its name taken here
      sessions.delete('moss')
      expect(await renewLogin(CLAUDE_LOGIN, MINI2)).toBe(false)
      expect(keys).toEqual([])
    })
    it('a /login does not replace an API key: none is typed into a session on one, and "login" goes to main as any message does', async () => {
      await noteLoginLost({ ...addSession('vale', 's1', 't1'), signInVia: 'api-key' })
      panes.set('vale', [TURN_FAILED_TAIL, SUCCESS_TAIL])
      expect(await renewLogin(CLAUDE_LOGIN)).toBe(false)
      expect(takeLoginWord(MAIN, 'login', () => {})).toBe(false)
      expect(keys).toEqual([])
    })
    it('a stopped session whose name was taken on another machine is not recovered there', async () => {
      await noteLoginLost(onMini2('fern', 's2', 't2'))
      await noteLoginLost(onMini2('moss', 's3', 't3'))
      addSession('moss', 's9', 't9')
      panes.set('moss', [MENU_TAIL])
      await noteLoginRenewedElsewhere('fern', CLAUDE_LOGIN, MINI2)
      expect([keys, notified]).toEqual([[], []])
    })
    it('nor is the session renewed in, when its name was taken before its retry is checked', async () => {
      await noteLoginLost(onMini2('fern', 's2', 't2'))
      failed.set('fern', { id: 'x', at: null, didWork: false, messageId: null })
      addSession('fern', 's9', 't9')
      await noteLoginRenewedElsewhere('fern', CLAUDE_LOGIN, MINI2)
      await new Promise(r => setTimeout(r, 0))
      expect(notified).toEqual([])
    })
    it('a login and an API key that fail on one machine are two outages: each alert, answer and recovery is its own', async () => {
      await noteLoginLost({ ...addSession('comet', 's1', 't1'), signInVia: 'api-key' })
      await noteLoginLost({ ...addSession('cedar', 's2', 't2'), signInVia: 'api-key' })
      await noteLoginLost(addSession('vale', 's3', 't3'))
      expect(sent).toHaveLength(2)
      expect(alert()).toContain('Claude login expired · paused: **vale**')
      noteLoginClear('comet')   // the key works there: says nothing of the login, nor of cedar
      await new Promise(r => setTimeout(r, 0))
      expect(notified).toEqual([])
      expect(edits.at(-1)).toMatchObject({ messageId: 'id-1', text: expect.stringContaining('paused: **cedar**') })
      for (const n of ['cedar', 'vale']) panes.set(n, [TURN_FAILED_TAIL, SUCCESS_TAIL])
      expect(await renewLogin()).toBe(true)
      expect(keys.filter(k => k.keys.startsWith('/login')).map(k => k.tmuxName)).toEqual(['vale'])
      noteLoginClear('cedar')
      await new Promise(r => setTimeout(r, 0))
      expect(edits.at(-1)!.text).toBe('> ✅ Claude: no session is stopped on the API key now')
      expect(outageOpen()).toBe(false)
      expect(notified).toEqual([])
    })
    it('a name taken here since: its clear screen does not end the other machine\'s outage, and its own failure is not one already handled', async () => {
      await noteLoginLost(onMini2('fern', 's2', 't2'))
      await noteLoginLost(onMini2('moss', 's3', 't3'))
      noteLoginClear('fern')
      expect(notified).toEqual([])
      expect(outageOpen()).toBe(true)
      noteLoginClear('fern', MINI2)   // the real one: mini2's login is back
      await new Promise(r => setTimeout(r, 0))
      expect(notified.map(n => n.sessionId)).toEqual(['s3'])
      await noteLoginLost(addSession('moss', 's9', 't9'))
      expect(alert()).toContain('Claude login expired · paused: **moss**')
    })
  })

  it('one alert in main for every paused session: later ones are added by editing it', async () => {
    await noteLoginLost(addSession('vale', 's1', 't1'))
    await noteLoginLost(addSession('comet', 's2', 't2'))
    await noteLoginLost(addSession('comet', 's2', 't2'))   // seen again on the next probe
    expect(sent).toHaveLength(1)
    expect(sent[0].channelId).toBe(MAIN)
    expect(sent[0].text).toContain('<@op-1>')
    expect(alert()).toContain('paused: **vale**, **comet**')
    expect(alert()).toContain('Reply `login` here')
    // The alert stands in for the reply guard's relay of the error line.
    expect(cleared).toEqual(['s1', 's2'])
  })

  it('"login" in main renews in one session and recovers the rest; nothing runs twice', async () => {
    await noteLoginLost(addSession('vale', 's1', 't1'))
    await noteLoginLost(addSession('comet', 's2', 't2'))
    await noteLoginLost(addSession('cedar', 's3', 't3'))
    // comet's lost turn did no work and answered the message hydra delivered: re-sent.
    noteDelivered('s2', { content: 'hello', meta: { chat_id: 't2', message_id: 'm2' } })
    failed.set('comet', { id: 'x', at: null, didWork: false, messageId: 'm2' })
    // cedar's had run a tool: it is told, in-session, to continue instead.
    noteDelivered('s3', { content: 'do it', meta: { chat_id: 't3', message_id: 'm3' } })
    failed.set('cedar', { id: 'x', at: null, didWork: true, messageId: 'm3' })
    panes.set('vale', [TURN_FAILED_TAIL, MENU_TAIL, URL_TAIL, SUCCESS_TAIL, RENEWED_TAIL])

    expect(takeLoginWord('some-thread', 'login', () => {})).toBe(false)
    expect(takeLoginWord(MAIN, 'log me in', () => {})).toBe(false)
    const reacted: string[] = []
    expect(takeLoginWord(MAIN, ' Login ', e => reacted.push(e))).toBe(true)
    await new Promise(r => setTimeout(r, 20))

    expect(keys).toEqual([
      { tmuxName: 'vale', keys: '/login Enter' },   // into the first paused session
      { tmuxName: 'vale', keys: 'Enter' },          // the login method Claude has selected
      { tmuxName: 'vale', keys: 'Enter' },          // "Login successful. Press Enter to continue"
    ])
    expect(edits.some(e => e.text.includes("Browser didn't open? https://claude.ai/oauth/authorize?code=true"))).toBe(true)
    // vale retries its own turn once logged in: hydra re-sends nothing to it.
    expect(redelivered).toEqual([{ sessionId: 's2', delivery: { content: 'hello', meta: { chat_id: 't2', message_id: 'm2' } } }])
    expect(notified).toEqual([{ sessionId: 's3', chatId: 't3', text: CONTINUE }])
    expect(sent.some(m => m.channelId !== MAIN)).toBe(false)
    expect(alert()).toBe('> ✅ Claude login renewed (in **vale**) · re-sent to **comet** · told **cedar** to continue')
    expect(reacted).toEqual(['✅'])
    expect(outageOpen()).toBe(false)
  })

  it('a message other than the lost one is not re-sent: the session is told to continue', async () => {
    await noteLoginLost(addSession('vale', 's1', 't1'))
    await noteLoginLost(addSession('comet', 's2', 't2'))
    noteDelivered('s2', { content: 'newer', meta: { chat_id: 't2', message_id: 'm9' } })
    failed.set('comet', { id: 'x', at: null, didWork: false, messageId: 'm2' })
    panes.set('vale', [TURN_FAILED_TAIL, SUCCESS_TAIL])
    expect(await renewLogin()).toBe(true)
    expect(redelivered).toHaveLength(0)
    expect(notified.map(n => n.sessionId)).toEqual(['s2'])
  })

  it("a spawn whose first turn was lost is told to continue, never handed its kickoff twice", async () => {
    await noteLoginLost(addSession('vale', 's1', 't1'))
    const comet = addSession('comet', 's2', 't2')
    sessions.get('comet').spawnPrompt = 'You are comet.'
    await noteLoginLost(comet)
    failed.set('comet', { id: 'x', at: null, didWork: true, messageId: null })
    panes.set('vale', [TURN_FAILED_TAIL, SUCCESS_TAIL])
    expect(await renewLogin()).toBe(true)
    expect(notified.map(n => n.sessionId)).toEqual(['s2'])
  })

  it('a lapse during a renewal started from the early warning: that renewal times out, and the next try still runs', async () => {
    await noteLoginExpiring('vale', CLAUDE_LOGIN)
    panes.set('vale', [TURN_FAILED_TAIL, URL_TAIL])
    const run = renewLogin()
    await noteLoginLost(addSession('comet', 's2', 't2'))   // a turn fails while the renewal runs
    expect(await run).toBe(false)
    panes.set('vale', [URL_TAIL, SUCCESS_TAIL])
    expect(await renewLogin()).toBe(true)
  })

  it('a renewal it started that times out backs out of the login screen, and a retry does not type /login again', async () => {
    await noteLoginLost(addSession('vale', 's1', 't1'))
    panes.set('vale', [TURN_FAILED_TAIL, URL_TAIL])
    expect(await renewLogin()).toBe(false)
    expect(keys.at(-1)).toEqual({ tmuxName: 'vale', keys: 'Escape' })
    keys.length = 0
    panes.set('vale', [URL_TAIL, SUCCESS_TAIL])
    expect(await renewLogin()).toBe(true)
    expect(keys.some(k => k.keys.includes('/login'))).toBe(false)
  })

  it('a login screen hydra did not open is never backed out of', async () => {
    await noteLoginLost(addSession('vale', 's1', 't1'))
    panes.set('vale', [URL_TAIL])
    expect(await renewLogin()).toBe(false)
    expect(keys).toHaveLength(0)
  })

  it('never types into a working session: picks an idle one, or says none is ready', async () => {
    await noteLoginLost(addSession('vale', 's1', 't1'))
    await noteLoginLost(addSession('comet', 's2', 't2'))
    idle.set('vale', 3)
    panes.set('comet', [TURN_FAILED_TAIL, SUCCESS_TAIL])
    panes.set('vale', [TURN_FAILED_TAIL])
    expect(await renewLogin()).toBe(true)
    expect(keys[0]).toEqual({ tmuxName: 'comet', keys: '/login Enter' })

    _resetLoginOutageForTesting()
    for (const a of [keys, sent, edits] as unknown[][]) a.length = 0
    await noteLoginLost(addSession('vale', 's1', 't1'))
    expect(await renewLogin()).toBe(false)
    expect(keys).toHaveLength(0)
    expect(alert()).toContain('No stopped session has been idle')
  })

  it('login-screen text in scrollback is not the login screen: a working session gets no keys at all', async () => {
    // The early warning's session is working (idle 0 s); 30 lines up it shows an old method menu, under a live prompt.
    const scrollback = [MENU_TAIL, ...Array.from({ length: 30 }, (_, i) => `line ${i}`), '❯', '  ctx: 12%'].join('\n')
    await noteLoginExpiring('x', CLAUDE_LOGIN)
    idle.set('x', 0)
    panes.set('x', [scrollback])
    expect(await renewLogin()).toBe(false)
    expect(keys).toHaveLength(0)
    // Quiet, the same screen is a ready prompt: /login is typed, never a bare Enter into the old menu.
    idle.set('x', 60)
    panes.set('x', [scrollback, scrollback])
    expect(await renewLogin()).toBe(false)   // nothing ever signs in here
    expect(keys).toEqual([{ tmuxName: 'x', keys: '/login Enter' }])   // and no Escape: the screen is not a login screen
  })

  it('a stopped session that reads clear again closes the alert and recovers the rest', async () => {
    await noteLoginLost(addSession('vale', 's1', 't1'))
    await noteLoginLost(addSession('comet', 's2', 't2'))
    failed.set('comet', { id: 'x', at: null, didWork: true, messageId: null })
    noteLoginClear('vale')
    await new Promise(r => setTimeout(r, 10))
    expect(outageOpen()).toBe(false)
    expect(notified.map(n => n.sessionId)).toEqual(['s2'])
  })

  it('a paused session with no failure on record is still told to continue: none is left waiting', async () => {
    await noteLoginLost(addSession('vale', 's1', 't1'))
    await noteLoginLost(addSession('comet', 's2', 't2'))
    panes.set('vale', [TURN_FAILED_TAIL, SUCCESS_TAIL])
    expect(await renewLogin()).toBe(true)
    expect(notified.map(n => n.sessionId)).toEqual(['s2'])
    expect(alert()).toBe('> ✅ Claude login renewed (in **vale**) · told **comet** to continue')
  })

  it('main paused but renewed elsewhere gets its lost turn back by the same rule as any session', async () => {
    noteDelivered('main', { content: 'hi', meta: { chat_id: MAIN, message_id: 'm7' } })
    failed.set('discord-byte', { id: 'x', at: null, didWork: false, messageId: 'm7' })
    await noteLoginLost(MAIN_PAUSED())
    await noteLoginRenewedElsewhere('vale', CLAUDE_LOGIN)
    expect(redelivered.map(r => r.sessionId)).toEqual(['main'])
  })

  it('main is the one renewed when it is paused', async () => {
    await noteLoginLost(addSession('vale', 's1', 't1'))
    await noteLoginLost(MAIN_PAUSED())
    panes.set('discord-byte', [TURN_FAILED_TAIL, SUCCESS_TAIL])
    expect(await renewLogin()).toBe(true)
    expect(keys[0]).toEqual({ tmuxName: 'discord-byte', keys: '/login Enter' })
  })

  it('the session renewed in is checked: still on its failure once quiet, it is recovered like the others', async () => {
    await noteLoginLost(addSession('vale', 's1', 't1'))
    noteDelivered('s1', { content: 'hi', meta: { chat_id: 't1', message_id: 'm1' } })
    failed.set('vale', { id: 'f', at: null, didWork: false, messageId: 'm1' })
    panes.set('vale', [TURN_FAILED_TAIL, SUCCESS_TAIL])
    expect(await renewLogin()).toBe(true)
    await new Promise(r => setTimeout(r, 10))
    expect(redelivered.map(r => r.sessionId)).toEqual(['s1'])
    expect(alert()).toBe('> ✅ Claude login renewed (in **vale**) · re-sent to **vale**')
  })

  it('the session renewed in that retried (answered, or busy retrying) gets nothing', async () => {
    await noteLoginLost(addSession('vale', 's1', 't1'))
    await noteLoginLost(addSession('comet', 's2', 't2'))
    failed.set('vale', { id: 'f', at: null, didWork: false, messageId: null })
    failed.set('comet', { id: 'g', at: null, didWork: true, messageId: null })
    idle.set('vale', [60, 0])   // quiet when chosen, then working: it is retrying its turn
    panes.set('vale', [SUCCESS_TAIL])
    expect(await renewLogin()).toBe(true)
    await new Promise(r => setTimeout(r, 10))
    expect(notified.map(n => n.sessionId)).toEqual(['s2'])
    expect(redelivered).toHaveLength(0)
  })

  it('a session left on an older login screen is backed out of it and told; one that stays there is named', async () => {
    await noteLoginLost(addSession('vale', 's1', 't1'))
    await noteLoginLost(addSession('comet', 's2', 't2'))
    await noteLoginLost(addSession('cedar', 's3', 't3'))
    panes.set('comet', [MENU_TAIL, '❯\n  ctx: 4%'])   // Escape closes its menu
    panes.set('cedar', [MENU_TAIL, MENU_TAIL])        // its menu stays
    panes.set('vale', [TURN_FAILED_TAIL, SUCCESS_TAIL])
    expect(await renewLogin()).toBe(true)
    expect(keys.filter(k => k.keys === 'Escape').map(k => k.tmuxName)).toEqual(['comet', 'cedar'])
    expect(notified.map(n => n.sessionId)).toEqual(['s2'])
    expect(alert()).toBe('> ✅ Claude login renewed (in **vale**) · told **comet** to continue · still on the login screen, needs a hand: **cedar** (`tmux attach -t cedar`)')
  })

  it('a sign-in that never finishes says so on the alert and can be tried again', async () => {
    await noteLoginLost(addSession('vale', 's1', 't1'))
    panes.set('vale', [TURN_FAILED_TAIL, URL_TAIL])
    expect(await renewLogin()).toBe(false)
    expect(alert()).toContain('Sign-in did not finish within 10 minutes')
    expect(alert()).toContain('Reply `login` to try again')
    expect(outageOpen()).toBe(true)
  })

  it('a login finished by hand in another pane recovers the paused sessions too', async () => {
    await noteLoginLost(addSession('vale', 's1', 't1'))
    noteDelivered('s1', { content: 'hi', meta: { chat_id: 't1', message_id: 'm1' } })
    failed.set('vale', { id: 'x', at: null, didWork: false, messageId: 'm1' })
    expect(await noteLoginRenewedElsewhere('cedar', CLAUDE_LOGIN)).toBe(true)
    expect(redelivered.map(r => r.sessionId)).toEqual(['s1'])
    expect(alert()).toContain('renewed (in **cedar**) · re-sent to **vale**')
  })

  it('the early warning is told once a day, and renewing from it needs no paused session', async () => {
    await noteLoginExpiring('vale', CLAUDE_LOGIN)
    await noteLoginExpiring('vale', CLAUDE_LOGIN)
    await noteLoginExpiring('comet', CLAUDE_LOGIN)
    expect(sent).toHaveLength(1)
    expect(alert()).toContain('expires soon (seen in **vale**)')
    panes.set('vale', ['❯\n  ⚠️ Your login expires in 1 day · run /login to renew', SUCCESS_TAIL])
    expect(await renewLogin()).toBe(true)
    expect(keys[0]).toEqual({ tmuxName: 'vale', keys: '/login Enter' })
    expect(alert()).toBe('> ✅ Claude login renewed (in **vale**)')
  })

  it('the early warning closes when it is gone (renewed by hand), and frees "login" and the next warning', async () => {
    await noteLoginExpiring('vale', CLAUDE_LOGIN)
    noteLoginClear('vale')
    await new Promise(r => setTimeout(r, 10))
    expect(outageOpen()).toBe(false)
    expect(alert()).toBe('> ✅ Claude login renewed (the warning in **vale** is gone)')
    expect(takeLoginWord(MAIN, 'login', () => {})).toBe(false)
  })

  it('a real lapse after the early warning is a new post that pings; the warning points to it', async () => {
    await noteLoginExpiring('vale', CLAUDE_LOGIN)
    await noteLoginLost(addSession('comet', 's2', 't2'))
    expect(sent).toHaveLength(2)
    expect(sent[1].text).toContain('<@op-1> Claude login expired · paused: **comet**')
    expect(edits).toEqual([{ channelId: MAIN, messageId: 'id-1', text: '> Claude login expired: see below.' }])
  })

  it('outages are kept per engine: renewing one engine never touches another engine\'s sessions', async () => {
    const OTHER: LoginRenewal = { ...CLAUDE_LOGIN, name: 'Other', keys: ['/auth', 'Enter'] }
    await noteLoginLost(addSession('orbit', 's9', 't9', OTHER))   // the other engine's outage opens first
    await noteLoginLost(addSession('vale', 's1', 't1'))
    expect(sent).toHaveLength(2)
    expect(sent[0].text).toContain('Other login expired · paused: **orbit**')
    expect(sent[1].text).toContain('Claude login expired · paused: **vale**')
    panes.set('vale', [TURN_FAILED_TAIL, SUCCESS_TAIL])
    expect(await renewLogin(CLAUDE_LOGIN)).toBe(true)
    expect(keys.every(k => k.tmuxName === 'vale')).toBe(true)
    expect(notified).toHaveLength(0)
    expect(_openOutagesForTesting()).toBe(1)
  })

  it('after a renewal, a session still ending on the old failure is not a new outage; a new failure is', async () => {
    await noteLoginLost(addSession('vale', 's1', 't1'))
    await noteLoginLost(addSession('comet', 's2', 't2'))
    failed.set('comet', { id: 'old', at: null, didWork: true, messageId: 'm2' })
    panes.set('vale', [TURN_FAILED_TAIL, SUCCESS_TAIL])
    expect(await renewLogin()).toBe(true)
    sent.length = 0; edits.length = 0
    await noteLoginLost(paused('comet', 's2', 't2'))
    expect(sent).toHaveLength(0)
    expect(outageOpen()).toBe(false)
    failed.set('comet', { id: 'new', at: null, didWork: false, messageId: 'm3' })
    await noteLoginLost(paused('comet', 's2', 't2'))
    expect(alert()).toContain('paused: **comet**')
  })

  it('a session without a record stays handled until the probe sees it clear', async () => {
    await noteLoginLost(MAIN_PAUSED())
    panes.set('discord-byte', [TURN_FAILED_TAIL, SUCCESS_TAIL])
    expect(await renewLogin()).toBe(true)
    sent.length = 0; edits.length = 0
    await noteLoginLost(MAIN_PAUSED())
    expect(sent).toHaveLength(0)
    noteLoginClear('discord-byte')
    await noteLoginLost(MAIN_PAUSED())
    expect(sent).toHaveLength(1)
  })

  it('sessions reported at the same time still share one alert', async () => {
    await Promise.all([noteLoginLost(addSession('vale', 's1', 't1')), noteLoginLost(addSession('comet', 's2', 't2'))])
    expect(sent).toHaveLength(1)
    expect(alert()).toContain('paused: **vale**, **comet**')
  })

  it('a long paused list is capped, so the alert stays within one message', async () => {
    for (let i = 0; i < 15; i++) await noteLoginLost(addSession(`s${i}`, `id${i}`, `t${i}`))
    expect(alert()).toContain('**s11** and 3 more')
    expect(alert()).not.toContain('**s12**')
  })

  it('a session that ended forgets its last delivery: it is never re-sent from a stale record', async () => {
    await noteLoginLost(addSession('vale', 's1', 't1'))
    await noteLoginLost(addSession('comet', 's2', 't2'))
    noteDelivered('s2', { content: 'hello', meta: { chat_id: 't2', message_id: 'm2' } })
    forgetDelivered('s2')
    failed.set('comet', { id: 'x', at: null, didWork: false, messageId: 'm2' })
    panes.set('vale', [TURN_FAILED_TAIL, SUCCESS_TAIL])
    expect(await renewLogin()).toBe(true)
    expect(redelivered).toHaveLength(0)
    expect(notified.map(n => n.sessionId)).toEqual(['s2'])
  })

  it('without an alert, "login" in main is an ordinary message', () => {
    expect(takeLoginWord(MAIN, 'login', () => {})).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// The fallback sign-in (docs/claude-token.md): a stopped session is relaunched onto it, not held for a renewal
// ---------------------------------------------------------------------------

describe('login outage with a fallback sign-in', () => {
  let lapses = 0
  let loginBack = false
  const fallback: LoginFallback = { loginLapsed: async () => { lapses++ }, loginBack: async () => loginBack, goesWithout: 'claude.ai connectors and Remote Control' }
  const relaunched: string[] = []
  const ontos: string[] = []
  let outcome: (p: SessionRef, onto: string) => SignInRelaunch | Promise<SignInRelaunch> = p => ({ ok: true, method: 'resumed', sessionId: `${p.sessionId}-new`, tmuxName: p.tmuxName })
  let clock = 5_000_000
  // The records whose launch took the fallback, by thread, as the registry holds them: a relaunch writes its new session's.
  const onIt = new Map<string, FallbackSession>()
  const launchedOnFallback = (tmuxName: string, sessionId: string, threadId: string) => onIt.set(threadId, { tmuxName, sessionId, threadId, login: CLAUDE_LOGIN, fallback })
  const withFallback = (p: PausedSession): PausedSession => ({ ...p, fallback })
  // A stop of the session a move started: its record says its launch took the fallback.
  const movedStop = (tmuxName: string, sessionId: string, threadId: string): PausedSession => ({ ...withFallback(paused(tmuxName, sessionId, threadId)), signInVia: 'fallback' })
  // The relaunch runs in the background; a timer turn lets it and its note finish.
  const lost = async (p: PausedSession) => { await noteLoginLost(p); await new Promise(r => setTimeout(r, 0)) }

  beforeEach(() => {
    lapses = 0; loginBack = false; relaunched.length = 0; ontos.length = 0; clock = 5_000_000; onIt.clear()
    outcome = p => ({ ok: true, method: 'resumed', sessionId: `${p.sessionId}-new`, tmuxName: p.tmuxName })
    _setLoginOutageIO({
      capturePaneTail: async () => null, sendKeys: async () => true, idleSeconds: async () => 60,
      send: async (channelId, text) => { sent.push({ channelId, text }); return [`id-${sent.length}`] },
      edit: async (channelId, messageId, text) => { edits.push({ channelId, messageId, text }) },
      findSession: (name) => sessions.get(name),
      loginFailedTurn: (p) => failed.get(p.tmuxName) ?? null,
      redeliver: (sessionId, delivery) => { redelivered.push({ sessionId, delivery }) },
      notify: (sessionId, chatId, text) => { notified.push({ sessionId, chatId, text }) },
      clearPendingReply: (sessionId) => { cleared.push(sessionId) },
      operator: () => 'op-1', defaultChannel: () => MAIN, sleep: async () => {}, now: () => clock,
      relaunch: async (p, onto) => {
        relaunched.push(p.tmuxName); ontos.push(onto)
        const r = await outcome(p, onto)
        if (r.ok && onto === 'fallback') launchedOnFallback(r.tmuxName, r.sessionId, p.threadId)
        if (r.ok && onto === 'login') onIt.delete(p.threadId)
        return r
      },
      onFallback: () => [...onIt.values()],
    })
  })

  it('relaunches the stopped session, re-sends its lost message to the new one, and opens no alert: one note in main says so', async () => {
    noteDelivered('s1', { content: 'hello', meta: { chat_id: 't1', message_id: 'm1' } })
    failed.set('vale', { id: 'x', at: null, didWork: false, messageId: 'm1' })
    await lost(withFallback(addSession('vale', 's1', 't1')))
    expect(relaunched).toEqual(['vale'])
    expect(lapses).toBe(1)   // the relaunch reads the login again and does not take the one that just failed
    expect(outageOpen()).toBe(false)
    expect(redelivered).toEqual([{ sessionId: 's1-new', delivery: { content: 'hello', meta: { chat_id: 't1', message_id: 'm1' } } }])
    expect(sent).toHaveLength(1)
    expect(sent[0].channelId).toBe(MAIN)
    expect(sent[0].text).toContain('🔑 Claude login lapsed · moved to the fallback sign-in: **vale** (resumed)')
    expect(sent[0].text).toContain('claude.ai connectors and Remote Control are off for them')
    expect(sent[0].text).not.toContain('<@op-1>')   // a note, not a ping: nothing waits on the operator
  })

  it('a later move edits the same note; a fresh start is named as fresh and gets nothing re-sent (it reads its thread)', async () => {
    await lost(withFallback(addSession('vale', 's1', 't1')))
    outcome = p => ({ ok: true, method: 'respawned', sessionId: 'fresh-id', tmuxName: p.tmuxName })
    await lost(withFallback(addSession('comet', 's2', 't2')))
    expect(sent).toHaveLength(1)
    expect(edits.at(-1)!.text).toContain('**vale** (resumed), **comet** (fresh: its conversation could not be resumed, it reads the thread)')
    expect(notified.map(n => n.sessionId)).toEqual(['s1-new'])   // vale had no re-sendable message: told to continue
    expect(notified[0].text).toBe(fallbackNotice('Claude', 'claude.ai connectors and Remote Control'))
  })

  it('a moved session that stops again is on the fallback: it alerts, saying the fallback failed, and does not mark the login lapsed again', async () => {
    failed.set('vale', { id: 'a', at: null, didWork: false, messageId: null })
    await lost(withFallback(addSession('vale', 's1', 't1')))
    clock += 60_000
    failed.set('vale', { id: 'b', at: null, didWork: false, messageId: null })
    await lost(movedStop('vale', 's1-new', 't1'))
    expect(relaunched).toEqual(['vale'])
    expect(lapses).toBe(1)
    expect(outageOpen()).toBe(true)
    expect(alert()).toContain('**vale** signs in with the fallback, and the fallback did not sign in')
    // Past the window, a new lapse moves it again.
    _resetLoginOutageForTesting(); clock += FALLBACK_REPEAT_MS
    await lost(withFallback(addSession('vale', 's1-new', 't1')))
    expect(relaunched).toEqual(['vale', 'vale'])
  })

  it('a relaunch that fails alerts as before, saying why', async () => {
    outcome = () => ({ ok: false, kind: 'not-started', reason: 'worktree gone' })
    await lost(withFallback(addSession('vale', 's1', 't1')))
    expect(outageOpen()).toBe(true)
    expect(alert()).toContain('paused: **vale**')
    expect(alert()).toContain('**vale** could not be relaunched on the fallback sign-in: worktree gone.')
  })

  it('the relaunch runs in the background: the probe is not held, and the session is not taken up twice meanwhile', async () => {
    let finish!: (r: SignInRelaunch) => void
    outcome = () => new Promise(r => { finish = r })
    await noteLoginLost(withFallback(addSession('vale', 's1', 't1')))
    expect(relaunched).toEqual(['vale'])
    await noteLoginLost(withFallback(paused('vale', 's1', 't1')))
    expect(relaunched).toEqual(['vale'])
    expect(outageOpen()).toBe(false)
    finish({ ok: true, method: 'resumed', sessionId: 's1-new', tmuxName: 'vale' })
    await new Promise(r => setTimeout(r, 0))
    expect(sent.at(-1)!.text).toContain('**vale** (resumed)')
  })

  it('a session moved from a stop with no failure record that stops again alerts: it is not taken as already handled', async () => {
    await lost(withFallback(addSession('vale', 's1', 't1')))
    clock += 60_000
    await lost(movedStop('vale', 's1-new', 't1'))
    expect(relaunched).toEqual(['vale'])
    expect(alert()).toContain('the fallback did not sign in')
  })

  it('a session started fresh on the fallback has its own transcript: a stop there with the old failure id is a new stop', async () => {
    failed.set('vale', { id: 'x', at: null, didWork: false, messageId: null })
    outcome = p => ({ ok: true, method: 'respawned', sessionId: 'fresh-id', tmuxName: p.tmuxName })
    await lost(withFallback(addSession('vale', 's1', 't1')))
    clock += 60_000
    await lost(movedStop('vale', 'fresh-id', 't1'))
    expect(alert()).toContain('the fallback did not sign in')
  })

  it('a resumed session still ends on the failure it was moved for: that one is handled, a new one is a new stop', async () => {
    failed.set('vale', { id: 'x', at: null, didWork: false, messageId: null })
    await lost(withFallback(addSession('vale', 's1', 't1')))
    clock += 60_000
    await lost(movedStop('vale', 's1-new', 't1'))
    expect(relaunched).toEqual(['vale'])
    expect(outageOpen()).toBe(false)
    failed.set('vale', { id: 'y', at: null, didWork: false, messageId: null })
    await lost(movedStop('vale', 's1-new', 't1'))
    expect(alert()).toContain('the fallback did not sign in')
  })

  it('once the login is back, a moved session is relaunched onto it between turns, and one line in main names it', async () => {
    await lost(withFallback(addSession('vale', 's1', 't1')))
    await returnToLogin()
    expect(ontos).toEqual(['fallback'])   // not back yet: nothing moves
    loginBack = true
    outcome = (p, onto) => onto === 'login' ? { ok: false, kind: 'busy', reason: 'busy' } : { ok: true, method: 'resumed', sessionId: 's1-new', tmuxName: p.tmuxName }
    await returnToLogin()
    expect(ontos).toEqual(['fallback', 'login'])   // in a turn: left for the next tick
    expect(sent.at(-1)!.text).not.toContain('relaunched on it')
    outcome = p => ({ ok: true, method: 'resumed', sessionId: 's1-back', tmuxName: p.tmuxName })
    await returnToLogin()
    expect(relaunched).toEqual(['vale', 'vale', 'vale'])
    expect(sent.at(-1)!.text).toBe('> 🔑 Claude login is back · relaunched on it: **vale** (resumed)')
    await returnToLogin()
    expect(relaunched).toHaveLength(3)   // moved back once: no longer on the fallback
  })

  it('a moved session gone from its thread by the time the login is back is dropped, with no line', async () => {
    await lost(withFallback(addSession('vale', 's1', 't1')))
    loginBack = true
    outcome = () => ({ ok: false, kind: 'not-started', reason: 'the session was no longer in its thread' })
    const before = sent.length
    await returnToLogin()
    await returnToLogin()
    expect(relaunched).toEqual(['vale', 'vale'])
    expect(sent).toHaveLength(before)
  })

  it('a moved session relaunched onto the login that stops again soon after is not moved again: it alerts', async () => {
    await lost(withFallback(addSession('vale', 's1', 't1')))
    clock += 60_000
    await lost(withFallback(paused('vale', 's1-new', 't1')))   // its launch took the login (no signInVia fallback)
    expect(relaunched).toEqual(['vale'])
    expect(alert()).toContain('**vale** stopped on the login again soon after its move: it is not moved again.')
  })

  it('a session launched on the fallback (not moved) that stops failed on the fallback: an alert, no move, the login not marked lapsed', async () => {
    launchedOnFallback('comet', 's2', 't2')
    await lost({ ...withFallback(addSession('comet', 's2', 't2')), signInVia: 'fallback' })
    expect(relaunched).toEqual([])
    expect(lapses).toBe(0)
    expect(alert()).toContain('paused: **comet**')
    expect(alert()).toContain('**comet** signs in with the fallback, and the fallback did not sign in: renew it')
  })

  it('an alert whose every session stopped on the fallback says the fallback token failed, not that the login expired', async () => {
    await lost({ ...withFallback(addSession('comet', 's2', 't2')), signInVia: 'fallback' })
    await lost({ ...withFallback(addSession('cedar', 's3', 't3')), signInVia: 'fallback' })
    const text = alert()
    expect(text).toContain('> 🔑 <@op-1> Claude fallback token did not sign in · paused: **comet**, **cedar** · renew it (docs/claude-token.md)')
    expect(text).toContain('Or reply `login` here to sign in with the login')
    expect(text).not.toContain('login expired')
  })

  it('a mixed alert, one session on the login and one on the fallback, keeps the login head and the fallback line', async () => {
    await lost({ ...withFallback(addSession('comet', 's2', 't2')), signInVia: 'fallback' })
    await lost(addSession('cedar', 's3', 't3'))   // launched on the login, with no fallback to move it to
    const text = alert()
    expect(text).toContain('> 🔑 <@op-1> Claude login expired · paused: **comet**, **cedar**')
    expect(text).toContain('Reply `login` here to renew it.')
    expect(text).toContain('**comet** signs in with the fallback, and the fallback did not sign in: renew it')
    expect(text).not.toContain('fallback token did not sign in ·')
  })

  it('once the login is back, a session launched on the fallback (not moved) is relaunched onto it too, and its fallback alert closes', async () => {
    launchedOnFallback('comet', 's2', 't2')
    await lost({ ...withFallback(addSession('comet', 's2', 't2')), signInVia: 'fallback' })
    expect(outageOpen()).toBe(true)
    loginBack = true
    await returnToLogin()
    expect(ontos).toEqual(['login'])
    expect(outageOpen()).toBe(false)
    expect(sent.at(-1)!.text).toBe('> 🔑 Claude login is back · relaunched on it: **comet** (resumed)')
    expect(edits.at(-1)!.text).toContain('every paused session was relaunched on the login')
    expect(edits.at(-1)!.text).toContain('the fallback did not sign in')   // its note is kept: the token still needs renewing
    await returnToLogin()
    expect(ontos).toEqual(['login'])
  })

  // Guards: an API key's failure read as the login's: the login marked lapsed, every later launch put on the fallback.
  it('a session on an API key that stops: an alert that says so, no move, the login not marked lapsed', async () => {
    await lost({ ...withFallback(addSession('comet', 's2', 't2')), signInVia: 'api-key' })
    expect(relaunched).toEqual([])
    expect(lapses).toBe(0)
    expect(alert()).toContain('> 🔑 <@op-1> Claude API key did not sign in · paused: **comet**')
    expect(alert()).not.toContain('Reply `login`')
  })

  // Guards: the line a remote session was moved for, still on its screen, told as the fallback's failure; or a real one never told.
  it('a session moved on another machine: the old line on its screen is not a new failure; one still there later is', async () => {
    const host = 'mini2' as HostName
    await lost({ ...withFallback(addSession('fern', 's2', 't2')), host })
    clock += 60_000
    await lost({ ...movedStop('fern', 's2-new', 't2'), host })
    expect(outageOpen()).toBe(false)
    clock += REMOTE_SETTLE_MS
    await lost({ ...movedStop('fern', 's2-new', 't2'), host })
    expect(alert()).toContain('Claude fallback token on mini2 did not sign in')
  })

  it('a lapse on another machine marks and moves only there, in a note of its own, and returns when that login is back', async () => {
    const MINI2 = 'mini2' as HostName
    let farLapses = 0, farBack = false
    const far: LoginFallback = { ...fallback, loginLapsed: async () => { farLapses++ }, loginBack: async () => farBack }
    await lost(withFallback(addSession('vale', 's1', 't1')))
    await lost({ ...addSession('fern', 's2', 't2'), fallback: far, host: MINI2 })
    onIt.set('t2', { tmuxName: 'fern', sessionId: 's2-new', threadId: 't2', login: CLAUDE_LOGIN, fallback: far, host: MINI2 })
    expect([lapses, farLapses]).toEqual([1, 1])
    expect(sent).toHaveLength(2)
    expect(sent[1].text).toContain('Claude login on mini2 lapsed · moved to the fallback sign-in: **fern** (resumed)')
    farBack = true
    await returnToLogin()
    expect(relaunched).toEqual(['vale', 'fern', 'fern'])
    expect(sent.at(-1)!.text).toBe('> 🔑 Claude login on mini2 is back · relaunched on it: **fern** (resumed)')
    // A session here that took the name of one paused there returns to this login: the other machine's alert stays.
    await lost({ ...addSession('moss', 's3', 't3'), host: MINI2 })
    launchedOnFallback('moss', 's9', 't9')
    loginBack = true
    await returnToLogin()
    expect(relaunched.at(-1)).toBe('moss')
    expect(outageOpen()).toBe(true)
  })

  // Guards: a machine that dropped off as its session stopped: the session left paused with nothing said.
  it('a machine that cannot be told of the lapse: the session waits in the alert, not relaunched', async () => {
    const far: LoginFallback = { ...fallback, loginLapsed: () => Promise.reject(new Error('host mini2: not connected')) }
    await lost({ ...addSession('fern', 's2', 't2'), fallback: far, host: 'mini2' as HostName })
    expect(relaunched).toEqual([])
    expect(alert()).toContain('could not be relaunched on the fallback sign-in: host mini2: not connected.')
  })

  it('with no fallback (main never has one, nor a confined session), nothing changes', async () => {
    await lost(MAIN_PAUSED())
    await lost(addSession('vale', 's1', 't1'))
    expect(relaunched).toEqual([])
    expect(alert()).toContain('paused: **discord-byte**, **vale**')
  })
})

it('the relaunch refuses a session no longer in its thread (ended or moved while it waited for the thread lock)', async () => {
  const { relaunchForSignIn } = await import('../../app/login-fallback.js')
  expect(await relaunchForSignIn(paused('gone', 'no-such-session', 'no-such-thread'), 'fallback')).toEqual({ ok: false, kind: 'not-started', reason: 'the session was no longer in its thread' })
})

it('the sessions on the fallback are read from the registry: live records whose launch took it and that have a fallback now', async () => {
  const { registry } = await import('../../sessions/registry.js')
  const fb: LoginFallback = { loginLapsed: async () => {}, loginBack: async () => true, goesWithout: 'claude.ai connectors and Remote Control' }
  const adapter = (fallback: LoginFallback | null) => ({ login: CLAUDE_LOGIN, loginFallback: () => fallback, liveness: () => 'alive', isConnected: () => true }) as any
  const rec = (id: string, extra: object) => registry.set(id, { sessionId: id, tmuxName: `fb-${id}`, threadId: `fb-t-${id}`, createdAt: Date.now(), lastActive: Date.now(), listening: true, adapter: adapter(fb), ...extra } as any)
  rec('fb1', { signInVia: 'fallback' })
  rec('fb6', { signInVia: 'fallback', host: 'mini2', adapter: adapter({ ...fb, loginBack: async () => false }) })   // another machine, whose login is not back
  rec('fb2', { signInVia: 'login' })
  rec('fb3', { signInVia: 'fallback', deadAt: 1, adapter: { ...adapter(fb), liveness: () => 'dead', isConnected: () => false } })   // ended
  rec('fb4', { signInVia: 'fallback', adapter: adapter(null) })   // its token since removed, or confined
  rec('fb5', {})                                                  // launched with no fallback set
  const ontos: string[] = []
  _setLoginOutageIO({ relaunch: async (s, onto) => { ontos.push(`${s.tmuxName}:${onto}`); return { ok: false, kind: 'not-started', reason: 'test' } }, send: async () => [] })
  try { await returnToLogin() } finally { for (const id of ['fb1', 'fb2', 'fb3', 'fb4', 'fb5', 'fb6']) registry.delete(id) }
  expect(ontos).toEqual(['fb-fb1:login'])
})
