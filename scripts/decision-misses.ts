// A schedule's check: prints the decisions whose answer differed from the asking session's pick and that no review has seen yet, for a
// review session to propose rule edits from (`hydra config propose --file <rules file> --cites <ids>`). Prints nothing when there are
// none, so the schedule stays quiet. `--reviewed <id>...` marks misses seen without an edit.
// Usage: bun scripts/decision-misses.ts <state dir> [--reviewed <id>...]
import { existsSync } from 'fs'
import { LETTERS, appendLog, unreviewedMisses } from '../infra/decision-log.js'

const [stateDir, flag, ...ids] = process.argv.slice(2)
if (!stateDir || !existsSync(stateDir) || (flag && (flag !== '--reviewed' || !ids.length))) { console.error('usage: bun scripts/decision-misses.ts <state dir> [--reviewed <id>...]'); process.exit(2) }
const misses = unreviewedMisses(stateDir)
if (flag) {
  const stray = ids.filter(id => !misses.some(m => m.asked.id === id))
  if (stray.length) { console.error(`not unreviewed misses: ${stray.join(', ')}`); process.exit(1) }
  appendLog(stateDir, { event: 'reviewed', ids, by: 'hand', at: new Date().toISOString() })
  console.log(`marked reviewed: ${ids.join(', ')}`)
  process.exit(0)
}
for (const { asked, closed } of misses) {
  console.log(`decision ${asked.id} (${asked.at}, ${asked.session}): ${asked.question}`)
  asked.options.forEach((o, i) => console.log(`  (${LETTERS[i]}) ${o}`))
  console.log(`  session's pick: ${asked.pick}${asked.rule ? ` (rule: ${asked.rule})` : ''}; operator chose: ${closed.choice}`)
}
