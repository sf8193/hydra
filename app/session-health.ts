import { markDead, registry, threadRegistry } from '../sessions/registry.js'
import { fallbackDescription, safeSend } from '../infra/util.js'
import { formatContextPercent } from '../engines/engine-adapter.js'
import { mainChannel, mainContext, mainTmux } from '../sessions/main.js'
import { refreshSessionVisual } from '../sessions/anchor-state.js'
import { notifyParentOfEnd } from './parent-notice.js'
import { occupancy } from '../sessions/session-reachability.js'
import { bridgeWaitMs } from '../sessions/occupancy.js'
import { notifyOperator } from '../sessions/access.js'
import type { SessionInfo } from '../sessions/registry.js'
import { automaticHandoffSentence, autoHandoff } from './auto-handoff.js'
import { CONTEXT_ALERT_LINES } from '../shared/context-lines.js'
import { timed } from '../shared/loop-watch.js'
import { engineProfile } from '../shared/engines/index.js'
import type { RecoveryPlan } from '../engines/engine-adapter.js'
import { isSessionWorking } from '../sessions/session-activity.js'
import { targetKeyForThread, threadLockHeld, withThreadLock } from '../sessions/specialists.js'
import { backoffRefusal, reviveThread, threadStub, type ReviveRequest } from './recovery.js'
import { announceResume } from './revive-announce.js'

const SESSION_CHECK_INTERVAL_MS = 5 * 60 * 1000

const contextAlerted = new Set<string>()
const crashAlerted = new Set<string>()
const orphanAlerted = new Map<string, number>()

/** Test seams: the revive the automatic resume runs (the same reviveThread a typed `resume` runs), and whether a session is mid-turn. */
export const noBridgeResumeIO = {
  revive: (req: ReviveRequest) => reviveThread(req),
  working: (info: SessionInfo): boolean => isSessionWorking(info),
}

/** How long, awake, a launch with no bridge may stay mid-turn before the wait gives up and the operator is told instead. */
export const NO_BRIDGE_RESUME_WAIT_MS = 30 * 60_000

/** What the resumed session is told first: its earlier posts never reached the thread. */
export const NO_BRIDGE_RESUME_NOTICE =
  '[system] In your previous launch the chat bridge never connected: nothing you posted reached this thread, and nothing from the thread reached you. This launch is connected. Post again what the thread needs from that work (results, open questions), then carry on.'

/**
 * What the poll does with a session it newly finds orphaned. A launch whose bridge never registered is resumed once, automatically,
 * when there is a conversation to resume: Claude Code sometimes admits the bridge's plugin and never starts its server, and a resume
 * starts it. The launch still runs its first task without a bridge, so a resume waits while it is mid-turn (a kill would lose the turn),
 * up to NO_BRIDGE_RESUME_WAIT_MS. Any other orphan is told to the operator: one whose bridge connected and was lost, one with nothing
 * to resume, a member that is not its thread's own session (the resume acts on the owner), one still mid-turn past the wait, and the
 * automatic resume's own launch, so a launch that fails the same way again is alerted, not resumed in a loop.
 */
export function orphanRemedy(
  info: Pick<SessionInfo, 'resumeIfNoBridge'>,
  plan: Pick<RecoveryPlan, 'resume'>,
  at: { ownsThread: boolean; waitedMs: number; working: () => boolean },
): 'resume' | 'wait' | 'alert' {
  if (!info.resumeIfNoBridge || !plan.resume || !at.ownsThread) return 'alert'
  if (!at.working()) return 'resume'
  return at.waitedMs < NO_BRIDGE_RESUME_WAIT_MS ? 'wait' : 'alert'
}

export function startSessionHealthPoll(): void {
  setInterval(() => timed('session-health', () => pollSessionsOnce(Date.now())), SESSION_CHECK_INTERVAL_MS)
}

/** One session-health pass: crash detection, orphan detection (+ id discovery), context alert. */
export function pollSessionsOnce(now: number): void {
  const newOrphans: SessionInfo[] = []
  for (const info of registry.values()) {
    const occ = info.sessionType === 'thread_guest' ? undefined : occupancy(info, now)
    // Bridge-only disconnects are handled by the bridge-server disconnect handler (3s delay + tmux check).
    // Codex owns its deaths: finaliseCodexDeath drops its queue. Claude and agy are judged by their tmux here.
    if (occ === 'dead' && !info.deadAt && !engineProfile(info.engine).judgesOwnDeath && !crashAlerted.has(info.sessionId)) {
      crashAlerted.add(info.sessionId)
      markDead(info, now)
      process.stderr.write(`daemon: crash detected: ${info.tmuxName}\n`)
      void safeSend(info.threadId, `💀 **${info.tmuxName}** died. Use \`resume\` to restore context or \`respawn\` for a fresh start.`)
      refreshSessionVisual(info.threadId, { state: 'crashed' })
      notifyParentOfEnd(info, 'died from crash', 'session died')
      continue
    }

    // Orphan detection — tmux alive but bridge never connected past grace window.
    // See also: sessions/resume-health.ts classifyResumeFailure, which checks
    // the same condition at bridge-timeout time. Both paths must preserve.
    // Discovery retries every poll (claudeSessionId may become available later).
    // Alert fires once per orphan episode; clears when bridge reconnects. A launch whose bridge never registered is resumed once
    // instead, when idle (orphanRemedy); it is not marked alerted, so if it is still orphaned at a later poll, it is alerted then.
    if (occ === 'orphaned') {
      const plan = info.adapter.recoveryPlan(info, { discover: true })
      const discovered = plan.learnedId
      if (discovered) {
        registry.persist()
        const thread = threadRegistry.get(info.threadId)
        if (thread) {
          const histEntry = thread.sessionHistory.find(h => h.sessionId === info.sessionId && !h.endedAt)
          if (histEntry) histEntry.claudeSessionId = discovered
          threadRegistry.persist()
        }
        process.stderr.write(`daemon: orphan ${info.tmuxName}: discovered claudeSessionId=${discovered}\n`)
      }
      if (!orphanAlerted.has(info.sessionId)) {
        const waitedMs = bridgeWaitMs(info.createdAt, now)
        const awakeS = Math.round(waitedMs / 1000)
        const remedy = orphanRemedy(info, plan, { ownsThread: registry.getByThread(info.threadId) === info.sessionId, waitedMs, working: () => noBridgeResumeIO.working(info) })
        if (remedy === 'resume') void resumeNoBridge(info, awakeS)
        else if (remedy === 'wait') process.stderr.write(`daemon: orphan ${info.tmuxName}: its bridge never registered (${awakeS}s awake), and it is mid-turn — its automatic resume waits for the turn to end\n`)
        else {
          orphanAlerted.set(info.sessionId, now)
          process.stderr.write(`daemon: orphan detected: ${info.tmuxName} (tmux alive, no bridge for ${awakeS}s awake)${channelNoteSentence(info)}\n`)
          newOrphans.push(info)
        }
      }
    } else {
      orphanAlerted.delete(info.sessionId)
    }

    const pct = formatContextPercent(info.adapter, info)
    alertContext(info.sessionId, info.tmuxName, pct, info.threadId, info)
    // A failure here (disk, template) must not skip the other sessions' crash and orphan checks.
    try { autoHandoff(info, parseInt(pct), now) } catch (err) { process.stderr.write(`daemon: auto-handoff failed for ${info.tmuxName}: ${err}\n`) }
  }
  // Main has no registry record, so it is checked on its own. With no channel yet there is nowhere to alert,
  // and nothing is marked alerted.
  const channel = mainChannel()
  if (channel) alertContext('main', mainTmux(), mainContext() ?? '?', channel)

  alertOrphans(newOrphans, now)
}

function alertContext(id: string, name: string, pct: string, channel: string, info?: SessionInfo): void {
  if (pct === '?') return
  const num = parseInt(pct)
  // A drop (/clear, /compact) re-arms the thresholds it fell below; the main session keeps its id across a /clear.
  for (const t of CONTEXT_ALERT_LINES) if (num < t) contextAlerted.delete(`${id}:${t}`)
  // Highest crossed threshold not yet alerted; a jump past both fires once.
  const threshold = CONTEXT_ALERT_LINES.findLast(t => num >= t)
  const key = `${id}:${threshold}`
  if (threshold !== undefined && !contextAlerted.has(key)) {
    for (const t of CONTEXT_ALERT_LINES) if (t <= threshold) contextAlerted.add(`${id}:${t}`)
    process.stderr.write(`daemon: context alert: ${name} at ${pct}\n`)
    const auto = info ? automaticHandoffSentence(info) : ''
    void safeSend(channel, `**${name}** is at **${pct}** context, at its ${threshold}% alert line.${auto ? ` ${auto}` : ''} Consider a \`handoff\` to a fresh session (\`handoff: <note>\` passes a note to it).`)
  }
}

function channelNoteSentence(info: SessionInfo): string {
  return info.channelNote ? ` ${info.channelNote}.` : ''
}

/**
 * The one automatic resume of a launch whose bridge never registered, run as a typed `resume` runs: under the thread's lock, then
 * reviveThread. Under the lock it checks again (still this thread's orphan, still unspent, not backing off) and only then spends the
 * resume, on disk, so neither a later poll nor a daemon restart tries it again, and posts its notice; the outcome answers that notice.
 * A recovery already running, or a check that fails, posts nothing and leaves the resume unspent for a later poll. One gap is
 * accepted: a daemon that dies after the orphan is torn down and before its successor's record exists leaves boot recovery to start
 * a new launch, which has a resume of its own: at most one more per such restart, never a loop.
 */
async function resumeNoBridge(info: SessionInfo, awakeS: number): Promise<void> {
  const { tmuxName: name, threadId } = info
  if (threadLockHeld(threadId)) return
  await withThreadLock(threadId, async () => {
    const backoffKey = targetKeyForThread(threadId)
    if (registry.get(info.sessionId) !== info || registry.getByThread(threadId) !== info.sessionId) return
    if (!info.resumeIfNoBridge || occupancy(info) !== 'orphaned' || backoffRefusal(backoffKey)) return
    delete info.resumeIfNoBridge
    registry.persist()
    process.stderr.write(`daemon: orphan ${name}: its bridge never registered (${awakeS}s awake)${channelNoteSentence(info)} — resuming it once, automatically\n`)
    const [noticeId] = await safeSend(threadId, `⏯️ **${name}** started, but its bridge never connected, so it could not see or answer this thread.${channelNoteSentence(info)} Resuming it automatically; if its bridge still does not connect, this thread will be told.`)
    const thread = threadRegistry.get(threadId) ?? threadStub(threadId, info.topic)
    const outcome = await noBridgeResumeIO.revive({
      thread, orphan: { info, reason: 'bridge never connected — resuming automatically' }, backoffKey,
      byNoBridgeResume: true, resumeNotice: NO_BRIDGE_RESUME_NOTICE,
    })
    // A notice that could not be posted anchors nothing: the outcome is posted without a reference.
    await announceResume({ id: noticeId ?? '', channelId: threadId, isThread: true, effectiveThreadId: threadId }, outcome, thread)
  }).catch((err: unknown) => { process.stderr.write(`daemon: automatic resume of ${name} failed: ${err}\n`) })
}

function alertOrphanThread(info: SessionInfo): void {
  void safeSend(info.threadId, `⚠️ **${info.tmuxName}** is running but its bridge isn't connected — replies can't reach this thread.${channelNoteSentence(info)} Use \`resume\` to reattach with its context, or \`respawn\` to start fresh.`)
}

function alertOrphans(orphans: SessionInfo[], detectedAt: number): void {
  if (orphans.length === 0) return
  if (orphans.length === 1) return alertOrphanThread(orphans[0])
  const lines = orphans.map(info => {
    const thread = threadRegistry.get(info.threadId)
    const name = thread?.threadUrl ? `[${info.tmuxName}](${thread.threadUrl})` : `\`${info.tmuxName}\``
    const label = info.description?.split('\n')[0].trim() || fallbackDescription(thread?.topic ?? '')
    const note = info.channelNote ? ` (${info.channelNote})` : ''
    return label ? `• ${name} — ${label}${note}` : `• ${name}${note}`
  })
  const text = [
    `⚠️ **${orphans.length} sessions lost their bridge** — they're still running, but replies can't reach their threads. In each thread, use \`resume\` to reattach with its context, or \`respawn\` to start fresh.`,
    ...lines,
  ].join('\n')
  void notifyOperator(text).then(sent => {
    if (sent) return
    for (const info of orphans) {
      if (orphanAlerted.get(info.sessionId) !== detectedAt) continue
      if (registry.get(info.sessionId) === info && occupancy(info) === 'orphaned') alertOrphanThread(info)
      else orphanAlerted.delete(info.sessionId)
    }
  })
}
