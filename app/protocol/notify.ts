import { registry, type SessionInfo } from '../../sessions/registry.js'
import { transport } from '../../sessions/bridge-transport.js'
import { safeSend } from '../../infra/util.js'
import { gateway } from '../../infra/config.js'
import { emojiOfName, formatRoundBadge, formatStateLine, registerProtocolBadge } from '../../sessions/anchor-state.js'
import { gatewayProfile, utcClock } from '../../shared/gateways/index.js'
import { listFlagModifiers, type Modifier } from '../../protocols/modifiers.js'
import type { Protocol } from '../../protocols/dsl.js'
import { resolveSpawnTarget } from '../../shared/constants.js'
import type { EngineName } from '../../shared/engines/index.js'
import { formatAdvanceUsagePattern, getRunByThread, whereRunStood, halfForPhase, isTerminal, shownRound, WARNING_BEFORE_TIMEOUT_MS, type ProtocolRun } from './state.js'
import { nowDate, nowMs } from '../../shared/clock.js'

/** The run's position as a badge, `emoji` in front (the thread name) or not (the status line). One derivation for both. */
export function roundBadge(run: ProtocolRun, emoji = ''): string {
  // An owner-run review (`+subagent`) has no rounds to count: no total, and no position once its prelude is over.
  if (run.params.directSubagent) return run.protocol.isPrelude(run.phase) ? formatRoundBadge(emoji, halfForPhase(run), 0) : emoji
  return formatRoundBadge(emoji, halfForPhase(run), shownRound(run), run.rounds)
}

/**
 * The thread name's badge. Thread renames are rate-limited, so the name changes only at the run's outer steps (start,
 * the prelude's end, the end), never per turn: in the prelude it shows round 0 with no half, which holds whoever is up.
 */
export function threadBadge(run: ProtocolRun): string {
  return run.protocol.isPrelude(run.phase)
    ? formatRoundBadge(run.protocol.emoji, undefined, 0, run.params.directSubagent ? undefined : run.rounds)
    : roundBadge(run, run.protocol.emoji)
}

// The badge a thread's name wears is read from its live run, here, by every repaint (a reconnect, the router's, a state change): nothing passes it in.
// The sessions tier cannot import this one, so the run table is filled in at import, as the other protocol tables are. No run, or one that has ended, no badge.
registerProtocolBadge(threadId => {
  const run = getRunByThread(threadId)
  return run && !isTerminal(run) ? threadBadge(run) : undefined
})

/** The longest focus the run's header shows; the whole topic is in the thread above it and in the prompts. */
export const FOCUS_MAX = 120

/** A model as a post names it: `claude-opus-5-5[1m] (claude)`; an engine that picks its own says `default model (codex)`. */
const modelAndEngine = (t: { model?: string; engine: string }): string => `${t.model ?? 'default model'} (${t.engine})`

/**
 * The run's first post: its name and scale, who runs the session it spawns (the model and engine, resolved as the launch resolves them: a name
 * that never reached the run shows as the default), one bullet per `+name` it runs with (flags, then lenses) with what each means, then the focus
 * as plain text on one line, cut short. `owner`, the owner's record, says what an owner-run review runs on (its launched model, `sessionMetadata.model`), when it holds one.
 */
export function runHeader(proto: Pick<Protocol, 'emoji' | 'display' | 'spawnedLabel'>, params: Record<string, unknown>, rounds: number, owner?: Pick<SessionInfo, 'engine' | 'sessionMetadata'>): string {
  // A direct start skips straight to the owner-run phase, so there is no
  // exchange to count: announcing "3 rounds" directly above a message saying
  // nobody was spawned leaves the reader to reconcile the two.
  const spawned = proto.spawnedLabel ? `${proto.spawnedLabel}: ${modelAndEngine(resolveSpawnTarget(params.model as string | undefined, params.engine as EngineName | undefined))}` : undefined
  const title = params.directSubagent
    ? `${proto.emoji} **Subagent Review** · owner-run, no rounds${owner?.sessionMetadata?.model ? ` · on ${modelAndEngine({ model: owner.sessionMetadata.model, engine: owner.engine })}` : ''}`
    : `${proto.emoji} **${proto.display}** · up to ${rounds} round${rounds === 1 ? '' : 's'}${spawned ? ` · ${spawned}` : ''}`
  const plus = (name: string, means?: string) => `- \`+${name}\`${means ? `: ${means}` : ''}`
  const bullets = [
    ...listFlagModifiers().filter(f => params[f.param] === (f.value ?? true)).map(f => plus(f.name, f.means)),
    ...((params.modifiers as Modifier[] | undefined) ?? []).map(m => plus(m.name, m.type === 'template' ? undefined : m.means)),
  ]
  const topic = typeof params.topic === 'string' ? params.topic.replace(/\s+/g, ' ').trim() : ''
  const chars = [...topic]
  const focus = chars.length > FOCUS_MAX ? `${chars.slice(0, FOCUS_MAX - 1).join('').trimEnd()}…` : topic
  return [title, ...bullets, ...(focus ? [`Focus: ${focus}`] : [])].join('\n')
}

export async function postStatusLine(run: ProtocolRun): Promise<void> {
  const phase = run.protocol.phases[run.phase]
  const line = (clock: (at: Date) => string) => formatStateLine(run.protocol.emoji, run.protocol.name, roundBadge(run), phase?.awaitsOperator ? operatorTurn(run, clock) : actorAction(run))
  const text = line(gatewayProfile(gateway.platform).clockTime ?? utcClock)
  // The record keeps plain text: a platform's time markup means nothing in a transcript.
  run.statusHistory.push(line(utcClock))
  const ids = await safeSend(run.threadId, text)
  run.messageIds.push(...ids)
}

/** A closing line: saved with the transcript; when it says what the run leaves open, it also stays in the thread. */
async function postClosingLine(run: ProtocolRun, text: string, stays: boolean): Promise<void> {
  const ids = await safeSend(run.threadId, formatStateLine(run.protocol.emoji, run.protocol.name, '⚒︎', text))
  run.messageIds.push(...ids)
  if (stays) (run.stayInThread ??= []).push(...ids)
}

/** The run's closing line, `concluded — N rounds`, with what the run leaves open (leftOpen) when it leaves anything. */
export async function postConcluded(run: ProtocolRun): Promise<void> {
  const open = run.protocol.notifications.leftOpen?.(run, false)
  await postClosingLine(run, `concluded — ${run.currentRound} round${run.currentRound > 1 ? 's' : ''}${open ? ` · ${open}` : ''}`, !!open)
}

/** The closing window ran out before the closing turn's summary: said only when that leaves something open. */
export async function postClosingTimeout(run: ProtocolRun): Promise<void> {
  const open = run.protocol.notifications.leftOpen?.(run, true)
  if (open) await postClosingLine(run, `closing window ran out before the owner's summary · ${open}`, true)
}

function actorAction(run: ProtocolRun): string {
  const phase = run.protocol.phases[run.phase]
  const actor = phase?.actor
  const actorSid = actor ? run.participants.get(actor) : undefined
  const name = actorSid ? registry.get(actorSid)?.tmuxName : undefined
  const roleLabel = actor ? run.protocol.roles[actor] : 'unknown'
  const doing = phase?.statusAction?.(run) ?? 'is working'
  const note = run.protocol.notifications.statusNote?.(run)
  return (name ? `${emojiOfName(name)} ${name} (${roleLabel}) ${doing}...` : `${roleLabel} ${doing}...`) + (note ? ` · ${note}` : '')
}

/**
 * A phase that awaits the operator: what answers it, and the clock time it goes on by itself. A clock time, not a
 * countdown: the line stays in the thread after the operator answers, and "in 3 minutes" would go on counting.
 */
function operatorTurn(run: ProtocolRun, clock: (at: Date) => string): string {
  const ms = run.protocol.windowMs(run.phase) ?? 0
  return `your turn · \`approve\` · reply to change it · \`cancel\` · starts on its own at ${clock(new Date(nowMs() + ms))}`
}

/** `from`: the session whose words `prevContent` is, when one advanced the run (its receipt is counted: sessions/message-tally.ts). */
export function notifyNextActor(run: ProtocolRun, prevContent: string, from?: string): void {
  const actor = run.protocol.phases[run.phase]?.actor
  if (!actor) return
  const sid = run.participants.get(actor)
  if (!sid) return

  const actorName = registry.get(sid)?.tmuxName
  const actorLabel = actorName ? `**${actorName}**` : 'You'
  const advancePattern = formatAdvanceUsagePattern(run.protocol, run.phase)

  const windowMs = run.protocol.windowMs(run.phase)
  const windowMin = windowMs ? Math.round(windowMs / 60_000) : undefined
  const warningMin = windowMs && windowMs > WARNING_BEFORE_TIMEOUT_MS ? 2 : undefined
  const timeLine = windowMin
    ? ` You have ${windowMin} minutes${warningMin ? ` (warned at ${windowMin - warningMin})` : ''}. Use \`extend_phase()\` if you need more time.`
    : ''

  const turn = run.protocol.notifications.onTurn
    ? run.protocol.notifications.onTurn(run, prevContent)
    : [
        `[${run.protocol.display} — Round ${run.currentRound}/${run.rounds}]`,
        ``,
        prevContent,
        ``,
        `---`,
        `${actorLabel}, your turn. Use \`${advancePattern}\` to post your response. Use \`reply()\` for conversation only — it does not advance the protocol.${timeLine}`,
      ].join('\n')
  const note = run.protocol.notifications.turnNote?.(run)
  const notification = note ? `${turn}\n\n${note}` : turn
  transport.sendOrQueue(sid, {
    type: 'notification',
    content: notification,
    handoff: true,
    ...(from && { heardFrom: from }),
    meta: { chat_id: run.threadId, message_id: '', user: 'system', user_id: 'system', ts: nowDate().toISOString() },
  })
}

// Tell the actor its window is up, whatever happens next. Worth sending even
// when the next thing is retiring that session: a timed-out participant that
// reads its queue before it goes learns why, and the alternative — the actor
// hearing nothing on the fallback path but something on the cancel path — makes
// the two outcomes differ in a way that has nothing to do with the outcome.
export function notifyActorOfTimeout(run: ProtocolRun, actorSessionId: string | undefined, phase: string): void {
  if (!actorSessionId) return
  const actorInfo = registry.get(actorSessionId)
  const actorName = actorInfo?.tmuxName
  const namePrefix = actorName ? `**${actorName}**, phase` : `Phase`
  transport.sendOrQueue(actorSessionId, {
    type: 'notification',
    content: `[system] ⏰ ${namePrefix} "${phase}" timed out. The protocol is advancing.`,
    handoff: true,
    meta: { chat_id: run.threadId, message_id: '', user: 'system', user_id: 'system', ts: nowDate().toISOString() },
  })
}

export function notifyParticipant(run: ProtocolRun, sessionId: string, content: string): void {
  // A handoff: engines where every delivery is a priced turn (Codex) queue it
  // for the next turn rather than steering the current one.
  transport.sendOrQueue(sessionId, {
    type: 'notification',
    content,
    handoff: true,
    meta: { chat_id: run.threadId, message_id: '', user: 'system', user_id: 'system', ts: nowDate().toISOString() },
  })
}

/**
 * Tells the session that started the run what its check holds. Open to it: the owner's reading and the reviewer's prompt are in the
 * owner's thread, the answer goes through `review_session`, and with none the review starts by itself. If the operator has already
 * replied the check is theirs, so it is told that instead of being asked for an answer that would be refused.
 */
export function notifyStarter(run: ProtocolRun): void {
  if (!run.starterSessionId) return
  const ownerName = registry.get(run.ownerSessionId)?.tmuxName ?? 'the owner'
  if (run.operatorReplies?.length) {
    notifyParticipant(run, run.starterSessionId, `[system] The operator replied to the check of the review you started of **${ownerName}**: it is theirs now, and your answers are no longer taken. Nothing is needed from you.`)
    return
  }
  const minutes = Math.round((run.protocol.windowMs(run.phase) ?? 0) / 60_000)
  notifyParticipant(run, run.starterSessionId, [
    `[system] The review you started of **${ownerName}** is waiting for your check${run.preludeBriefVersion && run.preludeBriefVersion > 1 ? ' (a revised prompt)' : ''}.`,
    `The reading and the reviewer's prompt are in ${ownerName}'s thread, not here: \`fetch_messages\` chat_id ${run.threadId}. Answer through \`review_session({ name: "${ownerName}", answer: ... })\`: \`approve\`, \`cancel\`, or prose saying what to change in the prompt.`,
    `With no answer the review starts by itself in ${minutes} min. The operator may reply too; once they have, your answers are refused.`,
  ].join('\n'))
}

export function notifyKickoff(run: ProtocolRun): void {
  const activeActor = run.protocol.phases[run.phase]?.actor
  const activeRole = activeActor ? run.protocol.roles[activeActor] : undefined
  const activeSid = activeActor ? run.participants.get(activeActor) : undefined
  const activeName = activeSid ? registry.get(activeSid)?.tmuxName : undefined
  const kickoffHooks = run.protocol.notifications.onKickoff

  for (const [role, sid] of run.participants) {
    const hook = kickoffHooks?.[role]
    if (hook) {
      const content = hook(run)
      if (content) notifyParticipant(run, sid, content)
      continue
    }
    if (role === activeActor) continue

    const ownerName = registry.get(run.ownerSessionId)?.tmuxName
    const ownerRole = run.protocol.ownerRole
    const ownerRoleLabel = ownerRole ? run.protocol.roles[ownerRole] : undefined
    const topic = run.params.topic as string | undefined

    const lines: string[] = [
      `[system] **${run.protocol.display}** — ${run.rounds} round${run.rounds > 1 ? 's' : ''}`,
    ]

    if (sid === run.ownerSessionId) {
      lines.push(``, `You are ${ownerRoleLabel ? `**${ownerRoleLabel}**` : 'the owner'}${ownerName ? ` (**${ownerName}**)` : ''}.`)
      if (activeName && activeRole) {
        lines.push(`**${activeName}** was spawned as ${activeRole} and is reading the thread to orient.`)
        if (topic) {
          lines.push(`${activeRole} was given the following prompt: '${topic}'`)
        }
      }
      lines.push(``, `When their response is ready, you'll be notified with the full post and instructions on how to respond.`)
    } else {
      lines.push(``, `${activeRole ?? 'The first actor'} is reading the thread to orient. You'll be notified when it's your turn.`)
    }

    notifyParticipant(run, sid, lines.join('\n'))
  }
}

export function notifyPhaseChange(run: ProtocolRun, from: string, to: string): void {
  const activeActor = run.protocol.phases[to]?.actor
  const activeSid = activeActor ? run.participants.get(activeActor) : undefined
  const activeName = activeSid ? registry.get(activeSid)?.tmuxName : undefined
  const roleLabel = activeActor ? run.protocol.roles[activeActor] : undefined

  const actorDesc = activeName && roleLabel
    ? `${activeName} (${roleLabel})`
    : roleLabel ?? `Phase: ${to}`

  const content = run.protocol.notifications.onPhaseChange?.(run, from, to)
    ?? `[${run.protocol.display} — Round ${run.currentRound}/${run.rounds}] ${actorDesc} is working.`
  for (const [role, sid] of run.participants) {
    if (role === activeActor) continue
    notifyParticipant(run, sid, content)
  }
}

export function notifyDisconnect(run: ProtocolRun, lostRole: string, reason: string): void {
  const content = run.protocol.notifications.onDisconnect?.(run, lostRole, reason)
    ?? `[system] ${run.protocol.roles[lostRole] ?? lostRole} disconnected: ${reason}`
  notifyParticipant(run, run.ownerSessionId, content)
}

/** `ownerNote`: what the owner hears instead of the protocol's own line (a lost run: what was lost and how to start it again). */
export function notifyExit(run: ProtocolRun, outcome: 'complete' | 'cancelled', reason?: string, ownerNote?: string): void {
  const content = run.protocol.notifications.onExit?.(run, outcome, reason)
    ?? (outcome === 'complete'
      ? `[system] ${run.protocol.display} complete — ${run.currentRound} round${run.currentRound > 1 ? 's' : ''}.`
      : `[system] ${run.protocol.display} cancelled: ${reason}`)
  for (const [, sid] of run.participants) {
    notifyParticipant(run, sid, ownerNote && sid === run.ownerSessionId ? ownerNote : content)
  }
}

/**
 * What the thread is told when a run is lost (it ended by a death, not by anyone's word): one bold line saying what, then where
 * it stood and what to do. `where` is a clause like `round 2 of 3`; the protocol's `restart` says how to start it again.
 */
export function lostRunText(proto: Protocol, why: string, where: string): string {
  return [
    `⚠️ **The ${proto.display.toLowerCase()} was lost:** ${why}.`,
    `It had reached ${where}. Nothing it posted is lost; its remaining work is not done.`,
    `To run it again, ${proto.restart ?? 'start it again the way you started it'}.`,
  ].join('\n')
}
