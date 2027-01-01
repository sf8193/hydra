import { describe, test, expect, beforeEach, afterEach } from 'bun:test'
import {
  notePendingReply,
  owesReply,
  clearPendingReply,
  settlePendingOnReact,
  notePendingFromQueue,
  handleSilenceEvent,
  handleActivityEvent,
  noteActivityForSession,
  _resetReplyGuardForTesting,
  _pendingForTesting,
  _ACTIVITY_BACKSTOP_MS,
  _setDeps,
  _resetDeps,
  pollActivityOnce,
  sessionsWithPendingReplies,
  noteReportOwed, noteWaitsEnded,
  clearReportOwed,
  rearmReportsOwed,
  _reportsForTesting,
} from '../../app/reply-guard.js'
import { BACKGROUND_HOLD_MS, decideReport, ESCALATION_GRACE_MS, PARENT_GONE_HOLD_MS, type ReportTurn } from '../../app/report-step.js'
import { probeByteTmuxName } from '../../app/pane-probe.js'
import { noteDeclaredRestrictions } from '../../sessions/tool-surface.js'
import { fakeAdapter } from './test-harness.js'
import { engines } from '../../sessions/engine-instances.js'
import { withFakeTmux } from './fake-tmux.js'
import type { SessionInfo } from '../../sessions/registry.js'
import type { ConversationForensics } from '../../engines/conversation-forensics.js'
import { claudeTurnOutcome, type TranscriptSources } from '../../engines/claude-transcript.js'
import type { TurnOutcome } from '../../engines/engine-adapter.js'
import type { Occupancy } from '../../sessions/occupancy.js'
// Liveness is occupancy()'s answer, set per record; a stand-in's stamp (`deadAt`) is not consulted: a stamped record may still run.
const occupancies = new Map<string, Occupancy>()
const occupancyOf = (s: { sessionId: string }): Occupancy => occupancies.get(s.sessionId) ?? 'connected'

type FakeTurnSources = TranscriptSources & {
  getLastCodexMessage: (sessionId: string, sinceMs: number) => string | null
  isCodexTurnComplete: (sessionId: string) => boolean
}
function fakeCodexOutcome(info: SessionInfo, sinceMs: number, src: FakeTurnSources): TurnOutcome {
  if (info.claudeSessionId) return claudeTurnOutcome(info, sinceMs, src)
  return {
    get confirmedComplete() { return src.isCodexTurnComplete(info.sessionId) },
    answer: () => src.isCodexTurnComplete(info.sessionId) ? src.getLastCodexMessage(info.sessionId, sinceMs) : null,
  }
}

// deps.turnOutcome over fake sources; the engine switch mirrors resolveEngine.
function turnOutcomeOver(src: FakeTurnSources) {
  return (i: SessionInfo, s: number) => (i.engine === 'codex' ? fakeCodexOutcome : claudeTurnOutcome)(i, s, src)
}

function fakeForensics(over: Partial<ConversationForensics> = {}): ConversationForensics {
  return {
    tailTurns: 1, lastStopReason: 'end_turn', lastToolCalled: null, lastToolPending: false,
    pendingToolCount: 0, tailApiCalls: 1, lastAssistantText: null, isTail: false,
    lastAssistantFullText: null, lastAssistantTs: null, lastAssistantTurnComplete: true,
    queueBacklog: 0, lastConsumeTs: null,
    ...over,
  }
}

// Suppress stderr for this file only — restored after each test
const realStderrWrite = process.stderr.write
beforeEach(() => { process.stderr.write = (() => true) as any })
afterEach(() => { process.stderr.write = realStderrWrite })

const T0 = 1_000_000_000

const testSessions = new Map<string, SessionInfo>()
const connectedBridges = new Map<string, string[]>()
const escalations: Array<{ channelId: string; text: string }> = []
let persists = 0

function fakeBridge(sessionId: string): string[] {
  const sent: string[] = []
  connectedBridges.set(sessionId, sent)
  return sent
}

function meta(over: Record<string, string> = {}): Record<string, string> {
  return { chat_id: 'chat-1', message_id: 'msg-1', user: 'kevin', user_id: 'U123', ts: '2026-07-09T00:00:00.000Z', ...over }
}

// The first silence event only arms the grace window (no escalation yet —
// that's the round-2 fix). This drives both calls: `armAt` should already
// clear the activity gate; the second call happens ESCALATION_GRACE_MS
// later and is the one that actually escalates (or doesn't, if some other
// gate still blocks it). Returns the SECOND call's result.
// Escalation reads the pane through the host, so its send lands a tick after the silence event.
const settle = () => new Promise<void>(r => setTimeout(r, 0))

function armThenAdvance(tmuxName: string, armAt: number): number {
  handleSilenceEvent(tmuxName, armAt)
  return handleSilenceEvent(tmuxName, armAt + ESCALATION_GRACE_MS)
}

// 'main' has no registry entry (info undefined) — same as a Claude session:
// no adapter, so it always takes the nudge path.
function liveSession(sessionId: string, over: Partial<SessionInfo> = {}): SessionInfo {
  const info = {
    sessionId,
    topic: 'test',
    threadId: 'thread-1',
    createdAt: T0,
    lastActive: T0,
    tmuxName: 'cedar',
    listening: false,
    engine: 'claude',
    ...over,
  } as SessionInfo // deliberately partial: no adapter unless `over` supplies one (see comment above)
  testSessions.set(sessionId, info)
  return info
}

function codexSession(sessionId: string, tmuxName: string, claudeSessionId?: string): SessionInfo {
  return liveSession(sessionId, {
    tmuxName,
    engine: 'codex',
    adapter: { provider: 'codex' } as any,
    claudeSessionId,
  })
}

beforeEach(() => {
  _resetReplyGuardForTesting()
  occupancies.clear()
  testSessions.clear()
  connectedBridges.clear()
  escalations.length = 0
  persists = 0
  _setDeps({
    persist: () => { persists++ },
    registryGet: (id) => testSessions.get(id),
    registryValues: () => testSessions.values(),
    transportHas: (id) => connectedBridges.has(id),
    occupancy: occupancyOf,
    transportSendOrQueue: (id, msg) => {
      const sent = connectedBridges.get(id)
      if (sent) sent.push(JSON.stringify(msg))
    },
    gatewaySend: async (channelId, text) => { escalations.push({ channelId, text }); return { id: 'msg-1' } },
    safeSend: async (channelId, text) => { escalations.push({ channelId, text }); return ['msg-1'] },
    capturePaneScreenshot: async () => null,
    capturePaneText: async () => 'fake pane content',
    turnOutcome: turnOutcomeOver({
      transcriptPathFor: () => undefined,
      readConversationForensics: () => null,
      getLastCodexMessage: () => null,
      // Matches production's real default: false until a codex session's own
      // events say otherwise. () => true here would wrongly bypass the grace
      // window for every session, codex or not — a real bug this exact
      // mistake caused mid-review.
      isCodexTurnComplete: () => false,
    }),
  })
})

afterEach(() => {
  _resetDeps()
})

describe('notePendingReply', () => {
  test('arms for a user-authored message', () => {
    notePendingReply('main', meta(), T0)
    expect(_pendingForTesting().size).toBe(1)
  })

  test('never arms for system-authored notifications', () => {
    notePendingReply('main', meta({ user: 'system', user_id: 'system' }), T0)
    notePendingReply('main', meta({ user_id: 'system' }), T0)
    notePendingReply('main', meta({ user: 'system' }), T0)
    expect(_pendingForTesting().size).toBe(0)
  })

  // A person's reaction asks nothing, also when it waited in the queue and is armed from there once the session connects.
  test('never arms for a reaction, the operator\'s included', () => {
    notePendingReply('main', meta({ operator: 'true', reaction: '✅' }), T0)
    notePendingFromQueue('main', [{ type: 'notification', meta: meta({ operator: 'true', reaction: '✅' }) }], T0)
    expect(_pendingForTesting().size).toBe(0)
  })

  test('ignores messages without chat_id or message_id', () => {
    notePendingReply('main', meta({ chat_id: '' }), T0)
    notePendingReply('main', meta({ message_id: '' }), T0)
    expect(_pendingForTesting().size).toBe(0)
  })

  test('a newer message in the same chat resets the clock', () => {
    fakeBridge('main')
    notePendingReply('main', meta({ message_id: 'msg-1' }), T0)
    noteActivityForSession('main', T0 + 1000)
    notePendingReply('main', meta({ message_id: 'msg-2', ts: '2026-07-09T00:01:00.000Z' }), T0 + 120_000)
    noteActivityForSession('main', T0 + 121_000)
    expect(_pendingForTesting().size).toBe(1)
    expect(armThenAdvance('main', T0 + 120_000 + 60_000)).toBe(1)
  })

  test('an older interleaved delivery never overwrites a newer expectation', () => {
    fakeBridge('main')
    notePendingReply('main', meta({ message_id: 'msg-2', ts: '2026-07-09T00:01:00.000Z' }), T0)
    notePendingReply('main', meta({ message_id: 'msg-1', ts: '2026-07-09T00:00:00.000Z' }), T0 + 500)
    expect([..._pendingForTesting().values()][0].messageId).toBe('msg-2')
    settlePendingOnReact('main', 'chat-1', 'msg-2')
    expect(_pendingForTesting().size).toBe(0)
    expect(armThenAdvance('main', T0 + 60_000)).toBe(0)
  })
})

describe('clearPendingReply', () => {
  test('a reply to the pending chat settles the expectation', () => {
    fakeBridge('main')
    notePendingReply('main', meta(), T0)
    noteActivityForSession('main', T0 + 1000)
    clearPendingReply('main', 'chat-1')
    expect(_pendingForTesting().size).toBe(0)
    expect(armThenAdvance('main', T0 + 60_000)).toBe(0)
  })

  test('a reply to a different chat does not settle it', () => {
    fakeBridge('main')
    notePendingReply('main', meta(), T0)
    noteActivityForSession('main', T0 + 1000)
    clearPendingReply('main', 'other-chat')
    expect(armThenAdvance('main', T0 + 60_000)).toBe(1)
  })

  test('a reply from a different session does not settle it', () => {
    fakeBridge('main')
    notePendingReply('main', meta(), T0)
    noteActivityForSession('main', T0 + 1000)
    clearPendingReply('sess-1', 'chat-1')
    expect(armThenAdvance('main', T0 + 60_000)).toBe(1)
  })
})

describe('settlePendingOnReact', () => {
  test('a reaction to the offending message settles the expectation', () => {
    fakeBridge('main')
    notePendingReply('main', meta(), T0)
    noteActivityForSession('main', T0 + 1000)
    settlePendingOnReact('main', 'chat-1', 'msg-1')
    expect(_pendingForTesting().size).toBe(0)
    expect(armThenAdvance('main', T0 + 60_000)).toBe(0)
  })

  test('a reaction to a different message does not settle it', () => {
    fakeBridge('main')
    notePendingReply('main', meta(), T0)
    noteActivityForSession('main', T0 + 1000)
    settlePendingOnReact('main', 'chat-1', 'msg-other')
    expect(armThenAdvance('main', T0 + 60_000)).toBe(1)
  })

  test('a reaction in a different chat does not settle it', () => {
    fakeBridge('main')
    notePendingReply('main', meta(), T0)
    noteActivityForSession('main', T0 + 1000)
    settlePendingOnReact('main', 'chat-2', 'msg-1')
    expect(armThenAdvance('main', T0 + 60_000)).toBe(1)
  })
})

describe('notePendingFromQueue', () => {
  test('re-arms from queued user notifications (restart survival)', () => {
    fakeBridge('main')
    notePendingFromQueue('main', [{ type: 'notification', content: 'hi', meta: meta() }], T0)
    expect(_pendingForTesting().size).toBe(1)
    noteActivityForSession('main', T0 + 1000)
    expect(armThenAdvance('main', T0 + 60_000)).toBe(1)
  })

  test('skips system notifications and non-notification payloads', () => {
    notePendingFromQueue('main', [
      { type: 'notification', meta: meta({ user: 'system', user_id: 'system' }) },
      { type: 'permission_response', request_id: 'x' },
      { type: 'notification' },
    ], T0)
    notePendingFromQueue('main', undefined, T0)
    expect(_pendingForTesting().size).toBe(0)
  })

  test('the newest queued message per chat wins', async () => {
    fakeBridge('main')
    notePendingFromQueue('main', [
      { type: 'notification', meta: meta({ message_id: 'msg-1' }) },
      { type: 'notification', meta: meta({ message_id: 'msg-2' }) },
    ], T0)
    expect(_pendingForTesting().size).toBe(1)
    const [entry] = _pendingForTesting().values()
    expect(entry.messageId).toBe('msg-2')
    noteActivityForSession('main', T0 + 1000)
    expect(armThenAdvance('main', T0 + 60_000)).toBe(1)
    await settle()
    expect(escalations.length).toBe(1)
  })
})

describe('handleSilenceEvent — no nudge message, but a real grace window before escalating', () => {
  test('an escalation in the session\'s own thread marks it as waiting on the user', () => {
    const info = liveSession('s1')
    fakeBridge('s1')
    notePendingReply('s1', meta({ chat_id: 'thread-1' }), T0)
    noteActivityForSession('cedar', T0 + 1000)
    expect(armThenAdvance('cedar', T0 + 60_000)).toBe(1)
    expect(info.lastReplyAt).toBe(T0 + 60_000 + ESCALATION_GRACE_MS)
    expect(info.attentionAt).toBe(T0 + 60_000 + ESCALATION_GRACE_MS)
    expect(persists).toBe(1)
  })

  test('an escalation in another chat leaves the session\'s own marker alone', () => {
    const info = liveSession('s1')
    fakeBridge('s1')
    notePendingReply('s1', meta({ chat_id: 'other-chat' }), T0)
    noteActivityForSession('cedar', T0 + 1000)
    expect(armThenAdvance('cedar', T0 + 60_000)).toBe(1)
    expect(info.lastReplyAt).toBeUndefined()
    expect(info.attentionAt).toBeUndefined()
    expect(persists).toBe(0)
  })

  test('the FIRST silence event only arms the grace window — no escalation yet', async () => {
    fakeBridge('main')
    notePendingReply('main', meta(), T0)
    noteActivityForSession('main', T0 + 1000)
    expect(handleSilenceEvent('main', T0 + 60_000)).toBe(0)
    await settle()
    expect(escalations.length).toBe(0)
    expect(_pendingForTesting().size).toBe(1) // still pending — armed, not settled
  })

  test('does not escalate before the grace window elapses', async () => {
    fakeBridge('main')
    notePendingReply('main', meta(), T0)
    noteActivityForSession('main', T0 + 1000)
    handleSilenceEvent('main', T0 + 60_000) // arms at T0+60s
    expect(handleSilenceEvent('main', T0 + 60_000 + ESCALATION_GRACE_MS - 1)).toBe(0)
    await settle()
    expect(escalations.length).toBe(0)
  })

  test('escalates once the grace window has elapsed since the first silence event', async () => {
    fakeBridge('main')
    notePendingReply('main', meta(), T0)
    noteActivityForSession('main', T0 + 1000)
    expect(armThenAdvance('main', T0 + 60_000)).toBe(1)
    await settle()
    expect(escalations.length).toBe(1)
    expect(escalations[0].channelId).toBe('chat-1')
    expect(escalations[0].text).toContain('kevin')
    expect(_pendingForTesting().size).toBe(0)
  })

  test('no action when bridge is offline, even past the grace window', () => {
    notePendingReply('main', meta(), T0)
    noteActivityForSession('main', T0 + 1000)
    expect(armThenAdvance('main', T0 + 60_000)).toBe(0)
    expect(_pendingForTesting().size).toBe(1)
  })

  test('no action for unknown tmux session names', () => {
    fakeBridge('main')
    notePendingReply('main', meta(), T0)
    noteActivityForSession('main', T0 + 1000)
    expect(handleSilenceEvent('nonexistent-session', T0 + 60_000)).toBe(0)
  })

  test('escalates a live non-main Claude session by tmuxName', async () => {
    liveSession('sess-1', { tmuxName: 'cedar' })
    fakeBridge('sess-1')
    notePendingReply('sess-1', meta(), T0)
    noteActivityForSession('cedar', T0 + 1000)
    expect(armThenAdvance('cedar', T0 + 60_000)).toBe(1)
    await settle()
    expect(escalations.length).toBe(1)
  })

  test('escalates a Codex session identically — no engine-specific branch left', async () => {
    codexSession('sess-1', 'cedar')
    fakeBridge('sess-1')
    notePendingReply('sess-1', meta(), T0)
    noteActivityForSession('cedar', T0 + 1000)
    expect(armThenAdvance('cedar', T0 + 60_000)).toBe(1)
    await settle()
    expect(escalations.length).toBe(1)
    expect(escalations[0].channelId).toBe('chat-1')
    expect(escalations[0].text).toContain('kevin')
  })

  test('prunes entries for dead sessions without escalating, stamped or not', () => {
    liveSession('sess-1', { tmuxName: 'cedar' })
    occupancies.set('sess-1', 'dead')
    fakeBridge('sess-1')
    notePendingReply('sess-1', meta(), T0)
    noteActivityForSession('cedar', T0 + 1000)
    expect(armThenAdvance('cedar', T0 + 60_000)).toBe(0)
    expect(_pendingForTesting().size).toBe(0)
  })

  test('keeps an entry for a session stamped dead that still runs (orphaned)', () => {
    liveSession('sess-1', { tmuxName: 'cedar', deadAt: T0 + 1 })
    occupancies.set('sess-1', 'orphaned')
    fakeBridge('sess-1')
    notePendingReply('sess-1', meta(), T0)
    noteActivityForSession('cedar', T0 + 1000)
    expect(sessionsWithPendingReplies().has('cedar')).toBe(true)
    expect(armThenAdvance('cedar', T0 + 60_000)).toBe(1)
  })

  test('tracks chats independently per session', async () => {
    fakeBridge('main')
    notePendingReply('main', meta({ chat_id: 'chat-1' }), T0)
    notePendingReply('main', meta({ chat_id: 'chat-2', message_id: 'msg-2' }), T0)
    noteActivityForSession('main', T0 + 1000)
    clearPendingReply('main', 'chat-1')
    expect(armThenAdvance('main', T0 + 60_000)).toBe(1)
    await settle()
    expect(escalations.length).toBe(1)
  })

  test('a second pending message after the first settles gets its own grace window and escalation', async () => {
    fakeBridge('main')
    notePendingReply('main', meta(), T0)
    noteActivityForSession('main', T0 + 1000)
    expect(armThenAdvance('main', T0 + 60_000)).toBe(1)
    notePendingReply('main', meta({ message_id: 'msg-2', ts: '2026-07-09T00:05:00.000Z' }), T0 + 300_000)
    noteActivityForSession('main', T0 + 301_000)
    expect(armThenAdvance('main', T0 + 360_000)).toBe(1)
    await settle()
    expect(escalations.length).toBe(2)
  })

  // Regression test for round 2 of this review round: codex-bootstrap.ts's
  // turnCompleted handler calls handleSilenceEvent DIRECTLY and
  // synchronously, not via the tmux poller. An entry only survives to see
  // that call if the turn genuinely ended without ever calling `reply()` —
  // there's no remaining ambiguity, so it must escalate on the FIRST call,
  // not get armed into a pointless 2-minute wait like the poller's coarse
  // ticks do.
  test('a call with isCodexTurnComplete already true escalates on the FIRST call, no grace wait', async () => {
    codexSession('sess-1', 'cedar')
    fakeBridge('sess-1')
    _setDeps({
      registryGet: (id) => testSessions.get(id),
      registryValues: () => testSessions.values(),
      transportHas: (id) => connectedBridges.has(id),
    occupancy: occupancyOf,
      transportSendOrQueue: (id, msg) => connectedBridges.get(id)?.push(JSON.stringify(msg)),
      gatewaySend: async (channelId, text) => { escalations.push({ channelId, text }); return { id: 'msg-1' } },
      safeSend: async (channelId, text) => { escalations.push({ channelId, text }); return ['msg-1'] },
      capturePaneScreenshot: async () => null,
      capturePaneText: async () => 'fake pane content',
      turnOutcome: turnOutcomeOver({
        transcriptPathFor: () => undefined,
        readConversationForensics: () => null,
        getLastCodexMessage: () => null,
        isCodexTurnComplete: () => true, // e.g. codex-bootstrap.ts's turnCompleted just fired
      }),
    })
    notePendingReply('sess-1', meta(), T0)
    noteActivityForSession('cedar', T0 + 1000)
    expect(handleSilenceEvent('cedar', T0 + 60_000)).toBe(1) // single call — no arming, no wait
    await settle()
    expect(escalations.length).toBe(1)
  })
})

describe('activity gate', () => {
  test('silence without prior activity does not act', async () => {
    fakeBridge('main')
    notePendingReply('main', meta(), T0)
    expect(armThenAdvance('main', T0 + 60_000)).toBe(0)
    await settle()
    expect(escalations.length).toBe(0)
    expect(_pendingForTesting().size).toBe(1)
  })

  test('silence AFTER activity does act', async () => {
    fakeBridge('main')
    notePendingReply('main', meta(), T0)
    noteActivityForSession('main', T0 + 5_000)
    expect(armThenAdvance('main', T0 + 60_000)).toBe(1)
    await settle()
    expect(escalations.length).toBe(1)
  })

  test('5-minute backstop: silence after 5min without activity still acts', async () => {
    fakeBridge('main')
    notePendingReply('main', meta(), T0)
    expect(armThenAdvance('main', T0 + _ACTIVITY_BACKSTOP_MS + 1)).toBe(1)
    await settle()
    expect(escalations.length).toBe(1)
  })

  test('backstop does not fire before 5 minutes', async () => {
    fakeBridge('main')
    notePendingReply('main', meta(), T0)
    // Second call lands 1ms short of the backstop.
    expect(armThenAdvance('main', T0 + _ACTIVITY_BACKSTOP_MS - 1 - ESCALATION_GRACE_MS)).toBe(0)
    await settle()
    expect(escalations.length).toBe(0)
  })

  test('activity before deliveredAt does not open gate', async () => {
    fakeBridge('main')
    noteActivityForSession('main', T0 - 1000)
    notePendingReply('main', meta(), T0)
    expect(armThenAdvance('main', T0 + 60_000)).toBe(0)
    await settle()
    expect(escalations.length).toBe(0)
  })
})

describe('escalateWithCapture', () => {
  test('falls back to text when no screenshot tool is available', async () => {
    codexSession('sess-1', 'cedar')
    fakeBridge('sess-1')
    notePendingReply('sess-1', meta(), T0)
    noteActivityForSession('cedar', T0 + 1000)
    armThenAdvance('cedar', T0 + 60_000)
    await settle()
    expect(escalations[0].text).toContain('fake pane content')
  })

  test('header quotes what Claude says it is waiting on, when it says', async () => {
    codexSession('sess-1', 'cedar')
    fakeBridge('sess-1')
    const base = {
      registryGet: (id: string) => testSessions.get(id),
      registryValues: () => testSessions.values(),
      transportHas: (id: string) => connectedBridges.has(id),
      occupancy: occupancyOf,
      transportSendOrQueue: (id: string, msg: unknown) => connectedBridges.get(id)?.push(JSON.stringify(msg)),
      gatewaySend: async (channelId: string, text: string) => { escalations.push({ channelId, text }); return { id: 'msg-1' } },
      safeSend: async (channelId: string, text: string) => { escalations.push({ channelId, text }); return ['msg-1'] },
      capturePaneScreenshot: async () => null,
      capturePaneText: async () => 'fake pane content',
      turnOutcome: turnOutcomeOver({
        transcriptPathFor: () => undefined, readConversationForensics: () => null,
        getLastCodexMessage: () => null, isCodexTurnComplete: () => false,
      }),
    } as any
    _setDeps({ ...base, blockedReason: () => 'permission prompt' })
    notePendingReply('sess-1', meta(), T0)
    noteActivityForSession('cedar', T0 + 1000)
    armThenAdvance('cedar', T0 + 60_000)
    await settle()
    expect(escalations[0].text).toContain('Claude says it is waiting on: `permission prompt`')

    escalations.length = 0
    _resetReplyGuardForTesting()
    _setDeps({ ...base, blockedReason: () => null })
    notePendingReply('sess-1', meta(), T0)
    noteActivityForSession('cedar', T0 + 1000)
    armThenAdvance('cedar', T0 + 60_000)
    await settle()
    expect(escalations[0].text).not.toContain('Claude says')
    expect(escalations[0].text).toContain('It may have answered in-transcript only')
  })

  test('status-file waiting escalates on the first silence call, no grace wait', () => {
    codexSession('sess-1', 'cedar')
    fakeBridge('sess-1')
    _setDeps({
      registryGet: (id: string) => testSessions.get(id),
      registryValues: () => testSessions.values(),
      transportHas: (id: string) => connectedBridges.has(id),
      occupancy: occupancyOf,
      transportSendOrQueue: () => {},
      gatewaySend: async (channelId: string, text: string) => { escalations.push({ channelId, text }); return { id: 'msg-1' } },
      safeSend: async (channelId: string, text: string) => { escalations.push({ channelId, text }); return ['msg-1'] },
      capturePaneScreenshot: async () => null,
      capturePaneText: async () => 'fake pane content',
      turnOutcome: turnOutcomeOver({
        transcriptPathFor: () => undefined, readConversationForensics: () => null,
        getLastCodexMessage: () => null, isCodexTurnComplete: () => false,
      }),
      blockedReason: () => 'input needed',
    } as any)
    notePendingReply('sess-1', meta(), T0)
    noteActivityForSession('cedar', T0 + 1000)
    expect(handleSilenceEvent('cedar', T0 + 60_000)).toBe(1)
  })

  test('prefers the transcript\'s real last-assistant text over a pane capture', async () => {
    codexSession('sess-1', 'cedar', 'claude-abc')
    fakeBridge('sess-1')
    _setDeps({
      registryGet: (id) => testSessions.get(id),
      registryValues: () => testSessions.values(),
      transportHas: (id) => connectedBridges.has(id),
    occupancy: occupancyOf,
      transportSendOrQueue: (id, msg) => connectedBridges.get(id)?.push(JSON.stringify(msg)),
      gatewaySend: async (channelId, text) => { escalations.push({ channelId, text }); return { id: 'msg-1' } },
      safeSend: async (channelId, text) => { escalations.push({ channelId, text }); return ['msg-1'] },
      capturePaneScreenshot: async () => null,
      capturePaneText: async () => 'fake pane content',
      turnOutcome: turnOutcomeOver({
        transcriptPathFor: (claudeSessionId) => claudeSessionId === 'claude-abc' ? '/fake/path.jsonl' : undefined,
        // Answered well AFTER the message arrived (T0), turn genuinely complete.
        readConversationForensics: (path) => path === '/fake/path.jsonl'
          ? fakeForensics({ lastAssistantFullText: 'the real answer the model gave', lastAssistantTs: new Date(T0 + 5000).toISOString() })
          : null,
        getLastCodexMessage: () => null,
        isCodexTurnComplete: () => true,
      }),
    })
    notePendingReply('sess-1', meta(), T0)
    noteActivityForSession('cedar', T0 + 1000)
    armThenAdvance('cedar', T0 + 60_000)
    await settle()
    expect(escalations[0].text).toContain('the real answer the model gave')
    expect(escalations[0].text).not.toContain('fake pane content')
  })

  // Guards: an answer a web page can't read from any log being sent to it as "read again", so it is never shown.
  test.each([['claude', { author: 'in-log' }], ['codex', { author: 'in-log' }], ['omp', undefined]] as const)('a relayed %s answer is marked in-log only where hydra reads that engine\'s chats', async (engine, marked) => {
    codexSession('sess-1', 'cedar', 'claude-abc')
    testSessions.get('sess-1')!.engine = engine
    fakeBridge('sess-1')
    const opts: unknown[] = []
    _setDeps({
      registryGet: (id) => testSessions.get(id),
      registryValues: () => testSessions.values(),
      transportHas: (id) => connectedBridges.has(id),
      occupancy: occupancyOf,
      transportSendOrQueue: () => {}, gatewaySend: async () => ({ id: 'x' }), capturePaneScreenshot: async () => null, capturePaneText: async () => '',
      safeSend: async (_channelId, _text, o) => { opts.push(o); return ['msg-1'] },
      turnOutcome: turnOutcomeOver({
        transcriptPathFor: () => '/fake/path.jsonl',
        readConversationForensics: () => fakeForensics({ lastAssistantFullText: 'the answer', lastAssistantTs: new Date(T0 + 5000).toISOString() }),
        getLastCodexMessage: () => null,
        isCodexTurnComplete: () => true,
      }),
    })
    notePendingReply('sess-1', meta(), T0)
    noteActivityForSession('cedar', T0 + 1000)
    armThenAdvance('cedar', T0 + 60_000)
    await settle()
    expect(opts).toEqual([marked])
  })

  test('does NOT relay transcript text that predates the pending message (stale answer)', async () => {
    codexSession('sess-1', 'cedar', 'claude-abc')
    fakeBridge('sess-1')
    _setDeps({
      registryGet: (id) => testSessions.get(id),
      registryValues: () => testSessions.values(),
      transportHas: (id) => connectedBridges.has(id),
    occupancy: occupancyOf,
      transportSendOrQueue: (id, msg) => connectedBridges.get(id)?.push(JSON.stringify(msg)),
      gatewaySend: async (channelId, text) => { escalations.push({ channelId, text }); return { id: 'msg-1' } },
      safeSend: async (channelId, text) => { escalations.push({ channelId, text }); return ['msg-1'] },
      capturePaneScreenshot: async () => null,
      capturePaneText: async () => 'fake pane content',
      turnOutcome: turnOutcomeOver({
        transcriptPathFor: () => '/fake/path.jsonl',
        // This text is from BEFORE the pending message (T0) arrived — answers
        // a different, earlier message. Must not be relayed as if it's current.
        readConversationForensics: () => fakeForensics({
          lastAssistantFullText: 'answer to an OLDER message',
          lastAssistantTs: new Date(T0 - 5000).toISOString(),
        }),
        getLastCodexMessage: () => null,
        isCodexTurnComplete: () => true,
      }),
    })
    notePendingReply('sess-1', meta(), T0)
    noteActivityForSession('cedar', T0 + 1000)
    armThenAdvance('cedar', T0 + 60_000)
    await settle()
    expect(escalations[0].text).not.toContain('answer to an OLDER message')
    expect(escalations[0].text).toContain('fake pane content')
  })

  test('does NOT relay text from a turn that is still mid-tool-call (incomplete answer)', async () => {
    codexSession('sess-1', 'cedar', 'claude-abc')
    fakeBridge('sess-1')
    _setDeps({
      registryGet: (id) => testSessions.get(id),
      registryValues: () => testSessions.values(),
      transportHas: (id) => connectedBridges.has(id),
    occupancy: occupancyOf,
      transportSendOrQueue: (id, msg) => connectedBridges.get(id)?.push(JSON.stringify(msg)),
      gatewaySend: async (channelId, text) => { escalations.push({ channelId, text }); return { id: 'msg-1' } },
      safeSend: async (channelId, text) => { escalations.push({ channelId, text }); return ['msg-1'] },
      capturePaneScreenshot: async () => null,
      capturePaneText: async () => 'fake pane content',
      turnOutcome: turnOutcomeOver({
        transcriptPathFor: () => '/fake/path.jsonl',
        // Fresh timestamp, but the turn isn't done — "let me check..." before a
        // tool call it's still waiting on. Not the actual answer.
        readConversationForensics: () => fakeForensics({
          lastAssistantFullText: 'Let me check that...',
          lastAssistantTs: new Date(T0 + 5000).toISOString(),
          lastAssistantTurnComplete: false,
          lastToolPending: true,
        }),
        getLastCodexMessage: () => null,
        isCodexTurnComplete: () => true,
      }),
    })
    notePendingReply('sess-1', meta(), T0)
    noteActivityForSession('cedar', T0 + 1000)
    armThenAdvance('cedar', T0 + 60_000)
    await settle()
    expect(escalations[0].text).not.toContain('Let me check that')
    expect(escalations[0].text).toContain('fake pane content')
  })

  test('uses the last codex message event when there is no claude transcript', async () => {
    codexSession('sess-1', 'cedar') // no claudeSessionId — this is the codex path
    fakeBridge('sess-1')
    _setDeps({
      registryGet: (id) => testSessions.get(id),
      registryValues: () => testSessions.values(),
      transportHas: (id) => connectedBridges.has(id),
    occupancy: occupancyOf,
      transportSendOrQueue: (id, msg) => connectedBridges.get(id)?.push(JSON.stringify(msg)),
      gatewaySend: async (channelId, text) => { escalations.push({ channelId, text }); return { id: 'msg-1' } },
      safeSend: async (channelId, text) => { escalations.push({ channelId, text }); return ['msg-1'] },
      capturePaneScreenshot: async () => null,
      capturePaneText: async () => 'fake pane content',
      turnOutcome: turnOutcomeOver({
        transcriptPathFor: () => undefined,
        readConversationForensics: () => null,
        getLastCodexMessage: (sessionId, sinceMs) => (sessionId === 'sess-1' && sinceMs <= T0) ? 'the codex agent\'s last message' : null,
        isCodexTurnComplete: () => true,
      }),
    })
    notePendingReply('sess-1', meta(), T0)
    noteActivityForSession('cedar', T0 + 1000)
    armThenAdvance('cedar', T0 + 60_000)
    await settle()
    expect(escalations[0].text).toContain("the codex agent's last message")
    expect(escalations[0].text).not.toContain('fake pane content')
  })

  test('does NOT use a codex message that predates the pending message', async () => {
    codexSession('sess-1', 'cedar')
    fakeBridge('sess-1')
    _setDeps({
      registryGet: (id) => testSessions.get(id),
      registryValues: () => testSessions.values(),
      transportHas: (id) => connectedBridges.has(id),
    occupancy: occupancyOf,
      transportSendOrQueue: (id, msg) => connectedBridges.get(id)?.push(JSON.stringify(msg)),
      gatewaySend: async (channelId, text) => { escalations.push({ channelId, text }); return { id: 'msg-1' } },
      safeSend: async (channelId, text) => { escalations.push({ channelId, text }); return ['msg-1'] },
      capturePaneScreenshot: async () => null,
      capturePaneText: async () => 'fake pane content',
      turnOutcome: turnOutcomeOver({
        transcriptPathFor: () => undefined,
        readConversationForensics: () => null,
        // Real getLastCodexMessage semantics: null when sinceMs is after the stash.
        getLastCodexMessage: (_sessionId, sinceMs) => sinceMs <= T0 - 10_000 ? 'stale codex message' : null,
        isCodexTurnComplete: () => true,
      }),
    })
    notePendingReply('sess-1', meta(), T0)
    noteActivityForSession('cedar', T0 + 1000)
    armThenAdvance('cedar', T0 + 60_000)
    await settle()
    expect(escalations[0].text).not.toContain('stale codex message')
    expect(escalations[0].text).toContain('fake pane content')
  })

  test('falls back to pane capture when the transcript has no text', async () => {
    codexSession('sess-1', 'cedar', 'claude-abc')
    fakeBridge('sess-1')
    _setDeps({
      registryGet: (id) => testSessions.get(id),
      registryValues: () => testSessions.values(),
      transportHas: (id) => connectedBridges.has(id),
    occupancy: occupancyOf,
      transportSendOrQueue: (id, msg) => connectedBridges.get(id)?.push(JSON.stringify(msg)),
      gatewaySend: async (channelId, text) => { escalations.push({ channelId, text }); return { id: 'msg-1' } },
      safeSend: async (channelId, text) => { escalations.push({ channelId, text }); return ['msg-1'] },
      capturePaneScreenshot: async () => null,
      capturePaneText: async () => 'fake pane content',
      turnOutcome: turnOutcomeOver({
        transcriptPathFor: () => '/fake/path.jsonl',
        readConversationForensics: () => fakeForensics(), // transcript exists but has no assistant text yet
        getLastCodexMessage: () => null,
        isCodexTurnComplete: () => true,
      }),
    })
    notePendingReply('sess-1', meta(), T0)
    noteActivityForSession('cedar', T0 + 1000)
    armThenAdvance('cedar', T0 + 60_000)
    await settle()
    expect(escalations[0].text).toContain('fake pane content')
  })

  // Regression test for a real bug found in adversarial review round 2: the
  // codex safety gate used to read SessionInfo.turnState, which the tmux
  // activity poller ALSO writes from raw visual silence — independent of
  // whether Codex's own protocol turn has actually finished. A turn still
  // genuinely in flight (waiting on a remote call, no terminal repaint)
  // could get the poller's coarse "idle" stomped onto it, wrongly clearing
  // the mid-turn-fragment gate. isCodexTurnComplete() is engine-owned
  // precisely to not depend on turnState at all — this proves it.
  test('does NOT relay a codex message when isCodexTurnComplete is false, even if a fresh message is stashed', async () => {
    codexSession('sess-1', 'cedar') // no claudeSessionId — codex path
    fakeBridge('sess-1')
    _setDeps({
      registryGet: (id) => testSessions.get(id),
      registryValues: () => testSessions.values(),
      transportHas: (id) => connectedBridges.has(id),
    occupancy: occupancyOf,
      transportSendOrQueue: (id, msg) => connectedBridges.get(id)?.push(JSON.stringify(msg)),
      gatewaySend: async (channelId, text) => { escalations.push({ channelId, text }); return { id: 'msg-1' } },
      safeSend: async (channelId, text) => { escalations.push({ channelId, text }); return ['msg-1'] },
      capturePaneScreenshot: async () => null,
      capturePaneText: async () => 'fake pane content',
      turnOutcome: turnOutcomeOver({
        transcriptPathFor: () => undefined,
        readConversationForensics: () => null,
        // Fresh — passes the staleness check on its own.
        getLastCodexMessage: (sessionId, sinceMs) => (sessionId === 'sess-1' && sinceMs <= T0) ? 'mid-turn fragment' : null,
        // The real turn is still in flight — e.g. the tmux poller stomped
        // turnState to 'idle' from visual silence, but the actual Codex
        // protocol turn hasn't completed.
        isCodexTurnComplete: () => false,
      }),
    })
    notePendingReply('sess-1', meta(), T0)
    noteActivityForSession('cedar', T0 + 1000)
    armThenAdvance('cedar', T0 + 60_000)
    await settle()
    expect(escalations[0].text).not.toContain('mid-turn fragment')
    expect(escalations[0].text).toContain('fake pane content')
  })
})

// T5 (adapter-policy): pins the 20s activity poller (F4s). Today both engines
// read tmux window_activity of the record's tmuxName; 'main' reads the byte window.
describe('pollActivityOnce', () => {
  const targets: string[] = []
  let activity: (target: string) => number
  const windowActivity = (target: string) => { targets.push(target); return activity(target) }
  const findByName = (name: string) => [...testSessions.values()].find(i => i.tmuxName === name)
  const poll = (nowSec: number) => pollActivityOnce(nowSec, { windowActivity, findByName })
  const escalatesAfterGrace = (name: string) => handleSilenceEvent(name, Date.now() + ESCALATION_GRACE_MS)
  // Registry records carry an adapter; its turn().activityAt is backed by the same stub.
  const adapter = (provider: string) => fakeAdapter({
    provider,
    turn: (i: SessionInfo) => ({ get activityAt() { try { return windowActivity(i.tmuxName) } catch { return null } }, confirmedComplete: false, answer: () => null }),
  })

  beforeEach(() => { targets.length = 0 })

  for (const engine of ['claude', 'codex'] as const) {
    test(`${engine}: active -> activity gate`, () => {
      const nowSec = Math.floor(Date.now() / 1000)
      liveSession('s1', { engine, tmuxName: 'cedar', adapter: adapter(engine) })
      fakeBridge('s1')
      notePendingReply('s1', meta(), Date.now() - 1000)
      activity = () => nowSec - 10
      poll(nowSec)
      expect(targets).toEqual(['cedar'])
      expect([..._pendingForTesting().values()][0].activitySeenAfterDelivery).toBe(true)
    })

    test(`${engine}: idle -> silence armed`, () => {
      const nowSec = Math.floor(Date.now() / 1000)
      liveSession('s1', { engine, tmuxName: 'cedar', adapter: adapter(engine) })
      fakeBridge('s1')
      notePendingReply('s1', meta(), T0)
      activity = () => nowSec - 45
      poll(nowSec)
      expect(targets).toEqual(['cedar'])
      expect([..._pendingForTesting().values()][0].activitySeenAfterDelivery).toBe(false)
      expect(escalatesAfterGrace('cedar')).toBe(1)
    })
  }

  // Turn just ended (pane still active): Claude relays now if its own status confirms the turn; nothing else changes.
  describe('early relay on confirmed turn end', () => {
    const confirmedAdapter = (provider: string, confirmedComplete: boolean, nowSec: number) => fakeAdapter({
      provider,
      turn: () => ({ activityAt: nowSec - 5, confirmedComplete, answer: () => 'the plain-text answer' }),
    })
    const settle = () => new Promise(r => setTimeout(r, 0))
    // Production routing: the outcome comes from the record's adapter.
    beforeEach(() => {
      _setDeps({
        registryGet: (id) => testSessions.get(id),
        registryValues: () => testSessions.values(),
        transportHas: (id) => connectedBridges.has(id),
    occupancy: occupancyOf,
        transportSendOrQueue: () => {},
        gatewaySend: async (channelId, text) => { escalations.push({ channelId, text }); return { id: 'msg-1' } },
        safeSend: async (channelId, text) => { escalations.push({ channelId, text }); return ['msg-1'] },
        capturePaneScreenshot: async () => null,
        capturePaneText: async () => 'fake pane content',
        turnOutcome: (info, since) => info.adapter.turn(info, since),
      })
    })

    test('claude, confirmed, pane active: relays the answer at once and clears pending', async () => {
      const nowSec = Math.floor(Date.now() / 1000)
      liveSession('s1', { engine: 'claude', tmuxName: 'cedar', adapter: confirmedAdapter('claude', true, nowSec) })
      fakeBridge('s1')
      notePendingReply('s1', meta(), Date.now() - 1000)
      poll(nowSec)
      await settle()
      expect(escalations.map(e => e.text).join('\n')).toContain('the plain-text answer')
      expect(escalations).toHaveLength(1)
      expect(_pendingForTesting().size).toBe(0)
    })

    test('claude, NOT confirmed, pane active: nothing sent and the grace clock is not started', async () => {
      const nowSec = Math.floor(Date.now() / 1000)
      liveSession('s1', { engine: 'claude', tmuxName: 'cedar', adapter: confirmedAdapter('claude', false, nowSec) })
      fakeBridge('s1')
      notePendingReply('s1', meta(), Date.now() - 1000)
      poll(nowSec)
      await settle()
      expect(escalations).toHaveLength(0)
      expect(_pendingForTesting().size).toBe(1)
      // first real silence sighting must still START the grace, not finish it
      expect(handleSilenceEvent('cedar', Date.now() + ESCALATION_GRACE_MS)).toBe(0)
    })

    test('codex, confirmed flag, pane active: no early relay (its flag can be stale between turns)', async () => {
      const nowSec = Math.floor(Date.now() / 1000)
      liveSession('s1', { engine: 'codex', tmuxName: 'cedar', adapter: confirmedAdapter('codex', true, nowSec) })
      fakeBridge('s1')
      notePendingReply('s1', meta(), Date.now() - 1000)
      poll(nowSec)
      await settle()
      expect(escalations).toHaveLength(0)
      expect(_pendingForTesting().size).toBe(1)
    })

    test('reply already called: pending is gone, nothing relayed', async () => {
      const nowSec = Math.floor(Date.now() / 1000)
      liveSession('s1', { engine: 'claude', tmuxName: 'cedar', adapter: confirmedAdapter('claude', true, nowSec) })
      fakeBridge('s1')
      notePendingReply('s1', meta(), Date.now() - 1000)
      clearPendingReply('s1', meta().chat_id)
      poll(nowSec)
      await settle()
      expect(escalations).toHaveLength(0)
    })
  })

  test("main: reads the byte window, guard keeps logical 'main'", () => {
    const nowSec = Math.floor(Date.now() / 1000)
    fakeBridge('main')
    notePendingReply('main', meta(), T0)
    activity = () => 0
    poll(nowSec)
    expect(targets).toEqual([probeByteTmuxName()])
    expect(escalatesAfterGrace('main')).toBe(1)
  })

  test('tmux throw -> skip', () => {
    const nowSec = Math.floor(Date.now() / 1000)
    liveSession('s1', { tmuxName: 'cedar', adapter: adapter('claude') })
    fakeBridge('s1')
    notePendingReply('s1', meta(), T0)
    activity = () => { throw new Error('no such session') }
    poll(nowSec)
    expect(targets).toEqual(['cedar'])
    expect([..._pendingForTesting().values()][0].activitySeenAfterDelivery).toBe(false)
    // Silence was never armed: the first explicit silence only arms the grace window.
    expect(escalatesAfterGrace('cedar')).toBe(0)
  })

  test('main: tmux throw -> skip (fallback path)', () => {
    const nowSec = Math.floor(Date.now() / 1000)
    fakeBridge('main')
    notePendingReply('main', meta(), T0)
    activity = () => { throw new Error('no such window') }
    poll(nowSec)
    expect(targets).toEqual([probeByteTmuxName()])
    expect(escalatesAfterGrace('main')).toBe(0)
  })

  test('record without an adapter reads tmux through the fallback', () => {
    const nowSec = Math.floor(Date.now() / 1000)
    liveSession('s1', { tmuxName: 'cedar', adapter: undefined })
    fakeBridge('s1')
    notePendingReply('s1', meta(), Date.now() - 1000)
    activity = () => nowSec - 10
    poll(nowSec)
    expect(targets).toEqual(['cedar'])
  })

  test('record with an adapter: the poller asks activityAt, not tmux', () => {
    const nowSec = Math.floor(Date.now() / 1000)
    liveSession('s1', { tmuxName: 'cedar', adapter: fakeAdapter({ turn: () => ({ activityAt: nowSec - 10, confirmedComplete: false, answer: () => null }) }) })
    fakeBridge('s1')
    notePendingReply('s1', meta(), Date.now() - 1000)
    activity = () => 0
    poll(nowSec)
    expect(targets).toEqual([])
  })

  test('activityAt null -> skip', () => {
    const nowSec = Math.floor(Date.now() / 1000)
    liveSession('s1', { tmuxName: 'cedar', adapter: fakeAdapter({ turn: () => ({ activityAt: null, confirmedComplete: false, answer: () => null }) }) })
    fakeBridge('s1')
    notePendingReply('s1', meta(), T0)
    poll(nowSec)
    expect(escalatesAfterGrace('cedar')).toBe(0)
  })
})

// S5: both adapters answer activityAt with today's tmux window_activity read of
// the record's tmuxName (Codex: ⚠ F4s, pinned), null when tmux fails.
describe('adapter activityAt', () => {
  for (const provider of ['claude', 'codex'] as const) {
    test(`${provider}: window_activity of tmuxName, null on tmux failure`, () => {
      const fake = withFakeTmux()
      try {
        const info = { sessionId: 's1', tmuxName: 'cedar' } as SessionInfo
        fake.activity('cedar', 1234)
        expect(engines[provider].turn(info, 0).activityAt).toBe(1234)
        expect(fake.calls()).toContain('display-message -t =cedar: -p #{window_activity}')
        expect(engines[provider].turn({ ...info, tmuxName: 'gone' }, 0).activityAt).toBeNull()
      } finally { fake.restore() }
    })
  }
})


// #1065: a spawned session owes its parent a report (send_to_thread result or question). Ending the turn without one relays the
// session's last message to the parent session and posts one line in the session's thread, once per unreported turn.
/** A wait ends as sessions/waits.ts says it: `woke` when it was delivered, else cancelled. */
const waitEnds = (threadId: string, setAt: number, at: number, woke: boolean) => noteWaitsEnded({ threadId, ended: [{ setAt }], at, woke })

// "I'll check back at 5" is not the answer: hydra wakes the session then (shared/waits.ts), and it goes on.
describe('a session that set a wait since the message', () => {
  let waitSetAt: number | undefined
  let completedAt: number | undefined
  let blocked: string | null
  beforeEach(() => {
    waitSetAt = undefined; completedAt = T0 + 30_000; blocked = null
    liveSession('w', { threadId: 'chat-1' }); fakeBridge('w')
    _setDeps({
      registryGet: id => testSessions.get(id), registryValues: () => testSessions.values(), transportHas: () => true, occupancy: occupancyOf, transportSendOrQueue: () => {},
      gatewaySend: async (channelId, text) => { escalations.push({ channelId, text }); return { id: 'm' } }, safeSend: async (channelId, text) => { escalations.push({ channelId, text }); return ['m'] },
      capturePaneScreenshot: async () => null, capturePaneText: async () => 'pane',
      turnOutcome: (_i, since) => ({ confirmedComplete: completedAt !== undefined && completedAt >= since, answer: () => completedAt !== undefined && completedAt >= since ? 'I will check back at 5' : null }),
      waitsSince: (_i, since) => waitSetAt !== undefined && waitSetAt >= since, blockedReason: () => blocked,
    })
    notePendingReply('w', meta(), T0); noteActivityForSession('cedar', T0 + 20_000)
  })

  const ends = (at: number, woke = true) => { waitEnds('chat-1', waitSetAt!, at, woke); waitSetAt = undefined }

  test('is not escalated while it waits, nor in the moment before the wake starts its turn; that turn ending unanswered is', () => {
    waitSetAt = T0 + 20_000
    for (const at of [T0 + 40_000, T0 + 600_000]) expect(handleSilenceEvent('cedar', at)).toBe(0)
    expect(owesReply('w')).toBe(false); expect(_pendingForTesting().size).toBe(1)
    ends(T0 + 600_500)
    expect(handleSilenceEvent('cedar', T0 + 601_000)).toBe(0)
    completedAt = T0 + 700_000
    expect(handleSilenceEvent('cedar', T0 + 700_000, true)).toBe(1)
  })

  test('a wait days away holds it for BACKGROUND_HOLD_MS from the first look, then it is escalated, once', () => {
    waitSetAt = T0 + 20_000   // it stands for the whole test, as one set for 59 days does
    expect(handleSilenceEvent('cedar', T0 + 40_000)).toBe(0)
    expect(handleSilenceEvent('cedar', T0 + 40_000 + BACKGROUND_HOLD_MS - 1)).toBe(0)
    expect(handleSilenceEvent('cedar', T0 + 40_000 + BACKGROUND_HOLD_MS)).toBe(1)
    expect(handleSilenceEvent('cedar', T0 + 90_000_000)).toBe(0)
  })

  test('a wait set again each time one is over does not start the hold again', () => {
    let acted = 0
    for (let at = T0 + 40_000; at < T0 + 40_000 + BACKGROUND_HOLD_MS; at += 300_000) {   // every 5 minutes: woken, turn over, next one set
      waitSetAt = at - 5000; completedAt = at - 1000
      acted += handleSilenceEvent('cedar', at)
      ends(at + 1000); acted += handleSilenceEvent('cedar', at + 295_000)   // over, and the turn it starts has not ended
    }
    expect(acted).toBe(0)
    waitSetAt = T0 + 40_000 + BACKGROUND_HOLD_MS - 5000; completedAt = waitSetAt + 1000
    expect(handleSilenceEvent('cedar', T0 + 40_000 + BACKGROUND_HOLD_MS)).toBe(1)
  })

  test('stopped at a dialog it is escalated at once, wait or no wait', () => {
    waitSetAt = T0 + 20_000; blocked = 'permission prompt'
    expect(handleSilenceEvent('cedar', T0 + 40_000)).toBe(1)
  })

  test('a wait cancelled leaves the message owed: it is escalated after the usual grace', () => {
    waitSetAt = T0 + 20_000
    handleSilenceEvent('cedar', T0 + 40_000); ends(T0 + 50_000, false)
    expect(armThenAdvance('cedar', T0 + 60_000)).toBe(1)
  })

  test('a turn that ends between the last look and the wake is from before it; the words said then are not relayed as the answer', async () => {
    waitSetAt = T0 + 20_000; completedAt = T0 + 85_000
    expect(handleSilenceEvent('cedar', T0 + 80_000)).toBe(0)
    ends(T0 + 100_000)
    expect(handleSilenceEvent('cedar', T0 + 100_500, true)).toBe(0)
    // The turn it starts says nothing for the whole grace: the chat is told, without the old words.
    expect(armThenAdvance('cedar', T0 + 110_000)).toBe(1)
    await settle()
    expect(escalations).toHaveLength(1); expect(escalations[0].text).not.toContain('I will check back')
  })

  test('a silence that began before the wait is not the wait\'s: the grace starts anew when it ends', () => {
    completedAt = undefined
    expect(handleSilenceEvent('cedar', T0 + 40_000)).toBe(0)
    waitSetAt = T0 + 50_000; ends(T0 + 110_000)   // set and over between two looks
    expect(handleSilenceEvent('cedar', T0 + 40_000 + ESCALATION_GRACE_MS)).toBe(0)
    expect(handleSilenceEvent('cedar', T0 + 40_000 + 2 * ESCALATION_GRACE_MS)).toBe(1)
  })

  test('a wait from before the message, or another thread\'s, ends without a word on it', () => {
    waitEnds('chat-1', T0 - 1, T0 + 35_000, true); waitEnds('chat-2', T0 + 20_000, T0 + 35_000, true)
    expect(handleSilenceEvent('cedar', T0 + 40_000)).toBe(1)
  })

  test('without one, or with one from before the message, it is escalated as ever', () => {
    waitSetAt = T0 - 1
    expect(handleSilenceEvent('cedar', T0 + 40_000)).toBe(1)
  })
})

describe('report owed to the parent', () => {
  // working: isSessionWorking's answer; activityAt: the screen's last change (epoch seconds); background: work it started still runs.
  type T = { complete: boolean; idle?: boolean; working?: boolean; background?: boolean; activityAt?: number; text: string | null }
  const relayed: Array<{ to: string; content: string; meta: Record<string, string> }> = []
  let turn: T
  let blocked: string | null
  let parentOf: (i: SessionInfo) => SessionInfo | undefined
  let worker: SessionInfo
  beforeEach(() => {
    relayed.length = 0
    turn = { complete: true, text: 'findings: all three pass' }
    blocked = null
    const parent = liveSession('pm', { tmuxName: 'pmname', threadId: 'pm-thread' })
    parentOf = () => parent
    worker = liveSession('w', { tmuxName: 'worker', threadId: 'w-thread', parentId: 'pm' })
    fakeBridge('w')
    _setDeps({
      registryGet: (id) => testSessions.get(id),
      registryValues: () => testSessions.values(),
      transportHas: (id) => connectedBridges.has(id),
      occupancy: occupancyOf,
      transportSendOrQueue: (id, msg) => { relayed.push({ to: id, content: msg.content as string, meta: msg.meta as Record<string, string> }) },
      gatewaySend: async (channelId, text) => { escalations.push({ channelId, text }); return { id: 'm' } },
      safeSend: async (channelId, text) => { escalations.push({ channelId, text }); return ['m'] },
      capturePaneScreenshot: async () => null,
      capturePaneText: async () => 'fake pane content',
      turnOutcome: () => ({ confirmedComplete: turn.complete, live: turn.idle ? 'idle' : turn.working ? 'working' : null, activityAt: turn.activityAt ?? null, backgroundWork: !!turn.background, answer: () => turn.text }),
      isWorking: () => !!turn.working,
      blockedReason: () => blocked,
      persist: () => { persists++ },
      parentOf: (i) => parentOf(i),
      threadOf: (i) => i.threadId,
      waitsSince: (_i, since) => waitSetAt !== undefined && waitSetAt >= since,
    })
    waitSetAt = undefined
  })
  let waitSetAt: number | undefined
  const ends = (at: number, woke = true) => { waitEnds('w-thread', waitSetAt!, at, woke); waitSetAt = undefined }
  const owe = (at = T0) => { noteReportOwed(worker, at); noteActivityForSession('worker', at + 1000) }

  test('a turn that ends without a report relays its last message to the parent, once, with one line in the worker\'s thread', async () => {
    owe()
    expect(worker.reportOwedSince).toBe(T0)
    expect(handleSilenceEvent('worker', T0 + 60_000)).toBe(1)
    expect(relayed).toEqual([{ to: 'pm', content: expect.stringContaining('[last message from worker, relayed by hydra: it ended its turn without send_to_thread to you, so it may not be finished] findings: all three pass'), meta: expect.objectContaining({ chat_id: 'pm-thread', user: 'worker', user_id: 'session' }) }])
    expect(relayed[0].content).toContain('send_to_thread(target="worker")')
    await settle()
    expect(escalations).toEqual([{ channelId: 'w-thread', text: '↪ worker ended its turn without reporting to its spawner pmname; hydra relayed its last message there.' }])
    expect(worker.reportOwedSince).toBeUndefined()
    expect(handleSilenceEvent('worker', T0 + 600_000)).toBe(0)
    expect(relayed.length).toBe(1)
  })

  test('a reported turn relays nothing', () => {
    owe()
    clearReportOwed(worker)
    expect(armThenAdvance('worker', T0 + 60_000)).toBe(0)
    expect(relayed).toEqual([])
    expect(worker.reportOwedSince).toBeUndefined()
  })

  test('a reply or reaction in the worker\'s own thread does not settle it (the greeting is not the report)', () => {
    owe()
    notePendingReply('w', meta({ chat_id: 'w-thread' }), T0)
    clearPendingReply('w', 'w-thread')
    settlePendingOnReact('w', 'w-thread', '')
    expect(handleSilenceEvent('worker', T0 + 60_000)).toBe(1)
    expect(relayed.map(r => r.to)).toEqual(['pm'])
  })

  test('a Claude turn that ends with no text: the idle status ends it, and the parent hears it left none', () => {
    turn = { complete: false, idle: true, text: null }
    owe()
    expect(handleSilenceEvent('worker', T0 + 960_000)).toBe(0) // idle must hold to a later look
    expect(handleSilenceEvent('worker', T0 + 980_000)).toBe(1)
    expect(relayed[0].content).toBe('[hydra] worker ended its turn without send_to_thread to you, and left no text. peek_session(name="worker") shows it.')
  })

  test('idle before any activity known to follow the ask is not a turn end (the ask has not been taken in yet)', () => {
    turn = { complete: false, idle: true, text: null }
    noteReportOwed(worker, T0)
    noteActivityForSession('worker', T0 + 5000, T0 - 30_000) // the poll saw activity, but from before the ask
    for (const at of [T0 + 20_000, T0 + 40_000, T0 + 60_000]) expect(handleSilenceEvent('worker', at, true)).toBe(0)
    expect(relayed).toEqual([])
  })

  test('idle that does not hold (the status caught up with a message just taken) is not a turn end', () => {
    turn = { complete: false, idle: true, text: null }
    owe()
    expect(handleSilenceEvent('worker', T0 + 20_000, true)).toBe(0)
    turn = { complete: false, text: null } // now working
    expect(handleSilenceEvent('worker', T0 + 40_000, true)).toBe(0)
    turn = { complete: false, idle: true, text: null }
    expect(handleSilenceEvent('worker', T0 + 60_000, true)).toBe(0)
    expect(relayed).toEqual([])
  })

  test('a carried debt (a successor, a restart) never reads idle as a turn end; a finished message still ends it', () => {
    turn = { complete: false, idle: true, text: null }
    noteReportOwed(worker, T0, 'carried')
    noteActivityForSession('worker', T0 + 1000)
    for (const at of [T0 + 60_000, T0 + 80_000, T0 + 400_000]) expect(handleSilenceEvent('worker', at)).toBe(0)
    turn = { complete: true, text: 'done' }
    expect(handleSilenceEvent('worker', T0 + 420_000)).toBe(1)
  })

  test('waiting on a dialog tells the parent once, and the report stays owed until the turn ends', () => {
    turn = { complete: false, text: null }
    blocked = 'permission prompt'
    owe()
    expect(handleSilenceEvent('worker', T0 + 60_000)).toBe(1)
    expect(relayed[0].content).toContain('worker has not reported to you and is waiting on: `permission prompt`')
    expect(handleSilenceEvent('worker', T0 + 120_000)).toBe(0)
    blocked = null
    turn = { complete: true, text: 'done after the dialog' }
    expect(handleSilenceEvent('worker', T0 + 180_000)).toBe(1)
    expect(relayed.map(r => r.content.includes('done after the dialog'))).toEqual([false, true])
  })

  // #1067: a spawned worker is held by this guard alone, so a hang mid-turn must reach someone, once.
  test('a worker gone still mid-turn (no message, no dialog, no turn end) tells the parent once; the relay at turn end still follows', async () => {
    turn = { complete: false, text: null, activityAt: (T0 + 1000) / 1000 }
    owe()
    expect(handleSilenceEvent('worker', T0 + 60_000)).toBe(0)
    expect(handleSilenceEvent('worker', T0 + 60_000 + ESCALATION_GRACE_MS)).toBe(1)
    expect(relayed.map(r => r.content)).toEqual(['[hydra] worker has not reported to you, and its screen has not changed for ~3m mid-turn: no finished message and no dialog. It may be hung. peek_session(name="worker") shows it. Its last message at turn end will still reach you if it does not report.'])
    await settle()
    expect(escalations).toEqual([{ channelId: 'w-thread', text: '↪ worker has gone still mid-turn without reporting to its spawner pmname; hydra told pmname.' }])
    expect(worker.reportOwedSince).toBe(T0)
    expect(handleSilenceEvent('worker', T0 + 900_000)).toBe(0)
    turn = { complete: true, text: 'unstuck: done' }
    expect(handleSilenceEvent('worker', T0 + 960_000)).toBe(1)
    expect(relayed.map(r => r.content.includes('unstuck: done'))).toEqual([false, true])
  })

  test('a worker gone still with no live parent: one line in its own thread, nothing relayed', async () => {
    turn = { complete: false, text: null }   // the screen's last change unknown: no minutes are claimed
    parentOf = () => undefined
    owe()
    expect(handleSilenceEvent('worker', T0 + 60_000)).toBe(0)
    expect(handleSilenceEvent('worker', T0 + 60_000 + ESCALATION_GRACE_MS)).toBe(1)
    expect(relayed).toEqual([])
    await settle()
    expect(escalations).toEqual([{ channelId: 'w-thread', text: '↪ worker has gone still mid-turn (no message, no dialog) without reporting, and its spawner has no live session to tell.' }])
    expect(handleSilenceEvent('worker', T0 + 900_000)).toBe(0)
  })

  test('a silence the screen moved out of is over: the next one waits out its own grace, and the minutes count from the last change', () => {
    turn = { complete: false, text: null }
    owe()
    expect(handleSilenceEvent('worker', T0 + 60_000)).toBe(0) // a silence begins
    noteActivityForSession('worker', T0 + 200_000, T0 + 190_000) // the screen moved after it
    turn = { complete: false, text: null, activityAt: (T0 + 190_000) / 1000 }
    expect(handleSilenceEvent('worker', T0 + 400_000)).toBe(0) // a new silence: its grace starts now
    expect(handleSilenceEvent('worker', T0 + 400_000 + ESCALATION_GRACE_MS - 1)).toBe(0)
    expect(handleSilenceEvent('worker', T0 + 400_000 + ESCALATION_GRACE_MS)).toBe(1)
    expect(relayed[0].content).toContain('its screen has not changed for ~6m mid-turn') // 330s since the last change
  })

  // One rule for "working": a busy Claude holds until its pane has been still past its engine's limit (isSessionWorking).
  test('a worker isSessionWorking calls working is never told it may be hung; once that lapses, it is, once', () => {
    turn = { complete: false, text: null, working: true }
    owe()
    for (const at of [T0 + 60_000, T0 + 300_000, T0 + 590_000]) expect(handleSilenceEvent('worker', at)).toBe(0)
    expect(relayed).toEqual([])
    turn = { complete: false, text: null, working: false }
    expect(handleSilenceEvent('worker', T0 + 620_000)).toBe(1)
    expect(relayed[0].content).toContain('It may be hung')
  })

  // A worker waiting on its own background work (CI, a reviewer) is neither hung nor done.
  test('a worker with background work running is never told it may be hung', async () => {
    turn = { complete: false, text: null, background: true }
    owe()
    for (const at of [T0 + 60_000, T0 + 300_000, T0 + 900_000]) expect(handleSilenceEvent('worker', at)).toBe(0)
    expect(relayed).toEqual([])
    await settle()
    expect(escalations).toEqual([])
  })

  // Work that never ends (a hung watch, a stuck subagent) must not leave the parent hearing nothing.
  test('a hold past BACKGROUND_HOLD_MS tells the parent once, with its last message; the report stays owed and the relay follows the work', async () => {
    turn = { complete: true, text: 'waiting on CI', background: true }
    owe()
    expect(handleSilenceEvent('worker', T0 + 60_000)).toBe(0) // the hold starts
    expect(handleSilenceEvent('worker', T0 + 60_000 + BACKGROUND_HOLD_MS - 1)).toBe(0)
    expect(handleSilenceEvent('worker', T0 + 60_000 + BACKGROUND_HOLD_MS)).toBe(1)
    expect(relayed.map(r => r.content)).toEqual([
      '[last message from worker, relayed by hydra: it ended its turn ~20 min ago without send_to_thread to you and is still waiting on its own background work, so it may not be finished] waiting on CI\n\nTo answer it: send_to_thread(target="worker").',
    ])
    await settle()
    expect(escalations).toEqual([{ channelId: 'w-thread', text: '↪ worker ended its turn ~20m ago without reporting to its spawner pmname and is still waiting on its own background work; hydra told pmname.' }])
    expect(worker.reportOwedSince).toBe(T0)
    for (const at of [T0 + 3_000_000, T0 + 6_000_000]) expect(handleSilenceEvent('worker', at)).toBe(0)
    turn = { complete: true, text: 'CI green: done' }
    expect(handleSilenceEvent('worker', T0 + 6_060_000)).toBe(1)
    expect(relayed.map(r => r.content.includes('CI green: done'))).toEqual([false, true])
  })

  test('a wait it set since the ask holds its report as background work does, and the parent is told once', () => {
    turn = { complete: true, idle: true, text: 'I will check back at 5' }
    owe(); waitSetAt = T0 + 1000
    expect(handleSilenceEvent('worker', T0 + 60_000)).toBe(0)
    expect(handleSilenceEvent('worker', T0 + 60_000 + BACKGROUND_HOLD_MS)).toBe(1)
    expect(relayed[0].content).toContain('has set a wait and will be woken for it, so it may not be finished')
    waitSetAt = T0 - 1   // the control: one from before the ask holds nothing
    turn = { complete: true, text: 'done' }
    expect(handleSilenceEvent('worker', T0 + 9_000_000)).toBe(1)
    expect(relayed[1].content).toContain('ended its turn without send_to_thread')
  })

  test('a wait set again each time one is over is one hold: the parent is told once', () => {
    turn = { complete: true, idle: true, text: 'I will check back' }
    owe()
    let told = 0
    for (let at = T0 + 60_000; at <= T0 + 60_000 + 3 * BACKGROUND_HOLD_MS; at += 300_000) {
      waitSetAt = at - 5000; turn = { complete: true, idle: true, text: 'I will check back' }
      told += handleSilenceEvent('worker', at)
      if (at < T0 + 60_000 + BACKGROUND_HOLD_MS) expect(told).toBe(0)
      ends(at + 1000); turn = { complete: false, text: null, working: true }   // woken for it: a new turn runs
      told += handleSilenceEvent('worker', at + 290_000)
    }
    expect(told).toBe(1); expect(worker.reportOwedSince).toBe(T0)
  })

  test('the turn that set the wait is not the last word once the wait is over: the turn it starts is', () => {
    const turnEnd = { at: T0 + 30_000 }
    const outcome = { live: null, activityAt: null, backgroundWork: false, answer: () => turnEnd.at > T0 + 60_000 ? 'done' : 'I will check back at 5' }
    _setDeps({
      registryGet: id => testSessions.get(id), registryValues: () => testSessions.values(), transportHas: () => true, occupancy: occupancyOf,
      transportSendOrQueue: (id, msg) => { relayed.push({ to: id, content: msg.content as string, meta: {} }) },
      gatewaySend: async () => ({ id: 'm' }), safeSend: async () => ['m'], capturePaneScreenshot: async () => null, capturePaneText: async () => '',
      turnOutcome: (_i, since) => ({ ...outcome, confirmedComplete: turnEnd.at >= since }), parentOf: i => parentOf(i),
      waitsSince: (_i, since) => waitSetAt !== undefined && waitSetAt >= since,
    })
    owe(); waitSetAt = T0 + 1000
    expect(handleSilenceEvent('worker', T0 + 60_000)).toBe(0)
    ends(T0 + 60_500)
    expect(handleSilenceEvent('worker', T0 + 61_000)).toBe(0)
    turnEnd.at = T0 + 90_000
    expect(handleSilenceEvent('worker', T0 + 91_000)).toBe(1); expect(relayed[0].content).toContain('done')
  })

  test('idle left over from before the wait ended is not the end of the turn it starts; idle after that turn\'s own activity is', () => {
    turn = { complete: false, idle: true, text: 'I will check back in a minute' }
    owe(); waitSetAt = T0 + 1000
    expect(handleSilenceEvent('worker', T0 + 60_000, true)).toBe(0)
    ends(T0 + 70_000)   // woken, and its status not yet caught up
    for (const at of [T0 + 80_000, T0 + 100_000]) expect(handleSilenceEvent('worker', at, true)).toBe(0)
    noteActivityForSession('worker', T0 + 105_000)
    expect(handleSilenceEvent('worker', T0 + 110_000, true)).toBe(0)
    turn = { complete: false, idle: true, text: 'done' }
    expect(handleSilenceEvent('worker', T0 + 125_000, true)).toBe(1)
    expect(relayed.map(r => r.content.includes('done'))).toEqual([true])
  })

  test('a wait cancelled after a turn that left no text starts no turn: the parent is told once the idle has held for the grace', () => {
    turn = { complete: false, idle: true, text: null }
    owe(); waitSetAt = T0 + 1000
    expect(handleSilenceEvent('worker', T0 + 60_000)).toBe(0)
    ends(T0 + 70_000, false)
    expect(handleSilenceEvent('worker', T0 + 80_000)).toBe(0)
    expect(handleSilenceEvent('worker', T0 + 80_000 + ESCALATION_GRACE_MS - 1)).toBe(0)
    expect(handleSilenceEvent('worker', T0 + 80_000 + ESCALATION_GRACE_MS)).toBe(1)
    expect(relayed[0].content).toContain('left no text')
  })

  /** The worker's turn as an engine tells it: what it said at `said.at`, asked from `since`. `anyTime`: complete whatever is asked, as Codex's is. */
  const saying = (said: { at: number; text: string }, over: { live?: 'idle' | 'working'; anyTime?: boolean } = {}) => _setDeps({
    registryGet: id => testSessions.get(id), registryValues: () => testSessions.values(), transportHas: () => true, occupancy: occupancyOf,
    transportSendOrQueue: (id, msg) => { relayed.push({ to: id, content: msg.content as string, meta: {} }) },
    gatewaySend: async () => ({ id: 'm' }), safeSend: async () => ['m'], capturePaneScreenshot: async () => null, capturePaneText: async () => '', isWorking: () => over.live === 'working',
    turnOutcome: (_i, since) => ({ confirmedComplete: !!over.anyTime || said.at >= since, live: over.live ?? 'idle', activityAt: null, backgroundWork: false, answer: () => said.at >= since ? said.text : null }),
    parentOf: i => parentOf(i), waitsSince: (_i, since) => waitSetAt !== undefined && waitSetAt >= since,
  })

  test.each([['asks from a time', false], ['has a flag for the last turn only', true]])('seen waiting at 80s, turn over at 85s, woken at 100s: the 85s words are not the report; the woken turn\'s are (an engine that %s)', (_name, anyTime) => {
    const said = { at: T0 + 85_000, text: 'I will check back' }
    saying(said, { anyTime }); owe(); waitSetAt = T0 + 2000
    expect(handleSilenceEvent('worker', T0 + 80_000, true)).toBe(0)
    noteActivityForSession('worker', T0 + 85_200, T0 + 86_000)
    ends(T0 + 100_000)
    for (const at of [100_500, 116_000, 135_000]) expect(handleSilenceEvent('worker', T0 + at, true)).toBe(0)
    said.at = T0 + 140_000; said.text = 'done'
    expect(handleSilenceEvent('worker', T0 + 141_000, true)).toBe(1)
    expect(relayed.map(r => r.content.includes('done'))).toEqual([true])
  })

  test('activity in the same second as the wait\'s end, rounded up past it, is not activity after it', () => {
    turn = { complete: false, idle: true, text: null }
    owe(); waitSetAt = T0 + 1000
    noteActivityForSession('worker', T0 + 100_200, T0 + 101_000)   // the poller's rounding of activity at 100s
    expect(handleSilenceEvent('worker', T0 + 100_200, true)).toBe(0)
    ends(T0 + 100_200, false)
    for (const at of [102_000, 120_000, 221_999]) expect(handleSilenceEvent('worker', T0 + at, true)).toBe(0)
    expect(handleSilenceEvent('worker', T0 + 222_000, true)).toBe(1)
  })

  test('a woken turn silent past the grace does not have the words from before the wake relayed for it', () => {
    saying({ at: T0 + 30_000, text: 'I will check back' }, { live: 'working' }); owe(); waitSetAt = T0 + 2000
    expect(handleSilenceEvent('worker', T0 + 60_000)).toBe(0)
    ends(T0 + 70_000)
    for (const at of [80_000, 80_000 + ESCALATION_GRACE_MS, 80_000 + 3 * ESCALATION_GRACE_MS]) expect(handleSilenceEvent('worker', T0 + at)).toBe(0)
    expect(relayed).toEqual([]); expect(worker.reportOwedSince).toBe(T0)
  })

  test.each([['silence', null], ['idle', 'idle' as const]])('%s that began before the wait is not counted once it ends', (_name, live) => {
    turn = { complete: false, idle: live === 'idle', text: live ? null : 'on it' }
    owe(); expect(handleSilenceEvent('worker', T0 + 10_000)).toBe(0)
    waitSetAt = T0 + 11_000; ends(T0 + 100_000, false)   // set and over between two looks
    expect(handleSilenceEvent('worker', T0 + 10_000 + ESCALATION_GRACE_MS)).toBe(0)
    expect(handleSilenceEvent('worker', T0 + 10_000 + 2 * ESCALATION_GRACE_MS)).toBe(1)
  })

  test('a cancelled wait leaves the earlier answer standing: it is relayed once the grace is over, counted from the cancel', () => {
    saying({ at: T0 + 30_000, text: 'all three pass' }); owe(); waitSetAt = T0 + 2000
    for (const at of [40_000, 200_000]) expect(handleSilenceEvent('worker', T0 + at)).toBe(0)
    ends(T0 + 210_000, false)
    expect(handleSilenceEvent('worker', T0 + 211_000)).toBe(0)
    expect(handleSilenceEvent('worker', T0 + 211_000 + ESCALATION_GRACE_MS)).toBe(1)
    expect(relayed[0].content).toContain('all three pass')
  })

  test('a hold ends with its work or a new turn: the next hold gets its own notice', () => {
    turn = { complete: true, text: 'waiting on CI', background: true }
    owe()
    expect(handleSilenceEvent('worker', T0 + 60_000)).toBe(0)
    expect(handleSilenceEvent('worker', T0 + 60_000 + BACKGROUND_HOLD_MS)).toBe(1)
    turn = { complete: false, text: null, working: true } // a new turn
    expect(handleSilenceEvent('worker', T0 + 1_400_000)).toBe(0)
    turn = { complete: true, text: 'waiting on a reviewer', background: true }
    expect(handleSilenceEvent('worker', T0 + 1_500_000)).toBe(0) // a new hold starts
    expect(handleSilenceEvent('worker', T0 + 1_500_000 + BACKGROUND_HOLD_MS - 1)).toBe(0)
    expect(handleSilenceEvent('worker', T0 + 1_500_000 + BACKGROUND_HOLD_MS)).toBe(1)
    expect(relayed.map(r => r.content.includes('waiting on a reviewer'))).toEqual([false, true])
  })

  test('a turn that ends unreported with background work running is held; once the work ends it is relayed as usual, once', () => {
    turn = { complete: true, text: 'waiting on CI', background: true }
    owe()
    for (const at of [T0 + 60_000, T0 + 300_000, T0 + 900_000]) expect(handleSilenceEvent('worker', at)).toBe(0)
    expect(relayed).toEqual([])
    expect(worker.reportOwedSince).toBe(T0)
    turn = { complete: true, text: 'CI green: done' }
    expect(handleSilenceEvent('worker', T0 + 960_000)).toBe(1)
    expect(relayed.map(r => r.content.includes('CI green: done'))).toEqual([true])
    expect(handleSilenceEvent('worker', T0 + 1_200_000)).toBe(0)
  })

  test('without certainty the chat guard\'s grace applies first', () => {
    turn = { complete: false, text: 'a finished-looking message' }
    owe()
    expect(handleSilenceEvent('worker', T0 + 60_000)).toBe(0)
    expect(handleSilenceEvent('worker', T0 + 60_000 + ESCALATION_GRACE_MS)).toBe(1)
  })

  test('a parent with no live session (mid-handoff) holds the relay; its successor gets it', () => {
    let current: SessionInfo | undefined
    parentOf = () => current
    owe()
    expect(handleSilenceEvent('worker', T0 + 60_000)).toBe(0)
    expect(handleSilenceEvent('worker', T0 + 120_000)).toBe(0)
    current = liveSession('pm2', { tmuxName: 'pmname2', threadId: 'pm-thread' }) // repointChildren made the successor the parent
    expect(handleSilenceEvent('worker', T0 + 140_000)).toBe(1)
    expect(relayed.map(r => r.to)).toEqual(['pm2'])
  })

  test('a parent that stays gone: after the hold, one line in the worker\'s thread and nothing relayed', async () => {
    occupancies.set('pm', 'dead')
    owe()
    expect(handleSilenceEvent('worker', T0 + 60_000)).toBe(0)
    expect(handleSilenceEvent('worker', T0 + 60_000 + PARENT_GONE_HOLD_MS)).toBe(1)
    expect(relayed).toEqual([])
    await settle()
    expect(escalations).toEqual([{ channelId: 'w-thread', text: '↪ worker ended its turn without reporting to its spawner, which has no live session; nothing was relayed.' }])
  })

  test('each new ask owes a new report: one relay per unreported turn', () => {
    owe()
    expect(handleSilenceEvent('worker', T0 + 60_000)).toBe(1)
    owe(T0 + 100_000)
    expect(handleSilenceEvent('worker', T0 + 160_000)).toBe(1)
    expect(relayed.length).toBe(2)
  })

  test('a long last message is cut before it enters the parent\'s context', () => {
    turn = { complete: true, text: 'x'.repeat(70_000) }
    owe()
    handleSilenceEvent('worker', T0 + 60_000)
    expect(relayed[0].content).toContain('[relayed message truncated at 65536 characters]')
  })

  test('a restart forgets the runtime entry; the record remembers, and boot re-arms it', () => {
    owe()
    _resetReplyGuardForTesting()
    expect(handleSilenceEvent('worker', T0 + 60_000)).toBe(0)
    rearmReportsOwed()
    expect(_reportsForTesting().get('w')).toMatchObject({ owedSince: T0, activitySeenAfterDelivery: false })
    // No activity seen since boot: the activity backstop opens the gate.
    expect(handleSilenceEvent('worker', T0 + 60_000)).toBe(0)
    expect(handleSilenceEvent('worker', T0 + _ACTIVITY_BACKSTOP_MS)).toBe(1)
  })

  test('the poller marks activity at its own time: activity from before the ask does not count', () => {
    const askAt = Date.now()
    noteReportOwed(worker, askAt)
    const nowSec = Math.floor(askAt / 1000)
    pollActivityOnce(nowSec, { windowActivity: () => nowSec - 10, findByName: () => undefined })
    expect(_reportsForTesting().get('w')).toMatchObject({ activitySeenAfterDelivery: false })
    pollActivityOnce(nowSec + 5, { windowActivity: () => nowSec + 5, findByName: () => undefined })
    expect(_reportsForTesting().get('w')).toMatchObject({ activitySeenAfterDelivery: true, activeAt: (nowSec + 6) * 1000 })
  })

  // A restricted session's sends go through sends-to.ts and a confined one has no send_to_thread: neither can settle a debt, so
  // neither may owe one, or every turn's text (a restricted session's: from the people it serves) would be relayed raw.
  for (const [kind, policy] of [['restricted', { restricted: true, specialist: 's' }], ['write-confined', { restricted: false, canOnlyWriteTo: '/tmp/x' }]] as const) {
    test(`a ${kind} session never owes a report: asked, carried, or re-armed at boot`, () => {
      const held = liveSession('rw', { tmuxName: 'held', threadId: 'rw-thread', parentId: 'pm', policy: policy as any })
      fakeBridge('rw')
      noteReportOwed(held, T0)
      expect(_reportsForTesting().has('rw')).toBe(false)
      expect(held.reportOwedSince).toBeUndefined()
      held.reportOwedSince = T0 // a record written before this check, or by hand
      noteReportOwed(held, T0, 'carried')
      expect(_reportsForTesting().has('rw')).toBe(false)
      expect(held.reportOwedSince).toBeUndefined()
      held.reportOwedSince = T0
      rearmReportsOwed()
      expect(_reportsForTesting().has('rw')).toBe(false)
      noteActivityForSession('held', T0 + 1000)
      expect(handleSilenceEvent('held', T0 + 600_000)).toBe(0)
      expect(relayed).toEqual([])
    })
  }

  // A spawn arms before the bridge connects, and a bridge may declare itself restricted or confined only then.
  for (const kind of ['restricted', 'writeConfined'] as const) {
    test(`a session armed before its bridge declared itself ${kind} is dropped at turn end, with nothing relayed`, async () => {
      const id = `decl-${kind}`
      const held = liveSession(id, { tmuxName: `held-${kind}`, threadId: `${id}-thread`, parentId: 'pm' })
      fakeBridge(id)
      noteReportOwed(held, T0)
      expect(_reportsForTesting().has(id)).toBe(true)
      noteDeclaredRestrictions(id, { [kind]: true })
      noteActivityForSession(held.tmuxName, T0 + 1000)
      expect(handleSilenceEvent(held.tmuxName, T0 + 60_000)).toBe(0)
      expect(relayed).toEqual([])
      await settle()
      expect(escalations).toEqual([])
      expect(_reportsForTesting().has(id)).toBe(false)
      expect(held.reportOwedSince).toBeUndefined()
    })
  }

  test('the poller watches a worker that owes a report', () => {
    owe()
    expect(sessionsWithPendingReplies()).toEqual(new Set(['worker']))
  })

  test('the worker\'s death drops it', () => {
    owe()
    occupancies.set('w', 'dead')
    expect(handleSilenceEvent('worker', T0 + 60_000)).toBe(0)
    expect(_reportsForTesting().size).toBe(0)
  })
})

describe('decideReport', () => {
  const r = (over = {}) => ({ sessionId: 'w', owedSince: 0, activitySeenAfterDelivery: true, idleTrusted: true, ...over })
  const p = { sessionId: 'pm', tmuxName: 'pm' } as SessionInfo
  const t = (over: Partial<ReportTurn> = {}): ReportTurn => ({ over: false, text: null, waitingOn: null, background: false, hung: false, stillMs: null, ...over })
  test('waiting beats a message; a message beats an empty end; an unfinished turn waits', () => {
    expect(decideReport(r(), t({ over: true, text: 'x', waitingOn: 'dialog' }), p, 0, false)).toEqual({ act: 'tell waiting', waitingOn: 'dialog', to: p })
    expect(decideReport(r({ waitNoticeSent: true }), t({ waitingOn: 'dialog' }), p, 0, false)).toEqual({ act: 'wait' })
    expect(decideReport(r(), t({ over: true, text: 'x' }), p, 0, false)).toEqual({ act: 'relay', relay: { kind: 'last message', text: 'x' }, to: p })
    expect(decideReport(r(), t({ over: true }), p, 0, false)).toEqual({ act: 'relay', relay: { kind: 'no text' }, to: p })
    expect(decideReport(r(), t(), p, 0, false)).toEqual({ act: 'wait', start: 'silence' })
    expect(decideReport(r({ silentSince: 0 }), t(), p, ESCALATION_GRACE_MS - 1, false)).toEqual({ act: 'wait' })
    expect(decideReport(r({ silentSince: 0 }), t({ text: 'x' }), p, ESCALATION_GRACE_MS, false)).toEqual({ act: 'relay', relay: { kind: 'last message', text: 'x' }, to: p })
    expect(decideReport(r(), t({ text: 'x' }), p, 0, true)).toEqual({ act: 'wait' })
  })
  // #1067: the report guard alone holds a spawned worker, so a hang (no dialog, no turn end, no message) is its to tell.
  test('hung past the grace, with no message: tell the parent once (with no live parent, its thread); not hung: wait', () => {
    const hung = t({ hung: true, stillMs: 170_000 })
    expect(decideReport(r({ silentSince: 0 }), hung, p, ESCALATION_GRACE_MS - 1, false)).toEqual({ act: 'wait' })
    expect(decideReport(r({ silentSince: 0 }), hung, p, ESCALATION_GRACE_MS, false)).toEqual({ act: 'tell still', stillMs: 170_000, to: p })
    expect(decideReport(r({ silentSince: 0, waitNoticeSent: true }), hung, p, ESCALATION_GRACE_MS, false)).toEqual({ act: 'wait' })
    expect(decideReport(r({ silentSince: 0 }), hung, undefined, ESCALATION_GRACE_MS, false)).toEqual({ act: 'tell still', stillMs: 170_000 })
    expect(decideReport(r({ silentSince: 0 }), hung, p, ESCALATION_GRACE_MS, true)).toEqual({ act: 'wait' })
    expect(decideReport(r({ silentSince: 0 }), t(), p, ESCALATION_GRACE_MS, false)).toEqual({ act: 'wait' })
  })
  test('background work holds a turn end; a dialog still beats it', () => {
    expect(decideReport(r(), t({ over: true, text: 'x', background: true }), p, 0, false)).toEqual({ act: 'wait' })
    expect(decideReport(r(), t({ over: true, background: true }), p, 0, false)).toEqual({ act: 'wait' })
    expect(decideReport(r({ silentSince: 0 }), t({ text: 'x', background: true }), p, ESCALATION_GRACE_MS, false)).toEqual({ act: 'wait' })
    expect(decideReport(r(), t({ over: true, background: true, waitingOn: 'dialog' }), p, 0, false)).toEqual({ act: 'tell waiting', waitingOn: 'dialog', to: p })
  })
  test('a hold past BACKGROUND_HOLD_MS tells the parent once, in the relay\'s shape; with no live parent, its thread', () => {
    const held = t({ over: true, text: 'x', background: true })
    expect(decideReport(r({ heldSince: 0 }), held, p, BACKGROUND_HOLD_MS - 1, false)).toEqual({ act: 'wait' })
    expect(decideReport(r({ heldSince: 0 }), held, p, BACKGROUND_HOLD_MS, false)).toEqual({ act: 'tell held', relay: { kind: 'last message', text: 'x' }, heldMs: BACKGROUND_HOLD_MS, to: p })
    expect(decideReport(r({ heldSince: 0, holdNoticeSent: true }), held, p, BACKGROUND_HOLD_MS * 3, false)).toEqual({ act: 'wait' })
    expect(decideReport(r({ heldSince: 0 }), held, undefined, BACKGROUND_HOLD_MS, false)).toEqual({ act: 'tell held', relay: { kind: 'last message', text: 'x' }, heldMs: BACKGROUND_HOLD_MS })
    // Background work is between turns: a turn with no message left none.
    expect(decideReport(r({ heldSince: 0, silentSince: 0 }), t({ background: true }), p, BACKGROUND_HOLD_MS, false)).toEqual({ act: 'tell held', relay: { kind: 'no text' }, heldMs: BACKGROUND_HOLD_MS, to: p })
  })
  test('no parent: hold, then drop', () => {
    expect(decideReport(r(), t({ over: true }), undefined, 0, false)).toEqual({ act: 'wait', start: 'parent gone' })
    expect(decideReport(r({ parentGoneSince: 0 }), t({ over: true }), undefined, PARENT_GONE_HOLD_MS - 1, false)).toEqual({ act: 'wait' })
    expect(decideReport(r({ parentGoneSince: 0 }), t({ over: true }), undefined, PARENT_GONE_HOLD_MS, false)).toEqual({ act: 'drop' })
  })
})

describe('owesReply: what a session\'s turn reads (the operator is owed an answer)', () => {
  const operator = (over: Record<string, string> = {}) => meta({ chat_id: 'thread-1', operator: 'true', ...over })

  test('only the operator\'s message arms it; a coworker\'s does not, nor does it undo an operator message still open', () => {
    liveSession('s1'); fakeBridge('s1')
    notePendingReply('s1', meta({ chat_id: 'thread-1', message_id: 'c1' }), T0)
    expect(owesReply('s1')).toBe(false)
    notePendingReply('s1', operator({ message_id: 'o1' }), T0)
    expect(owesReply('s1')).toBe(true)
    notePendingReply('s1', meta({ chat_id: 'thread-1', message_id: 'c2' }), T0 + 1)
    expect(owesReply('s1')).toBe(true)
  })

  test('it ends on a reply in that chat, and not on one in another chat', () => {
    liveSession('s1'); fakeBridge('s1')
    notePendingReply('s1', operator(), T0)
    clearPendingReply('s1', 'other-chat')
    expect(owesReply('s1')).toBe(true)
    clearPendingReply('s1', 'thread-1')
    expect(owesReply('s1')).toBe(false)
  })

  test('it ends on a reaction to that message, where the platform posts reactions', () => {
    liveSession('s1'); fakeBridge('s1')
    notePendingReply('s1', operator(), T0)
    settlePendingOnReact('s1', 'thread-1', 'other-msg')
    expect(owesReply('s1')).toBe(true)
    settlePendingOnReact('s1', 'thread-1', 'msg-1')
    expect(owesReply('s1')).toBe(false)
  })

  test('a reaction to the operator\'s message ends the owed reply even when someone else wrote after it in that chat, whose message stays expected', () => {
    liveSession('s1'); fakeBridge('s1')
    notePendingReply('s1', operator({ message_id: 'o1', ts: '2026-07-09T00:00:00.000Z' }), T0)
    notePendingReply('s1', meta({ chat_id: 'thread-1', message_id: 'c1', ts: '2026-07-09T00:00:05.000Z' }), T0 + 1)
    expect(owesReply('s1')).toBe(true)
    settlePendingOnReact('s1', 'thread-1', 'o1')
    expect(owesReply('s1')).toBe(false)
    expect(_pendingForTesting().size).toBe(1)
    settlePendingOnReact('s1', 'thread-1', 'c1')
    expect(_pendingForTesting().size).toBe(0)
  })

  test('it ends when the guard escalates it: the operator has been told, so the session owes nothing the board must say too', () => {
    liveSession('s1'); fakeBridge('s1')
    notePendingReply('s1', operator(), T0)
    noteActivityForSession('cedar', T0 + 1000)
    expect(owesReply('s1')).toBe(true)
    expect(armThenAdvance('cedar', T0 + 60_000)).toBe(1)
    expect(owesReply('s1')).toBe(false)
  })
})
