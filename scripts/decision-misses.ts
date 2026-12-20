// A schedule's check: prints the decisions whose guess did not hold (an answer other than the session's pick, an act overridden or
// outside its rule) and that no review has seen yet, for a review session to propose rule edits from (`hydra config propose --file
// <rules file> --cites <ids>`). A miss the operator called a one-off ("Not this time") is left out, unless an act was outside its rule;
// one they said why on says so.
// Prints nothing when there are none, so the schedule stays quiet. `--reviewed <id>...` marks misses seen without an edit.
// Usage: bun scripts/decision-misses.ts <state dir> [--reviewed <id>...]
import { existsSync } from 'fs'
import { LETTERS, appendLog, unreviewedMisses, type Answer, type Miss, type WhyKind } from '../infra/decision-log.js'

/** What the operator's why on a miss asks of the review ("Not this time" is listed only on an act outside its rule). A `never` on an act
 *  that cited no rule has no rule line to edit: the review proposes a new ask-only line for that kind of act. */
const WHY_ASKS: Record<WhyKind, string> = {
  once: 'the operator called it a one-off, which speaks of their preference: the act was still outside its rule',
  never: 'the operator said never do this kind without asking: draft the ask-only rule line for the rule it cites',
  other: 'the operator gave another reason: read it in the thread before drafting anything',
}
const NEVER_NO_RULE = 'the operator said never do this kind without asking, and the act cited no rule: propose a new ask-only rule line for this kind of act'
const whyAsks = (m: Miss) => m.why === 'never' && m.decision.event === 'acted' && !m.decision.rule ? NEVER_NO_RULE : WHY_ASKS[m.why!]

const [stateDir, flag, ...ids] = process.argv.slice(2)
if (!stateDir || !existsSync(stateDir) || (flag && (flag !== '--reviewed' || !ids.length))) { console.error('usage: bun scripts/decision-misses.ts <state dir> [--reviewed <id>...]'); process.exit(2) }
const misses = unreviewedMisses(stateDir)
if (flag) {
  const stray = ids.filter(id => !misses.some(m => m.decision.id === id))
  if (stray.length) { console.error(`not unreviewed misses: ${stray.join(', ')}`); process.exit(1) }
  appendLog(stateDir, { event: 'reviewed', ids, by: 'hand', at: new Date().toISOString() })
  console.log(`marked reviewed: ${ids.join(', ')}`)
  process.exit(0)
}
for (const m of misses) {
  const d = m.decision
  if (d.event === 'acted') {
    console.log(`act ${d.id} (${d.at}, ${d.session}): ${d.did}`)
    console.log(`  ${d.rule ? `on the rule: ${d.rule}` : 'on no rule'}; ${d.breach ? `outside it: ${d.breach}` : 'the operator overrode it'}`)
    if (m.why) console.log(`  why: ${whyAsks(m)}`)
    continue
  }
  console.log(`${d.kind === 'confirm' ? 'confirm-first' : 'decision'} ${d.id} (${d.at}, ${d.session}): ${d.question}`)
  d.options.forEach((o, i) => console.log(`  (${LETTERS[i]}) ${o}`))
  console.log(`  session's pick: ${d.pick}${d.rule ? ` (rule: ${d.rule})` : ''}; operator chose: ${(m.closed as Answer).choice}`)
  if (m.why) console.log(`  why: ${whyAsks(m)}`)
}
