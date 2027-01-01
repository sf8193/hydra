// Which dead sessions boot recovery brings back. A reboot kills every session, so every one that was running comes back
// unless something says otherwise; finished one-off work that was never ended came back at every reboot (4 Dec: 43
// revived, among them seven sessions one schedule started, the oldest 8 days old).
// A session whose thread was last sent a message (`lastHeard`) over RECOVER_IDLE_MAX_MS before the daemon stopped is left dead
// and listed once; `recover idle` brings them back by hand, `recover <name>` one. `lastHeard` moves when a message reaches
// the session (chat, a held answer, a delivery: hydra deliver, a connector, sends_to, another session's send_to_thread) and
// when its thread is made. A start does not move it, so a revive, whose prompt has the session read its thread and carry on,
// does not restart the clock; nor does the session's own work.
// A specialist's thread, and a thread something outside the session holds (sessions/thread-holders.ts), always come back. A
// per-conversation session is not exempt: the next message in its conversation fills it again.
import { registry, threadRegistry, type SessionInfo } from '../sessions/registry.js'
import { threadHeld } from '../sessions/thread-holders.js'
import { nowMs } from '../shared/clock.js'

export const RECOVER_IDLE_MAX_MS = 24 * 3_600_000

export type LeftIdle = { info: SessionInfo; idleH: number; threadUrl?: string }

let persistTimer: ReturnType<typeof setTimeout> | undefined

/** A message reached the session in `threadId` (none for main). Written within 2 s: a crash in between loses this one stamp. */
export function noteHeard(threadId: string | undefined, at = nowMs()): void {
  const thread = threadId ? threadRegistry.get(threadId) : undefined
  if (!thread) return
  thread.lastHeard = at
  persistTimer ??= setTimeout(() => { persistTimer = undefined; threadRegistry.persist() }, 2_000)
  ;(persistTimer as { unref?: () => void }).unref?.()
}

/** When the session was last sent a message. A thread recorded before `lastHeard` existed falls back to the session's own clock. */
const heardAt = (info: SessionInfo): number => threadRegistry.get(info.threadId)?.lastHeard ?? info.lastActive

/**
 * Splits boot recovery's candidates. `stoppedAt` is the daemon's last heartbeat: idle time is counted to then, so a Mac that was
 * off for days does not count its downtime against every session.
 */
export function splitIdle(candidates: SessionInfo[], stoppedAt: number, isSpecialist: (info: SessionInfo) => boolean, threadUrl: (info: SessionInfo) => string | undefined): { revive: SessionInfo[]; leftIdle: LeftIdle[] } {
  const idleMs = (info: SessionInfo) => isSpecialist(info) || threadHeld(info.threadId) ? 0 : stoppedAt - heardAt(info)
  return {
    revive: candidates.filter(i => idleMs(i) <= RECOVER_IDLE_MAX_MS),
    leftIdle: candidates.filter(i => idleMs(i) > RECOVER_IDLE_MAX_MS).map(info => ({ info, idleH: Math.floor(idleMs(info) / 3_600_000), threadUrl: threadUrl(info) })),
  }
}

/** Before a revive, which restarts the session's own clock: a thread with no `lastHeard` yet keeps the clock it was judged by. */
export function seedHeard(revived: SessionInfo[]): void {
  let seeded = false
  for (const info of revived) {
    const thread = threadRegistry.get(info.threadId)
    if (thread && thread.lastHeard === undefined) { thread.lastHeard = info.lastActive; seeded = true }
  }
  if (seeded) threadRegistry.persist()
}

/** Once the operator has the list: later boots, and a bare `recover`, skip them. */
export function markListed(left: LeftIdle[]): void {
  for (const l of left) l.info.leftIdle = true
  if (left.length) registry.persist()
}

/** The boot summary's lines for the sessions left dead. */
export function leftIdleLines(left: LeftIdle[]): string[] {
  if (!left.length) return []
  return [
    '',
    `💤 Not revived, idle over ${RECOVER_IDLE_MAX_MS / 3_600_000} h before hydra stopped. \`recover idle\` brings them back, \`recover <name>\` one:`,
    ...left.map(l => `• ${l.threadUrl ? `[${l.info.tmuxName}](${l.threadUrl})` : `\`${l.info.tmuxName}\``} (idle ${l.idleH} h)`),
  ]
}

/** A bare `recover`'s line for the sessions it does not bring back: those left dead as idle at a boot. */
export const leftIdleNote = (left: SessionInfo[]): string =>
  `💤 ${left.length} left dead as idle at a boot, not revived by a bare \`recover\`: ${left.map(i => `\`${i.tmuxName}\``).join(', ')}. \`recover idle\` brings them back, \`recover <name>\` one.`

/** Human-readable elapsed gap string for boot recovery notices. */
export function formatRecoveryGap(ms: number): string {
  const hrs = Math.floor(ms / 3_600_000)
  const mins = Math.floor((ms % 3_600_000) / 60_000)
  return hrs > 0 ? `${hrs}h ${mins}m` : `${mins}m`
}

export type RecoverResult =
  | { name: string; threadUrl?: string; displayName?: string; method: 'resumed' | 'forked' | 'resurrected'; newName: string }
  | { name: string; threadUrl?: string; displayName?: string; method: 'already-live'; liveAs: string }
  | { name: string; threadUrl?: string; displayName?: string; method: 'failed'; reason: string }

/** Formats the operator-facing boot auto-recovery summary message. */
export function formatAutoRecoverySummary(results: readonly RecoverResult[], gapMs?: number, leftIdle: LeftIdle[] = []): string {
  const recovered = results.filter((r): r is Extract<RecoverResult, { newName: string }> => r.method === 'resumed' || r.method === 'forked' || r.method === 'resurrected')
  const live = results.filter((r): r is Extract<RecoverResult, { method: 'already-live' }> => r.method === 'already-live')
  const failed = results.filter((r): r is Extract<RecoverResult, { method: 'failed' }> => r.method === 'failed')

  const gapStr = gapMs ? ` — ${formatRecoveryGap(gapMs)} gap` : ''
  const lines = [results.length ? `🔮 **Fleet recovered**${gapStr}` : `💤 **Boot recovery: nothing revived**${gapStr}`, '']
  for (const r of recovered) lines.push(`${r.method === 'resumed' ? '✅' : '🔁'} ${r.threadUrl ? `[${r.newName}](${r.threadUrl})` : `\`${r.newName}\``}${r.displayName ? ` — ${r.displayName}` : ''} (${r.method})`)
  for (const r of live) lines.push(`☑️ ${r.threadUrl ? `[${r.name}](${r.threadUrl})` : `\`${r.name}\``}${r.displayName ? ` — ${r.displayName}` : ''} (already live as \`${r.liveAs}\`: filled before recovery reached it)`)
  for (const r of failed) lines.push(`❌ ${r.threadUrl ? `[${r.name}](${r.threadUrl})` : `\`${r.name}\``}${r.displayName ? ` — ${r.displayName}` : ''} (${r.reason})`)
  if (recovered.length > 0) lines.push('', '_Recovered sessions re-reading thread context._')
  lines.push(...leftIdleLines(leftIdle))
  return lines.join('\n')
}
