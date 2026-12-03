import { describe, it, expect, beforeEach, afterEach } from 'bun:test'
import {
  _resetLoginOutageForTesting, _resetLoginOutageIO, _setLoginOutageIO,
  CONTINUE_NOTICE, noteDelivered, noteLoginClear, noteLoginExpiring, noteLoginLost, noteLoginRenewedElsewhere, outageOpen, renewLogin, takeLoginWord,
  type Delivery,
} from '../../app/login-outage.js'
import { detectBlockingState, OAUTH_URL_RE } from '../../engines/claude-blocking.js'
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
      .toEqual({ id: 'f-1', didWork: false, messageId: 'm1' })
  })

  it('marks a turn that ran a tool before it failed as having done work', () => {
    expect(loginFailedTurn([channelPrompt('m1'), toolUse, toolResult, failure])?.didWork).toBe(true)
  })

  it('a typed or scheduled prompt has no message id', () => {
    const scheduled = JSON.stringify({ type: 'user', isMeta: true, message: { role: 'user', content: 'hourly groom tick' } })
    expect(loginFailedTurn([scheduled, failure])).toEqual({ id: 'f-1', didWork: false, messageId: null })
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
    expect(turn).toEqual({ id: 'f-1', didWork: true, messageId: 'm1' })
    expect(reads.length).toBeGreaterThan(1)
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

describe('detectBlockingState: a turn that failed on login', () => {
  it('detects the new wording under a live prompt (the old gate called it stale)', () => {
    expect(detectBlockingState(TURN_FAILED_TAIL)).toEqual({ kind: 'login_required', planPath: null, loginStage: 'login-blocked', oauthUrl: null })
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
const idle = new Map<string, number>()   // seconds quiet; 60 unless set
const redelivered: Array<{ sessionId: string; delivery: Delivery }> = []
const notified: Array<{ sessionId: string; chatId: string; text: string }> = []
const cleared: string[] = []
const panes = new Map<string, string[]>()     // each read takes the next screen; the last one stays
const failed = new Map<string, LoginFailedTurn | null>()
const sessions = new Map<string, any>()

function alert(): string {
  const i = sent.findIndex(m => m.channelId === MAIN)
  return edits.filter(e => e.messageId === `id-${i + 1}`).at(-1)?.text ?? sent[i]?.text ?? ''
}

function addSession(tmuxName: string, sessionId: string, threadId: string): { tmuxName: string; sessionId: string; threadId: string; isMain: false } {
  sessions.set(tmuxName, { tmuxName, sessionId, threadId })
  return { tmuxName, sessionId, threadId, isMain: false }
}

beforeEach(() => {
  for (const a of [sent, edits, keys, redelivered, notified, cleared] as unknown[][]) a.length = 0
  idle.clear()
  panes.clear(); failed.clear(); sessions.clear()
  _resetLoginOutageForTesting()
  let now = 1_000_000
  _setLoginOutageIO({
    capturePaneTail: async (name) => { const q = panes.get(name); if (!q?.length) return null; return q.length > 1 ? q.shift()! : q[0] },
    sendKeys: async (name, ...k) => { keys.push({ tmuxName: name, keys: k.join(' ') }); return true },
    idleSeconds: async (name) => idle.get(name) ?? 60,
    send: async (channelId, text) => { sent.push({ channelId, text }); return [`id-${sent.length}`] },
    edit: async (channelId, messageId, text) => { edits.push({ channelId, messageId, text }) },
    findSession: (name) => sessions.get(name),
    loginFailedTurn: (info) => failed.get(info.tmuxName) ?? null,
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
    failed.set('comet', { id: 'x', didWork: false, messageId: 'm2' })
    // cedar's had run a tool: it is told, in-session, to continue instead.
    noteDelivered('s3', { content: 'do it', meta: { chat_id: 't3', message_id: 'm3' } })
    failed.set('cedar', { id: 'x', didWork: true, messageId: 'm3' })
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
    expect(notified).toEqual([{ sessionId: 's3', chatId: 't3', text: CONTINUE_NOTICE }])
    expect(sent.some(m => m.channelId !== MAIN)).toBe(false)
    expect(alert()).toBe('> ✅ Claude login renewed (in **vale**) · re-sent to **comet** · told **cedar** to continue')
    expect(reacted).toEqual(['✅'])
    expect(outageOpen()).toBe(false)
  })

  it('a message other than the lost one is not re-sent: the session is told to continue', async () => {
    await noteLoginLost(addSession('vale', 's1', 't1'))
    await noteLoginLost(addSession('comet', 's2', 't2'))
    noteDelivered('s2', { content: 'newer', meta: { chat_id: 't2', message_id: 'm9' } })
    failed.set('comet', { id: 'x', didWork: false, messageId: 'm2' })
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
    failed.set('comet', { id: 'x', didWork: true, messageId: null })
    panes.set('vale', [TURN_FAILED_TAIL, SUCCESS_TAIL])
    expect(await renewLogin()).toBe(true)
    expect(notified.map(n => n.sessionId)).toEqual(['s2'])
  })

  it('a reply during an expiring renewal that times out still frees the next try', async () => {
    await noteLoginExpiring('vale')
    panes.set('vale', [TURN_FAILED_TAIL, URL_TAIL])
    const run = renewLogin()
    await noteLoginLost(addSession('comet', 's2', 't2'))   // a turn fails while the renewal runs
    expect(await run).toBe(false)
    panes.set('vale', [URL_TAIL, SUCCESS_TAIL])
    expect(await renewLogin()).toBe(true)
  })

  it('a renewal that times out backs out of the login screen, and a retry does not type /login into it', async () => {
    await noteLoginLost(addSession('vale', 's1', 't1'))
    panes.set('vale', [TURN_FAILED_TAIL, URL_TAIL])
    expect(await renewLogin()).toBe(false)
    expect(keys.at(-1)).toEqual({ tmuxName: 'vale', keys: 'Escape' })
    keys.length = 0
    panes.set('vale', [URL_TAIL, SUCCESS_TAIL])
    expect(await renewLogin()).toBe(true)
    expect(keys.some(k => k.keys.includes('/login'))).toBe(false)
  })

  it('never types /login into a working session: picks an idle one, or says none is ready', async () => {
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
    expect(alert()).toContain('No stopped session is idle')
  })

  it('a stopped session that answers again closes the alert and recovers the rest', async () => {
    await noteLoginLost(addSession('vale', 's1', 't1'))
    await noteLoginLost(addSession('comet', 's2', 't2'))
    failed.set('comet', { id: 'x', didWork: true, messageId: null })
    noteLoginClear('vale')
    await new Promise(r => setTimeout(r, 10))
    expect(outageOpen()).toBe(false)
    expect(notified.map(n => n.sessionId)).toEqual(['s2'])
  })

  it('a session that already moved on is left alone', async () => {
    await noteLoginLost(addSession('vale', 's1', 't1'))
    await noteLoginLost(addSession('comet', 's2', 't2'))
    panes.set('vale', [TURN_FAILED_TAIL, SUCCESS_TAIL])
    expect(await renewLogin()).toBe(true)
    expect(alert()).toBe('> ✅ Claude login renewed (in **vale**)')
  })

  it('main paused but renewed elsewhere is told to continue (it has no transcript to recover from)', async () => {
    await noteLoginLost({ tmuxName: 'discord-byte', sessionId: 'main', threadId: MAIN, isMain: true })
    await noteLoginRenewedElsewhere('vale')
    expect(notified).toEqual([{ sessionId: 'main', chatId: MAIN, text: CONTINUE_NOTICE }])
  })

  it('main is the one renewed when it is paused (its own turn retries; it has no transcript to recover from)', async () => {
    await noteLoginLost(addSession('vale', 's1', 't1'))
    await noteLoginLost({ tmuxName: 'discord-byte', sessionId: 'main', threadId: MAIN, isMain: true })
    panes.set('discord-byte', [TURN_FAILED_TAIL, SUCCESS_TAIL])
    expect(await renewLogin()).toBe(true)
    expect(keys[0]).toEqual({ tmuxName: 'discord-byte', keys: '/login Enter' })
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
    failed.set('vale', { id: 'x', didWork: false, messageId: 'm1' })
    await noteLoginRenewedElsewhere('cedar')
    expect(redelivered.map(r => r.sessionId)).toEqual(['s1'])
    expect(alert()).toContain('renewed (in **cedar**) · re-sent to **vale**')
  })

  it('an expiring login is told once a day, and renewing it from there needs no paused session', async () => {
    await noteLoginExpiring('vale')
    await noteLoginExpiring('vale')
    await noteLoginExpiring('comet')
    expect(sent).toHaveLength(1)
    expect(alert()).toContain('expires soon (seen in **vale**)')
    panes.set('vale', ['❯\n  ⚠️ Your login expires in 1 day · run /login to renew', SUCCESS_TAIL])
    expect(await renewLogin()).toBe(true)
    expect(keys[0]).toEqual({ tmuxName: 'vale', keys: '/login Enter' })
    expect(alert()).toBe('> ✅ Claude login renewed (in **vale**)')
  })

  it('a lost login after an expiring alert turns that alert into the outage', async () => {
    await noteLoginExpiring('vale')
    await noteLoginLost(addSession('comet', 's2', 't2'))
    expect(sent).toHaveLength(1)
    expect(alert()).toContain('Claude login expired · paused: **comet**')
  })

  it('after a renewal, a session still ending on the old failure is not a new outage; a new failure is', async () => {
    await noteLoginLost(addSession('vale', 's1', 't1'))
    await noteLoginLost(addSession('comet', 's2', 't2'))
    failed.set('comet', { id: 'old', didWork: true, messageId: 'm2' })
    panes.set('vale', [TURN_FAILED_TAIL, SUCCESS_TAIL])
    expect(await renewLogin()).toBe(true)
    sent.length = 0; edits.length = 0
    await noteLoginLost({ tmuxName: 'comet', sessionId: 's2', threadId: 't2', isMain: false })
    expect(sent).toHaveLength(0)
    expect(outageOpen()).toBe(false)
    failed.set('comet', { id: 'new', didWork: false, messageId: 'm3' })
    await noteLoginLost({ tmuxName: 'comet', sessionId: 's2', threadId: 't2', isMain: false })
    expect(alert()).toContain('paused: **comet**')
  })

  it('a session without a transcript stays handled until the probe sees it clear', async () => {
    const main = { tmuxName: 'discord-byte', sessionId: 'main', threadId: MAIN, isMain: true as const }
    await noteLoginLost(main)
    panes.set('discord-byte', [TURN_FAILED_TAIL, SUCCESS_TAIL])
    expect(await renewLogin()).toBe(true)
    sent.length = 0; edits.length = 0
    await noteLoginLost(main)
    expect(sent).toHaveLength(0)
    noteLoginClear('discord-byte')
    await noteLoginLost(main)
    expect(sent).toHaveLength(1)
  })

  it('sessions reported at the same time still share one alert', async () => {
    await Promise.all([noteLoginLost(addSession('vale', 's1', 't1')), noteLoginLost(addSession('comet', 's2', 't2'))])
    expect(sent).toHaveLength(1)
    expect(alert()).toContain('paused: **vale**, **comet**')
  })

  it('without an alert, "login" in main is an ordinary message', () => {
    expect(takeLoginWord(MAIN, 'login', () => {})).toBe(false)
  })
})
