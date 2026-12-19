import { test, expect, spyOn } from 'bun:test'
import { createHash } from 'crypto'
import { engines } from '../../sessions/engine-instances.js'
import { createStartedHarness } from './test-harness.js'
import { takeOperatorAnswer } from '../../app/protocol-runner.js'
import review, { REVIEWER_PROMPT_FILE } from '../../protocols/review.js'
import './arm-gate.js'
process.stderr.write = (() => true) as any
// The operator's answers to a `+owner-prompted` prelude, pinned: 300 seeded sequences of words (case, punctuation, blank, multi-line),
// owner posts and clock ticks, each step recorded (what takeOperatorAnswer returned, phase, spawns, thread text, kept replies).
// The trace includes what the owner is sent and the reviewer's seed. DIGEST was taken on the tree before the starter existed (#1096), so a change to what the operator's path does fails here.
// If you meant it, regenerate with `FUZZ_PRINT=1` and say in the PR what changed. A recorded starter must change nothing the operator does or sees in the thread.
const CHECK_MS = review.windowMs('operator_checks')!
const SUB = `🧭 post\n\n📎 file\ntl;dr: x\n--- ${REVIEWER_PROMPT_FILE} ---\nbody`
const WORDS = ['approve', 'Approve.', 'cancel', 'CANCEL!', 'also check timeouts', 'two\nlines', '', '  ', 'approve please', 'approve.']
const DIGEST = '372c480f52353563e693b2ca8f19a3dcc915305f46df23bd72e91c84f5de2b3e'
const N = 300

/** What the owner is sent and the reviewer's seed carry machine details: a temp folder, a timestamp, the thread id, the model. */
const norm = (t: string) => t.replace(/reviewer: [^\n]*/g, 'reviewer: X').replace(/\/[^\s`'"]*hydra-test-[^\s`'"]*/g, '/TMP').replace(/\d{13}/g, 'TS').replace(/test-thread-[0-9a-f]{8}/g, 'THREAD')

async function traceOf(starter?: string) {
  let seed = 12345
  const rnd = () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32
  const pick = <T,>(a: T[]) => a[Math.floor(rnd() * a.length)]
  const trace: unknown[] = []
  for (let n = 0; n < N; n++) {
    const h = await createStartedHarness(review, { rounds: 3, topic: 't', params: { ownerPrompted: rnd() < 0.8 }, starter })
    const steps: unknown[] = []
    for (let i = 0; i < 7; i++) {
      const r = rnd()
      let act: string, ret: unknown
      try {
        if (r < 0.6) { const w = pick(WORDS); act = `say:${JSON.stringify(w)}`; ret = await takeOperatorAnswer(h.run.threadId, w) }
        else if (r < 0.85) { act = 'advance'; const x = await h.advance('owner', SUB).then(() => 'ok', e => String(e).slice(0, 60)); ret = x }
        else if (r < 0.95) { act = 'tick-short'; await h.tick(30_000); ret = null }
        else { act = 'tick-lapse'; await h.tick(CHECK_MS + 1000); ret = null }
      } catch (e) { act = 'throw'; ret = String(e).slice(0, 80) }
      steps.push([act, ret ?? null, h.isTerminated ? 'dead' : h.phase, h.spawnOptsSeen.length, h.threadMessages.length, h.threadMessages.at(-1)?.text.replace(/reviewer: [^\n]*/g, 'reviewer: X').replace(/transcript saved: .*/, 'transcript saved').slice(0, 80), (h.run.operatorReplies ?? []).length, norm(h.actorNotifications('owner').join('\n--\n')), h.spawnOptsSeen[0]?.promptBuilder ? norm((h.spawnOptsSeen[0].promptBuilder as (s: string, n: string) => string)('sid', 'critic')) : null])
      if (h.isTerminated) break
    }
    trace.push(steps)
    h.dispose()
  }
  // Session ids are random (the critic's name carries one) the header names the reviewer's model (the machine's config decides) and the transcript line names a temp folder and a timestamp.
  const digest = (t: unknown) => createHash('sha256').update(JSON.stringify(t).replace(/resumed-[0-9a-f]{7}/g, 'resumed-X')).digest('hex')
  // `core`: each step without what the owner was sent and the critic's seed, which name the starter when there is one.
  return { full: digest(trace), core: digest((trace as unknown[][][]).map(steps => steps.map(step => step.slice(0, 7)))) }
}

test('the operator\'s prelude path is what it was before a starter existed; a recorded starter changes only what names it', async () => {
  const aliveSpy = spyOn(engines.claude, 'liveness').mockReturnValue('alive')
  try {
    const plain = await traceOf()
    if (process.env.FUZZ_PRINT) process.stdout.write(`FUZZ_DIGEST ${plain.full}\n`)
    expect(plain.full).toBe(DIGEST)
    // With a starter recorded the operator's answers, phases, spawns, thread text and kept replies are the same.
    expect((await traceOf('some-parent')).core).toBe(plain.core)
  } finally { aliveSpy.mockRestore() }
}, 120_000)
