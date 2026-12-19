// A review converges: findings are tagged structural or bounded, approve waits only on structural ones, bounded
// ones ride in the approval to the owner with no further round, the open counts show as a trend, and a structural
// count that stalls makes the critic approve with its list or say why it is stuck (twice in a row ends the run).
import { describe, test, expect, afterEach, beforeEach, spyOn } from 'bun:test'
import { engines } from '../../sessions/engine-instances.js'
import { createHarness, TestHarness } from './test-harness.js'
import review from '../../protocols/review.js'
import { countsByRound, findingCounts, formatTrend, openAtApproval, saysStuck, stage3Clean, stallBar, stalled, stuckReason } from '../../shared/review-convergence.js'
import './arm-gate.js'
import { gateway } from '../../infra/config.js'
import { getProtocolContext } from '../../app/protocol/state.js'

let h: TestHarness
let aliveSpy: ReturnType<typeof spyOn>
beforeEach(() => { aliveSpy = spyOn(engines.claude, 'liveness').mockReturnValue('alive') })
afterEach(() => { aliveSpy.mockRestore(); h?.dispose(); h = undefined as any })

const counts = (s: number, b: number) => `\nStructural: ${s} · Bounded: ${b}`
const trail = (...pairs: Array<[number, number]>) => pairs.map(([structural, bounded]) => ({ structural, bounded }))
const c = (structural: number) => ({ structural, bounded: 0 })
// A closing line in the thread: whether the transcript saves it, and whether the strike leaves it in the thread.
// (The harness numbers each sent message msg-1, msg-2, ...)
const closing = (text: string) => {
  const i = h.threadMessages.findIndex(m => m.text.includes(text))
  const id = `msg-${i + 1}`
  return { posted: i >= 0, saved: h.run.messageIds.includes(id), stays: !!h.run.stayInThread?.includes(id) }
}

describe('the counts line', () => {
  test.each([
    ['Structural: 2 · Bounded: 9', { structural: 2, bounded: 9 }],
    ['**Structural:** 0 · **Bounded:** 3', { structural: 0, bounded: 3 }],
    ['## Structural: 2 · Bounded: 9', { structural: 2, bounded: 9 }],
    ['1. **Structural**: 3 · **Bounded**: 0', { structural: 3, bounded: 0 }],
    ['body\nStructural: 1 · Bounded: 2\n\n', { structural: 1, bounded: 2 }],
  ])('%s', (text, want) => expect(findingCounts(text)).toEqual(want))

  test('read from the final line only', () => {
    // A finding that mentions the words, after the real line: not a counts line, so the post has none.
    expect(findingCounts('Structural: 0 · Bounded: 2\n1. Structural: 3 call sites miss the gate; bounded: 0 tests')).toBeUndefined()
    // A quoted line from an earlier round, last: refused rather than read.
    expect(findingCounts('Structural: 2 · Bounded: 1\n> Structural: 0 · Bounded: 1')).toBeUndefined()
    expect(findingCounts('Structural: 2 · Bounded: 1\nThanks.')).toBeUndefined()
    expect(findingCounts('Stage 2: 1 structural · 4 bounded')).toBeUndefined()
  })

  test('a Stuck line stands on its own', () => {
    expect(saysStuck('Stuck: the owner and I disagree on the contract')).toBe(true)
    expect(saysStuck('### Stuck: we disagree on the contract')).toBe(true)
    expect(saysStuck('I am not stuck: here is why.')).toBe(false)
    expect(saysStuck('Stuck:\n\nnext paragraph')).toBe(false)
    expect(stuckReason([{ phase: 'critic_turn', role: 'critic', value: 'request_changes', because: 'x\n**Stuck:** we disagree\n' + counts(2, 0) }])).toBe('we disagree')
  })

  test('stage 3 must be reported clean, not just named', () => {
    for (const t of ['Stage 3: clean · the whole scope', '### Stage 3: clean · what changed since round 2', '**Stage 3**: clean']) expect(stage3Clean(t)).toBe(true)
    for (const t of ['Stage 3: not run yet', 'Stage 3: skipped', 'Stage 3: 1 structural · the whole scope', 'We are not at stage 3: clean later']) expect(stage3Clean(t)).toBe(false)
  })
})

describe('the trend', () => {
  test('one form everywhere, earlier rounds folded', () => {
    expect(formatTrend(trail([5, 9], [2, 9], [0, 3]))).toBe('5s·9b → 2s·9b → 0s·3b')
    expect(formatTrend(trail([6, 1], [5, 9], [4, 9], [3, 9], [2, 9], [0, 3]))).toBe('… → 5s·9b → 4s·9b → 3s·9b → 2s·9b → 0s·3b')
  })

  test('stalled: this critique no lower than the one three back, which had structural findings', () => {
    expect(stallBar([c(3), c(3)])).toBeUndefined()                  // the 3rd critique: nothing three back
    expect(stallBar([c(3), c(3), c(3)])).toBe(3)                    // the 4th is compared with the 1st
    expect(stalled([c(3), c(3), c(3)], c(3))).toBe(true)
    expect(stalled([c(3), c(1), c(2)], c(4))).toBe(true)            // fell, then rose past where it was
    expect(stalled([c(3), c(3), c(3)], c(2))).toBe(false)
    expect(stalled([c(0), c(2), c(2)], c(2))).toBe(false)           // new structural findings after none
    expect(stalled([c(3), c(3), c(3)], c(0))).toBe(false)
  })

  test('read off the critic\'s recorded verdicts only', () => {
    const decisions = [
      { phase: 'critic_turn', role: 'critic', value: 'request_changes', because: 'x' + counts(2, 1) },
      { phase: 'apply_changes', role: 'owner', value: 'applied', because: 'Structural: 9 · Bounded: 9' },
      { phase: 'critic_turn', role: 'critic', value: 'approve', because: 'y' + counts(0, 1) },
    ]
    expect(countsByRound(decisions)).toEqual(trail([2, 1], [0, 1]))
    expect(openAtApproval(decisions)).toEqual({ structural: 0, bounded: 1 })
  })
})

describe('the severity gate', () => {
  test('a critique without the counts line last is refused', async () => {
    h = createHarness(review, { rounds: 3 })
    const r = await h.advance('critic', 'Structural: 0 · Bounded: 0\nLooks fine.', 'approve')
    expect(r.ok).toBe(false)
    expect(r.reason).toContain('Structural: <n> · Bounded: <m>')
    expect(h.phase).toBe('critic_turn')
  })

  test('approve is refused while a structural finding is open', async () => {
    h = createHarness(review, { rounds: 3 })
    const r = await h.advance('critic', 'One contract is broken.' + counts(1, 4), 'approve')
    expect(r.ok).toBe(false)
    expect(r.reason).toContain('1 structural finding open')
    expect(h.phase).toBe('critic_turn')
  })

  test('with only bounded findings open, any verdict but approve is refused', async () => {
    h = createHarness(review, { rounds: 3 })
    for (const verdict of ['request_changes', 'approve_with_changes']) {
      const r = await h.advance('critic', 'Two names read badly.' + counts(0, 2), verdict)
      expect(r.ok).toBe(false)
      expect(r.reason).toContain('nothing structural is open: approve')
    }
  })

  test('approve with bounded findings open: the owner is told to apply them before the summary, with no further round', async () => {
    h = createHarness(review, { rounds: 3 })
    await h.advance('critic', 'Contract wrong.' + counts(1, 3), 'request_changes')
    await h.advance('owner', 'Fixed the contract. Rebutted: the extra example adds words, not value.')
    expect(h.round).toBe(2)
    const r = await h.advance('critic', 'Contract verified.\nOpen bounded:\n1. rename x\n2. trim the comment' + counts(0, 2), 'approve')
    expect(r.ok).toBe(true)
    expect(h.phase).toBe('cleanup')
    expect(h.round).toBe(2)                                                   // no round for the bounded fixes
    const notice = h.actorNotifications('owner').at(-1)!
    const apply = notice.indexOf('🧹 The critic approved with 2 bounded findings open. Apply them now, with no further round')
    const post = notice.indexOf('post a closing summary')
    expect(apply).toBeGreaterThan(-1)
    expect(apply).toBeLessThan(post)                                          // an instruction, not template text
    expect(notice.slice(post)).not.toContain('🧹')
    expect(notice).toContain('**Open findings by round** (s structural, b bounded): 1s·3b → 0s·2b')
    expect(notice).toContain('📋 **Dispositions** — <f> fixed · <r> rebutted · <d> deferred')
    // The owner applies them under its summary, so the concluded line above it does not list them, and is struck.
    expect(h.threadMessages.find(m => m.text.includes('concluded'))?.text).toEndWith('concluded — 2 rounds')
    expect(closing('concluded — 2 rounds')).toEqual({ posted: true, saved: true, stays: false })
  })

  test('a clean approval asks for nothing more', async () => {
    h = createHarness(review, { rounds: 3 })
    await h.advance('critic', 'Clean.' + counts(0, 0), 'approve')
    const notice = h.actorNotifications('owner').at(-1)!
    expect(notice).not.toContain('🧹')
    expect(notice).toContain('(s structural, b bounded): 0s·0b')
  })
})

describe('the staged loop', () => {
  test('a stage with nothing structural moves on in the same turn; approve needs Stage 3: clean', async () => {
    h = createHarness(review, { rounds: 3, params: { autoReviewLenses: true } })
    h.run.params.coveredLenses = ['ponytail']
    for (const verdict of ['approve', 'request_changes']) {
      const r = await h.advance('critic', 'Stage 1: clean · the whole scope' + counts(0, 2), verdict)
      expect(r.ok).toBe(false)
      expect(r.reason).toContain('run the next stage in this same turn, and approve once stage 3 is clean')
    }
    expect((await h.advance('critic', 'Stage 3: skipped' + counts(0, 2), 'approve')).ok).toBe(false)
    expect((await h.advance('critic', '### Stage 3: clean · the whole scope' + counts(0, 2), 'approve')).ok).toBe(true)
  })
})

describe('visible convergence', () => {
  test('each status line after a critique carries the trend', async () => {
    h = createHarness(review, { rounds: 5 })
    await h.advance('critic', 'a' + counts(5, 9), 'request_changes')
    await h.advance('owner', 'fixed some')
    await h.advance('critic', 'b' + counts(2, 9), 'request_changes')
    const lines = h.run.statusHistory
    expect(lines.at(-2)).toContain('· findings 5s·9b')
    expect(lines.at(-1)).toContain('· findings 5s·9b → 2s·9b')
  })
})

describe('a stalled structural count', () => {
  const stuck = (n: number) => `round\nStuck: we disagree on the contract${counts(n, 2)}`
  async function rounds(structural: number[]): Promise<void> {
    h = createHarness(review, { rounds: 10 })
    for (const s of structural) {
      expect((await h.advance('critic', 'round' + counts(s, 2), 'request_changes')).ok).toBe(true)
      await h.advance('owner', 'tried')
    }
  }
  const notice = () => h.actorNotifications('critic').at(-1)!

  test('the notice and the gate use the same rule at the same moment', async () => {
    await rounds([3, 4])
    expect(h.actorNotifications('critic').some(n => n.includes('critiques ago'))).toBe(false)
    h.dispose()
    await rounds([3, 4, 3])                                                  // the 4th critique is next: told the bar first
    expect(notice()).toContain('[system] 3 critiques ago the structural count was 3 (3s·2b → 4s·2b → 3s·2b). Unless this critique\'s is lower, approve with your open findings listed, or add a line `Stuck: <why>`')
    const refused = await h.advance('critic', 'round' + counts(3, 2), 'request_changes')
    expect(refused.ok).toBe(false)
    expect(refused.reason).toBe('your structural count (3) is no lower than 3 critiques ago (3): approve with your open findings listed, or add a line `Stuck: <why>`')
    expect((await h.advance('critic', 'one fixed' + counts(2, 2), 'request_changes')).ok).toBe(true)
  })

  test('a second Stuck verdict in a row stops the review: the owner summarises, then it ends unresolved', async () => {
    await rounds([3, 3, 3])
    h.run.strike = true
    expect((await h.advance('critic', stuck(3), 'request_changes')).ok).toBe(true)
    expect(h.phase).toBe('owner_turn')                                       // one Stuck: the review goes on
    await h.advance('owner', 'tried')
    expect((await h.advance('critic', stuck(3), 'request_changes')).ok).toBe(true)
    expect(h.phase).toBe('unresolved_cleanup')                                      // closes like the cap, not a direct jump
    expect(h.round).toBe(5)                                                  // round counting untouched
    const ask = h.actorNotifications('owner').find(n => n.includes('a closing summary'))!
    expect(ask).toContain('**⚔️ Review Summary: stopped: the critic stalled twice with no structural progress, not approved**')
    expect(ask).toContain("Say plainly that the review stopped without the critic's approval: the critic stalled twice with no structural progress.")
    expect(ask).not.toContain('round cap')
    expect(closing('concluded — 5 rounds · not approved: 3 structural · 2 bounded open')).toEqual({ posted: true, saved: true, stays: true })
    await h.advance('owner', 'Stopped: stalled. Left: the contract.')
    expect(h.phase).toBe('unresolved')
    expect(h.completionEvents[0].terminalPhase).toBe('unresolved')
    expect(h.completionEvents[0].summary).toContain('Stopped: stalled.')
    expect(h.actorNotifications('owner').at(-1)).toBe('[system] Adversarial Review stopped: the critic stalled twice with no structural progress, after 5 critic rounds (we disagree on the contract). Return the open findings to the caller; do not report approval.')
  })

  // extend_phase() records its request among the decisions; none of these readings may take it for a verdict.
  describe('an extend_phase() request is not a verdict', () => {
    const STUCK_EXIT = '[system] Adversarial Review stopped: the critic stalled twice with no structural progress, after 5 critic rounds (we disagree on the contract). Return the open findings to the caller; do not report approval.'
    async function stuckOnce(): Promise<void> {
      await rounds([3, 3, 3])
      await h.advance('critic', stuck(3), 'request_changes')
      await h.advance('owner', 'tried')
    }

    test('the critic extends during its second Stuck turn: the run still stops', async () => {
      await stuckOnce()
      expect(h.extend('critic', 'reading the contract again', 5).ok).toBe(true)
      expect((await h.advance('critic', stuck(3), 'request_changes')).ok).toBe(true)
      expect(h.phase).toBe('unresolved_cleanup')
    })

    test('the owner extends while closing a stuck run, then summarises: the stuck wording stays', async () => {
      await stuckOnce()
      await h.advance('critic', stuck(3), 'request_changes')
      expect(h.extend('owner', 'writing the summary', 5).ok).toBe(true)
      await h.advance('owner', 'Stopped: stalled.')
      expect(h.phase).toBe('unresolved')
      expect(h.actorNotifications('owner').at(-1)).toBe(STUCK_EXIT)
    })

    test('the owner extends while closing a stuck run, then it is cancelled: the cancel says stuck, not cap', async () => {
      await stuckOnce()
      await h.advance('critic', stuck(3), 'request_changes')
      expect(h.extend('owner', 'writing the summary', 5).ok).toBe(true)
      await h.cancel('operator stopped it')
      const exit = h.actorNotifications('owner').at(-1)!
      expect(exit).toContain('cancelled while closing after it stopped: the critic stalled twice with no structural progress')
      expect(exit).not.toContain('round cap')
    })

    test('an extend is not an advance in the autopsy context', async () => {
      h = createHarness(review, { rounds: 3 })
      expect(h.extend('critic', 'reading', 5).ok).toBe(true)
      expect(getProtocolContext(h.run.participants.get('critic')!)?.advanceCalled).toBe(false)
    })

    test('the owner extends while closing at the cap after applying fixes: the not-rechecked notice stays', async () => {
      h = createHarness(review, { rounds: 1 })
      await h.advance('critic', 'Fix the condition.' + counts(1, 0), 'approve_with_changes')
      await h.advance('owner', 'Fixed.', 'applied')
      expect(h.extend('owner', 'writing the summary', 5).ok).toBe(true)
      await h.advance('owner', 'Summary at the cap.')
      expect(h.actorNotifications('owner').at(-1)).toContain('the requested fixes were applied but not rechecked')
    })
  })

  test('Stuck verdicts that are not consecutive stalls do not end it', async () => {
    await rounds([3, 3, 3])
    await h.advance('critic', stuck(3), 'request_changes'); await h.advance('owner', 'tried')
    await h.advance('critic', 'one fixed' + counts(2, 2), 'request_changes'); await h.advance('owner', 'tried')
    expect((await h.advance('critic', stuck(3), 'request_changes')).ok).toBe(true)
    expect(h.phase).toBe('owner_turn')
  })

  test('approved with structural findings open: the thread and the owner are told it is not a clean approval', async () => {
    await rounds([3, 3, 3])
    expect((await h.advance('critic', 'Approving with the list.' + counts(3, 2), 'approve')).ok).toBe(true)
    expect(h.phase).toBe('cleanup')
    expect(h.threadMessages.find(m => m.text.includes('concluded'))?.text).toEndWith('concluded — 4 rounds · approved with 3 structural findings open')
    expect(closing('concluded — 4 rounds · approved with 3 structural findings open')).toEqual({ posted: true, saved: true, stays: true })
    expect(h.actorNotifications('owner').at(-1)).toContain("🧹 The critic approved with 3 structural findings still open, because the count stopped falling. List them under What's next for the operator")
    await h.advance('owner', 'Summary.')
    expect(h.actorNotifications('owner').at(-1)).toContain('finished after 4 rounds, approved with 3 structural findings still open: the count stopped falling. List them for the operator as open; do not report a clean approval.')
  })

  test('a closing window that runs out says what was left, in a line that outlives the strike', async () => {
    h = createHarness(review, { rounds: 3 })
    await h.advance('critic', 'ok' + counts(0, 2), 'approve')
    await h.tick(h.run.protocol.windowMs('cleanup')!)
    expect(h.isTerminated).toBe(true)
    expect(closing("closing window ran out before the owner's summary · 2 bounded findings not applied")).toEqual({ posted: true, saved: true, stays: true })
  })

  test('the strike leaves the lines that say what is open, and deletes the rest', async () => {
    await rounds([3, 3, 3])
    h.run.strike = true
    const deleted: string[] = []
    ;(gateway as any).delete = async (_thread: string, id: string) => { deleted.push(id) }
    // The transcript reads back what was posted, so it can save every tracked message before the strike.
    ;(gateway as any).fetchMessages = async () => h.threadMessages.map((m, i) => ({ id: `msg-${i + 1}`, createdAt: new Date(i * 1000), authorUsername: 'hydra', content: m.text }))
    await h.advance('critic', 'Approving with the list.' + counts(3, 2), 'approve')
    const summary = h.advance('owner', 'Summary.')                          // the strike waits 1 s between deletes
    for (let i = 0; i < 60 && deleted.length < h.run.messageIds.length - 1; i++) await h.tick(1000)
    await summary
    const concluded = h.run.stayInThread!
    expect(concluded).toHaveLength(1)
    expect(deleted.length).toBeGreaterThan(0)
    expect(deleted).not.toContain(concluded[0])
    expect(deleted).toEqual(h.run.messageIds.filter(id => id !== concluded[0]))
  })

  test('a closing window that runs out after a clean approval says nothing: nothing was left', async () => {
    h = createHarness(review, { rounds: 3 })
    await h.advance('critic', 'ok' + counts(0, 0), 'approve')
    await h.tick(h.run.protocol.windowMs('cleanup')!)
    expect(h.isTerminated).toBe(true)
    expect(h.threadMessages.some(m => m.text.includes('closing window ran out'))).toBe(false)
    expect(h.run.stayInThread ?? []).toEqual([])
  })

  test('a plain round-cap ending gets the cap notice, not the stuck one', async () => {
    h = createHarness(review, { rounds: 2 })
    await h.advance('critic', 'a' + counts(2, 1), 'request_changes'); await h.advance('owner', 'tried')
    await h.advance('critic', 'b' + counts(1, 1), 'request_changes'); await h.advance('owner', 'tried')
    expect(h.phase).toBe('unresolved_cleanup')
    expect(closing('concluded — 2 rounds · not approved: 1 structural · 1 bounded open')).toEqual({ posted: true, saved: true, stays: true })
    await h.advance('owner', 'Summary at the cap.')
    expect(h.phase).toBe('unresolved')
    const exit = h.actorNotifications('owner').at(-1)!
    expect(exit).toBe('[system] Adversarial Review finished with changes unresolved after 2 critic rounds. Return the findings to the caller; do not report approval.')
  })
})

describe('the owner weighs', () => {
  test('its kickoff asks it to rebut findings that add words without value', () => {
    h = createHarness(review, { rounds: 3 })
    const kickoff = review.notifications.onKickoff!.owner!(h.run)!
    expect(kickoff).toContain('Rebut, with a one-line reason, a finding that adds words or complexity without adding value')
  })
})
