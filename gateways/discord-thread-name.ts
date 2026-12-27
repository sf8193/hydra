import { SUPERSCRIPT, type SessionVisualOpts } from './gateway.js'

// ---------------------------------------------------------------------------
// Visual grammar — the thread name IS the spec.
//
// Position 1 (leftmost):  presence indicator — identity, protocol, or state override
// Position 2 (middle):    focus — what the session is working on
// Position 3 (after · ):  identity tag — tmux name (used in commands)
// Position 4 (suffix):    lineage — respawn count as superscript, then · and the model alias
//
// Precedence for position 1 (highest wins):
//   1. Dead:         › ✅ ended on purpose, thread archived / › ☠️ ended, thread goes on / › 💥 crashed (may need the operator)
//   2. Paused:       › ⏸                  (alive but not listening)
//   3. Protocol:     {emoji}{badge}        (identity + protocol as compound: 🔣⚔²⁄³)
//   4. Identity:     session emoji         (default — alive and idle)
// Turn archetypes: ✦ = self/owner/builder, ⚔ = critic/outsider/challenger
// ---------------------------------------------------------------------------

/** The mark a dead session wears on its thread name and anchor reaction. */
export function deadMark(state: SessionVisualOpts['state']): string {
  return state === 'done' ? '✅' : state === 'killed' ? '☠️' : '💥'
}

export function formatThreadName(opts: SessionVisualOpts): { name: string; priority: 'high' | 'normal' } {
  const dead = opts.state === 'done' || opts.state === 'killed' || opts.state === 'crashed'
  const paused = !!opts.paused && !dead
  const isStateOverride = dead || paused

  // Position 1 — presence indicator (precedence: dead > paused > identity • protocol > identity)
  let position1: string
  if (dead) {
    position1 = `› ${deadMark(opts.state)}`
  } else if (paused) {
    position1 = '› ⏸'
  } else if (opts.badge) {
    position1 = `${opts.emoji} ${opts.badge}`
  } else {
    position1 = opts.emoji
  }

  // Position 2 — focus (description > topic > session name)
  const title = (opts.description || opts.topic || opts.sessionName)
    .replace(/\*\*/g, '').replace(/\*/g, '').replace(/[\[\]<>]/g, '').replace(/\s+/g, ' ').trim() || opts.sessionName

  // Position 4 — lineage suffix
  const countSuffix = opts.respawnCount && opts.respawnCount >= 2
    ? (opts.respawnCount <= 9 ? SUPERSCRIPT[opts.respawnCount] : '⁹⁺')
    : ''

  const modelTag = opts.model ? ` · ${opts.model}` : ''
  const suffix = ` · ${opts.sessionName}${countSuffix}${modelTag}`
  const name = (`${position1} ${title}`.slice(0, Math.max(0, 100 - suffix.length)) + suffix).slice(0, 100)
  return { name, priority: isStateOverride ? 'high' : 'normal' }
}
