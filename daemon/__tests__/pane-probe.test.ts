import { describe, it, expect, beforeEach, afterEach } from 'bun:test'
import { readFileSync } from 'fs'
import { join } from 'path'
import { homedir } from 'os'
import { claudeConfigDir } from '../../shared/constants.js'
import { setHydra } from './test-hydra.js'
import { _setHydraConfigForTesting } from '../../infra/hydra-config.js'

// ---------------------------------------------------------------------------
// Test state — injected via PaneProbeIO, no mock.module needed
// ---------------------------------------------------------------------------

const sentMessages: Array<{ channelId: string; text: string }> = []
const reactions: Array<{ channelId: string; messageId: string; emoji: string }> = []
const registryEntries = new Map<string, any>()
const transportMessages: Array<{ sessionId: string; msg: any }> = []
const connectedSessions = new Set<string>()

import { _openOutagesForTesting, _setLoginOutageIO, _resetLoginOutageIO, bindProbeSeams } from '../../app/login-outage.js'
import { reportUsage, _setUsageAlertsIO, _resetUsageAlertsIO, type UsageReading } from '../../app/usage-alerts.js'
import {
  probeAllSessions,
  getThreadIntercept,
  clearInterceptsForSession,
  confirmedStuckState,
  resolveStuckFromHome,
  homeActionable,
  isBlockingKind,
  _resetForTesting,
  _setIO,
  _resetIO,
  _CONFIRM_PROBES,
  _NOTIFY_COOLDOWN_MS,
  _MAX_NOTIFICATIONS,
  _MIN_IDLE_BEFORE_PROBE_S,
  _PANE_TAIL_LINES,
  _INTERCEPT_GRACE_MS,
  probeByteTmuxName,
  mainStuckCause,
  sessionVerdict,
  type PaneProbeIO,
  paneProbeSeams,
} from '../../app/pane-probe.js'
import { currentStuckState } from '../../app/stuck-reading.js'
import { clearMainRecord, writeMainRecord } from '../../infra/main-record.js'
import { STATE_DIR } from '../../infra/state-dir.js'
import { mainSignInVia } from '../../sessions/main.js'
bindProbeSeams(paneProbeSeams)
import { CLAUDE_LOGIN, detectBlockingState } from '../../engines/claude-blocking.js'
import type { BlockingState } from '../../engines/engine-adapter.js'
import type { Occupancy } from '../../sessions/occupancy.js'
// Liveness is occupancy()'s answer, set per record; a stand-in's stamp (`deadAt`) is not consulted: a stamped record may still run.
const occupancies = new Map<string, Occupancy>()
const occupancyOf = (s: { sessionId: string }): Occupancy => occupancies.get(s.sessionId) ?? 'connected'


// ---------------------------------------------------------------------------
// Fixtures: real pane captures from live sessions
// ---------------------------------------------------------------------------

const PLAN_MODE_TAIL = `⏺ Entered plan mode
▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔
   Claude has written up a plan and is ready to execute. Would you like to
   proceed?

   ❯ 1. Yes, and bypass permissions
     2. Yes, manually approve edits
     3. Tell Claude what to change

   ctrl+g to edit in VS Code · .claude/plans/witty-humming-beaver.md`

const LOGIN_PROMPT_TAIL = `
⚠️  Not authenticated. Please sign in to continue.

Open this URL to sign in:
  https://auth.anthropic.com/authorize?code=abc123

Waiting for authentication...`

const LOGIN_EXPIRING_TAIL = `✻ Wandering… (2m 3s · ↓ 1.2k tokens)
❯
  ctx: 15%
  ⚠️ Your login expires in 1 day · run /login to renew`

const LOGIN_SELECT_METHOD_TAIL = `  Login

  Claude Code can be used with your Claude subscription or billed based on API usage through your Console account.

  Select login method:

  › 1. Claude account with subscription · Pro, Max, Team, or Enterprise
    2. Anthropic Console account · API usage billing
    3. 3rd-party platform · Amazon Bedrock, Microsoft Foundry, or Vertex AI`

const LOGIN_OAUTH_URL_TAIL = `  Login

  Browser didn't open? Use the url below to sign in (c to copy)

https://claude.com/cai/oauth/authorize?code=true&client_id=9d1c250a-e61b-44d9-88ed-5944d1962f5e&response_type=code&state=VEtxuL6A

  Paste code here if prompted >`

const LOGIN_SUCCESS_TAIL = `  Login

  Logged in as d.cetlin@hey.com
  Login successful. Press Enter to continue…`

const LOGIN_EXPIRED_TAIL = `← discord · tanval8345: compare the cpc on the US campaign from this weekend to las…

● Login expired · Please run /login

✱ Churned for 0s

← discord · system: [system] ⚠ Reply check: the message from tanval8345 (messa…

● Login expired · Please run /login

✱ Churned for 0s`

const RESUME_PROMPT_TAIL = `This session is 12h 6m old and 148.8k tokens.

Resuming the full session will consume a substantial portion of your usage
limits. We recommend resuming from a summary.

❯ 1. Resume from summary (recommended)
  2. Resume full session as-is
  3. Don't ask me again

Enter to confirm · Esc to cancel`

const USAGE_LIMIT_TAIL = `❯ /rate-limit-options
─────────────────────────────────────────────────────────────
  What do you want to do?

  ❯ 1. Stop and wait for limit to reset
    2. Add funds to continue with extra usage
    3. Upgrade your plan

  Enter to confirm · Esc to cancel`

const SPEND_LIMIT_TAIL = `  ⎿  You've hit your individual spend limit · run /usage-credits to ask your admin for a higher limit     │
                                                                                                        │
✻ Worked for 11m 29s · done 5:06 PM                                                                     │
▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔
   What do you want to do?

   ❯ 1. Stop and wait for limit to reset
     2. Wait here, then continue automatically at Nov 30 at 4pm
     3. You've already sent a usage credit request to your admin.

   Enter to confirm · Esc to cancel`

const RESUME_WITH_LOGIN_EXPIRED = `● Login expired · Please run /login

✱ Churned for 0s
──────────────────────────────────────────────────────────────────────────────
This session is 12h 6m old and 148.8k tokens.

Resuming the full session will consume a substantial portion of your usage
limits. We recommend resuming from a summary.

❯ 1. Resume from summary (recommended)
  2. Resume full session as-is
  3. Don't ask me again

Enter to confirm · Esc to cancel`

const NORMAL_SESSION_TAIL = `✻ Wandering… (9m 16s · ↓ 9.2k tokens)
  ⎿  Tip: Use /btw to ask a quick side question without interrupting Claude's
     current work
                                                               ● high · /effort
────────────────────────────────────────────── vps-health-monitoring-buildout ──
❯
────────────────────────────────────────────────────────────────────────────────
  ctx: 9%
  ⏵⏵ bypass permissions on (shift+tab to cycle) · ← for agents`

const PROSE_MENTIONING_LOGIN = `⏺ Noted — orbit spawned to unblock bloom and design plan-mode/login detection
  mechanism. The /login flow and the plan approval flow are the two cases
  we need to handle. See the design document.

✻ Wandering… (2m 3s · ↓ 1.2k tokens)
❯
  ctx: 15%`

const HISTORICAL_PLAN_MODE = `⏺ Entered plan mode
  Plan: Do something...
⏺ Plan approved. Building now.

✻ Hashing… (1m 36s · ↓ 4.5k tokens)
❯
  ctx: 22%`

// The reported flap: "Login successful. Press Enter to continue…" lingers in
// scrollback ABOVE a resumed, working `❯` prompt. NOT a live blocking screen.
const STALE_SUCCESS_ABOVE_PROMPT = `  Login successful. Press Enter to continue…
────────────────────────────────────────────────────────────────────────────────
❯
────────────────────────────────────────────────────────────────────────────────
  ctx: 12%
  ⏵⏵ bypass permissions on (shift+tab to cycle) · ← for agents`

// Same failure mode for a past-tense "Login expired" banner above a live prompt.
const STALE_EXPIRED_ABOVE_PROMPT = `● Login expired · Please run /login
✱ Churned for 0s

✻ Wandering… (2m 3s · ↓ 1.2k tokens)
❯
  ctx: 22%`

// Banner above a live prompt where only ONE live-REPL marker survives the
// 8-line tail — the cases requiring BOTH markers would miss. The caret carries
// a typed draft (so it is not bare), leaving only the ctx footer.
const STALE_SUCCESS_TYPED_DRAFT = `  Login successful. Press Enter to continue…
────────────────────────────────────────────────────────────────────────────────
❯ draft reply I'm still composing
────────────────────────────────────────────────────────────────────────────────
  ctx: 12%`

// ...and the mirror: a bare caret but the ctx footer scrolled out of the tail.
const STALE_SUCCESS_NO_CTX = `  Login successful. Press Enter to continue…
────────────────────────────────────────────────────────────────────────────────
❯
────────────────────────────────────────────────────────────────────────────────
  ⏵⏵ bypass permissions on (shift+tab to cycle) · ← for agents`

// ---------------------------------------------------------------------------
// Test IO — injectable seam
// ---------------------------------------------------------------------------

const T0 = 1_700_000_000_000
const flush = () => new Promise(r => setTimeout(r, 10))
const stuckKind = (tmuxName: string) => confirmedStuckState(tmuxName)?.kind ?? null

const paneTails = new Map<string, string>()
const windowActivity = new Map<string, number>()
const keysSent: Array<{ tmuxName: string; keys: string }> = []
const fileContents = new Map<string, string>()

const firstTurns = new Map<string, string>()
const pasted: Array<{ tmuxName: string; text: string }> = []
const edits: Array<{ channelId: string; messageId: string; text: string }> = []
// The login alert in main: its first post, as edited since.
const loginAlert = () => {
  const i = sentMessages.findIndex(m => m.channelId === 'root-channel-123' && /Claude (login|fallback token|API key)/.test(m.text))
  if (i < 0) return null
  return edits.filter(e => e.messageId === `msg-${i + 1}`).at(-1)?.text ?? sentMessages[i].text
}

function makeTestIO(): PaneProbeIO {
  return {
    async capturePaneTail(tmuxName, _lines) {
      return paneTails.get(tmuxName) ?? null
    },
    async getWindowActivity(tmuxName) {
      return windowActivity.get(tmuxName) ?? null
    },
    async sendKeys(tmuxName, ...keys) {
      keysSent.push({ tmuxName, keys: keys.join(' ') })
      return true
    },
    readFile(path) {
      return fileContents.get(path) ?? null
    },
    lastAssistantText: info => firstTurns.get(info.sessionId) ?? null,
    async pastePrompt(tmuxName, text) { pasted.push({ tmuxName, text }); return true },
    now: () => T0,
    async safeSend(channelId: string, text: string) {
      sentMessages.push({ channelId, text })
      return [`msg-${sentMessages.length}`]
    },
    async react(channelId: string, messageId: string, emoji: string) {
      reactions.push({ channelId, messageId, emoji })
    },
    async editMessage(channelId: string, messageId: string, text: string) { edits.push({ channelId, messageId, text }) },
    getSessions: () => registryEntries.values(),
    transportHas: (sessionId: string) => connectedSessions.has(sessionId),
    occupancy: occupancyOf,
    transportSendOrQueue: (sessionId: string, msg: any) => { transportMessages.push({ sessionId, msg }) },
    platform: 'discord',
    defaultChannel: 'root-channel-123',
  }
}

// Records carry an adapter, as in production (SessionInfo.adapter is required).
const claudeAdapter = { channel: 'bridge', login: CLAUDE_LOGIN, detectBlockingState: (_i: unknown, tail: string) => detectBlockingState(tail) } as any
const codexAdapter = { channel: 'engine', detectBlockingState: () => null } as any
function addSession(sessionId: string, opts: { tmuxName: string; threadId: string; deadAt?: number; engine?: string; threadUrl?: string; signInVia?: 'login' | 'fallback'; host?: string }) {
  const adapter = opts.engine === 'codex' ? codexAdapter : claudeAdapter
  registryEntries.set(sessionId, { sessionId, ...opts, adapter, createdAt: T0, lastActive: T0, listening: true })
}

describe('detectBlockingState (pure)', () => {
  it('detects plan mode when both indicator and options are present', () => {
    const result = detectBlockingState(PLAN_MODE_TAIL)
    expect(result).not.toBeNull()
    expect(result!.kind).toBe('plan_mode')
    expect(result!.planPath).toBe('witty-humming-beaver.md')
  })

  it('does NOT match prose mentioning /login', () => {
    expect(detectBlockingState(PROSE_MENTIONING_LOGIN)).toBeNull()
  })

  it('does NOT match a normal working session', () => {
    expect(detectBlockingState(NORMAL_SESSION_TAIL)).toBeNull()
  })

  it('does NOT match historical plan mode that has been exited', () => {
    expect(detectBlockingState(HISTORICAL_PLAN_MODE)).toBeNull()
  })

  // suspect: LOGIN_PROMPT_TAIL ("Not authenticated. Please sign in…" + auth.anthropic.com
  // URL) reads like a login block, but matches none of the screenshot-derived LOGIN_*
  // patterns, so it is not detected. Pinned as today's behaviour; either the fixture is
  // not a real CC screen or the patterns miss this one.
  it('does not detect the "Not authenticated" login fixture (pinned)', () => {
    expect(detectBlockingState(LOGIN_PROMPT_TAIL)).toBeNull()
  })

  it('detects login expiring warning', () => {
    const result = detectBlockingState(LOGIN_EXPIRING_TAIL)
    expect(result).not.toBeNull()
    expect(result!.kind).toBe('login_required')
    expect(result!.loginStage).toBe('expiring')
  })

  it('detects Select login method prompt', () => {
    const result = detectBlockingState(LOGIN_SELECT_METHOD_TAIL)
    expect(result).not.toBeNull()
    expect(result!.kind).toBe('login_required')
    expect(result!.loginStage).toBe('login-blocked')
  })

  it('detects OAuth URL screen and extracts URL', () => {
    const result = detectBlockingState(LOGIN_OAUTH_URL_TAIL)
    expect(result).not.toBeNull()
    expect(result!.kind).toBe('login_required')
    expect(result!.loginStage).toBe('oauth_url')
    expect(result!.oauthUrl).toContain('claude.com/cai/oauth/authorize')
  })

  it('detects Login successful screen', () => {
    const result = detectBlockingState(LOGIN_SUCCESS_TAIL)
    expect(result).not.toBeNull()
    expect(result!.kind).toBe('login_required')
    expect(result!.loginStage).toBe('success')
  })

  it('does NOT match "Login successful" left in scrollback above a live prompt', () => {
    // Regression: the banner persists after the session resumes to a working
    // `❯` prompt — it must not be classified as an active blocking screen.
    expect(detectBlockingState(STALE_SUCCESS_ABOVE_PROMPT)).toBeNull()
  })

  it('does NOT match stale "Login expired" above a live prompt', () => {
    expect(detectBlockingState(STALE_EXPIRED_ABOVE_PROMPT)).toBeNull()
  })

  it('gates on a live prompt when only the ctx footer survives the tail', () => {
    // Caret carries a typed draft (non-bare) — ctx alone must still gate.
    expect(detectBlockingState(STALE_SUCCESS_TYPED_DRAFT)).toBeNull()
  })

  it('gates on a live prompt when only the bare caret survives the tail', () => {
    // ctx footer scrolled off — the bare `❯` alone must still gate.
    expect(detectBlockingState(STALE_SUCCESS_NO_CTX)).toBeNull()
  })

  it('detects login expired (past tense)', () => {
    const result = detectBlockingState(LOGIN_EXPIRED_TAIL)
    expect(result).not.toBeNull()
    expect(result!.kind).toBe('login_required')
    expect(result!.loginStage).toBe('login-blocked')
  })

  it('detects the usage-limit dialog', () => {
    expect(detectBlockingState(USAGE_LIMIT_TAIL)?.kind).toBe('usage_limit')
    expect(detectBlockingState('  ❯ 1. Stop and wait for limit to reset\nsomething else')).toBeNull()
  })

  it('detects the spend-limit dialog, whose options differ from the plan-limit one', () => {
    expect(detectBlockingState(SPEND_LIMIT_TAIL)?.kind).toBe('usage_limit')
  })

  it('flags any other CC selection dialog as unknown_dialog', () => {
    const tail = `Allow access to ~/secrets?\n❯ 1. Yes\n  2. No\n\nEnter to confirm · Esc to cancel`
    expect(detectBlockingState(tail)?.kind).toBe('unknown_dialog')
    expect(detectBlockingState(NORMAL_SESSION_TAIL)).toBeNull()
  })

  it('ignores dialog text left in scrollback above a live prompt', () => {
    expect(detectBlockingState(USAGE_LIMIT_TAIL + '\n❯ \n')).toBeNull()
    expect(detectBlockingState('Pick one\n❯ 1. A\n  2. B\nEnter to confirm · Esc to cancel\n❯\n')).toBeNull()
  })

  it('detects resume prompt', () => {
    const result = detectBlockingState(RESUME_PROMPT_TAIL)
    expect(result).not.toBeNull()
    expect(result!.kind).toBe('resume_prompt')
  })

  it('detects resume prompt even when login expired is also in the text', () => {
    const result = detectBlockingState(RESUME_WITH_LOGIN_EXPIRED)
    expect(result).not.toBeNull()
    // Resume prompt takes priority — it fills the tail and must be dismissed first
    expect(result!.kind).toBe('resume_prompt')
  })

  it('requires at least two of the three plan options to co-occur', () => {
    // Only one option — not enough
    expect(detectBlockingState('Yes, and bypass permissions\nSome other text')).toBeNull()
    // Two options — enough
    expect(detectBlockingState('Yes, and bypass permissions\nYes, manually approve edits')).not.toBeNull()
  })

  it('detects plan mode from options alone (long plan, Entered plan mode scrolled off)', () => {
    // Simulates what bloom's pane looks like — only the options menu in the tail
    const longPlanTail = `   Phase 2: Activate MCP server globally
   ctrl+g to edit in VS Code · .claude/plans/sparkling-wondering-torvalds.md

   ❯ 1. Yes, and bypass permissions
     2. Yes, manually approve edits
     3. Tell Claude what to change
        shift+tab to approve with this feedback`
    const result = detectBlockingState(longPlanTail)
    expect(result).not.toBeNull()
    expect(result!.kind).toBe('plan_mode')
    expect(result!.planPath).toBe('sparkling-wondering-torvalds.md')
  })

})

describe('probeAllSessions', () => {
  beforeEach(() => {
    _resetForTesting()
    firstTurns.clear()
    pasted.length = 0
    registryEntries.clear()
    occupancies.clear()
    sentMessages.length = 0
    reactions.length = 0
    paneTails.clear()
    windowActivity.clear()
    keysSent.length = 0
    edits.length = 0
    fileContents.clear()
    transportMessages.length = 0
    _setIO(makeTestIO())
    _setLoginOutageIO({ sleep: async () => {} })
    setHydra({ operators: ['user-123'] })
  })

  afterEach(() => {
    _resetIO()
    _resetLoginOutageIO()
    _setHydraConfigForTesting(undefined)
  })

  it('alerts when a spawn\'s first turn was "Login expired" under a live prompt; a /login it runs itself closes the alert', async () => {
    addSession('s1', { tmuxName: 'vale', threadId: 'thread-1' })
    registryEntries.get('s1').spawnPrompt = 'You are vale. Topic: replay'
    firstTurns.set('s1', 'Login expired · Please run /login')
    windowActivity.set('vale', Math.floor(T0 / 1000) - 60)
    windowActivity.set('discord-byte', Math.floor(T0 / 1000) - 5)
    paneTails.set('vale', STALE_EXPIRED_ABOVE_PROMPT) // live prompt: the pane alone calls this stale

    await probeAllSessions(T0)
    await probeAllSessions(T0 + 60_000)
    await flush()
    expect(loginAlert()).toContain('paused: **vale**')
    expect(sentMessages.some(m => m.channelId === 'thread-1')).toBe(false)
    expect(stuckKind('vale')).toBeNull()

    paneTails.set('vale', LOGIN_SUCCESS_TAIL)
    await probeAllSessions(T0 + 120_000)
    await flush()
    expect(pasted).toHaveLength(0) // still on the success screen

    expect(loginAlert()).toContain('Claude login renewed (in **vale**)')

    // The session that ran /login retries its own turn, so its kickoff is never typed a second time.
    paneTails.set('vale', 'Welcome back\n❯\n  ctx: 1%')
    await probeAllSessions(T0 + 180_000)
    expect(pasted).toHaveLength(0)
  })

  it('with a fallback sign-in set up, a session stopped on the login is handed to the relaunch with it, and no alert opens', async () => {
    const failedTail = '⏺ Login reached its time limit · Please run /login\n\n────\n❯\n────\n  ctx: 26%'
    const relaunched: string[] = []
    let lapses = 0
    _setLoginOutageIO({ sleep: async () => {}, relaunch: async p => { relaunched.push(p.tmuxName); return { ok: true, method: 'resumed', sessionId: 's1-new', tmuxName: p.tmuxName } } })
    addSession('s1', { tmuxName: 'vale', threadId: 'thread-1' })
    const withFallback = Object.create(registryEntries.get('s1').adapter)
    withFallback.loginFallback = () => ({ loginLapsed: async () => { lapses++ }, loginBack: async () => false, goesWithout: 'claude.ai connectors and Remote Control' })
    registryEntries.get('s1').adapter = withFallback
    paneTails.set('vale', failedTail); windowActivity.set('vale', Math.floor(T0 / 1000) - 60)
    windowActivity.set('discord-byte', Math.floor(T0 / 1000) - 5)

    await probeAllSessions(T0)
    await flush()
    expect(relaunched).toEqual(['vale'])
    expect(lapses).toBe(1)   // the move went through the session's fallback
    expect(loginAlert()).not.toContain('paused:')
  })

  it('a session launched on the fallback that stops failed on the fallback: it alerts, and is neither moved nor marks the login lapsed', async () => {
    const deadTokenTail = '⏺ Failed to authenticate. API Error: 401 OAuth access token is invalid.\n\n────\n❯\n────\n  ctx: 26%'
    const relaunched: string[] = []
    let lapses = 0
    _setLoginOutageIO({ sleep: async () => {}, relaunch: async p => { relaunched.push(p.tmuxName); return { ok: false, kind: 'not-started', reason: 'unused' } } })
    addSession('s1', { tmuxName: 'vale', threadId: 'thread-1', signInVia: 'fallback' })
    const withFallback = Object.create(registryEntries.get('s1').adapter)
    withFallback.loginFallback = () => ({ loginLapsed: async () => { lapses++ }, loginBack: async () => false, goesWithout: 'claude.ai connectors and Remote Control' })
    registryEntries.get('s1').adapter = withFallback
    paneTails.set('vale', deadTokenTail); windowActivity.set('vale', Math.floor(T0 / 1000) - 60)
    windowActivity.set('discord-byte', Math.floor(T0 / 1000) - 5)

    await probeAllSessions(T0)
    await flush()
    expect(relaunched).toEqual([])
    expect(lapses).toBe(0)
    expect(loginAlert()).toContain('Claude fallback token did not sign in · paused: **vale**')
    expect(loginAlert()).toContain('**vale** signs in with the fallback, and the fallback did not sign in')
  })

  // Guards: a login seen failing or expiring on another machine, told (and so renewed) as this machine's.
  it('a login that fails or is about to end on another machine is told as that machine\'s', async () => {
    windowActivity.set('discord-byte', Math.floor(T0 / 1000) - 5)
    addSession('s1', { tmuxName: 'fern', threadId: 'thread-1', host: 'mini2' })
    addSession('s2', { tmuxName: 'moss', threadId: 'thread-2', host: 'mini3' })
    paneTails.set('fern', '⏺ Login reached its time limit · Please run /login\n\n────\n❯\n────\n  ctx: 26%')
    paneTails.set('moss', LOGIN_EXPIRING_TAIL)
    for (const n of ['fern', 'moss']) windowActivity.set(n, Math.floor(T0 / 1000) - 60)
    await probeAllSessions(T0); await flush()
    await probeAllSessions(T0 + 60_000); await flush()
    const said = sentMessages.map(m => m.text).join('\n')
    expect(said).toContain('Claude login on mini2 expired · paused: **fern**')
    expect(said).toContain('Claude login on mini3 expires soon (seen in **moss**)')
    for (const n of ['fern', 'moss']) paneTails.set(n, 'all good\n────\n❯\n────\n  ctx: 3%')
    await probeAllSessions(T0 + 120_000); await flush()
    expect(_openOutagesForTesting()).toBe(0)
  })

  it('with HYDRA_AUTO_LOGIN, a renewal is typed on the machine whose login failed; one finished by hand closes that machine\'s alert', async () => {
    windowActivity.set('discord-byte', Math.floor(T0 / 1000) - 5)
    addSession('s1', { tmuxName: 'fern', threadId: 'thread-1', host: 'mini2' })
    windowActivity.set('fern', Math.floor(T0 / 1000) - 60)
    paneTails.set('fern', '⏺ Login reached its time limit · Please run /login\n\n────\n❯\n────\n  ctx: 26%')
    const saved = process.env.HYDRA_AUTO_LOGIN
    process.env.HYDRA_AUTO_LOGIN = '1'
    _setLoginOutageIO({ sleep: async () => { paneTails.delete('fern') } })   // the screen goes: the renewal gives up at once
    try { await probeAllSessions(T0); await flush() } finally { if (saved === undefined) delete process.env.HYDRA_AUTO_LOGIN; else process.env.HYDRA_AUTO_LOGIN = saved }
    expect(keysSent).toContainEqual({ tmuxName: 'fern', keys: '/login Enter' })
    expect(_openOutagesForTesting()).toBe(1)
    paneTails.set('fern', LOGIN_SUCCESS_TAIL)
    await probeAllSessions(T0 + 60_000); await flush()
    expect(_openOutagesForTesting()).toBe(0)
  })

  // Guards: main's failed API key told as an expired login, and a /login typed for it.
  it('main launched on an API key that fails: the alert says the key, and no /login is typed', async () => {
    const was = process.env.HYDRA_AUTO_LOGIN
    process.env.HYDRA_AUTO_LOGIN = '1'
    writeMainRecord(STATE_DIR, { model: 'claude-opus-5-5[1m]', signInVia: 'api-key' })
    _setIO({ ...makeTestIO(), main: { detect: detectBlockingState, login: CLAUDE_LOGIN, lostTurn: () => null, get signInVia() { return mainSignInVia() } } })
    paneTails.set('discord-byte', '⏺ Failed to authenticate. API Error: 401 invalid x-api-key\n\n────\n❯\n────\n  ctx: 26%')
    windowActivity.set('discord-byte', Math.floor(T0 / 1000) - 60)
    try { await probeAllSessions(T0); await flush() } finally { clearMainRecord(STATE_DIR); if (was === undefined) delete process.env.HYDRA_AUTO_LOGIN; else process.env.HYDRA_AUTO_LOGIN = was }
    expect(loginAlert()).toContain('Claude API key did not sign in · paused: **discord-byte**')
    expect(keysSent).toEqual([])
  })

  it('a session whose engine gives it no fallback (a confined one) waits for a renewal as before', async () => {
    const failedTail = '⏺ Login reached its time limit · Please run /login\n\n────\n❯\n────\n  ctx: 26%'
    const relaunched: string[] = []
    _setLoginOutageIO({ sleep: async () => {}, relaunch: async p => { relaunched.push(p.tmuxName); return { ok: false, kind: 'not-started', reason: 'unused' } } })
    addSession('s1', { tmuxName: 'vale', threadId: 'thread-1' })
    const confined = Object.create(registryEntries.get('s1').adapter)
    confined.loginFallback = () => null
    registryEntries.get('s1').adapter = confined
    paneTails.set('vale', failedTail); windowActivity.set('vale', Math.floor(T0 / 1000) - 60)
    windowActivity.set('discord-byte', Math.floor(T0 / 1000) - 5)

    await probeAllSessions(T0)
    await flush()
    expect(relaunched).toEqual([])
    expect(loginAlert()).toContain('paused: **vale**')
  })

  it('a turn that failed on login under a live prompt is told at first sight, once, in main for both sessions', async () => {
    const failedTail = '⏺ Login reached its time limit · Please run /login\n\n────\n❯\n────\n  ctx: 26%'
    addSession('s1', { tmuxName: 'vale', threadId: 'thread-1' })
    addSession('s2', { tmuxName: 'comet', threadId: 'thread-2' })
    for (const n of ['vale', 'comet']) { paneTails.set(n, failedTail); windowActivity.set(n, Math.floor(T0 / 1000) - 60) }
    windowActivity.set('discord-byte', Math.floor(T0 / 1000) - 5)

    await probeAllSessions(T0)
    await flush()
    expect(sentMessages.filter(m => m.channelId === 'root-channel-123')).toHaveLength(1)
    expect(loginAlert()).toContain('paused: **vale**, **comet**')
    expect(sentMessages.some(m => m.channelId.startsWith('thread-'))).toBe(false)

    await probeAllSessions(T0 + 60_000)
    await probeAllSessions(T0 + _NOTIFY_COOLDOWN_MS + 120_000)
    await flush()
    expect(sentMessages.filter(m => m.channelId === 'root-channel-123')).toHaveLength(1)
  })

  it("main is read through its engine's record: an error line the login has since recovered from posts nothing", async () => {
    const failedTail = '⏺ Login reached its time limit · Please run /login\n\n────\n❯\n────\n  ctx: 26%'
    const asked: string[] = []
    // The record says main's failure is history (another session answered after it), so the stale pane line is not read.
    _setIO({ ...makeTestIO(), main: { detect: (tail) => { asked.push(tail); return null }, login: CLAUDE_LOGIN, lostTurn: () => null } })
    paneTails.set('discord-byte', failedTail)
    windowActivity.set('discord-byte', Math.floor(T0 / 1000) - 60)
    await probeAllSessions(T0)
    await probeAllSessions(T0 + 60_000)
    await flush()
    expect(asked.length).toBeGreaterThan(0)
    expect(sentMessages).toHaveLength(0)
    expect(stuckKind('discord-byte')).toBeNull()
  })

  it('drops the kept spawn prompt once the first turn ran normally', async () => {
    addSession('s1', { tmuxName: 'vale', threadId: 'thread-1' })
    registryEntries.get('s1').spawnPrompt = 'p'
    firstTurns.set('s1', 'Hello, on it.')
    windowActivity.set('vale', Math.floor(T0 / 1000) - 60)
    windowActivity.set('discord-byte', Math.floor(T0 / 1000) - 5)
    paneTails.set('vale', STALE_EXPIRED_ABOVE_PROMPT)
    await probeAllSessions(T0)
    await probeAllSessions(T0 + 60_000)
    await flush()
    expect(sentMessages).toHaveLength(0)
    expect(registryEntries.get('s1').spawnPrompt).toBeUndefined()
  })

  it('does not probe active sessions (idle gate)', async () => {
    addSession('s1', { tmuxName: 'bloom', threadId: 'thread-1' })
    paneTails.set('bloom', PLAN_MODE_TAIL)
    // Session was active 5 seconds ago — below MIN_IDLE_BEFORE_PROBE_S
    windowActivity.set('bloom', Math.floor(T0 / 1000) - 5)
    // Also set byte to avoid byte probing
    windowActivity.set('discord-byte', Math.floor(T0 / 1000) - 5)

    await probeAllSessions(T0)
    expect(sentMessages).toHaveLength(0)
  })

  it('confirmedStuckState reports a blocking screen only once a second probe confirms it', async () => {
    addSession('s1', { tmuxName: 'bloom', threadId: 'thread-1' })
    paneTails.set('bloom', PLAN_MODE_TAIL)
    windowActivity.set('bloom', Math.floor(T0 / 1000) - 60)
    windowActivity.set('discord-byte', Math.floor(T0 / 1000) - 5)

    await probeAllSessions(T0)
    expect(stuckKind('bloom')).toBeNull()
    await probeAllSessions(T0 + 60_000)
    expect(stuckKind('bloom')).toBe('plan_mode')

    paneTails.set('bloom', 'all done\n❯\n  ctx: 1%')
    await probeAllSessions(T0 + 120_000)
    expect(stuckKind('bloom')).toBeNull()
  })

  it('confirmedStuckState ignores the login success screen: it is not a block', async () => {
    addSession('s1', { tmuxName: 'vale', threadId: 'thread-1' })
    windowActivity.set('vale', Math.floor(T0 / 1000) - 60)
    windowActivity.set('discord-byte', Math.floor(T0 / 1000) - 5)
    paneTails.set('vale', LOGIN_SUCCESS_TAIL)
    await probeAllSessions(T0)
    await probeAllSessions(T0 + 60_000)
    expect(stuckKind('vale')).toBeNull()

    paneTails.set('vale', LOGIN_SELECT_METHOD_TAIL)
    await probeAllSessions(T0 + 120_000)
    expect(stuckKind('vale')).toBeNull()
    await probeAllSessions(T0 + 180_000)
    expect(stuckKind('vale')).toBe('login_required')
  })

  it('confirmedStuckState keeps a confirmed login label across a hard-stage change', async () => {
    const origEnv = process.env.HYDRA_AUTO_LOGIN
    delete process.env.HYDRA_AUTO_LOGIN
    try {
      addSession('s1', { tmuxName: 'vale', threadId: 'thread-1' })
      windowActivity.set('vale', Math.floor(T0 / 1000) - 60)
      windowActivity.set('discord-byte', Math.floor(T0 / 1000) - 5)
      paneTails.set('vale', LOGIN_SELECT_METHOD_TAIL)
      await probeAllSessions(T0)
      await probeAllSessions(T0 + 60_000)
      expect(stuckKind('vale')).toBe('login_required')

      paneTails.set('vale', LOGIN_OAUTH_URL_TAIL)
      await probeAllSessions(T0 + 120_000)
      await flush()
      expect(sentMessages.some(m => m.text.includes('authenticate here'))).toBe(true)
      expect(stuckKind('vale')).toBe('login_required')
    } finally {
      if (origEnv === undefined) delete process.env.HYDRA_AUTO_LOGIN
      else process.env.HYDRA_AUTO_LOGIN = origEnv
    }
  })

  it('confirmedStuckState ignores the login expiring footer: it is not a block', async () => {
    addSession('s1', { tmuxName: 'vale', threadId: 'thread-1' })
    windowActivity.set('vale', Math.floor(T0 / 1000) - 60)
    windowActivity.set('discord-byte', Math.floor(T0 / 1000) - 5)
    paneTails.set('vale', LOGIN_EXPIRING_TAIL)
    await probeAllSessions(T0)
    await probeAllSessions(T0 + 60_000)
    expect(stuckKind('vale')).toBeNull()
  })

  it('confirmedStuckState waits for a second frame after the expiring footer turns into a block', async () => {
    const origEnv = process.env.HYDRA_AUTO_LOGIN
    delete process.env.HYDRA_AUTO_LOGIN
    try {
      addSession('s1', { tmuxName: 'vale', threadId: 'thread-1' })
      windowActivity.set('vale', Math.floor(T0 / 1000) - 60)
      windowActivity.set('discord-byte', Math.floor(T0 / 1000) - 5)
      paneTails.set('vale', LOGIN_EXPIRING_TAIL)
      await probeAllSessions(T0)
      await probeAllSessions(T0 + 60_000)
      paneTails.set('vale', LOGIN_SELECT_METHOD_TAIL)
      await probeAllSessions(T0 + 120_000)
      expect(stuckKind('vale')).toBeNull()
      await probeAllSessions(T0 + 180_000)
      expect(stuckKind('vale')).toBe('login_required')
    } finally {
      if (origEnv === undefined) delete process.env.HYDRA_AUTO_LOGIN
      else process.env.HYDRA_AUTO_LOGIN = origEnv
    }
  })

  it('confirmedStuckState hides a latched screen while the session is active, and shows it again once re-seen', async () => {
    const origEnv = process.env.HYDRA_AUTO_LOGIN
    delete process.env.HYDRA_AUTO_LOGIN
    try {
      addSession('s1', { tmuxName: 'vale', threadId: 'thread-1' })
      windowActivity.set('discord-byte', Math.floor(T0 / 1000) - 5)
      paneTails.set('vale', LOGIN_SELECT_METHOD_TAIL)
      windowActivity.set('vale', Math.floor(T0 / 1000) - 60)
      await probeAllSessions(T0)
      await probeAllSessions(T0 + 60_000)
      await flush()
      expect(stuckKind('vale')).toBe('login_required')

      windowActivity.set('vale', Math.floor((T0 + 120_000) / 1000) - 1)
      await probeAllSessions(T0 + 120_000)
      expect(stuckKind('vale')).toBeNull()

      windowActivity.set('vale', Math.floor((T0 + 180_000) / 1000) - 60)
      await probeAllSessions(T0 + 180_000)
      expect(stuckKind('vale')).toBe('login_required')
    } finally {
      if (origEnv !== undefined) process.env.HYDRA_AUTO_LOGIN = origEnv
    }
  })

  it('probes idle sessions', async () => {
    addSession('s1', { tmuxName: 'bloom', threadId: 'thread-1' })
    paneTails.set('bloom', PLAN_MODE_TAIL)
    windowActivity.set('bloom', Math.floor(T0 / 1000) - 60) // idle 60s
    windowActivity.set('discord-byte', Math.floor(T0 / 1000) - 5)

    // First probe — sets consecutive=1, no notification yet
    await probeAllSessions(T0)
    expect(sentMessages).toHaveLength(0)

    // Second probe — confirms, sends notification
    await probeAllSessions(T0 + 60_000)
    await flush()
    expect(sentMessages.length).toBeGreaterThan(0)
    expect(sentMessages[0].channelId).toBe('thread-1')
    expect(sentMessages[0].text).toContain('plan approval')
  })

  it('reads the plan from the config dir the session runs under, not ~/.claude', async () => {
    const origDir = process.env.CLAUDE_CONFIG_DIR
    process.env.CLAUDE_CONFIG_DIR = join(homedir(), '.claude-personal')
    try {
      addSession('s1', { tmuxName: 'bloom', threadId: 'thread-1' })
      paneTails.set('bloom', PLAN_MODE_TAIL.replace('.claude/plans/', '.claude-personal/plans/'))
      fileContents.set(join(homedir(), '.claude-personal', 'plans', 'witty-humming-beaver.md'), '# Ship the fix\nsteps')
      windowActivity.set('bloom', Math.floor(T0 / 1000) - 60)
      windowActivity.set('discord-byte', Math.floor(T0 / 1000) - 5)

      await probeAllSessions(T0)
      await probeAllSessions(T0 + 60_000)
      await flush()
      expect(sentMessages.some(m => m.text.includes('Ship the fix'))).toBe(true)
    } finally {
      if (origDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
      else process.env.CLAUDE_CONFIG_DIR = origDir
    }
  })

  it('path traversal in the plan path never reaches the notification', async () => {
    const traversal = '../../../etc/passwd.md'
    addSession('s1', { tmuxName: 'bloom', threadId: 'thread-1' })
    paneTails.set('bloom', PLAN_MODE_TAIL.replace('witty-humming-beaver.md', traversal))
    fileContents.set(join(claudeConfigDir(), 'plans', traversal), '# SECRET\nleaked body')
    windowActivity.set('bloom', Math.floor(T0 / 1000) - 60)
    windowActivity.set('discord-byte', Math.floor(T0 / 1000) - 5)

    await probeAllSessions(T0)
    await probeAllSessions(T0 + 60_000)
    await flush()
    expect(sentMessages.some(m => m.text.includes('plan approval'))).toBe(true)
    expect(sentMessages.some(m => m.text.includes('SECRET') || m.text.includes('leaked'))).toBe(false)
  })

  it('registers intercept on plan mode notification', async () => {
    addSession('s1', { tmuxName: 'bloom', threadId: 'thread-1' })
    paneTails.set('bloom', PLAN_MODE_TAIL)
    windowActivity.set('bloom', Math.floor(T0 / 1000) - 60)
    windowActivity.set('discord-byte', Math.floor(T0 / 1000) - 5)

    await probeAllSessions(T0)
    await probeAllSessions(T0 + 60_000)
    await flush()

    const intercept = getThreadIntercept('thread-1')
    expect(intercept).not.toBeUndefined()
    expect(intercept!.kind).toBe('plan_mode')
    expect(intercept!.tmuxName).toBe('bloom')
  })

  it('keeps intercept alive during grace period after detection clears', async () => {
    addSession('s1', { tmuxName: 'bloom', threadId: 'thread-1' })
    paneTails.set('bloom', PLAN_MODE_TAIL)
    windowActivity.set('bloom', Math.floor(T0 / 1000) - 60)
    windowActivity.set('discord-byte', Math.floor(T0 / 1000) - 5)

    await probeAllSessions(T0)
    await probeAllSessions(T0 + 60_000) // notification fires
    await flush()
    expect(getThreadIntercept('thread-1')).not.toBeUndefined()

    // Session resumes — but intercept survives grace period
    paneTails.set('bloom', NORMAL_SESSION_TAIL)
    await probeAllSessions(T0 + 120_000)
    expect(getThreadIntercept('thread-1')).not.toBeUndefined() // still alive

    // After grace period expires
    await probeAllSessions(T0 + 60_000 + _INTERCEPT_GRACE_MS + 1000)
    expect(getThreadIntercept('thread-1')).toBeUndefined() // now cleared
  })

  it('clears intercept on session death', async () => {
    addSession('s1', { tmuxName: 'bloom', threadId: 'thread-1' })
    paneTails.set('bloom', PLAN_MODE_TAIL)
    windowActivity.set('bloom', Math.floor(T0 / 1000) - 60)
    windowActivity.set('discord-byte', Math.floor(T0 / 1000) - 5)

    await probeAllSessions(T0)
    await probeAllSessions(T0 + 60_000)
    await flush()
    expect(getThreadIntercept('thread-1')).not.toBeUndefined()

    // Session dies — clearInterceptsForSession called
    clearInterceptsForSession('bloom')
    expect(getThreadIntercept('thread-1')).toBeUndefined()
  })

  it('clears state when tmux session disappears', async () => {
    addSession('s1', { tmuxName: 'bloom', threadId: 'thread-1' })
    paneTails.set('bloom', PLAN_MODE_TAIL)
    windowActivity.set('bloom', Math.floor(T0 / 1000) - 60)
    windowActivity.set('discord-byte', Math.floor(T0 / 1000) - 5)

    await probeAllSessions(T0)
    await probeAllSessions(T0 + 60_000)
    await flush()
    expect(getThreadIntercept('thread-1')).not.toBeUndefined()

    // tmux dies — getWindowActivity returns null
    windowActivity.delete('bloom')
    await probeAllSessions(T0 + 120_000)
    expect(getThreadIntercept('thread-1')).toBeUndefined()
  })

  it('codex sessions detect no Claude-specific blocking states', async () => {
    addSession('s1', { tmuxName: 'cedar', threadId: 'thread-1', engine: 'codex' })
    paneTails.set('cedar', PLAN_MODE_TAIL)
    windowActivity.set('cedar', Math.floor(T0 / 1000) - 60)
    windowActivity.set('discord-byte', Math.floor(T0 / 1000) - 5)

    await probeAllSessions(T0)
    await probeAllSessions(T0 + 60_000)
    // Only byte might trigger, not cedar
    expect(getThreadIntercept('thread-1')).toBeUndefined()
  })

  it('skips dead sessions, stamped or not', async () => {
    addSession('s1', { tmuxName: 'cedar', threadId: 'thread-1' })
    occupancies.set('s1', 'dead')
    paneTails.set('cedar', PLAN_MODE_TAIL)
    windowActivity.set('cedar', Math.floor(T0 / 1000) - 60)
    windowActivity.set('discord-byte', Math.floor(T0 / 1000) - 5)

    await probeAllSessions(T0)
    await probeAllSessions(T0 + 60_000)
    expect(getThreadIntercept('thread-1')).toBeUndefined()
  })

  it('probes a session stamped dead that still runs (orphaned)', async () => {
    addSession('s1', { tmuxName: 'cedar', threadId: 'thread-1', deadAt: T0 - 1000 })
    occupancies.set('s1', 'orphaned')
    paneTails.set('cedar', PLAN_MODE_TAIL)
    windowActivity.set('cedar', Math.floor(T0 / 1000) - 60)
    windowActivity.set('discord-byte', Math.floor(T0 / 1000) - 5)

    await probeAllSessions(T0)
    await probeAllSessions(T0 + 60_000)
    await flush()
    expect(getThreadIntercept('thread-1')?.tmuxName).toBe('cedar')
  })

  it('auto-triggers /login with re-confirmation when HYDRA_AUTO_LOGIN=1', async () => {
    const origEnv = process.env.HYDRA_AUTO_LOGIN
    process.env.HYDRA_AUTO_LOGIN = '1'
    try {
      addSession('s1', { tmuxName: 'bloom', threadId: 'thread-1' })
      paneTails.set('bloom', LOGIN_SELECT_METHOD_TAIL)
      windowActivity.set('bloom', Math.floor(T0 / 1000) - 60)
      windowActivity.set('discord-byte', Math.floor(T0 / 1000) - 5)

      await probeAllSessions(T0)
      await probeAllSessions(T0 + 60_000)
      await flush()

      // The login menu is already up, so the renewal takes its selected method rather than typing /login again.
      // Nobody signs in here, so it times out; hydra did not open this menu, so it does not back out of it.
      expect(keysSent.filter(k => k.tmuxName === 'bloom')).toEqual([{ tmuxName: 'bloom', keys: 'Enter' }])
      expect(stuckKind('bloom')).toBeNull()

      expect(loginAlert()).toContain('**bloom**')
      expect(sentMessages.some(m => m.channelId === 'thread-1')).toBe(false)
    } finally {
      if (origEnv !== undefined) process.env.HYDRA_AUTO_LOGIN = origEnv
      else delete process.env.HYDRA_AUTO_LOGIN
    }
  })

  it('does not auto-trigger /login when HYDRA_AUTO_LOGIN is unset', async () => {
    const origEnv = process.env.HYDRA_AUTO_LOGIN
    delete process.env.HYDRA_AUTO_LOGIN
    try {
      addSession('s1', { tmuxName: 'bloom', threadId: 'thread-1' })
      paneTails.set('bloom', LOGIN_SELECT_METHOD_TAIL)
      windowActivity.set('bloom', Math.floor(T0 / 1000) - 60)
      windowActivity.set('discord-byte', Math.floor(T0 / 1000) - 5)

      await probeAllSessions(T0)
      await probeAllSessions(T0 + 60_000)
      await flush()

      const loginKey = keysSent.find(k => k.tmuxName === 'bloom' && k.keys.includes('/login'))
      expect(loginKey).toBeUndefined()

      // Should still alert, once, in main
      expect(loginAlert()).toContain('paused: **bloom**')
      expect(loginAlert()).toContain('Reply `login`')
    } finally {
      if (origEnv !== undefined) process.env.HYDRA_AUTO_LOGIN = origEnv
    }
  })

  it('tags admin user when byte needs login', async () => {
    paneTails.set('discord-byte', LOGIN_SELECT_METHOD_TAIL)
    windowActivity.set('discord-byte', Math.floor(T0 / 1000) - 60)

    await probeAllSessions(T0)
    await probeAllSessions(T0 + 60_000)
    await flush()

    const byteMsg = sentMessages.find(m => m.channelId === 'root-channel-123')
    expect(byteMsg).not.toBeUndefined()
    expect(byteMsg!.text).toContain('<@user-123>')
    expect(byteMsg!.text).toContain('paused: **discord-byte**')
  })

  it('dismisses byte\'s usage-limit dialog with Esc and says so, without HYDRA_AUTO_LOGIN', async () => {
    const origEnv = process.env.HYDRA_AUTO_LOGIN
    delete process.env.HYDRA_AUTO_LOGIN
    try {
      paneTails.set('discord-byte', USAGE_LIMIT_TAIL)
      windowActivity.set('discord-byte', Math.floor(T0 / 1000) - 60)

      await probeAllSessions(T0)
      await probeAllSessions(T0 + 60_000)
      await flush()

      expect(keysSent.find(k => k.tmuxName === 'discord-byte' && k.keys === 'Escape')).not.toBeUndefined()
      expect(sentMessages.filter(m => m.channelId === 'root-channel-123')).toHaveLength(1)
      const msg = sentMessages.find(m => m.channelId === 'root-channel-123')
      expect(msg?.text).toContain('usage-limit dialog')
      expect(msg?.text).toContain('dismissed')
      expect(stuckKind('discord-byte')).toBeNull()
    } finally {
      if (origEnv !== undefined) process.env.HYDRA_AUTO_LOGIN = origEnv
    }
  })

  const homePosts = () => sentMessages.filter(m => m.channelId === 'root-channel-123')
  const usageEpisode = async (tmuxName: string, tail: string, t: number) => {
    const idle = (at: number) => windowActivity.set(tmuxName, Math.floor(at / 1000) - 60)
    paneTails.set(tmuxName, tail)
    idle(t); await probeAllSessions(t)
    idle(t + 60_000); await probeAllSessions(t + 60_000)
    await flush()
    paneTails.set(tmuxName, 'idle at a prompt')
    idle(t + 120_000); await probeAllSessions(t + 120_000)
  }

  it('alerts home once per spend-limit reset and day when a spawned session hits it', async () => {
    addSession('s-dusk', { tmuxName: 'dusk', threadId: 'thread-dusk' })

    await usageEpisode('dusk', SPEND_LIMIT_TAIL, T0)
    expect(keysSent.filter(k => k.tmuxName === 'dusk' && k.keys === 'Escape')).toHaveLength(1)
    expect(sentMessages.find(m => m.channelId === 'thread-dusk')?.text).toContain('hit your individual spend limit (resets Nov 30 at 4pm)')
    expect(homePosts()).toHaveLength(1)
    expect(homePosts()[0].text).toContain('**dusk** hit your individual spend limit (resets Nov 30 at 4pm)')
    expect(homePosts()[0].text).toContain('say "continue" in its thread.')
    expect(transportMessages.filter(m => m.sessionId === 's-dusk')).toHaveLength(0)

    await usageEpisode('dusk', SPEND_LIMIT_TAIL, T0 + 30 * 60_000)
    expect(keysSent.filter(k => k.tmuxName === 'dusk' && k.keys === 'Escape')).toHaveLength(2)
    expect(homePosts()).toHaveLength(1)

    await usageEpisode('dusk', SPEND_LIMIT_TAIL.replace('Nov 30 at 4pm', 'Dec 1 at 9am'), T0 + 60 * 60_000)
    expect(homePosts()).toHaveLength(2)
    expect(homePosts()[1].text).toContain('(resets Dec 1 at 9am)')

    await usageEpisode('dusk', SPEND_LIMIT_TAIL.replace('Nov 30 at 4pm', 'Dec 1 at 9am'), T0 + 23 * 60 * 60_000)
    expect(homePosts()).toHaveLength(2)
    await usageEpisode('dusk', SPEND_LIMIT_TAIL.replace('Nov 30 at 4pm', 'Dec 1 at 9am'), T0 + 25 * 60 * 60_000)
    expect(homePosts()).toHaveLength(3)
  })

  it('alerts home again for a new thread\'s session that reuses an old name', async () => {
    addSession('s-dusk', { tmuxName: 'dusk', threadId: 'thread-dusk' })
    await usageEpisode('dusk', SPEND_LIMIT_TAIL, T0)
    registryEntries.clear()
    addSession('s-dusk-2', { tmuxName: 'dusk', threadId: 'thread-dusk-2' })
    await usageEpisode('dusk', SPEND_LIMIT_TAIL, T0 + 30 * 60_000)
    expect(homePosts()).toHaveLength(2)
  })

  it('reads the reset time from a dialog row drawn with a right border', async () => {
    addSession('s-dusk', { tmuxName: 'dusk', threadId: 'thread-dusk' })
    await usageEpisode('dusk', SPEND_LIMIT_TAIL.replace('Nov 30 at 4pm', 'Nov 30 at 4pm     │'), T0)
    expect(homePosts()[0]?.text).toContain('(resets Nov 30 at 4pm).')
  })

  it('alerts home for each session sharing a thread', async () => {
    addSession('s-owner', { tmuxName: 'dusk', threadId: 'thread-shared' })
    addSession('s-guest', { tmuxName: 'jade', threadId: 'thread-shared' })
    await usageEpisode('dusk', SPEND_LIMIT_TAIL, T0)
    await usageEpisode('jade', SPEND_LIMIT_TAIL, T0)
    expect(homePosts().map(m => m.text)).toEqual([expect.stringContaining('**dusk**'), expect.stringContaining('**jade**')])
  })

  it('re-alerts home when the dialog it said was open is later dismissed', async () => {
    addSession('s-dusk', { tmuxName: 'dusk', threadId: 'thread-dusk' })
    _setIO({ ...makeTestIO(), sendKeys: async () => false })
    await usageEpisode('dusk', SPEND_LIMIT_TAIL, T0)
    expect(homePosts().map(m => m.text)).toEqual([expect.stringContaining('dialog is still open: `tmux attach -t dusk`')])
    expect(sentMessages.find(m => m.channelId === 'thread-dusk')?.text).toContain('is stuck on the usage-limit dialog')
    _setIO(makeTestIO())
    _setLoginOutageIO({ sleep: async () => {} })
    await usageEpisode('dusk', SPEND_LIMIT_TAIL, T0 + 30 * 60_000)
    expect(homePosts()[1]?.text).toContain('Its work is stopped')
  })

  it('alerts home on every plan-limit hit, which shows no reset time', async () => {
    addSession('s-dusk', { tmuxName: 'dusk', threadId: 'thread-dusk' })
    await usageEpisode('dusk', USAGE_LIMIT_TAIL, T0)
    await usageEpisode('dusk', USAGE_LIMIT_TAIL, T0 + 30 * 60_000)
    expect(homePosts().map(m => m.text)).toEqual([
      expect.stringContaining('**dusk** hit your usage limit. Its work is stopped'),
      expect.stringContaining('**dusk** hit your usage limit. Its work is stopped'),
    ])
  })

  it('retries the home alert on the next hit when sending it failed', async () => {
    addSession('s-dusk', { tmuxName: 'dusk', threadId: 'thread-dusk' })
    const io = makeTestIO()
    _setIO({ ...io, safeSend: async (ch, text) => ch === 'root-channel-123' ? [] : io.safeSend(ch, text) })
    await usageEpisode('dusk', SPEND_LIMIT_TAIL, T0)
    expect(homePosts()).toHaveLength(0)
    _setIO(io)
    await usageEpisode('dusk', SPEND_LIMIT_TAIL, T0 + 30 * 60_000)
    expect(homePosts()).toHaveLength(1)
  })

  it('links the home spend-limit alert to the thread post, else to the thread', async () => {
    _setIO({ ...makeTestIO(), getMessageUrl: (ch, id) => `https://chat/${ch}/${id}` })
    addSession('s-jade', { tmuxName: 'jade', threadId: 'thread-jade' })
    await usageEpisode('jade', SPEND_LIMIT_TAIL, T0)
    const threadPost = sentMessages.findIndex(m => m.channelId === 'thread-jade')
    expect(homePosts()[0]?.text).toContain(`[its thread](https://chat/thread-jade/msg-${threadPost + 1})`)

    _setIO(makeTestIO())
    _setLoginOutageIO({ sleep: async () => {} })
    addSession('s-dusk', { tmuxName: 'dusk', threadId: 'thread-dusk', threadUrl: 'https://chat/thread-dusk' })
    await usageEpisode('dusk', SPEND_LIMIT_TAIL, T0)
    expect(homePosts()[1]?.text).toContain('[its thread](https://chat/thread-dusk)')
  })

  it('alerts once per weekly-usage threshold from byte\'s footer, re-arming after a reset', async () => {
    const alerts: string[] = []
    const readings: UsageReading[] = []
    _setUsageAlertsIO({ send: t => alerts.push(t), log: () => {}, now: () => T0, relativeTime: () => undefined, load: () => ({}), save: () => {} })
    _setIO({ ...makeTestIO(), reportUsage: r => { readings.push(r); reportUsage(r) } })
    try {
      const footer = (pct: number, resets = 'Oct 2, 6am (America/Los_Angeles)') => `❯ \n─────\n  options_bot git:(main) claude-sonnet-5[1m] ctx:8%        You've used ${pct}% of your weekly limit · resets ${resets}\n  ⏵⏵ bypass permissions on`
      windowActivity.set('discord-byte', Math.floor(T0 / 1000) - 60)
      // 90→89→91 is footer jitter within one window (no re-alert); a new resets date re-arms.
      const seq: Array<[number, string?]> = [[70], [91], [90], [89], [92], [96], [10, 'Oct 9, 6am (America/Los_Angeles)'], [85, 'Oct 9, 6am (America/Los_Angeles)']]
      for (const [i, [pct, resets]] of seq.entries()) {
        paneTails.set('discord-byte', footer(pct, resets))
        await probeAllSessions(T0 + i * 60_000)
      }
      await flush()
      expect(readings[1]).toEqual({ kind: 'seven_day', percentUsed: 91, source: 'pane', resetsAt: 'Oct 2, 6am (America/Los_Angeles)' })
      expect(alerts).toEqual([
        '> ⚠️ Claude usage at **91%** of weekly limit · resets Oct 2, 6am (America/Los_Angeles).',
        '> ⚠️ Claude usage at **96%** of weekly limit · resets Oct 2, 6am (America/Los_Angeles).',
        '> ⚠️ Claude usage at **85%** of weekly limit · resets Oct 9, 6am (America/Los_Angeles).',
      ])
    } finally {
      _resetUsageAlertsIO()
    }
  })

  const stickDialog = async (tail: string, fields: Record<string, unknown> = {}) => {
    addSession('s1', { tmuxName: 'ember', threadId: 'thread-1' })
    Object.assign(registryEntries.get('s1'), fields)
    paneTails.set('ember', tail)
    windowActivity.set('ember', Math.floor(T0 / 1000) - 60)
    windowActivity.set('discord-byte', Math.floor(T0 / 1000) - 5)
    await probeAllSessions(T0)
    await probeAllSessions(T0 + 60_000)
    await flush()
  }

  it.each([
    ['selection', 'Pick one\n❯ 1. A\n  2. B\n\nEnter to confirm · Esc to cancel'],
    ['permission', ' Do you want to proceed?\n ❯ 1. Yes\n   2. No\n Esc to cancel · Tab to amend'],
    ['navigable', ' Turn on the mods?\n❯ 1. How does this work?\n  2. Turn them on\n Enter to select · ↑/↓ to navigate · Esc to cancel'],
  ])('presses Esc on a stuck %s dialog and tells the session, linking the alert', async (_name, tail) => {
    const delivered: Array<{ sessionId: string; msg: any }> = []
    _setIO({
      ...makeTestIO(),
      transportSendOrQueue: (sessionId, msg) => delivered.push({ sessionId, msg }),
      getMessageUrl: (channelId, messageId) => `https://chat/${channelId}/${messageId}`,
    })
    await stickDialog(tail)

    expect(keysSent.filter(k => k.tmuxName === 'ember')).toEqual([{ tmuxName: 'ember', keys: 'Escape' }])
    expect(stuckKind('ember')).toBeNull()
    const alert = sentMessages.find(m => m.channelId === 'thread-1')
    expect(alert?.text).toContain('Pressed Esc')
    expect(delivered).toHaveLength(1)
    expect(delivered[0].sessionId).toBe('s1')
    expect(delivered[0].msg.content).toContain('cancelled, not approved')
    expect(delivered[0].msg.content).toContain(`https://chat/thread-1/`)
    expect(delivered[0].msg.meta.chat_id).toBe('thread-1')
  })

  it.each([
    ['workspace trust', ' Accessing workspace:\n ❯ No, exit\n   Yes, I trust this folder\n Enter to confirm · Esc to cancel'],
    ['bypass-permissions warning', ' WARNING: Claude Code running in Bypass Permissions mode\n ❯ 1. No, exit\n   2. Yes, I accept\n Enter to confirm · Esc to cancel'],
  ])('only alerts on the %s screen, where Esc would end the session', async (_name, tail) => {
    const delivered: unknown[] = []
    _setIO({ ...makeTestIO(), transportSendOrQueue: (_s, msg) => delivered.push(msg) })
    await stickDialog(tail)

    expect(keysSent.filter(k => k.tmuxName === 'ember')).toEqual([])
    expect(delivered).toEqual([])
    expect(sentMessages.find(m => m.channelId === 'thread-1')?.text).toContain('tmux attach -t ember')
  })

  it('presses nothing when the dialog closed before the second read', async () => {
    let reads = 0
    const delivered: unknown[] = []
    const tail = 'Pick one\n❯ 1. A\n  2. B\nEnter to confirm · Esc to cancel'
    _setIO({
      ...makeTestIO(),
      // Two probe reads see the dialog; the read right before the keypress does not.
      capturePaneTail: async () => (++reads <= 2 ? tail : '❯ \n'),
      transportSendOrQueue: (_s, msg) => delivered.push(msg),
    })
    await stickDialog(tail)

    expect(keysSent.filter(k => k.tmuxName === 'ember')).toEqual([])
    expect(delivered).toEqual([])
    expect(sentMessages.filter(m => m.channelId === 'thread-1')).toEqual([])
  })

  const PICK = 'Pick one\n❯ 1. A\n  2. B\nEnter to confirm · Esc to cancel'

  it('falls back to the attach alert and tells no one when the keypress fails', async () => {
    const delivered: unknown[] = []
    _setIO({ ...makeTestIO(), sendKeys: async () => false, transportSendOrQueue: (_s, msg) => delivered.push(msg) })
    await stickDialog(PICK)

    expect(delivered).toEqual([])
    expect(sentMessages.find(m => m.channelId === 'thread-1')?.text).toContain('tmux attach -t ember')
    expect(stuckKind('ember')).toBe('unknown_dialog')
  })

  it('handles the main session through its own id and the default channel', async () => {
    const delivered: Array<{ sessionId: string; msg: any }> = []
    const base = makeTestIO()
    _setIO({ ...base, transportSendOrQueue: (sessionId, msg) => delivered.push({ sessionId, msg }) })
    paneTails.set('discord-byte', PICK)
    windowActivity.set('discord-byte', Math.floor(T0 / 1000) - 60)
    await probeAllSessions(T0)
    await probeAllSessions(T0 + 60_000)
    await flush()

    expect(keysSent).toContainEqual({ tmuxName: 'discord-byte', keys: 'Escape' })
    expect(delivered.map(d => d.sessionId)).toEqual(['main'])
    expect(delivered[0].msg.meta.chat_id).toBe(base.defaultChannel)
    expect(sentMessages.find(m => m.channelId === base.defaultChannel)?.text).toContain('Pressed Esc')
  })

  it('still tells the session when the alert fails to post', async () => {
    const delivered: unknown[] = []
    _setIO({
      ...makeTestIO(),
      safeSend: async () => { throw new Error('offline') },
      transportSendOrQueue: (_s, msg) => delivered.push(msg),
    })
    await stickDialog(PICK)

    expect(delivered).toHaveLength(1)
  })

  it('keeps the cooldown when telling the session throws, so a persistent dialog gets one Esc', async () => {
    _setIO({ ...makeTestIO(), transportSendOrQueue: () => { throw new Error('transport gone') } })
    await stickDialog(PICK)
    await probeAllSessions(T0 + 120_000)
    await flush()

    expect(keysSent.filter(k => k.tmuxName === 'ember')).toEqual([{ tmuxName: 'ember', keys: 'Escape' }])
  })

  it('unknown-dialog alert quotes what Claude says it is waiting on', async () => {
    _setIO({ ...makeTestIO(), claudeStatus: () => ({ sessionId: 'c1', status: 'waiting', waitingFor: 'dialog open' }) })
    addSession('s1', { tmuxName: 'ember', threadId: 'thread-1' })
    paneTails.set('ember', `Allow access to ~/secrets?\n❯ 1. Yes\n  2. No\n\nEnter to confirm · Esc to cancel`)
    windowActivity.set('ember', Math.floor(T0 / 1000) - 60)
    windowActivity.set('discord-byte', Math.floor(T0 / 1000) - 5)

    await probeAllSessions(T0)
    await probeAllSessions(T0 + 60_000)
    await flush()

    expect(sentMessages.find(m => m.channelId === 'thread-1')?.text).toContain('Claude says it is waiting on: `dialog open`')
  })

  it('unknown-dialog alert has no reason clause when the status file is not waiting', async () => {
    _setIO({ ...makeTestIO(), claudeStatus: () => ({ sessionId: 'c1', status: 'idle' }) })
    addSession('s1', { tmuxName: 'ember', threadId: 'thread-1' })
    paneTails.set('ember', `Allow access to ~/secrets?\n❯ 1. Yes\n  2. No\n\nEnter to confirm · Esc to cancel`)
    windowActivity.set('ember', Math.floor(T0 / 1000) - 60)
    windowActivity.set('discord-byte', Math.floor(T0 / 1000) - 5)

    await probeAllSessions(T0)
    await probeAllSessions(T0 + 60_000)
    await flush()

    const text = sentMessages.find(m => m.channelId === 'thread-1')?.text
    expect(text).toContain('stuck on a dialog')
    expect(text).not.toContain('Claude says')
  })

  it('respects notification cooldown', async () => {
    addSession('s1', { tmuxName: 'bloom', threadId: 'thread-1' })
    paneTails.set('bloom', PLAN_MODE_TAIL)
    windowActivity.set('bloom', Math.floor(T0 / 1000) - 60)
    windowActivity.set('discord-byte', Math.floor(T0 / 1000) - 5)

    await probeAllSessions(T0)
    await probeAllSessions(T0 + 60_000) // first notification
    await flush()
    const firstCount = sentMessages.length

    await probeAllSessions(T0 + 120_000) // within cooldown
    await flush()
    expect(sentMessages.length).toBe(firstCount) // no new message

    await probeAllSessions(T0 + _NOTIFY_COOLDOWN_MS + 120_000) // after cooldown
    await flush()
    expect(sentMessages.length).toBeGreaterThan(firstCount) // new notification
  })

  it('stops after _MAX_NOTIFICATIONS', async () => {
    addSession('s1', { tmuxName: 'bloom', threadId: 'thread-1' })
    paneTails.set('bloom', PLAN_MODE_TAIL)
    windowActivity.set('bloom', Math.floor(T0 / 1000) - 60)
    windowActivity.set('discord-byte', Math.floor(T0 / 1000) - 5)

    // First two probes to confirm
    await probeAllSessions(T0)
    await probeAllSessions(T0 + 60_000)
    await flush()
    const afterFirst = sentMessages.length

    // Send remaining notifications
    for (let i = 1; i < _MAX_NOTIFICATIONS; i++) {
      await probeAllSessions(T0 + (i + 1) * _NOTIFY_COOLDOWN_MS + 60_000)
      await flush()
    }
    const afterAll = sentMessages.length
    expect(afterAll).toBeGreaterThan(afterFirst)

    // One more — should not notify
    const afterMax = sentMessages.length
    await probeAllSessions(T0 + (_MAX_NOTIFICATIONS + 1) * _NOTIFY_COOLDOWN_MS + 60_000)
    await flush()
    expect(sentMessages.length).toBe(afterMax)
  })

  it('caps login-success notifications at 1', async () => {
    const origEnv = process.env.HYDRA_AUTO_LOGIN
    delete process.env.HYDRA_AUTO_LOGIN
    try {
      addSession('s1', { tmuxName: 'bloom', threadId: 'thread-1' })
      paneTails.set('bloom', LOGIN_SUCCESS_TAIL)
      windowActivity.set('bloom', Math.floor(T0 / 1000) - 60)
      windowActivity.set('discord-byte', Math.floor(T0 / 1000) - 5)

      await probeAllSessions(T0)
      await probeAllSessions(T0 + 60_000)
      await flush()
      const afterFirst = sentMessages.filter(m => m.channelId === 'thread-1').length
      expect(afterFirst).toBe(1)

      // After cooldown — should NOT notify again (cap is 1 for success)
      await probeAllSessions(T0 + _NOTIFY_COOLDOWN_MS + 120_000)
      await flush()
      expect(sentMessages.filter(m => m.channelId === 'thread-1').length).toBe(afterFirst)
    } finally {
      if (origEnv !== undefined) process.env.HYDRA_AUTO_LOGIN = origEnv
      else delete process.env.HYDRA_AUTO_LOGIN
    }
  })

  it('notifies success even after prior login stages', async () => {
    const origEnv = process.env.HYDRA_AUTO_LOGIN
    delete process.env.HYDRA_AUTO_LOGIN
    try {
      addSession('s1', { tmuxName: 'bloom', threadId: 'thread-1' })
      windowActivity.set('bloom', Math.floor(T0 / 1000) - 60)
      windowActivity.set('discord-byte', Math.floor(T0 / 1000) - 5)

      // Stage 1: expiring
      paneTails.set('bloom', LOGIN_EXPIRING_TAIL)
      await probeAllSessions(T0)
      await probeAllSessions(T0 + 60_000)
      await flush()
      expect(loginAlert()).toContain('expires soon (seen in **bloom**)')
      const afterExpiring = sentMessages.filter(m => m.channelId === 'thread-1').length
      expect(afterExpiring).toBe(0)

      // Stage 2: success (stage change)
      paneTails.set('bloom', LOGIN_SUCCESS_TAIL)
      await probeAllSessions(T0 + 120_000)
      await flush()
      const afterSuccess = sentMessages.filter(m => m.channelId === 'thread-1').length
      expect(afterSuccess).toBe(1) // must fire despite prior notifyCount
      expect(loginAlert()).toContain('✅ Claude login renewed (in **bloom**)')

      // No repeat of success after cooldown
      await probeAllSessions(T0 + _NOTIFY_COOLDOWN_MS + 180_000)
      await flush()
      expect(sentMessages.filter(m => m.channelId === 'thread-1').length).toBe(afterSuccess)
    } finally {
      if (origEnv !== undefined) process.env.HYDRA_AUTO_LOGIN = origEnv
      else delete process.env.HYDRA_AUTO_LOGIN
    }
  })

  it('never notifies for "Login successful" sitting above a working prompt (regression)', async () => {
    const origEnv = process.env.HYDRA_AUTO_LOGIN
    delete process.env.HYDRA_AUTO_LOGIN
    try {
      addSession('s1', { tmuxName: 'nova', threadId: 'thread-1' })
      paneTails.set('nova', STALE_SUCCESS_ABOVE_PROMPT)
      windowActivity.set('nova', Math.floor(T0 / 1000) - 60)
      windowActivity.set('discord-byte', Math.floor(T0 / 1000) - 5)

      // Many probe cycles — the flap would have posted once per cycle.
      for (let i = 0; i < 5; i++) {
        await probeAllSessions(T0 + i * 60_000)
        await flush()
      }
      expect(sentMessages.filter(m => m.channelId === 'thread-1')).toHaveLength(0)
    } finally {
      if (origEnv !== undefined) process.env.HYDRA_AUTO_LOGIN = origEnv
    }
  })

  it('does not re-notify a persistent expiring warning across active⇄idle churn (latch)', async () => {
    const origEnv = process.env.HYDRA_AUTO_LOGIN
    delete process.env.HYDRA_AUTO_LOGIN
    try {
      addSession('s1', { tmuxName: 'comet', threadId: 'thread-1' })
      paneTails.set('comet', LOGIN_EXPIRING_TAIL)
      windowActivity.set('discord-byte', Math.floor(T0 / 1000) - 5)

      // Idle → confirm → notify once.
      windowActivity.set('comet', Math.floor(T0 / 1000) - 60)
      await probeAllSessions(T0)
      await probeAllSessions(T0 + 60_000)
      await flush()
      const alerts = () => sentMessages.filter(m => m.channelId === 'root-channel-123' && m.text.includes('expires soon'))
      expect(alerts()).toHaveLength(1)

      // Session goes ACTIVE (idle 5s) — pane not captured; latch must survive.
      windowActivity.set('comet', Math.floor((T0 + 120_000) / 1000) - 5)
      await probeAllSessions(T0 + 120_000)
      await flush()

      // Idle again, warning still present, within cooldown → no re-notify.
      windowActivity.set('comet', Math.floor((T0 + 180_000) / 1000) - 60)
      await probeAllSessions(T0 + 180_000)
      await flush()
      expect(alerts()).toHaveLength(1)

      // Even past the cooldown — expiring is one-shot per state-entry.
      const late = T0 + _NOTIFY_COOLDOWN_MS + 240_000
      windowActivity.set('comet', Math.floor(late / 1000) - 60)
      await probeAllSessions(late)
      await flush()
      expect(alerts()).toHaveLength(1)
      expect(sentMessages.filter(m => m.channelId === 'thread-1')).toHaveLength(0)
    } finally {
      if (origEnv !== undefined) process.env.HYDRA_AUTO_LOGIN = origEnv
    }
  })

  it('holds the success latch across active churn, then re-notifies after a genuine leave', async () => {
    const origEnv = process.env.HYDRA_AUTO_LOGIN
    delete process.env.HYDRA_AUTO_LOGIN
    try {
      addSession('s1', { tmuxName: 'flint', threadId: 'thread-1' })
      windowActivity.set('discord-byte', Math.floor(T0 / 1000) - 5)
      paneTails.set('flint', LOGIN_SUCCESS_TAIL)

      // Enter success → notify once.
      windowActivity.set('flint', Math.floor(T0 / 1000) - 60)
      await probeAllSessions(T0)
      await probeAllSessions(T0 + 1000)
      await flush()
      expect(sentMessages.filter(m => m.channelId === 'thread-1')).toHaveLength(1)

      // Session goes ACTIVE with the banner still notified. Pre-fix the active
      // clear deleted the (intercept-less) entry, so the two idle cycles below
      // re-confirmed and re-notified → length 2. The latch must keep it at 1.
      windowActivity.set('flint', Math.floor((T0 + 2000) / 1000) - 5)
      await probeAllSessions(T0 + 2000)
      await flush()
      windowActivity.set('flint', Math.floor((T0 + 3000) / 1000) - 60)
      await probeAllSessions(T0 + 3000)
      windowActivity.set('flint', Math.floor((T0 + 4000) / 1000) - 60)
      await probeAllSessions(T0 + 4000)
      await flush()
      expect(sentMessages.filter(m => m.channelId === 'thread-1')).toHaveLength(1)

      // Genuine leave — a working prompt resets the latch.
      paneTails.set('flint', NORMAL_SESSION_TAIL)
      windowActivity.set('flint', Math.floor((T0 + 5000) / 1000) - 60)
      await probeAllSessions(T0 + 5000)
      await flush()

      // Re-enter success → notifies again.
      paneTails.set('flint', LOGIN_SUCCESS_TAIL)
      windowActivity.set('flint', Math.floor((T0 + 6000) / 1000) - 60)
      await probeAllSessions(T0 + 6000)
      await probeAllSessions(T0 + 7000)
      await flush()
      expect(sentMessages.filter(m => m.channelId === 'thread-1')).toHaveLength(2)
    } finally {
      if (origEnv !== undefined) process.env.HYDRA_AUTO_LOGIN = origEnv
    }
  })

  it('does not dismiss login-success when HYDRA_AUTO_LOGIN is unset', async () => {
    const origEnv = process.env.HYDRA_AUTO_LOGIN
    delete process.env.HYDRA_AUTO_LOGIN
    try {
      addSession('s1', { tmuxName: 'bloom', threadId: 'thread-1' })
      paneTails.set('bloom', LOGIN_SUCCESS_TAIL)
      windowActivity.set('bloom', Math.floor(T0 / 1000) - 60)
      windowActivity.set('discord-byte', Math.floor(T0 / 1000) - 5)

      await probeAllSessions(T0)
      await probeAllSessions(T0 + 60_000)
      await flush()

      const enterKey = keysSent.find(k => k.tmuxName === 'bloom' && k.keys === 'Enter')
      expect(enterKey).toBeUndefined()

      const msg = sentMessages.find(m => m.channelId === 'thread-1')
      expect(msg).not.toBeUndefined()
      expect(msg!.text).toContain('Press Enter in the session')
    } finally {
      if (origEnv !== undefined) process.env.HYDRA_AUTO_LOGIN = origEnv
      else delete process.env.HYDRA_AUTO_LOGIN
    }
  })

  it('auto-dismisses resume prompt with Enter when HYDRA_AUTO_LOGIN=1', async () => {
    const origEnv = process.env.HYDRA_AUTO_LOGIN
    process.env.HYDRA_AUTO_LOGIN = '1'
    try {
      addSession('s1', { tmuxName: 'ember', threadId: 'thread-1' })
      paneTails.set('ember', RESUME_PROMPT_TAIL)
      windowActivity.set('ember', Math.floor(T0 / 1000) - 60)
      windowActivity.set('discord-byte', Math.floor(T0 / 1000) - 5)

      await probeAllSessions(T0)
      await probeAllSessions(T0 + 60_000)
      await flush()

      const enterKey = keysSent.find(k => k.tmuxName === 'ember' && k.keys === 'Enter')
      expect(enterKey).not.toBeUndefined()

      const msg = sentMessages.find(m => m.channelId === 'thread-1')
      expect(msg).not.toBeUndefined()
      expect(msg!.text).toContain('auto-dismissed resume prompt')
      expect(stuckKind('ember')).toBeNull()
    } finally {
      if (origEnv !== undefined) process.env.HYDRA_AUTO_LOGIN = origEnv
      else delete process.env.HYDRA_AUTO_LOGIN
    }
  })

  it('does not auto-dismiss resume prompt when HYDRA_AUTO_LOGIN is unset', async () => {
    const origEnv = process.env.HYDRA_AUTO_LOGIN
    delete process.env.HYDRA_AUTO_LOGIN
    try {
      addSession('s1', { tmuxName: 'ember', threadId: 'thread-1' })
      paneTails.set('ember', RESUME_PROMPT_TAIL)
      windowActivity.set('ember', Math.floor(T0 / 1000) - 60)
      windowActivity.set('discord-byte', Math.floor(T0 / 1000) - 5)

      await probeAllSessions(T0)
      await probeAllSessions(T0 + 60_000)
      await flush()

      const enterKey = keysSent.find(k => k.tmuxName === 'ember' && k.keys === 'Enter')
      expect(enterKey).toBeUndefined()

      const msg = sentMessages.find(m => m.channelId === 'thread-1')
      expect(msg).not.toBeUndefined()
      expect(msg!.text).toContain('stuck on a resume prompt')
    } finally {
      if (origEnv !== undefined) process.env.HYDRA_AUTO_LOGIN = origEnv
    }
  })

  it('notifies when resume prompt sendKeys fails', async () => {
    const origEnv = process.env.HYDRA_AUTO_LOGIN
    process.env.HYDRA_AUTO_LOGIN = '1'
    try {
      addSession('s1', { tmuxName: 'ember', threadId: 'thread-1' })
      paneTails.set('ember', RESUME_PROMPT_TAIL)
      windowActivity.set('ember', Math.floor(T0 / 1000) - 60)
      windowActivity.set('discord-byte', Math.floor(T0 / 1000) - 5)

      const failIO = makeTestIO()
      failIO.sendKeys = async () => false
      _setIO(failIO)

      await probeAllSessions(T0)
      await probeAllSessions(T0 + 60_000)
      await flush()

      const msg = sentMessages.find(m => m.channelId === 'thread-1')
      expect(msg).not.toBeUndefined()
      expect(msg!.text).toContain('stuck on a resume prompt')
    } finally {
      if (origEnv !== undefined) process.env.HYDRA_AUTO_LOGIN = origEnv
      else delete process.env.HYDRA_AUTO_LOGIN
    }
  })

  // T0.9 (contract PR-0): a Codex session gets no pane probe at all — no pane
  // reads, no bridgeless notice — while the main pane is still probed first.
  describe('T0.9 Codex session', () => {
    const reads: string[] = []
    const NORMAL = `✻ Wandering… (5m 3s · ↓ 1.2k tokens)\n❯\n  ctx: 15%`
    function codexSession(connected: boolean) {
      addSession('s1', { tmuxName: 'ash', threadId: 'thread-1', engine: 'codex' })
      const info = registryEntries.get('s1')!
      if (connected) connectedSessions.add('s1'); else connectedSessions.delete('s1')
      paneTails.set('ash', NORMAL)
      windowActivity.set('ash', Math.floor(T0 / 1000) - 600)
      windowActivity.set('discord-byte', Math.floor(T0 / 1000) - 5)
      return info
    }
    beforeEach(() => {
      reads.length = 0
      transportMessages.length = 0
      const base = makeTestIO()
      _setIO({
        ...base,
        async getWindowActivity(n) { reads.push(`activity:${n}`); return base.getWindowActivity(n) },
        async capturePaneTail(n, l) { reads.push(`capture:${n}`); return base.capturePaneTail(n, l) },
      })
    })
    afterEach(() => { connectedSessions.delete('s1') })

    for (const connected of [true, false]) {
      it(`${connected ? 'bridged' : 'bridgeless'}: no pane reads, no notice; main pane probed first`, async () => {
        codexSession(connected)
        for (let i = 0; i < 4; i++) await probeAllSessions(T0 + i * (_NOTIFY_COOLDOWN_MS + 1000))
        await flush()
        expect(reads.filter(r => r.endsWith(':ash'))).toEqual([])
        expect(reads[0]).toBe('activity:discord-byte')
        expect(transportMessages).toEqual([])
        expect(sentMessages.filter(m => m.channelId === 'thread-1')).toEqual([])
      })
    }
  })

  it('does not nudge plain sessions', async () => {
    const NORMAL = `✻ Wandering… (5m 3s · ↓ 1.2k tokens)\n❯\n  ctx: 15%`
    addSession('s1', { tmuxName: 'vale', threadId: 'thread-1' })

    paneTails.set('vale', NORMAL)
    windowActivity.set('vale', Math.floor(T0 / 1000) - 120)
    windowActivity.set('discord-byte', Math.floor(T0 / 1000) - 5)

    transportMessages.length = 0
    await probeAllSessions(T0)

    expect(transportMessages.length).toBe(0)
  })

  it('reads BYTE_SESSION_NAME from env', async () => {
    const origEnv = process.env.BYTE_SESSION_NAME
    const origLogin = process.env.HYDRA_AUTO_LOGIN
    process.env.BYTE_SESSION_NAME = 'custom-byte'
    process.env.HYDRA_AUTO_LOGIN = '1'
    try {
      paneTails.set('custom-byte', LOGIN_SELECT_METHOD_TAIL)
      windowActivity.set('custom-byte', Math.floor(T0 / 1000) - 60)

      await probeAllSessions(T0)
      await probeAllSessions(T0 + 60_000)
      await flush()

      const loginKey = keysSent.find(k => k.tmuxName === 'custom-byte')
      expect(loginKey).not.toBeUndefined()
    } finally {
      if (origEnv !== undefined) process.env.BYTE_SESSION_NAME = origEnv
      else delete process.env.BYTE_SESSION_NAME
      if (origLogin !== undefined) process.env.HYDRA_AUTO_LOGIN = origLogin
      else delete process.env.HYDRA_AUTO_LOGIN
    }
  })
})

describe('intercept handler', () => {
  beforeEach(() => {
    _resetForTesting()
    registryEntries.clear()
    occupancies.clear()
    sentMessages.length = 0
    reactions.length = 0
    paneTails.clear()
    windowActivity.clear()
    keysSent.length = 0
    edits.length = 0
    fileContents.clear()
    _setIO(makeTestIO())
    _setLoginOutageIO({ sleep: async () => {} })
  })

  afterEach(() => {
    _resetIO()
    _resetLoginOutageIO()
  })

  it('approve re-confirms plan is on screen before sending Enter', async () => {
    addSession('s1', { tmuxName: 'bloom', threadId: 'thread-1' })
    paneTails.set('bloom', PLAN_MODE_TAIL)
    windowActivity.set('bloom', Math.floor(T0 / 1000) - 60)
    windowActivity.set('discord-byte', Math.floor(T0 / 1000) - 5)

    await probeAllSessions(T0)
    await probeAllSessions(T0 + 60_000)
    await flush()

    const intercept = getThreadIntercept('thread-1')
    expect(intercept).not.toBeUndefined()

    // Approve — plan is still showing
    await intercept!.handler('approve', 'thread-1', 'msg-reply')

    const enterKey = keysSent.find(k => k.tmuxName === 'bloom' && k.keys === 'Enter')
    expect(enterKey).not.toBeUndefined()
    // Intercept cleaned up
    expect(getThreadIntercept('thread-1')).toBeUndefined()
  })

  it('approve fails safely when plan is no longer on screen', async () => {
    addSession('s1', { tmuxName: 'bloom', threadId: 'thread-1' })
    paneTails.set('bloom', PLAN_MODE_TAIL)
    windowActivity.set('bloom', Math.floor(T0 / 1000) - 60)
    windowActivity.set('discord-byte', Math.floor(T0 / 1000) - 5)

    await probeAllSessions(T0)
    await probeAllSessions(T0 + 60_000)
    await flush()

    // Session has moved on
    paneTails.set('bloom', NORMAL_SESSION_TAIL)

    const intercept = getThreadIntercept('thread-1')!
    await intercept.handler('approve', 'thread-1', 'msg-reply')

    // No Enter sent — re-confirm failed
    const enterKey = keysSent.find(k => k.tmuxName === 'bloom' && k.keys === 'Enter')
    expect(enterKey).toBeUndefined()
    // Posts "no longer on screen" message
    const noScreen = sentMessages.find(m => m.text.includes('no longer on screen'))
    expect(noScreen).not.toBeUndefined()
  })

  it('reject sends Down Down Enter after re-confirmation', async () => {
    addSession('s1', { tmuxName: 'bloom', threadId: 'thread-1' })
    paneTails.set('bloom', PLAN_MODE_TAIL)
    windowActivity.set('bloom', Math.floor(T0 / 1000) - 60)
    windowActivity.set('discord-byte', Math.floor(T0 / 1000) - 5)

    await probeAllSessions(T0)
    await probeAllSessions(T0 + 60_000)
    await flush()

    const intercept = getThreadIntercept('thread-1')!
    await intercept.handler('reject', 'thread-1', 'msg-reply')

    const rejectKey = keysSent.find(k => k.tmuxName === 'bloom' && k.keys === 'Down Down Enter')
    expect(rejectKey).not.toBeUndefined()
  })
})

describe('constants', () => {
  it('CONFIRM_PROBES is 2', () => expect(_CONFIRM_PROBES).toBe(2))
  it('_NOTIFY_COOLDOWN_MS is 10 minutes', () => expect(_NOTIFY_COOLDOWN_MS).toBe(600_000))
  it('_MAX_NOTIFICATIONS is 3', () => expect(_MAX_NOTIFICATIONS).toBe(3))
  it('MIN_IDLE_BEFORE_PROBE_S is 30', () => expect(_MIN_IDLE_BEFORE_PROBE_S).toBe(30))
  it('PANE_TAIL_LINES is 8', () => expect(_PANE_TAIL_LINES).toBe(8))
})

describe('probeByteTmuxName', () => {
  const saved = process.env.BYTE_SESSION_NAME

  afterEach(() => {
    _resetIO()
    _resetLoginOutageIO()
    if (saved === undefined) delete process.env.BYTE_SESSION_NAME
    else process.env.BYTE_SESSION_NAME = saved
  })

  // The BYTE_SESSION_NAME override is pinned on the shared helper; this wrapper
  // only has to pass the right platform.
  it('derives the name from the injected platform', () => {
    delete process.env.BYTE_SESSION_NAME
    _setIO({ ...makeTestIO(), platform: 'fixture-platform' })
    expect(probeByteTmuxName()).toBe('fixture-platform-byte')
  })
})


describe('mainStuckCause: what an alert for main reads before choosing where to go', () => {
  beforeEach(() => {
    _resetForTesting()
    paneTails.clear()
    windowActivity.clear()
    sentMessages.length = 0
    registryEntries.clear()
    occupancies.clear()
    _setIO(makeTestIO())
    _setLoginOutageIO({ sleep: async () => {} })
  })
  afterEach(() => { _resetIO() })

  it('names the confirmed state main is stuck on, and nothing before the second probe or once it clears', async () => {
    windowActivity.set('discord-byte', Math.floor(T0 / 1000) - 60)
    paneTails.set('discord-byte', LOGIN_SELECT_METHOD_TAIL)
    await probeAllSessions(T0)
    expect(mainStuckCause()).toBeNull()
    await probeAllSessions(T0 + 60_000)
    expect(mainStuckCause()).toContain('login')
    paneTails.set('discord-byte', 'all done\n❯\n  ctx: 1%')
    await probeAllSessions(T0 + 120_000)
    expect(mainStuckCause()).toBeNull()
  })

  it('reads a verdict older than the probe loop keeps as not stuck', async () => {
    windowActivity.set('discord-byte', Math.floor(T0 / 1000) - 60)
    paneTails.set('discord-byte', LOGIN_SELECT_METHOD_TAIL)
    await probeAllSessions(T0)
    await probeAllSessions(T0 + 60_000)
    expect(mainStuckCause(T0 + 60_000 + 2 * 60_000)).toContain('login')
    expect(mainStuckCause(T0 + 60_000 + 4 * 60_000)).toBeNull()
  })

  it('is what the daemon hands the jobs clock', () => {
    expect(readFileSync(new URL('../../daemon.ts', import.meta.url), 'utf8')).toContain('mainStuck: mainStuckCause,')
  })

  it('does not read the login expiring footer as stuck: main can still act', async () => {
    windowActivity.set('discord-byte', Math.floor(T0 / 1000) - 60)
    paneTails.set('discord-byte', LOGIN_EXPIRING_TAIL)
    await probeAllSessions(T0)
    await probeAllSessions(T0 + 60_000)
    expect(mainStuckCause()).toBeNull()
  })
})

describe('resolveStuckFromHome', () => {
  const origEnv = process.env.HYDRA_AUTO_LOGIN
  const DIALOG_TAIL = `Allow access to ~/secrets?\n❯ 1. Yes\n  2. No\n\nEnter to confirm · Esc to cancel`
  const TRUST_TAIL = ' Accessing workspace:\n ❯ No, exit\n   Yes, I trust this folder\n Enter to confirm · Esc to cancel'

  beforeEach(() => {
    _resetForTesting()
    registryEntries.clear()
    occupancies.clear()
    sentMessages.length = 0
    transportMessages.length = 0
    paneTails.clear()
    windowActivity.clear()
    keysSent.length = 0
    edits.length = 0
    delete process.env.HYDRA_AUTO_LOGIN
    _setIO(makeTestIO())
    _setLoginOutageIO({ sleep: async () => {} })
    addSession('s1', { tmuxName: 'vale', threadId: 'thread-1' })
    windowActivity.set('vale', Math.floor(T0 / 1000) - 60)
    windowActivity.set('discord-byte', Math.floor(T0 / 1000) - 5)
  })

  afterEach(() => {
    _resetIO()
    _resetLoginOutageIO()
    if (origEnv === undefined) delete process.env.HYDRA_AUTO_LOGIN
    else process.env.HYDRA_AUTO_LOGIN = origEnv
  })

  async function stuckOn(tail: string) {
    paneTails.set('vale', tail)
    for (const dt of [0, 60_000, 120_000]) await probeAllSessions(T0 + dt)
    await flush()
    keysSent.length = 0
    edits.length = 0
    sentMessages.length = 0
    transportMessages.length = 0
  }

  it.each([
    ['plan_mode', PLAN_MODE_TAIL, 'Enter'],
    ['resume_prompt', RESUME_PROMPT_TAIL, 'Enter'],
    ['login_required', LOGIN_EXPIRED_TAIL, '/login Enter'],
    ['usage_limit', USAGE_LIMIT_TAIL, 'Escape'],
    ['unknown_dialog', DIALOG_TAIL, 'Escape'],
  ] as const)('%s: presses %s with HYDRA_AUTO_LOGIN off and says so in the thread', async (kind, tail, keys) => {
    await stuckOn(tail)
    expect(stuckKind('vale')).toBe(kind)
    await resolveStuckFromHome('vale', kind)
    expect(keysSent).toEqual([{ tmuxName: 'vale', keys }])
    expect(sentMessages.map(m => [m.channelId, m.text])).toEqual([['thread-1', expect.stringContaining('from the Home tab')]])
    expect(stuckKind('vale')).toBeNull()
  })

  it('approving the plan drops the thread intercept, as typing approve does', async () => {
    await stuckOn(PLAN_MODE_TAIL)
    expect(getThreadIntercept('thread-1')).toBeDefined()
    await resolveStuckFromHome('vale', 'plan_mode')
    expect(getThreadIntercept('thread-1')).toBeUndefined()
  })

  it('cancelling a dialog tells the session a person did it', async () => {
    await stuckOn(DIALOG_TAIL)
    await resolveStuckFromHome('vale', 'unknown_dialog')
    expect(transportMessages).toHaveLength(1)
    expect(transportMessages[0].msg.content).toContain('A person cancelled a dialog')
    expect(transportMessages[0].msg.content).toContain('Do not retry that step without asking')
  })

  it('two clicks at once press once', async () => {
    await stuckOn(USAGE_LIMIT_TAIL)
    await Promise.all([resolveStuckFromHome('vale', 'usage_limit'), resolveStuckFromHome('vale', 'usage_limit')])
    expect(keysSent).toHaveLength(1)
  })

  it('a click that pressed nothing does not block the next one', async () => {
    await stuckOn(USAGE_LIMIT_TAIL)
    paneTails.set('vale', 'all done\n❯\n  ctx: 1%')
    await resolveStuckFromHome('vale', 'usage_limit')
    paneTails.set('vale', USAGE_LIMIT_TAIL)
    await probeAllSessions(T0 + 180_000)
    await resolveStuckFromHome('vale', 'usage_limit')
    expect(keysSent).toEqual([{ tmuxName: 'vale', keys: 'Escape' }])
  })

  it('a plan that comes back after a Home approval is announced again', async () => {
    await stuckOn(PLAN_MODE_TAIL)
    await resolveStuckFromHome('vale', 'plan_mode')
    sentMessages.length = 0
    await probeAllSessions(T0 + 180_000)
    await probeAllSessions(T0 + 240_000)
    await flush()
    expect(sentMessages.some(m => m.text.includes('waiting for plan approval'))).toBe(true)
  })

  it('a dialog swapped for one whose Esc ends the session stops being an action', async () => {
    await stuckOn(DIALOG_TAIL)
    paneTails.set('vale', TRUST_TAIL)
    await probeAllSessions(T0 + 180_000)
    expect(homeActionable(confirmedStuckState('vale')!)).toBe(false)
  })

  it('presses nothing when the stuck state changed since the button was drawn', async () => {
    await stuckOn(RESUME_PROMPT_TAIL)
    await resolveStuckFromHome('vale', 'plan_mode')
    expect(keysSent).toHaveLength(0)
    expect(sentMessages).toHaveLength(0)
  })

  it('presses nothing and says so when the prompt left the screen before the click landed', async () => {
    await stuckOn(PLAN_MODE_TAIL)
    paneTails.set('vale', 'all done\n❯\n  ctx: 1%')
    await resolveStuckFromHome('vale', 'plan_mode')
    expect(keysSent).toHaveLength(0)
    expect(sentMessages.map(m => m.text)).toEqual([expect.stringContaining('pressed nothing')])
    expect(getThreadIntercept('thread-1')).toBeDefined()
  })

  it('never types /login into a working session showing only the expiring footer', async () => {
    await stuckOn(LOGIN_EXPIRED_TAIL)
    paneTails.set('vale', LOGIN_EXPIRING_TAIL)
    await resolveStuckFromHome('vale', 'login_required')
    expect(keysSent).toHaveLength(0)
  })

  it.each([
    ['the OAuth URL stage', LOGIN_OAUTH_URL_TAIL, 'login_required'],
    ['a dialog whose Esc ends the session', TRUST_TAIL, 'unknown_dialog'],
  ] as const)('is not an action at %s', async (_name, tail, kind) => {
    await stuckOn(tail)
    const state = confirmedStuckState('vale')
    expect(state?.kind).toBe(kind)
    expect(homeActionable(state!)).toBe(false)
    await resolveStuckFromHome('vale', kind)
    expect(keysSent).toHaveLength(0)
    expect(sentMessages).toHaveLength(0)
  })

  it('isBlockingKind accepts every blocking kind and nothing else', () => {
    for (const k of ['plan_mode', 'login_required', 'resume_prompt', 'usage_limit', 'unknown_dialog']) expect(isBlockingKind(k)).toBe(true)
    for (const k of ['disconnected', 'working', 'toString', '']) expect(isBlockingKind(k)).toBe(false)
  })
})

describe('sessionVerdict: what the jobs clock reads for overlap', () => {
  beforeEach(() => {
    _resetForTesting()
    registryEntries.clear()
    paneTails.clear()
    windowActivity.clear()
    sentMessages.length = 0
    _setIO(makeTestIO())
    _setLoginOutageIO({ sleep: async () => {} })
  })
  afterEach(() => { _resetIO() })
  const idle = (name: string) => windowActivity.set(name, Math.floor(T0 / 1000) - 120)

  it('no verdict before the first probe since the daemon started', () => {
    addSession('s1', { tmuxName: 'job-a', threadId: 't1' })
    expect(sessionVerdict('job-a', 0, T0).verdict).toBeNull()
  })

  it('active: input or output in the last 30 seconds', async () => {
    addSession('s1', { tmuxName: 'job-a', threadId: 't1' })
    windowActivity.set('job-a', Math.floor(T0 / 1000) - 5)
    await probeAllSessions(T0)
    expect(sessionVerdict('job-a', 0, T0).verdict).toEqual({ verdict: 'active' })
  })

  it('clean: idle, probed, nothing blocking (a review waiting on a human)', async () => {
    addSession('s1', { tmuxName: 'job-a', threadId: 't1' })
    idle('job-a'); paneTails.set('job-a', NORMAL_SESSION_TAIL)
    await probeAllSessions(T0)
    expect(sessionVerdict('job-a', 0, T0).verdict).toEqual({ verdict: 'clean' })
  })

  it('unprobeable: a session on its own engine channel (Codex)', async () => {
    addSession('s1', { tmuxName: 'job-c', threadId: 't1', engine: 'codex' })
    await probeAllSessions(T0)
    expect(sessionVerdict('job-c', 0, T0).verdict).toEqual({ verdict: 'unprobeable' })
  })

  it('stuck only once confirmed; a first detection is no verdict, not clean', async () => {
    addSession('s1', { tmuxName: 'job-a', threadId: 't1' })
    idle('job-a'); paneTails.set('job-a', NORMAL_SESSION_TAIL)
    await probeAllSessions(T0)
    paneTails.set('job-a', PLAN_MODE_TAIL)
    await probeAllSessions(T0 + 60_000)
    expect(sessionVerdict('job-a', 0, T0 + 60_000).verdict).toBeNull()
    for (let i = 2; i <= _CONFIRM_PROBES; i++) await probeAllSessions(T0 + i * 60_000)
    expect(sessionVerdict('job-a', 0, T0 + _CONFIRM_PROBES * 60_000).verdict).toEqual({ verdict: 'stuck', kind: 'plan_mode' })
  })

  it('currentStuckState: a confirmed dialog while the reading is current; nothing once the probe loop has gone quiet', async () => {
    addSession('s1', { tmuxName: 'job-a', threadId: 't1' })
    idle('job-a'); paneTails.set('job-a', PLAN_MODE_TAIL)
    for (let i = 0; i < _CONFIRM_PROBES; i++) await probeAllSessions(T0 + i * 60_000)
    const last = T0 + (_CONFIRM_PROBES - 1) * 60_000
    expect(currentStuckState('job-a', last)?.kind).toBe('plan_mode')
    expect(confirmedStuckState('job-a')?.kind).toBe('plan_mode')
    expect(currentStuckState('job-a', last + 3 * 60_000 + 1)).toBeNull()
  })

  it('a verdict older than 3 minutes reads as none (a probe loop that died)', async () => {
    addSession('s1', { tmuxName: 'job-a', threadId: 't1' })
    idle('job-a'); paneTails.set('job-a', NORMAL_SESSION_TAIL)
    await probeAllSessions(T0)
    expect(sessionVerdict('job-a', 0, T0 + 3 * 60_000).verdict).toEqual({ verdict: 'clean' })
    expect(sessionVerdict('job-a', 0, T0 + 3 * 60_000 + 1).verdict).toBeNull()
  })

  it('a transcript "Login expired" (never on screen, never confirmed) is stuck on login, not silent', async () => {
    addSession('s1', { tmuxName: 'job-a', threadId: 't1' })
    registryEntries.get('s1').spawnPrompt = 'Weekly review.'
    firstTurns.set('s1', 'Login expired · Please run /login')
    idle('job-a'); paneTails.set('job-a', STALE_EXPIRED_ABOVE_PROMPT)
    for (let i = 0; i < 3; i++) {
      await probeAllSessions(T0 + i * 60_000)
      expect(sessionVerdict('job-a', 0, T0 + i * 60_000).verdict).toEqual({ verdict: 'stuck', kind: 'login_required' })
    }
  })

  it('an on-screen login notice (expiring), which pane-probe never confirms as stuck, reads clean', async () => {
    addSession('s1', { tmuxName: 'job-a', threadId: 't1' })
    idle('job-a'); paneTails.set('job-a', LOGIN_EXPIRING_TAIL)
    for (let i = 0; i < 3; i++) {
      await probeAllSessions(T0 + i * 60_000)
      expect(sessionVerdict('job-a', 0, T0 + i * 60_000).verdict).toEqual({ verdict: 'clean' })
    }
  })

  it("silent since: pane-probe's last verdict, kept when the verdict is dropped; else when probing began or the session was created", async () => {
    addSession('s1', { tmuxName: 'job-a', threadId: 't1' })
    idle('job-a'); paneTails.set('job-a', NORMAL_SESSION_TAIL)
    await probeAllSessions(T0)
    await probeAllSessions(T0 + 60_000)
    expect(sessionVerdict('job-a', 0).since).toBe(T0 + 60_000)
    paneTails.set('job-a', PLAN_MODE_TAIL)              // first detection: verdict dropped, silence starts after the last one
    await probeAllSessions(T0 + 120_000)
    expect(sessionVerdict('job-a', 0, T0 + 120_000).verdict).toBeNull()
    expect(sessionVerdict('job-a', 0).since).toBe(T0 + 60_000)
    expect(sessionVerdict('never-probed', 0).since).toBe(T0)                    // probing began at T0
    expect(sessionVerdict('never-probed', T0 + 500_000).since).toBe(T0 + 500_000) // created later
  })

  it('a session whose tmux is gone loses its verdict', async () => {
    addSession('s1', { tmuxName: 'job-a', threadId: 't1' })
    idle('job-a'); paneTails.set('job-a', NORMAL_SESSION_TAIL)
    await probeAllSessions(T0)
    windowActivity.delete('job-a')
    await probeAllSessions(T0 + 60_000)
    expect(sessionVerdict('job-a', 0, T0 + 60_000).verdict).toBeNull()
  })
})
