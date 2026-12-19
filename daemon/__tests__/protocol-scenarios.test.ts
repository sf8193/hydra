import { describe, test, expect, afterEach, beforeEach, spyOn } from 'bun:test'
import { engines } from '../../sessions/engine-instances.js'
import { createHarness, createStartedHarness, TestHarness, TOTAL_PHASE_CAP_FACTOR, WARNING_BEFORE_TIMEOUT_MS } from './test-harness.js'
import { computeToolsForSession } from '../../engines/bridge-tools.js'
import { BASE_TOOLS, CAPABILITY_TOOLS, DECISION_TOOL_NAMES } from '../../shared/constants.js'
import { protocol } from '../../protocols/dsl.js'
import { resolveModifier } from '../../protocols/modifiers.js'
import { getActiveRuns } from '../../app/protocol-runner.js'
import { registry } from '../../sessions/registry.js'
import { transport } from '../../sessions/bridge-transport.js'
import { on } from '../../infra/event-bus.js'
import { reviewResult } from '../../shared/review-result.js'
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import { gateway, STATE_DIR } from '../../infra/config.js'
import { announceUnsavedTranscripts } from '../../app/protocol/save-and-strike.js'

// Real protocol definitions — the harness exercises them as-is
import review from '../../protocols/review.js'
import build from '../../protocols/build.js'
import spike from '../../protocols/spike.js'
import delegatedBuild from '../../protocols/delegated-build.js'
import './arm-gate.js'

let h: TestHarness

// Harness sessions use tmuxName = role ('owner', 'critic', ...), which no real
// tmux has. Without this, the 30s health monitor probes `tmux has-session`,
// finds nothing, and cancels the run.
let aliveSpy: ReturnType<typeof spyOn>
beforeEach(() => { aliveSpy = spyOn(engines.claude, 'liveness').mockReturnValue('alive') })

afterEach(() => {
  aliveSpy.mockRestore()
  h?.dispose()
  h = undefined as any
})

// ---------------------------------------------------------------------------
// Review protocol scenarios
// ---------------------------------------------------------------------------

describe('review: verdict-driven completion', () => {
  test('request changes, conditional fixes, and critic recheck produce approval', async () => {
    h = createHarness(review, { rounds: 3, topic: 'test review' })
    expect(h.phase).toBe('critic_turn')
    expect(h.round).toBe(1)

    // Round 1
    await h.advance('critic', 'Your code has a potential null dereference on line 42.\nStructural: 1 · Bounded: 0', 'request_changes')
    expect(h.phase).toBe('owner_turn')

    await h.advance('owner', 'Added a null check. See commit abc123.')
    expect(h.phase).toBe('critic_turn')
    expect(h.round).toBe(2)

    // Round 2
    await h.advance('critic', 'The null check is good, but the error path drops the cause.\nStructural: 1 · Bounded: 0', 'approve_with_changes')
    expect(h.phase).toBe('apply_changes')

    await h.advance('owner', 'Improved the error message with context.', 'applied')
    expect(h.phase).toBe('critic_turn')
    expect(h.round).toBe(3)

    // Round 3 (final)
    await h.advance('critic', 'All issues addressed. Clean code.\nStructural: 0 · Bounded: 0', 'approve')
    expect(h.phase).toBe('cleanup')
    expect(h.round).toBe(3)

    // Owner posts summary to complete the run
    await h.advance('owner', '**Review Summary** — all 3 rounds clean.')
    expect(h.isTerminated).toBe(true)

    expect(h.completionEvents).toHaveLength(1)
    const event = h.completionEvents[0]
    expect(event.outcome).toBe('complete')
    expect(event.protocol).toBe('review')
    expect(event.topic).toBe('test review')
    expect(event.rounds.completed).toBe(3)
    expect(event.rounds.requested).toBe(3)
    expect(reviewResult(event)).toBe('approved_after_changes')
  })

  test('last-round request closes at the cap and stays unresolved', async () => {
    h = createHarness(review, { rounds: 1 })
    await h.advance('critic', 'Blocking issue.\nStructural: 1 · Bounded: 0', 'request_changes')
    await h.advance('owner', 'Fix attempted, but no recheck remains.')
    expect(h.phase).toBe('unresolved_cleanup')
    await h.advance('owner', 'Stopped at the cap, not approved.')
    expect(h.phase).toBe('unresolved')
    expect(h.completionEvents[0].summary).toContain('Stopped at the cap')
    expect(h.completionEvents[0].decisions.at(-1)?.value).toBe('request_changes')
  })

  test('last-round conditional fix cannot pass without critic recheck', async () => {
    h = createHarness(review, { rounds: 1 })
    await h.advance('critic', 'Fix the inverted retry condition.\nStructural: 1 · Bounded: 0', 'approve_with_changes')
    await h.advance('owner', 'Fixed the condition and ran checks.', 'applied')
    expect(h.phase).toBe('unresolved_cleanup')
    await h.advance('owner', 'Fixed the condition; no critic rechecked it.')
    expect(h.phase).toBe('unresolved')
    expect(reviewResult(h.completionEvents[0])).toBe('unresolved')
  })

  test('critic rechecks an owner unable report before deciding', async () => {
    h = createHarness(review, { rounds: 2 })
    await h.advance('critic', 'Fix upstream contract.\nStructural: 1 · Bounded: 0', 'approve_with_changes')
    await h.advance('owner', 'Cannot change upstream contract.', 'unable')
    expect(h.phase).toBe('critic_turn')
    expect(h.round).toBe(2)
    await h.advance('critic', 'The upstream constraint is valid; approved.\nStructural: 0 · Bounded: 0', 'approve')
    expect(h.phase).toBe('cleanup')
  })

  test('owner unable report closes at the cap when no critic recheck remains', async () => {
    h = createHarness(review, { rounds: 1 })
    await h.advance('critic', 'Fix upstream contract.\nStructural: 1 · Bounded: 0', 'approve_with_changes')
    await h.advance('owner', 'Cannot change upstream contract.', 'unable')
    expect(h.phase).toBe('unresolved_cleanup')
  })

  test('last-round applied notification says fixes were not rechecked', async () => {
    h = createHarness(review, { rounds: 1 })
    await h.advance('critic', 'Fix the inverted retry condition.\nStructural: 1 · Bounded: 0', 'approve_with_changes')
    await h.advance('owner', 'Fixed the condition.', 'applied')
    await h.advance('owner', 'Summary at the cap.')
    const notice = review.notifications.onExit!(h.run, 'complete')
    expect(notice).toContain('fixes were applied but not rechecked')
    expect(notice).toContain('do not report approval')
  })
})

// The file a `📼 transcript saved` line names.
const savedPath = (line: string): string => line.match(/`([^`]+)`/)![1]

// Until the struck-messages line is posted: a strike waits a second between deletes.
async function untilTranscriptLine(h: TestHarness): Promise<string> {
  for (let i = 0; i < 600; i++) {
    const line = h.threadMessages.find(m => /📼 transcript (not )?saved/.test(m.text))?.text
    if (line) return line
    await h.tick(1_000)
  }
  throw new Error('no transcript line')
}

describe('review: a run that reaches its cap ends like an approved one', () => {
  // The messages the strike deletes: all tracked ones but the lines left in the thread (the `concluded` line, which
  // at the cap says what is still open). Those are saved too.
  const strikeable = () => h.run.messageIds.filter(id => !h.run.stayInThread?.includes(id))
  for (const [path, finalVerdict, criticVerdict] of [['owner_turn', undefined, 'request_changes'], ['apply_changes', 'applied', 'approve_with_changes']] as const) {
    test(`from ${path}: the owner posts a cap summary, the run is saved and struck, and it still reports unresolved`, async () => {
      h = createHarness(review, { rounds: 2, strike: true })
      await h.advance('critic', 'Round 1 findings.\nStructural: 1 · Bounded: 0', 'request_changes')
      await h.advance('owner', 'Round 1 fixes.')
      await h.advance('critic', 'Round 2 findings.\nStructural: 1 · Bounded: 0', criticVerdict)
      await h.advance('owner', 'Last fixes.', finalVerdict)
      expect(h.phase).toBe('unresolved_cleanup')

      const ask = h.actorNotifications('owner').find(n => n.includes('a closing summary'))!
      expect(ask).toContain('Adversarial Review concluded (2 rounds)')
      expect(ask).toContain('Review Summary: stopped at the round cap, not approved')
      expect(ask).toContain('Fixed, not rechecked')
      expect(ask).toContain('Left for the operator')

      const tracked = strikeable()
      // Not awaited: the strike waits on timers, and only ticking moves them.
      const closing = h.advance('owner', 'Stopped at the cap, not approved. Left: the race in X.')
      const line = await untilTranscriptLine(h)
      await closing
      expect(line).toContain(`${tracked.length}/${tracked.length} messages struck`)
      for (const id of tracked) expect(h.goneIds.has(id)).toBe(true)

      const event = h.completionEvents[0]
      expect(event.outcome).toBe('complete')
      expect(event.terminalPhase).toBe('unresolved')
      expect(event.summary).toContain('Stopped at the cap')
      expect(reviewResult(event)).toBe('unresolved')
      expect(h.actorNotifications('owner').at(-1)).toContain('do not report approval')
    })
  }

  test('an approved review still closes through cleanup to complete', async () => {
    h = createHarness(review, { rounds: 2 })
    await h.advance('critic', 'Looks right.\nStructural: 0 · Bounded: 0', 'approve')
    expect(h.phase).toBe('cleanup')
    const ask = h.actorNotifications('owner').find(n => n.includes('a closing summary'))!
    expect(ask).not.toContain('stopped at the round cap')
    expect(ask).toContain("What's next")
  })

  test('a cap summary that never comes still ends unresolved at the backstop', async () => {
    h = createHarness(review, { rounds: 1 })
    await h.advance('critic', 'Blocking.\nStructural: 1 · Bounded: 0', 'request_changes')
    await h.advance('owner', 'Tried.')
    expect(h.phase).toBe('unresolved_cleanup')
    await h.tick(review.windowMs('unresolved_cleanup')! + 1_000)
    expect(h.phase).toBe('unresolved')
    expect(h.completionEvents[0].terminalPhase).toBe('unresolved')
  })

  test('messages deleted during the run are recorded, and the rest are struck', async () => {
    h = createHarness(review, { rounds: 1, strike: true })
    await h.advance('critic', 'Blocking.\nStructural: 1 · Bounded: 0', 'request_changes')
    await h.advance('owner', 'Tried.')
    const tracked = strikeable()
    h.goneIds.add(tracked[0])
    const closing = h.advance('owner', 'Cap summary.')
    const line = await untilTranscriptLine(h)
    await closing
    expect(line).toContain(`${tracked.length - 1}/${tracked.length - 1} messages struck · 1 already deleted`)
    const file = readFileSync(savedPath(line), 'utf8')
    expect(file).toContain('## Deleted before the run ended')
    expect(file).toContain(tracked[0])
  })

  test('a long capped run tracking more than 100 messages is saved whole and struck', async () => {
    h = createHarness(review, { rounds: 40, strike: true })
    for (let r = 1; r < 40; r++) {
      await h.advance('critic', `Round ${r} findings.\nStructural: ${41 - r} · Bounded: 0`, 'request_changes')   // falling: never stalled
      await h.advance('owner', `Round ${r} fixes.`)
    }
    await h.advance('critic', 'Round 40 findings.\nStructural: 1 · Bounded: 0', 'request_changes')
    await h.advance('owner', 'Last fixes.')
    expect(h.phase).toBe('unresolved_cleanup')
    const tracked = strikeable()
    expect(tracked.length).toBeGreaterThan(100)
    const closing = h.advance('owner', 'Stopped at the cap, not approved.')
    const line = await untilTranscriptLine(h)
    await closing
    expect(h.pageReads).toBeGreaterThan(1)
    expect(line).toContain(`${tracked.length}/${tracked.length} messages struck`)
    for (const id of tracked) expect(h.goneIds.has(id)).toBe(true)
    const file = readFileSync(savedPath(line), 'utf8')
    expect(file).toContain(`${h.run.messageIds.length}/${h.run.messageIds.length} tracked messages captured`)
    expect(file).not.toContain('Deleted before the run ended')
    expect(reviewResult(h.completionEvents[0])).toBe('unresolved')
  })

  test('a message the pages leave out is read on its own, saved, and only then struck', async () => {
    h = createHarness(review, { rounds: 1, strike: true })
    await h.advance('critic', 'Hidden findings.\nStructural: 1 · Bounded: 0', 'request_changes')
    await h.advance('owner', 'Tried.')
    const tracked = strikeable()
    const hidden = h.posted.find(m => m.text.includes('Hidden findings.'))!.id
    h.hiddenIds.add(hidden)
    const closing = h.advance('owner', 'Cap summary.')
    const line = await untilTranscriptLine(h)
    await closing
    expect(line).toContain(`${tracked.length}/${tracked.length} messages struck`)
    expect(line).not.toContain('already deleted')
    expect(h.goneIds.has(hidden)).toBe(true)
    expect(readFileSync(savedPath(line), 'utf8')).toContain('Hidden findings.')
  })

  test('a message that cannot be read is left in place, never deleted unsaved', async () => {
    h = createHarness(review, { rounds: 1, strike: true })
    await h.advance('critic', 'Unreadable findings.\nStructural: 1 · Bounded: 0', 'request_changes')
    await h.advance('owner', 'Tried.')
    const tracked = strikeable()
    const unread = h.posted.find(m => m.text.includes('Unreadable findings.'))!.id
    h.hiddenIds.add(unread)
    h.unreadableIds.add(unread)
    const closing = h.advance('owner', 'Cap summary.')
    const line = await untilTranscriptLine(h)
    await closing
    expect(line).toContain(`${tracked.length - 1}/${tracked.length - 1} messages struck · 1 left in place: could not be read`)
    expect(h.goneIds.has(unread)).toBe(false)
    const file = readFileSync(savedPath(line), 'utf8')
    expect(file).toContain('## Could not be read (left in the thread)')
    expect(file).not.toContain('Unreadable findings.')
  })

  test('a stop while striking says how many messages stay', async () => {
    h = createHarness(review, { rounds: 1, strike: true })
    await h.advance('critic', 'Blocking.\nStructural: 1 · Bounded: 0', 'request_changes')
    await h.advance('owner', 'Tried.')
    const tracked = strikeable()
    void h.advance('owner', 'Cap summary.')
    for (let i = 0; i < 60 && h.goneIds.size < 2; i++) await h.tick(1_000)
    const struck = h.goneIds.size
    expect(struck).toBeGreaterThan(0)
    await announceUnsavedTranscripts()
    expect(h.threadMessages.at(-1)!.text).toBe(`_📼 the daemon stopped while clearing the review; ${tracked.length - struck} left in place_`)
    await untilTranscriptLine(h)
  })

  for (const [where, toPhase] of [['at the cap', 'unresolved_cleanup'], ['after approval', 'cleanup']] as const) {
    test(`a cancel while closing ${where} saves and strikes the run, and the cancel line stays`, async () => {
      h = createHarness(review, { rounds: 1, strike: true })
      if (toPhase === 'cleanup') {
        await h.advance('critic', 'Looks right.\nStructural: 0 · Bounded: 0', 'approve')
      } else {
        await h.advance('critic', 'Blocking.\nStructural: 1 · Bounded: 0', 'request_changes')
        await h.advance('owner', 'Tried.')
      }
      expect(h.phase).toBe(toPhase)
      const tracked = strikeable()
      await h.cancel('operator stopped it')
      const line = await untilTranscriptLine(h)
      expect(line).toContain(`${tracked.length}/${tracked.length} messages struck`)
      for (const id of tracked) expect(h.goneIds.has(id)).toBe(true)
      const cancelLine = h.posted.find(m => m.text.includes('cancelled: operator stopped it'))!
      expect(h.goneIds.has(cancelLine.id)).toBe(false)
      expect(h.completionEvents).toHaveLength(1)
    })
  }

  test('a cancel mid-run keeps its messages, as before', async () => {
    h = createHarness(review, { rounds: 2, strike: true })
    await h.advance('critic', 'Blocking.\nStructural: 1 · Bounded: 0', 'request_changes')
    await h.cancel('operator stopped it')
    for (let i = 0; i < 30; i++) await h.tick(1_000)
    expect(h.threadMessages.some(m => m.text.includes('📼'))).toBe(false)
    expect(h.goneIds.size).toBe(0)
  })

  test('a cancel while closing at the cap still reports unresolved, not approval', async () => {
    h = createHarness(review, { rounds: 1 })
    await h.advance('critic', 'Blocking.\nStructural: 1 · Bounded: 0', 'request_changes')
    await h.advance('owner', 'Tried.')
    expect(h.phase).toBe('unresolved_cleanup')
    await h.cancel('operator stopped it')
    const event = h.completionEvents[0]
    expect(event.outcome).toBe('cancelled')
    expect(reviewResult(event)).toBe('unresolved')
    expect(h.actorNotifications('owner').at(-1)).toContain('do not report approval')
  })

  test('the run completes at once while reads fail; the save finishes later and strikes, with one completion event', async () => {
    h = createHarness(review, { rounds: 1, strike: true })
    // Over the harness's own history: it installs its gateway fakes when created.
    const readPage = gateway.fetchMessagePage
    const exists = gateway.threadExists
    let failing = true
    ;(gateway as any).fetchMessagePage = async (c: string, cursor?: string) => { if (failing) throw new Error('rate limited'); return readPage(c, cursor) }
    ;(gateway as any).threadExists = async () => true
    try {
      await h.advance('critic', 'Blocking.\nStructural: 1 · Bounded: 0', 'request_changes')
      await h.advance('owner', 'Tried.')
      const tracked = strikeable()

      // Awaited: the owner's advance returns and the run completes without waiting on reads.
      expect((await h.advance('owner', 'Cap summary.')).ok).toBe(true)
      expect(h.completionEvents).toHaveLength(1)
      expect(h.completionEvents[0].terminalPhase).toBe('unresolved')

      const still = () => h.threadMessages.filter(m => m.text.startsWith('_📼 still saving the transcript'))
      for (let i = 0; i < 4 * 60; i++) await h.tick(1_000)
      expect(still()).toHaveLength(0)
      for (let i = 0; i < 4 * 60; i++) await h.tick(1_000)
      expect(still().map(m => m.text)).toEqual(['_📼 still saving the transcript: rate limited, retrying_'])

      // A stop while it is still retrying tells the thread its messages stay.
      await announceUnsavedTranscripts()
      expect(h.threadMessages.at(-1)!.text).toBe('_📼 messages left in place: the daemon stopped before the transcript was saved_')

      failing = false
      const line = await untilTranscriptLine(h)
      expect(line).toContain(`${tracked.length}/${tracked.length} messages struck`)
      for (const id of tracked) expect(h.goneIds.has(id)).toBe(true)
      expect(still()).toHaveLength(1)
      expect(h.completionEvents).toHaveLength(1)
    } finally {
      ;(gateway as any).fetchMessagePage = readPage
      ;(gateway as any).threadExists = exists
    }
  })

  test('a save that fails leaves every message in place and says so in the thread', async () => {
    const dir = join(STATE_DIR, 'transcripts')
    const aside = `${dir}.aside-${process.pid}`
    if (existsSync(dir)) renameSync(dir, aside)
    writeFileSync(dir, 'not a directory')
    try {
      h = createHarness(review, { rounds: 1, strike: true })
      await h.advance('critic', 'Blocking.\nStructural: 1 · Bounded: 0', 'request_changes')
      await h.advance('owner', 'Tried.')
      const n = h.run.messageIds.length
      await h.advance('owner', 'Cap summary.')
      const line = await untilTranscriptLine(h)
      expect(line).toMatch(new RegExp(`^_📼 transcript not saved \\(.+\\), so this run's ${n} messages were left in place_$`))
      expect(h.goneIds.size).toBe(0)
      expect(h.completionEvents[0].terminalPhase).toBe('unresolved')
    } finally {
      rmSync(dir, { force: true })
      if (existsSync(aside)) renameSync(aside, dir)
    }
  })
})

describe('review: timeout cancellation', () => {
  // A silent critic is a dead critic as far as the run is concerned, so with the
  // fallback available the default is now subagent review, not cancellation —
  // see 'review: timeout falls back'. +no-fallback is what still cancels.
  test('critic silence past window cancels the run when +no-fallback is set', async () => {
    h = createHarness(review, { rounds: 3, params: { noFallback: true } })
    expect(h.phase).toBe('critic_turn')

    await h.tickToTimeout()

    expect(h.phase).toBe('cancelled')
    expect(h.isTerminated).toBe(true)
    expect(h.completionEvents).toHaveLength(1)
    expect(h.completionEvents[0].outcome).toBe('cancelled')
    expect(h.completionEvents[0].reason).toBe('timed out')
    expect(h.completionEvents[0].rounds.completed).toBe(0)
  })
})

describe('review: timeout deferred by activity', () => {
  test('working session gets deferred, idle session gets handed over', async () => {
    h = createHarness(review, { rounds: 3 })

    const windowMs = h.run.protocol.windowMs('critic_turn')!

    h.setTurnState('critic', 'working')
    await h.tick(windowMs)

    expect(h.phase).toBe('critic_turn')
    expect(h.isTerminated).toBe(false)

    h.setTurnState('critic', 'idle')
    await h.tick(windowMs)

    expect(h.phase).toBe('subagent_review')
    expect(h.isTerminated).toBe(false)
  })
})

describe('review: warning notification at T-2m', () => {
  test('idle actor receives warning 2 minutes before timeout', async () => {
    h = createHarness(review, { rounds: 3 })

    await h.tickToWarning()

    const notes = h.actorNotifications('critic')
    expect(notes.some(n => n.includes('Phase timeout in 2 minutes'))).toBe(true)
    expect(notes.some(n => n.includes('advance('))).toBe(true)

    expect(h.threadMessages.some(m => m.text.includes('warned'))).toBe(true)
  })

  test('an actor whose bridge is gone past the grace window is refused the warning out loud, and nothing is queued for it', async () => {
    h = createHarness(review, { rounds: 3 })
    const sid = h.sessionId('critic')
    const failed: Array<{ sessionId: string }> = []
    const off = on('delivery:failed', e => { failed.push(e) }, 'protocol-scenarios-orphan')
    try {
      transport.delete(sid)   // the bridge dropped and never came back
      await h.tickToWarning()
      expect(h.actorNotifications('critic').some(n => n.includes('Phase timeout in 2 minutes'))).toBe(false)
      expect(failed.some(f => f.sessionId === sid)).toBe(true)
    } finally { off() }
  })

  test('working actor does not receive warning', async () => {
    h = createHarness(review, { rounds: 3 })

    h.setTurnState('critic', 'working')
    await h.tickToWarning()

    const notes = h.actorNotifications('critic')
    expect(notes.some(n => n.includes('Phase timeout'))).toBe(false)
  })
})

describe('review: extension chain', () => {
  test('two extensions succeed, third rejected', () => {
    h = createHarness(review, { rounds: 3 })

    const r1 = h.extend('critic', 'reading large codebase', 5)
    expect(r1.ok).toBe(true)

    const r2 = h.extend('critic', 'found something deep', 5)
    expect(r2.ok).toBe(true)

    const r3 = h.extend('critic', 'just one more thing', 5)
    expect(r3.ok).toBe(false)
    expect(r3.reason).toContain('max extensions')

    expect(h.decisions).toHaveLength(2)
    expect(h.decisions[0].value).toBe('extend')
    expect(h.decisions[0].context).toBe('+5m')
  })

  test('extensions reset each round', async () => {
    h = createHarness(review, { rounds: 3 })

    expect(h.extend('critic', 'first', 5).ok).toBe(true)
    expect(h.extend('critic', 'second', 5).ok).toBe(true)

    await h.advance('critic', 'Round 1 critique.\nStructural: 1 · Bounded: 0', 'request_changes')
    await h.advance('owner', 'Round 1 defense.')
    expect(h.round).toBe(2)

    expect(h.extend('critic', 'third', 5).ok).toBe(true)
    expect(h.extend('critic', 'fourth', 5).ok).toBe(true)
  })
})

describe('review: total backstop', () => {
  test('fires unconditionally at 3x window regardless of activity', async () => {
    h = createHarness(review, { rounds: 3 })

    const windowMs = h.run.protocol.windowMs('critic_turn')!
    h.setTurnState('critic', 'working')

    await h.tick(windowMs * TOTAL_PHASE_CAP_FACTOR)

    // A critic that claims to be working for the full hard cap without posting
    // is wedged, which is what the fallback is for — same call the idle timeout
    // makes. The backstop firing at all is what this test is about.
    expect(h.phase).toBe('subagent_review')
    expect(h.isTerminated).toBe(false)
  })

  test('cancels with the backstop reason when +no-fallback rules the handover out', async () => {
    h = createHarness(review, { rounds: 3, params: { noFallback: true } })

    const windowMs = h.run.protocol.windowMs('critic_turn')!
    h.setTurnState('critic', 'working')

    await h.tick(windowMs * TOTAL_PHASE_CAP_FACTOR)

    expect(h.isTerminated).toBe(true)
    expect(h.completionEvents).toHaveLength(1)
    expect(h.completionEvents[0].outcome).toBe('cancelled')
    expect(h.completionEvents[0].reason).toBe('total time exceeded')
  })
})

describe('review: disconnect and grace', () => {
  test('critic disconnect past grace falls back to subagent review', async () => {
    h = createHarness(review, { rounds: 3 })

    h.disconnect('critic')

    const graceMs = h.run.protocol.graceMs('critic')!
    await h.tick(3_000 + graceMs + 1_000)

    // Critic death no longer cancels — the owner is handed the review.
    expect(h.phase).toBe('subagent_review')
    expect(h.isTerminated).toBe(false)
    expect(h.completionEvents).toHaveLength(0)
    expect(h.threadMessages.some(m => m.text.includes('Falling back to subagent review'))).toBe(true)
  })

  test('critic reconnect within grace saves the run', async () => {
    h = createHarness(review, { rounds: 3 })

    h.disconnect('critic')
    await h.tick(5_000)
    h.reconnect('critic')

    expect(h.phase).toBe('critic_turn')
    expect(h.isTerminated).toBe(false)

    await h.advance('critic', 'Back online with critique.\nStructural: 1 · Bounded: 0', 'request_changes')
    expect(h.phase).toBe('owner_turn')
  })
})

describe('review: subagent review fallback', () => {
  test('critic death enters subagent_review; owner summary completes the run', async () => {
    h = createHarness(review, { rounds: 3, topic: 'auth flow' })

    h.disconnect('critic')
    const graceMs = h.run.protocol.graceMs('critic')!
    await h.tick(3_000 + graceMs + 1_000)

    // Fell back instead of cancelling
    expect(h.phase).toBe('subagent_review')
    expect(h.isTerminated).toBe(false)
    expect(h.completionEvents).toHaveLength(0)

    // Owner received subagent-review instructions, carrying the topic focus
    expect(h.threadMessages.some(m => m.text.includes('Falling back to subagent review'))).toBe(true)
    expect(h.threadMessages.some(m => m.text.includes('auth flow'))).toBe(true)
    // ...and — critically — a direct notification that wakes the idle owner session
    expect(h.actorNotifications('owner').some(n => n.includes('Falling back to subagent review'))).toBe(true)

    // Owner synthesizes findings and posts the summary → run completes
    await h.advance('owner', '**Review Summary** — subagent review complete.')
    expect(h.isTerminated).toBe(true)
    expect(h.completionEvents).toHaveLength(1)
    expect(h.completionEvents[0].outcome).toBe('complete')
    // The fallback summary must reach the structured completion event, not just
    // the thread — the factory PM notification reads CompletionEvent.summary.
    expect(h.completionEvents[0].summary).toContain('subagent review complete')
  })

  test('critic dies during owner_turn: owner finishes defense, then fallback fires from critic_turn', async () => {
    h = createHarness(review, { rounds: 3 })

    // Move to owner_turn
    await h.advance('critic', 'Opening critique.\nStructural: 1 · Bounded: 0', 'request_changes')
    expect(h.phase).toBe('owner_turn')

    // Critic dies during owner_turn
    h.disconnect('critic')
    const graceMs = h.run.protocol.graceMs('critic')!
    await h.tick(3_000 + graceMs + 1_000)

    // Should NOT be in fallback yet — deferred
    expect(h.phase).toBe('owner_turn')
    expect(h.run._pendingFallback).toBe('critic')

    // Owner posts defense — transitions to critic_turn, then fallback fires
    await h.advance('owner', 'Here is my defense.')

    // Should now be in subagent_review (fired from critic_turn)
    expect(h.phase).toBe('subagent_review')
    expect(h.run._pendingFallback).toBeUndefined()
  })

  test('critic reconnects after grace during owner_turn: deferred fallback is cancelled, live critic survives', async () => {
    h = createHarness(review, { rounds: 3 })

    await h.advance('critic', 'Opening critique.\nStructural: 1 · Bounded: 0', 'request_changes')
    expect(h.phase).toBe('owner_turn')

    // Critic dies during owner_turn → deferred
    h.disconnect('critic')
    const graceMs = h.run.protocol.graceMs('critic')!
    await h.tick(3_000 + graceMs + 1_000)
    expect(h.run._pendingFallback).toBe('critic')

    // Critic comes back AFTER grace expired — the deferral does not retire the
    // participant, so the flag must clear rather than retiring a live session.
    h.reconnect('critic')
    expect(h.run._pendingFallback).toBeUndefined()

    // Owner advances → normal critic_turn, NOT subagent_review (critic is alive)
    await h.advance('owner', 'Here is my defense.')
    expect(h.phase).toBe('critic_turn')
    expect(h.isTerminated).toBe(false)
  })

  test('critic dies during final owner_turn: the cap close needs no fallback', async () => {
    h = createHarness(review, { rounds: 1 })

    await h.advance('critic', 'Only critique.\nStructural: 1 · Bounded: 0', 'request_changes')
    expect(h.phase).toBe('owner_turn')

    h.disconnect('critic')
    const graceMs = h.run.protocol.graceMs('critic')!
    await h.tick(3_000 + graceMs + 1_000)
    expect(h.run._pendingFallback).toBe('critic')

    // Final round: owner advances to the cap close, not critic_turn. No fallback is needed.
    await h.advance('owner', 'Final defense.')
    expect(h.phase).toBe('unresolved_cleanup')
    expect(h.run._pendingFallback).toBeUndefined()
    await h.advance('owner', 'Cap summary.')
    expect(h.phase).toBe('unresolved')
    expect(h.completionEvents[0].via).toBe('normal')
  })

  test('a failing resume attempt (site 1) falls back instead of cancelling', async () => {
    h = createHarness(review, { rounds: 3 })

    // Make decideResume choose 'resume' (dead tmux + a claude session to resume
    // from), then make the resume attempt itself throw.
    h.setSessionDead('critic', 'claude-abc')
    h.mockResume({ spawnThrows: true })

    h.disconnect('critic')
    await h.tick(3_000 + 500) // 3s debounce → resume attempt → throws → fallback

    expect(h.phase).toBe('subagent_review')
    expect(h.isTerminated).toBe(false)
    expect(h.run._resumeAttempts).toBe(1)
    expect(h.actorNotifications('owner').some(n => n.includes('Falling back to subagent review'))).toBe(true)
  })

  test('a timed-out subagent_review cancels, it does not fake-complete', async () => {
    h = createHarness(review, { rounds: 3 })

    h.disconnect('critic')
    const graceMs = h.run.protocol.graceMs('critic')!
    await h.tick(3_000 + graceMs + 1_000)
    expect(h.phase).toBe('subagent_review')

    // Owner never posts a summary; the fallback window elapses.
    const windowMs = h.run.protocol.windowMs('subagent_review')!
    await h.tick(windowMs + 1_000)

    expect(h.isTerminated).toBe(true)
    expect(h.completionEvents[0].outcome).toBe('cancelled')
  })

  test('owner death does not fall back — the run cancels', async () => {
    h = createHarness(review, { rounds: 3 })

    // Move to owner_turn so the owner is the actor that dies
    await h.advance('critic', 'Opening critique.\nStructural: 1 · Bounded: 0', 'request_changes')
    expect(h.phase).toBe('owner_turn')

    h.disconnect('owner')
    const graceMs = h.run.protocol.graceMs('owner')!
    await h.tick(graceMs + 1_000)

    expect(h.phase).not.toBe('subagent_review')
    expect(h.isTerminated).toBe(true)
    expect(h.completionEvents[0].outcome).toBe('cancelled')
  })
})

// ---------------------------------------------------------------------------
// Review expressiveness — how a run reached its summary, and the two modifiers
// that steer which path it takes.
// ---------------------------------------------------------------------------

describe('review: timeout falls back for a non-owner actor', () => {
  test('an idle critic that never posts hands the review over instead of cancelling', async () => {
    h = createHarness(review, { rounds: 3, topic: 'auth flow' })

    await h.tickToTimeout()

    expect(h.phase).toBe('subagent_review')
    expect(h.isTerminated).toBe(false)
    expect(h.completionEvents).toHaveLength(0)
    expect(h.actorNotifications('owner').some(n => n.includes('Falling back to subagent review'))).toBe(true)

    await h.advance('owner', '**Review Summary** — ran it myself.')
    expect(h.isTerminated).toBe(true)
    expect(h.completionEvents[0].outcome).toBe('complete')
    expect(h.completionEvents[0].via).toBe('fallback')
  })

  test('an owner that never posts still cancels — the fallback asks the owner to work', async () => {
    h = createHarness(review, { rounds: 3 })

    await h.advance('critic', 'Opening critique.\nStructural: 1 · Bounded: 0', 'request_changes')
    expect(h.phase).toBe('owner_turn')

    await h.tickToTimeout()

    expect(h.phase).toBe('cancelled')
    expect(h.completionEvents[0].outcome).toBe('cancelled')
    expect(h.completionEvents[0].reason).toBe('timed out')
  })
})

describe('review: +no-fallback', () => {
  test('critic death cancels the run instead of handing it to the owner', async () => {
    h = createHarness(review, { rounds: 3, params: { noFallback: true } })

    h.disconnect('critic')
    const graceMs = h.run.protocol.graceMs('critic')!
    await h.tick(3_000 + graceMs + 1_000)

    expect(h.phase).not.toBe('subagent_review')
    expect(h.isTerminated).toBe(true)
    expect(h.completionEvents).toHaveLength(1)
    expect(h.completionEvents[0].outcome).toBe('cancelled')
    expect(h.threadMessages.some(m => m.text.includes('Falling back to subagent review'))).toBe(false)
  })

  test('a critic death during owner_turn is not deferred either — no pending fallback is armed', async () => {
    h = createHarness(review, { rounds: 3, params: { noFallback: true } })

    await h.advance('critic', 'Opening critique.\nStructural: 1 · Bounded: 0', 'request_changes')
    expect(h.phase).toBe('owner_turn')

    h.disconnect('critic')
    const graceMs = h.run.protocol.graceMs('critic')!
    await h.tick(3_000 + graceMs + 1_000)

    expect(h.run._pendingFallback).toBeUndefined()
    expect(h.isTerminated).toBe(true)
    expect(h.completionEvents[0].outcome).toBe('cancelled')
  })
})

describe('review: participants carry the owner cost bucket', () => {
  test("a spawned critic inherits the owner's label", async () => {
    h = await createStartedHarness(review, { rounds: 3, ownerLabel: 'review' })

    const criticSid = h.run.participants.get('critic')!
    expect(criticSid, 'a critic must actually have been spawned').toBeTruthy()
    expect(registry.get(criticSid)?.label).toBe('review')
  })

  // The dead record is gone by the time the debounced resume fires — killSession
  // deletes it — and a thread_guest gets no history entry to fall back on. So the
  // resumed critic has to take the bucket from the owner, not from its corpse.
  test('a resumed critic takes the label from the owner, not its own dead record', async () => {
    h = await createStartedHarness(review, { rounds: 3, ownerLabel: 'review' })
    const criticSid = h.run.participants.get('critic')!
    const before = h.spawnOptsSeen.length

    h.setSessionDead('critic', 'claude-resume-me')
    h.disconnect('critic')
    registry.delete(criticSid)
    await h.tick(3_000 + 500)

    const resumeOpts = h.spawnOptsSeen.slice(before)
    expect(resumeOpts.length, 'the resume must have spawned something').toBeGreaterThan(0)
    expect(resumeOpts.at(-1)!.resumeFrom, 'and it must be the resume, not a fresh spawn').toBe('claude-resume-me')
    const resumedSid = h.run.participants.get('critic')!
    expect(resumedSid, 'the resume must have replaced the dead critic').not.toBe(criticSid)
    expect(registry.get(resumedSid)?.label).toBe('review')
  })

  test('an unlabelled owner spawns an unlabelled critic', async () => {
    h = await createStartedHarness(review, { rounds: 3 })

    const criticSid = h.run.participants.get('critic')!
    expect(registry.get(h.run.ownerSessionId)?.label).toBeUndefined()
    expect(registry.get(criticSid)?.label).toBeUndefined()
  })
})

describe('review: +subagent direct trigger', () => {
  test('starts in subagent_review with no critic spawned, and completes via direct', async () => {
    h = await createStartedHarness(review, { rounds: 3, topic: 'auth flow', params: { directSubagent: true } })

    // No critic exists: the spawn loop never ran.
    expect(h.phase).toBe('subagent_review')
    expect(h.run.participants.has('critic')).toBe(false)
    expect([...h.run.participants.keys()]).toEqual(['owner'])
    expect(h.killedSessions).toHaveLength(0)

    // Owner was told this is a direct request, not a death, and got the focus.
    const notes = h.actorNotifications('owner')
    expect(notes.some(n => n.includes('+subagent'))).toBe(true)
    expect(notes.some(n => n.includes('died'))).toBe(false)
    expect(h.threadMessages.some(m => m.text.includes('auth flow'))).toBe(true)
    // The kickoff would have announced a critic that is orienting — it must not fire.
    expect(notes.some(n => n.includes('reading the thread to orient'))).toBe(false)
    // Nor may the opening announcement promise rounds that will never happen.
    const announcement = h.threadMessages[0].text
    expect(announcement).toContain('owner-run, no rounds')
    expect(announcement).not.toContain('3 rounds')

    await h.advance('owner', '**Review Summary** — subagent review, no critic.')
    expect(h.isTerminated).toBe(true)
    expect(h.completionEvents).toHaveLength(1)
    expect(h.completionEvents[0].outcome).toBe('complete')
    expect(h.completionEvents[0].via).toBe('direct')
    expect(h.completionEvents[0].degradation).toBe('subagent self-review (no adversarial tension)')
    expect(h.completionEvents[0].summary).toContain('no critic')
  })

  test('the owner gets the full subagent-review window, not the critic_turn one', async () => {
    h = await createStartedHarness(review, { rounds: 3, params: { directSubagent: true } })

    const criticWindow = review.windowMs('critic_turn')!
    await h.tick(criticWindow + 1_000)

    expect(h.phase).toBe('subagent_review')
    expect(h.isTerminated).toBe(false)
  })

  test('composes with a lens modifier — +subagent +security reaches the owner', async () => {
    const security = resolveModifier('security')!
    h = await createStartedHarness(review, {
      rounds: 3,
      params: { directSubagent: true, modifiers: [security] },
    })

    expect(h.phase).toBe('subagent_review')
    expect(h.run.participants.has('critic')).toBe(false)
    // The lens was written for a critic that does not exist here; the owner runs
    // the subagents, so the instructions have to land on the owner instead.
    const notes = h.actorNotifications('owner')
    expect(notes.some(n => n.includes('+security'))).toBe(true)
    expect(notes.some(n => n.includes('attack surface'))).toBe(true)
  })

  test('a protocol with no fallback phase refuses the direct start rather than running normally', async () => {
    await expect(createStartedHarness(build, { rounds: 1, params: { directSubagent: true } }))
      .rejects.toThrow(/\+subagent/)
  })

  test('a refused direct start leaves no live run behind to hold the thread', async () => {
    const before = getActiveRuns().length

    await expect(createStartedHarness(build, { rounds: 1, params: { directSubagent: true } }))
      .rejects.toThrow(/\+subagent/)

    expect(getActiveRuns()).toHaveLength(before)
  })
})

describe('review: completion carries how it got there', () => {
  test('an approved review reports via normal and names no degradation', async () => {
    h = createHarness(review, { rounds: 1 })

    await h.advance('critic', 'No issues remain.\nStructural: 0 · Bounded: 0', 'approve')
    expect(h.phase).toBe('cleanup')
    await h.advance('owner', '**Review Summary** — clean.')

    expect(h.completionEvents[0].via).toBe('normal')
    expect(h.completionEvents[0].degradation).toBeUndefined()
  })

  test('a critic-death completion reports via fallback and names the degradation', async () => {
    h = createHarness(review, { rounds: 3 })

    h.disconnect('critic')
    const graceMs = h.run.protocol.graceMs('critic')!
    await h.tick(3_000 + graceMs + 1_000)
    expect(h.phase).toBe('subagent_review')

    await h.advance('owner', '**Review Summary** — subagent review.')

    expect(h.completionEvents[0].via).toBe('fallback')
    expect(h.completionEvents[0].degradation).toBe('subagent self-review (no adversarial tension)')
  })

  test('a cancelled run carries neither — it never reached a summary', async () => {
    h = createHarness(review, { rounds: 3 })

    await h.cancel('cancelled by user')

    expect(h.completionEvents[0].outcome).toBe('cancelled')
    expect(h.completionEvents[0].via).toBeUndefined()
    expect(h.completionEvents[0].degradation).toBeUndefined()
  })
})

describe('review: a degraded completion counts only finished rounds', () => {
  test('a direct start reports zero completed rounds, not the round it never entered', async () => {
    h = await createStartedHarness(review, { rounds: 3, params: { directSubagent: true } })

    await h.advance('owner', '**Review Summary** — subagent review.')

    const event = h.completionEvents[0]
    expect(event.via).toBe('direct')
    // currentRound is 1 the whole time; no round ever ran. Saying "1 of 3
    // completed" alongside via: 'direct' would be two claims that contradict.
    expect(event.rounds).toEqual({ completed: 0, requested: 3 })
  })

  test('a fallback mid-round-1 reports zero, matching what the owner was told', async () => {
    h = createHarness(review, { rounds: 3 })

    h.disconnect('critic')
    const graceMs = h.run.protocol.graceMs('critic')!
    await h.tick(3_000 + graceMs + 1_000)
    expect(h.phase).toBe('subagent_review')
    // The prompt already used cancel-style accounting; the event must agree.
    expect(h.threadMessages.some(m => m.text.includes('No rounds completed'))).toBe(true)

    await h.advance('owner', '**Review Summary** — ran it myself.')

    expect(h.completionEvents[0].rounds).toEqual({ completed: 0, requested: 3 })
  })

  test('a fallback after one full round reports one, not two', async () => {
    h = createHarness(review, { rounds: 3 })

    await h.advance('critic', 'Round 1 critique.\nStructural: 1 · Bounded: 0', 'request_changes')
    await h.advance('owner', 'Round 1 defense.')
    expect(h.round).toBe(2)

    h.disconnect('critic')
    const graceMs = h.run.protocol.graceMs('critic')!
    await h.tick(3_000 + graceMs + 1_000)
    expect(h.phase).toBe('subagent_review')

    await h.advance('owner', '**Review Summary** — one round in the bank.')

    expect(h.completionEvents[0].rounds).toEqual({ completed: 1, requested: 3 })
  })

  test('a normal completion still counts the round it closed on', async () => {
    h = createHarness(review, { rounds: 1 })

    await h.advance('critic', 'No issues remain.\nStructural: 0 · Bounded: 0', 'approve')
    expect(h.phase).toBe('cleanup')
    await h.advance('owner', '**Review Summary** — clean.')

    expect(h.completionEvents[0].via).toBe('normal')
    expect(h.completionEvents[0].rounds).toEqual({ completed: 1, requested: 1 })
  })
})

describe('review: a timed-out critic is retired, not mourned', () => {
  test('the thread says the critic went silent — it was alive when the window closed', async () => {
    h = createHarness(review, { rounds: 3 })

    await h.tickToTimeout()
    expect(h.phase).toBe('subagent_review')

    const fallbackPost = h.threadMessages.map(m => m.text).find(t => t.includes('subagent review'))!
    expect(fallbackPost).toContain('went silent')
    expect(fallbackPost).toContain('retired')
    // The two things a death-worded preamble would have asserted falsely.
    expect(fallbackPost).not.toContain('died')
    expect(fallbackPost).not.toContain('resume attempt')
  })

  test('the critic is still told its window closed before it is retired', async () => {
    h = createHarness(review, { rounds: 3 })

    await h.tickToTimeout()

    // The cancel path always sent this; the fallback path must not go quiet
    // just because the outcome improved.
    expect(h.actorNotifications('critic').some(n => n.includes('timed out'))).toBe(true)
  })

  test('a real death still reads as a death', async () => {
    h = createHarness(review, { rounds: 3 })

    h.disconnect('critic')
    const graceMs = h.run.protocol.graceMs('critic')!
    await h.tick(3_000 + graceMs + 1_000)

    const fallbackPost = h.threadMessages.map(m => m.text).find(t => t.includes('subagent review'))!
    expect(fallbackPost).toContain('died')
    expect(fallbackPost).not.toContain('went silent')
  })
})

describe('review: wrong role rejection', () => {
  test('advance from wrong role is rejected', async () => {
    h = createHarness(review, { rounds: 3 })

    const result = await h.advance('owner', 'I should not post now.')
    expect(result.ok).toBe(false)
    expect(result.reason).toContain('not your turn')
    expect(h.phase).toBe('critic_turn')
  })
})

describe('review: closing backstop completes (not cancels)', () => {
  test('closing timeout transitions to complete', async () => {
    h = createHarness(review, { rounds: 1 })

    await h.advance('critic', 'Looks good.\nStructural: 0 · Bounded: 0', 'approve')
    expect(h.phase).toBe('cleanup')

    const closingMs = h.run.protocol.windowMs('cleanup')!
    await h.tick(closingMs)

    expect(h.isTerminated).toBe(true)
    expect(h.completionEvents).toHaveLength(1)
    expect(h.completionEvents[0].outcome).toBe('complete')
  })
})

describe('review: reply never advances', () => {
  test('conversational reply does not fire a transition', async () => {
    h = createHarness(review, { rounds: 3 })

    await h.reply('critic', 'Just a status update, not a deliverable.')
    expect(h.phase).toBe('critic_turn')

    await h.advance('critic', 'This is the actual critique.\nStructural: 1 · Bounded: 0', 'request_changes')
    expect(h.phase).toBe('owner_turn')
  })
})

// ---------------------------------------------------------------------------
// Build protocol scenarios
// ---------------------------------------------------------------------------

describe('build: approve → closing → complete', () => {
  test('builder implements, critic approves, summary completes', async () => {
    h = createHarness(build, { rounds: 3, topic: 'add retry logic' })
    expect(h.phase).toBe('implementing')

    await h.advance('builder', 'Added retry with exponential backoff.')
    expect(h.phase).toBe('reviewing')

    const result = await h.advance('critic', 'Clean implementation, ships.', 'approve')
    expect(result.ok).toBe(true)
    expect(h.phase).toBe('closing')
    expect(h.decisions.some(d => d.value === 'approve')).toBe(true)

    await h.advance('builder', '**Build Summary** — retry logic added.')
    expect(h.isTerminated).toBe(true)

    const event = h.completionEvents[0]
    expect(event.outcome).toBe('complete')
    expect(event.protocol).toBe('build')
  })
})

describe('build: request_changes loop', () => {
  test('critic requests changes, builder fixes, cycle repeats', async () => {
    h = createHarness(build, { rounds: 3 })

    await h.advance('builder', 'First implementation.')
    expect(h.phase).toBe('reviewing')

    await h.advance('critic', 'Missing error handling.', 'request_changes')
    expect(h.phase).toBe('implementing')
    expect(h.round).toBe(2)

    await h.advance('builder', 'Added error handling.')
    expect(h.phase).toBe('reviewing')

    await h.advance('critic', 'Edge case in retry path.', 'request_changes')
    expect(h.phase).toBe('implementing')
    expect(h.round).toBe(3)

    await h.advance('builder', 'Fixed edge case.')
    expect(h.phase).toBe('reviewing')

    await h.advance('critic', 'Approve reluctantly.', 'request_changes')
    expect(h.phase).toBe('closing')
  })
})

describe('build: advance without verdict in decide-only phase is rejected', () => {
  test('reviewing phase requires a verdict', async () => {
    h = createHarness(build, { rounds: 3 })

    await h.advance('builder', 'Done.')
    expect(h.phase).toBe('reviewing')

    const result = await h.advance('critic', 'Looks ok I guess.')
    expect(result.ok).toBe(false)
    expect(result.reason).toContain('requires a verdict')
    expect(h.phase).toBe('reviewing')
  })
})

describe('build: advance from wrong role rejected', () => {
  test('builder cannot advance during review phase', async () => {
    h = createHarness(build, { rounds: 3 })

    await h.advance('builder', 'Implementation.')
    expect(h.phase).toBe('reviewing')

    const result = await h.advance('builder', 'I approve myself.', 'approve')
    expect(result.ok).toBe(false)
    expect(result.reason).toContain('not your turn')
    expect(h.phase).toBe('reviewing')
  })
})

describe('build: review timeout cancels', () => {
  test('critic silence during review cancels the build', async () => {
    h = createHarness(build, { rounds: 3 })

    await h.advance('builder', 'Done.')
    expect(h.phase).toBe('reviewing')

    await h.tick(h.run.protocol.windowMs('reviewing')!)

    expect(h.isTerminated).toBe(true)
    expect(h.completionEvents[0].outcome).toBe('cancelled')
  })
})

describe('build: invalid verdict rejected', () => {
  test('advance with unknown verdict value is rejected', async () => {
    h = createHarness(build, { rounds: 3 })

    await h.advance('builder', 'Done.')
    expect(h.phase).toBe('reviewing')

    const result = await h.advance('critic', 'Not sure.', 'maybe')
    expect(result.ok).toBe(false)
    expect(result.reason).toContain('invalid verdict')
    expect(h.phase).toBe('reviewing')
  })
})

// ---------------------------------------------------------------------------
// Spike protocol scenarios
// ---------------------------------------------------------------------------

describe('spike: checkpoint self-loop + done verdict', () => {
  test('explorer checkpoints then decides done', async () => {
    h = createHarness(spike, { rounds: 1, topic: 'investigate caching' })
    expect(h.phase).toBe('exploring')

    // Checkpoint — self-loop via advanceEvent
    await h.advance('explorer', 'Found the cache layer in src/cache.ts.')
    expect(h.phase).toBe('exploring')

    // Done — verdict routes to reporting
    await h.advance('explorer', 'Investigation complete.', 'done')
    expect(h.phase).toBe('reporting')

    // Post report
    await h.advance('explorer', '**Report:** caching is handled by src/cache.ts with LRU eviction.')
    expect(h.isTerminated).toBe(true)
    expect(h.completionEvents[0].outcome).toBe('complete')
  })
})

describe('spike: advance-only phase does not accept verdict', () => {
  test('verdict in reporting phase is rejected', async () => {
    h = createHarness(spike, { rounds: 1 })

    await h.advance('explorer', 'Done.', 'done')
    expect(h.phase).toBe('reporting')

    const result = await h.advance('explorer', 'Report.', 'done')
    expect(result.ok).toBe(false)
    expect(result.reason).toContain('does not accept a verdict')
    expect(h.phase).toBe('reporting')
  })
})

// ---------------------------------------------------------------------------
// Guard rails and concurrency
// ---------------------------------------------------------------------------

describe('reentrancy guard (transitioningRuns)', () => {
  test('concurrent advances — second is dropped', async () => {
    h = createHarness(review, { rounds: 3 })

    const p1 = h.advance('critic', 'First critique.\nStructural: 1 · Bounded: 0', 'request_changes')
    const p2 = h.advance('critic', 'Second critique (dropped).\nStructural: 1 · Bounded: 0', 'request_changes')
    await Promise.all([p1, p2])

    expect(h.phase).toBe('owner_turn')
    expect(h.round).toBe(1)
  })
})

describe('double-cancel guard (cancellingRuns)', () => {
  test('simultaneous cancel paths produce only one completion event', async () => {
    h = createHarness(review, { rounds: 3 })

    const p1 = h.cancel('timeout')
    const p2 = h.cancel('disconnect')
    await Promise.all([p1, p2])

    expect(h.isTerminated).toBe(true)
    expect(h.completionEvents).toHaveLength(1)
  })
})

// ---------------------------------------------------------------------------
// Behavior verification
// ---------------------------------------------------------------------------

describe('review: notifyOwnerSummary fires on cleanup entry', () => {
  test('owner receives summary format notification when cleanup begins', async () => {
    h = createHarness(review, { rounds: 1 })

    await h.advance('critic', 'No blockers.\nStructural: 0 · Bounded: 0', 'approve')
    expect(h.phase).toBe('cleanup')

    const notes = h.actorNotifications('owner')
    expect(notes.some(n => n.includes('closing summary'))).toBe(true)
    expect(notes.some(n => n.includes('advance('))).toBe(true)

    expect(h.threadMessages.some(m => m.text.includes('concluded'))).toBe(true)
  })
})

// ---------------------------------------------------------------------------
// Extension semantics
// ---------------------------------------------------------------------------

describe('review: extension is a full window reset (minutes arg is advisory)', () => {
  test('extend after partial window grants a fresh full window, not +Nm', async () => {
    h = createHarness(review, { rounds: 3 })
    const windowMs = h.run.protocol.windowMs('critic_turn')!

    // Burn half the window, then extend with 5m
    await h.tick(windowMs / 2)
    expect(h.phase).toBe('critic_turn')
    h.extend('critic', 'reading codebase', 5)

    // If minutes arg were literal, timeout would be at half + 5m.
    // Tick past that point — still alive (proves 5m wasn't used).
    await h.tick(5 * 60_000 + 1_000)
    expect(h.phase).toBe('critic_turn')
    expect(h.isTerminated).toBe(false)

    // Tick the remaining window from the extension point — the phase ends, which
    // for an idle critic now means the owner-run handover rather than a cancel.
    await h.tickToTimeout()
    expect(h.phase).toBe('subagent_review')
  })
})

// ---------------------------------------------------------------------------
// Content is posted to thread by advance()
// ---------------------------------------------------------------------------

describe('advance posts content to thread', () => {
  test('advance content appears in threadMessages', async () => {
    h = createHarness(review, { rounds: 3 })

    const msgsBefore = h.threadMessages.length
    await h.advance('critic', 'Here is my detailed critique of the implementation.\nStructural: 1 · Bounded: 0', 'request_changes')

    const newMsgs = h.threadMessages.slice(msgsBefore)
    expect(newMsgs.some(m => m.text === 'Here is my detailed critique of the implementation.\nStructural: 1 · Bounded: 0')).toBe(true)
  })
})

// ---------------------------------------------------------------------------
// Timer behavior tests — exercises timer *firing*, not just timer existence.
// Covers the behavioral dead zone identified in adversarial review:
//   - disconnect timer fires + decideResume integration
//   - backstopTimer clears phase timers only (not disconnect timers)
//   - warning + deferral + backstop lifecycle
// ---------------------------------------------------------------------------

describe('review: disconnect timer fires and triggers grace', () => {
  test('disconnect timer fires after 3s when bridge is gone', async () => {
    h = createHarness(review, { rounds: 3 })
    expect(h.phase).toBe('critic_turn')

    h.disconnect('critic')
    expect(h.run.disconnectTimers.size).toBe(1)

    // Grace timer hasn't started yet — still in 3s disconnect window
    await h.tick(2_000)
    expect(h.isTerminated).toBe(false)

    // 3s disconnect timer fires → decideResume → grace (no claudeSessionId)
    await h.tick(1_500)

    // Grace timer should now be set (decideResume returns 'grace' since
    // tmux is alive, transport not connected, no claudeSessionId for resume)
    const graceMs = h.run.protocol.graceMs('critic')!
    expect(graceMs).toBeGreaterThan(0)

    // Grace expires → owner-run subagent review (review protocol only)
    await h.tick(graceMs + 500)
    expect(h.phase).toBe('subagent_review')
    expect(h.isTerminated).toBe(false)
    expect(h.completionEvents).toHaveLength(0)
  })
})

describe('review: reconnect clears disconnect timer', () => {
  test('reconnect within 3s prevents grace timer', async () => {
    h = createHarness(review, { rounds: 3 })

    h.disconnect('critic')
    expect(h.run.disconnectTimers.size).toBe(1)

    await h.tick(1_000)
    h.reconnect('critic')
    expect(h.run.disconnectTimers.size).toBe(0)

    // Tick past the original 3s + grace — should survive
    const graceMs = h.run.protocol.graceMs('critic')!
    await h.tick(3_000 + graceMs + 1_000)
    expect(h.isTerminated).toBe(false)
    expect(h.phase).toBe('critic_turn')
  })
})

describe('spike: backstopTimer preserves disconnect timers', () => {
  test('phase transition with backstopTimer does not clear disconnect timers', async () => {
    h = createHarness(spike, { rounds: 1, topic: 'test' })
    expect(h.phase).toBe('exploring')

    // Simulate a disconnect timer for the explorer (non-owner in spike is explorer)
    h.disconnect('explorer')
    expect(h.run.disconnectTimers.size).toBe(1)

    // Transition to reporting — has backstopTimer in onEnter
    await h.advance('explorer', 'Done investigating.', 'done')
    expect(h.phase).toBe('reporting')

    // Disconnect timer should survive the backstopTimer behavior
    expect(h.run.disconnectTimers.size).toBe(1)
  })
})

describe('review: backstopTimer clears only phase timers in cleanup', () => {
  test('cleanup phase clears timeout + warning + total but not disconnect timers', async () => {
    h = createHarness(review, { rounds: 1 })

    // Complete the exchange to reach cleanup
    await h.advance('critic', 'Looks good.\nStructural: 0 · Bounded: 0', 'approve')
    expect(h.phase).toBe('cleanup')

    // Verify phase timers: backstopTimer sets run.timeout, clears warning/total
    expect(h.run.timeout).toBeDefined()
    expect(h.run._warningTimeout).toBeUndefined()
    expect(h.run._totalTimeout).toBeUndefined()
  })
})

describe('review: warning + deferral + backstop lifecycle', () => {
  test('warning fires, deferral resets, backstop catches runaway', async () => {
    h = createHarness(review, { rounds: 3 })
    const windowMs = h.run.protocol.windowMs('critic_turn')!

    // Phase 1: warning fires at T - 2m
    await h.tickToWarning()
    const warningNotes = h.actorNotifications('critic')
    expect(warningNotes.some(n => n.includes('Phase timeout in 2 minutes'))).toBe(true)

    // Phase 2: actor starts working before timeout → deferral
    h.setTurnState('critic', 'working')
    await h.tick(WARNING_BEFORE_TIMEOUT_MS) // tick past the original timeout point

    expect(h.phase).toBe('critic_turn')
    expect(h.isTerminated).toBe(false)

    // Phase 3: actor keeps "working" → deferred timeouts repeat, but
    // total backstop fires unconditionally at 3x window
    const totalMs = windowMs * TOTAL_PHASE_CAP_FACTOR
    const elapsed = windowMs // already elapsed from tickToWarning + tick
    const remaining = totalMs - elapsed
    if (remaining > 0) await h.tick(remaining)

    // Backstop fired despite the deferrals; a wedged critic hands the review over.
    expect(h.phase).toBe('subagent_review')
    expect(h.isTerminated).toBe(false)
  })
})

describe('build: closing backstop fires completion, not cancel', () => {
  test('closing phase backstop transitions to complete', async () => {
    h = createHarness(build, { rounds: 1, topic: 'test' })

    await h.advance('builder', 'Implementation done.')
    expect(h.phase).toBe('reviewing')

    await h.advance('critic', 'Ships.', 'approve')
    expect(h.phase).toBe('closing')

    // Verify backstopTimer set up the timeout
    expect(h.run.timeout).toBeDefined()

    // Let backstop fire
    const closingMs = h.run.protocol.windowMs('closing')!
    await h.tick(closingMs)

    expect(h.isTerminated).toBe(true)
    expect(h.completionEvents[0].outcome).toBe('complete')
  })
})

// ---------------------------------------------------------------------------
// Resume cancellation guard — exercises isTerminal(run) post-await guards
// ---------------------------------------------------------------------------

describe('review: cancel during auto-resume kills spawned session', () => {
  test('cancellation during waitForBridge hits second guard', async () => {
    h = createHarness(review, { rounds: 3 })
    h.mockResume({ waitMs: 5_000 })

    h.setSessionDead('critic', 'claude-abc')
    h.disconnect('critic')

    // 3s disconnect timer fires → decideResume → resume path starts
    await h.tick(3_500)

    // Cancel mid-resume (doSpawnSession resolved instantly, waitForBridge pending)
    await h.cancel('human cancelled')

    // Let waitForBridge timer resolve
    await h.tick(5_500)

    expect(h.isTerminated).toBe(true)
    expect(h.killedSessions.length).toBeGreaterThan(0)
  })

  test('cancellation during doSpawnSession hits first guard', async () => {
    h = createHarness(review, { rounds: 3 })
    h.mockResume({ spawnMs: 5_000, waitMs: 0 })

    h.setSessionDead('critic', 'claude-abc')
    h.disconnect('critic')

    // 3s disconnect timer fires → decideResume → doSpawnSession starts (5s delay)
    await h.tick(3_500)

    // Cancel while doSpawnSession is still pending
    await h.cancel('human cancelled')

    // Let doSpawnSession resolve — first isTerminal guard catches it
    await h.tick(5_500)

    expect(h.isTerminated).toBe(true)
    expect(h.killedSessions.length).toBeGreaterThan(0)
  })
})

// ---------------------------------------------------------------------------
// PhaseInteraction enrichment — options carried on the classification
// ---------------------------------------------------------------------------

describe('PhaseInteraction.options', () => {
  test('build reviewing carries verdict options from decision', () => {
    const ia = build.phaseInteraction('reviewing')
    expect(ia?.verdict).toBe('required')
    expect(ia?.options).toEqual(['approve', 'request_changes'])
  })

  test('spike exploring carries verdict options from decision', () => {
    const ia = spike.phaseInteraction('exploring')
    expect(ia?.verdict).toBe('optional')
    expect(ia?.options).toEqual(['done'])
  })

  test('review critic_turn requires a verdict', () => {
    const ia = review.phaseInteraction('critic_turn')
    expect(ia?.verdict).toBe('required')
    expect(ia?.options).toEqual(['approve', 'request_changes', 'approve_with_changes'])
  })

  test('build implementing has no options (verdict: none)', () => {
    const ia = build.phaseInteraction('implementing')
    expect(ia?.verdict).toBe('none')
    expect(ia?.options).toBeUndefined()
  })

  test('review owner_turn has no options (verdict: none)', () => {
    const ia = review.phaseInteraction('owner_turn')
    expect(ia?.verdict).toBe('none')
    expect(ia?.options).toBeUndefined()
  })
})

// ---------------------------------------------------------------------------
// Decision actor build-time validation
// ---------------------------------------------------------------------------

describe('decision actor build-time validation', () => {
  test('throws when decision actor differs from phase actor', () => {
    expect(() => protocol('bad', {
      emoji: '⚠️',
      display: 'Bad',
      roles: { a: 'Role A', b: 'Role B' },
      phases: {
        step: { actor: 'a', on: { next: 'done' }, advanceEvent: 'next' },
        done: { actor: 'a', on: {} },
      },
      windows: { step: '5m' },
      decisions: {
        bad_decision: { phase: 'step', actor: 'b', options: ['x'] },
      },
    })).toThrow(/decision "bad_decision" actor "b" does not match phase "step" actor "a"/)
  })

  test('matching actor does not throw', () => {
    expect(() => protocol('good', {
      emoji: '✅',
      display: 'Good',
      roles: { a: 'Role A', b: 'Role B' },
      phases: {
        step: { actor: 'a', on: { next: 'done' } },
        done: { actor: 'a', on: {} },
      },
      windows: { step: '5m' },
      decisions: {
        good_decision: { phase: 'step', actor: 'a', options: ['x'], events: { x: 'next' } },
      },
    })).not.toThrow()
  })
})

// ---------------------------------------------------------------------------
// Dynamic tool scoping — computeToolsForSession
// ---------------------------------------------------------------------------

describe('dynamic tool scoping', () => {
  test('thread_owner without capabilities excludes protocol-scoped tools', () => {
    const tools = computeToolsForSession('thread_owner', new Set())
    const names = tools.map(t => t.name)
    for (const name of CAPABILITY_TOOLS.protocol_context) expect(names).not.toContain(name)
  })

  test('protocol_context grants advance and extend_phase with descriptions', () => {
    const advanceDesc = 'advance({ content: "...", verdict: "approve" }) (or: request_changes)'
    const tools = computeToolsForSession('thread_owner', new Set(['protocol_context']), { descriptions: { advance: advanceDesc, extend_phase: 'extend...' } })
    const advance = tools.find(t => t.name === 'advance')
    expect(advance).toBeDefined()
    expect(advance!.description).toBe(advanceDesc)
    const extendPhase = tools.find(t => t.name === 'extend_phase')
    expect(extendPhase).toBeDefined()
    expect(extendPhase!.description).toBe('extend...')
  })

  test('thread_guest base set restricts to 11 tools', () => {
    const tools = computeToolsForSession('thread_guest', new Set())
    const names = tools.map(t => t.name)
    expect(names).toContain('advance')
    expect(names).toContain('extend_phase')
    expect(names).toContain('reply')
    expect(names).not.toContain('spawn_session')
    expect(names).not.toContain('factory_build')
    expect(tools).toHaveLength(11)
  })

  test('thread_owner with protocol_context gets owner tools plus protocol tools', () => {
    const tools = computeToolsForSession('thread_owner', new Set(['protocol_context']))
    const names = tools.map(t => t.name)
    expect(names).toContain('advance')
    expect(names).toContain('reply')
    expect(names).toContain('fetch_messages')
    expect(names).not.toContain('factory_build')
  })

  test('master_orchestrator does not include advance and extend_phase', () => {
    const tools = computeToolsForSession('master_orchestrator', new Set())
    const names = tools.map(t => t.name)
    expect(names).not.toContain('advance')
    expect(names).not.toContain('extend_phase')
  })
})

// ---------------------------------------------------------------------------
// tools_update emitted on phase transitions
// ---------------------------------------------------------------------------

describe('tools_update on phase transition', () => {
  test('new active actor receives tools_update with advance', async () => {
    h = createHarness(review, { rounds: 3 })
    await h.advance('critic', 'Critique.\nStructural: 1 · Bounded: 0', 'request_changes')
    expect(h.phase).toBe('owner_turn')

    const ownerMsgs = h.actorMessages('owner')
    const toolsUpdate = ownerMsgs.find(m => m.type === 'tools_update')
    expect(toolsUpdate).toBeDefined()
    const tools = toolsUpdate!.tools as Array<{ name: string }>
    expect(tools.some(t => t.name === 'advance')).toBe(true)
  })

  // review's critic is a thread_guest, whose base set already carries advance, so
  // "non-actor has no advance" is not observable there. Phase capabilities are.
  test('only the active actor gains the phase capabilities on transition', async () => {
    h = createHarness(delegatedBuild, { rounds: 3 })
    h.run.phase = 'building'
    await h.advance('builder', 'Built the feature.')
    expect(h.phase).toBe('verifying')

    expect(registry.get(h.sessionId('pm'))?.capabilities).toContain('protocol_spawn')
    expect(registry.get(h.sessionId('builder'))?.capabilities ?? []).not.toContain('protocol_spawn')
    const builderUpdates = h.actorMessages('builder').filter(m => m.type === 'tools_update')
    const builderTools = builderUpdates[builderUpdates.length - 1].tools as Array<{ name: string }>
    expect(builderTools.some(t => t.name === 'kill_session')).toBe(false)
  })

  test('advance description contains verdict options for build reviewing', async () => {
    h = createHarness(build, { rounds: 3 })
    await h.advance('builder', 'Implementation.')
    expect(h.phase).toBe('reviewing')

    const criticMsgs = h.actorMessages('critic')
    const toolsUpdate = criticMsgs.find(m => m.type === 'tools_update')
    expect(toolsUpdate).toBeDefined()
    const tools = toolsUpdate!.tools as Array<{ name: string; description: string }>
    const advance = tools.find(t => t.name === 'advance')!
    expect(advance.description).toContain('approve')
    expect(advance.description).toContain('request_changes')
  })

  test('advance description for verdict:none is simple', async () => {
    h = createHarness(review, { rounds: 3 })
    await h.advance('critic', 'Critique.\nStructural: 1 · Bounded: 0', 'request_changes')
    expect(h.phase).toBe('owner_turn')

    const ownerMsgs = h.actorMessages('owner')
    const toolsUpdate = ownerMsgs.find(m => m.type === 'tools_update')!
    const tools = toolsUpdate.tools as Array<{ name: string; description: string }>
    const advance = tools.find(t => t.name === 'advance')!
    expect(advance.description).toBe('advance({ content: "..." })')
  })

  test('same-actor phase transition updates tool description', async () => {
    h = createHarness(spike, { rounds: 1 })
    expect(h.phase).toBe('exploring')

    // Checkpoint — self-loop, same actor
    await h.advance('explorer', 'Found the cache layer.')
    expect(h.phase).toBe('exploring')

    // Done — transitions to reporting, same actor
    await h.advance('explorer', 'Investigation complete.', 'done')
    expect(h.phase).toBe('reporting')

    const msgs = h.actorMessages('explorer')
    const toolsUpdates = msgs.filter(m => m.type === 'tools_update')
    const lastUpdate = toolsUpdates[toolsUpdates.length - 1]
    const tools = lastUpdate.tools as Array<{ name: string; description: string }>
    const advance = tools.find(t => t.name === 'advance')!
    // reporting phase is verdict:none
    expect(advance.description).toBe('advance({ content: "..." })')
  })

  test('reconnect clears disconnect timer without pushing tools', async () => {
    h = createHarness(review, { rounds: 3 })
    expect(h.phase).toBe('critic_turn')

    const countBefore = h.actorMessages('critic').filter(m => m.type === 'tools_update').length
    h.reconnect('critic')
    const countAfter = h.actorMessages('critic').filter(m => m.type === 'tools_update').length
    expect(countAfter).toBe(countBefore)
  })

  test('terminal transition restores owner to non-protocol tool set', async () => {
    h = createHarness(review, { rounds: 1 })
    await h.advance('critic', 'Approved.\nStructural: 0 · Bounded: 0', 'approve')
    expect(h.phase).toBe('cleanup')

    await h.advance('owner', 'Summary.')
    expect(h.isTerminated).toBe(true)

    const msgs = h.actorMessages('owner')
    const toolsUpdates = msgs.filter(m => m.type === 'tools_update')
    const latest = toolsUpdates[toolsUpdates.length - 1]
    const tools = latest.tools as Array<{ name: string }>
    expect(tools.some(t => t.name === 'advance')).toBe(false)
    expect(tools.map(t => t.name).sort()).toEqual([...BASE_TOOLS.thread_owner].filter(n => !DECISION_TOOL_NAMES.has(n)).sort())   // the owner's own set (decisions are off here), nothing of the protocol's
  })
})

