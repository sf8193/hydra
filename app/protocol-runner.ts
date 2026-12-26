import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { runSend } from './protocol/run-posts.js'
import type { ChatAuthor } from '../shared/chat-entry.js'
import { tmpdir } from 'os'
import { join } from 'path'
import { registry } from '../sessions/registry.js'
import { safeSend, withOutbound } from '../infra/util.js'
import { refreshSessionVisual } from '../sessions/anchor-state.js'
import { gateway } from '../infra/config.js'
import { registerProtocol } from '../sessions/protocol-registry.js'
import { EXTEND_RECORD } from '../shared/protocol-types.js'
import { versionedFileName, type Protocol } from '../protocols/dsl.js'
import { withDefaultLenses, isApprovedInAdvance } from '../protocols/modifiers.js'
import {
  formatAdvanceUsagePattern, getActiveRuns, getProtocolContext,
  getRunAndRole, getRunByThread, HEALTH_CHECK_INTERVAL_MS, IDLE_ESCALATE_MS,
  IDLE_NUDGE_MS, isTerminal, MAX_EXTENSIONS_PER_PHASE, pendingPrivateProtocolChildren,
  privateProtocolChildren, protocolEvents, resetRunnerLifecycle, resolveAdvanceEvent, runs,
  sessionToRun, setRunnerLifecycle, threadToRun, TOTAL_PHASE_CAP_FACTOR, transitioningRuns,
  WARNING_BEFORE_TIMEOUT_MS, type ProtocolRun,
} from './protocol/state.js'
import {
  advancePhase, finishPrivateChildLaunch, markPrivateChildLaunching, registerChild,
  registerChildResult, registerParticipant, releasePrivateChildWhenGone, retireProtocolChildren,
  setProtocolTools, setRunTools, criticStuckTwice, validateCriticVerdict, validateDelegatedBuildVerification, validateRequestedReviewLenses,
} from './protocol/tools.js'
import { persistRun } from './protocol/persist.js'
import {
  notifyActorOfTimeout, notifyKickoff, notifyNextActor, notifyParticipant, postStatusLine, runHeader,
} from './protocol/notify.js'
import {
  afterTransition, beginRun, cancelRun, enterFallbackPhase, fireTransition, onRunDisconnect,
  resetTimeout, runHealthCheck, startHealthMonitor,
} from './protocol/transitions.js'
import { nowMs } from '../shared/clock.js'

export type { ProtocolRun } from './protocol/state.js'
export { formatAdvanceUsagePattern, getActiveRuns, getProtocolContext, getRunByThread, protocolEvents, runsInProgress } from './protocol/state.js'
export { cancelRun, onRunDisconnect } from './protocol/transitions.js'

export async function startProtocolRun(
  proto: Protocol,
  threadId: string,
  ownerSessionId: string,
  params: { rounds?: number; topic?: string; model?: string; [key: string]: unknown } = {},
  /** The session starting the run for the operator, when one is (`review_session`): it may answer the run's prelude in their place. */
  starterSessionId?: string,
): Promise<ProtocolRun> {
  if (threadToRun.has(threadId)) throw new Error(`A ${proto.display} is already running in this thread`)
  params = withDefaultLenses(params)

  const id = crypto.randomUUID()
  const rounds = (params.rounds as number) ?? 3
  const prelude = proto.preludeFor(params)

  const run: ProtocolRun = {
    id,
    protocol: proto,
    threadId,
    ownerSessionId,
    starterSessionId,
    starterName: starterSessionId ? registry.get(starterSessionId)?.tmuxName ?? starterSessionId : undefined,
    phase: prelude ?? (params.skipClarify && proto.roundPhase !== proto.initialPhase ? proto.roundPhase : proto.initialPhase),
    currentRound: 1,
    rounds,
    startedAt: nowMs(),
    params,
    participants: new Map(),
    sessionToRole: new Map(),
    protocolChildren: new Map(),
    timeout: undefined,
    _extensions: 0,
    _phaseStartedAt: nowMs(),
    disconnectTimers: new Map(),
    decisions: [],
    messageIds: [],
    statusHistory: [],
    strike: !!(params.strike ?? false),
  }

  runs.set(id, run)
  threadToRun.set(threadId, id)
  sessionToRun.set(ownerSessionId, id)

  const ownerRole = proto.ownerRole
  if (ownerRole) {
    registerParticipant(run, ownerRole, ownerSessionId)
  }

  persistRun(run)
  refreshSessionVisual(threadId)

  const owner = registry.get(ownerSessionId)
  await runSend(run, runHeader(proto, params, rounds, owner), { tracked: true })

  // A prelude runs with the owner alone. Nobody else is spawned yet: the
  // owner's prelude post is what they start from (beginRun, once the run
  // reaches initialPhase — see afterTransition).
  if (prelude) {
    await postStatusLine(run)
    resetTimeout(run)
    notifyKickoff(run)
    return run
  }

  await beginRun(run)
  return run
}

// ---------------------------------------------------------------------------
// Reply handler — conversational only, never advances the protocol
// ProtocolHooks.onReply is a required interface — this stub satisfies it.
// v2 reply is purely conversational; advancement happens via advance().

export async function onRunReply(_sessionId: string, _text: string, _chatId: string, _sentMessageIds: string[]): Promise<void> {}

// ---------------------------------------------------------------------------
// Advance handler — the single protocol interaction tool
// ---------------------------------------------------------------------------

export async function onRunAdvance(sessionId: string, content: string, verdict?: string): Promise<{ ok: true; sentIds: string[] } | { ok: false; reason: string }> {
  const lookup = getRunAndRole(sessionId)
  if (!lookup) return { ok: false, reason: 'no active protocol run' }
  const { run, role } = lookup

  const phaseDef = run.protocol.phases[run.phase]
  if (!phaseDef) return { ok: false, reason: `unknown phase "${run.phase}"` }

  if (phaseDef.awaitsOperator) return { ok: false, reason: `the operator is checking ("${run.phase}"): wait for their answer` }
  if (phaseDef.actor !== role) {
    return { ok: false, reason: `not your turn (current actor: ${phaseDef.actor}, caller: ${role})` }
  }

  if (run.protocol.name === 'delegated-build' && run.phase === 'verifying' && verdict === 'step_passed') {
    const proofError = validateDelegatedBuildVerification(run, content)
    if (proofError) return { ok: false, reason: proofError }
  }

  if (run.protocol.name === 'review' && (run.phase === 'critic_turn' || run.phase === 'subagent_review')) {
    const lensError = validateRequestedReviewLenses(run, content, verdict)
    if (lensError) return { ok: false, reason: lensError }
    const verdictError = run.phase === 'critic_turn' && verdict ? validateCriticVerdict(run, content, verdict) : null
    if (verdictError) return { ok: false, reason: verdictError }
  }

  const ia = run.protocol.phaseInteraction(run.phase)
  if (!ia) return { ok: false, reason: `phase "${run.phase}" does not accept advance()` }

  // A phase that carries a file: split it off the post before anything moves.
  let post = content
  let attachment: string | undefined
  if (phaseDef.attachment) {
    const split = splitAttachment(content, phaseDef.attachment)
    if (!split) return { ok: false, reason: `phase "${run.phase}" needs its file: after your post, a line \`--- ${phaseDef.attachment} ---\`, then the file's content` }
    ;({ post, attachment } = split)
  }
  // A prelude's post is versioned: from the second, hydra quotes the
  // operator's notes since the last one above it, and the file carries the version.
  const briefVersion = run.protocol.isPrelude(run.phase) ? (run.preludeBriefVersion ?? 0) + 1 : undefined
  const fileName = phaseDef.attachment && briefVersion ? versionedFileName(phaseDef.attachment, briefVersion) : phaseDef.attachment
  const notesFrom = run._repliesBeforeBrief ?? 0
  const notes = briefVersion && briefVersion > 1 ? (run.operatorReplies ?? []).slice(notesFrom) : []
  const ownPost = post
  if (notes.length) post = `${formatOperatorNotes(notes, Math.floor(gateway.maxMessageLength / 3))}\n\n${post}`

  // Validate verdict against phase constraint
  if (verdict) {
    if (ia.verdict === 'none') {
      return { ok: false, reason: `phase "${run.phase}" does not accept a verdict — call advance without verdict` }
    }
    if (!ia.options?.includes(verdict)) {
      return { ok: false, reason: `invalid verdict "${verdict}" (expected: ${ia.options?.join(' | ') ?? 'unknown'})` }
    }
  } else if (ia.verdict === 'required') {
    return { ok: false, reason: `phase "${run.phase}" requires a verdict (options: ${ia.options?.join(' | ') ?? 'unknown'})` }
  }

  // Resolve the event to fire. A review critic stalled and stuck twice in a row ends the run unresolved.
  const stuckOut = run.protocol.name === 'review' && run.phase === 'critic_turn' && !!verdict && criticStuckTwice(run, content, verdict)
  const event = stuckOut ? 'critic_stuck' : resolveAdvanceEvent(run, verdict)
  if (!event) return { ok: false, reason: 'could not resolve transition event' }

  if (transitioningRuns.has(run.id)) return { ok: false, reason: 'transition in progress' }
  transitioningRuns.add(run.id)

  try {
    const advancePhaseFrom = run.phase
    const result = run.protocol.machine.transition(advancePhaseFrom, event)
    if (!result.ok) return { ok: false, reason: `transition failed from "${advancePhaseFrom}" on "${event}"` }

    // A post and its file are one message: a longer post would split, the file on its first part.
    // Measured as the gateway will shape it, with no pictures (the longest it can come out), inside
    // the transition so an operator word that lands meanwhile is held, as during the send.
    if (attachment !== undefined) {
      const max = gateway.maxMessageLength
      const shaped = await withOutbound(post, 0, async ({ text }) => text.length)
      if (shaped > max) {
        const budget = max - (shaped - ownPost.length)
        return { ok: false, reason: `your post is too long for one message (${max} characters as sent${notes.length ? ", with the operator's note hydra puts above it" : ''}). Cut it to about ${Math.max(0, budget)} characters: the detail belongs in the file` }
      }
    }

    // Advance state before posting — if safeSend fails, the agent retries
    // without double-posting content that was already delivered.
    if (run.timeout) clearTimeout(run.timeout)
    if (!advancePhase(run, result.to, advancePhaseFrom)) {
      return { ok: false, reason: 'phase advance failed (concurrent transition)' }
    }

    if (verdict) {
      run.decisions.push({ phase: advancePhaseFrom, role, value: verdict, because: content })
    }

    if (result.to === run.protocol.roundPhase && advancePhaseFrom !== run.protocol.roundPhase && advancePhaseFrom !== run.protocol.initialPhase && !run.protocol.isPrelude(advancePhaseFrom)) {
      run.currentRound++
    }

    // The owner's latest prelude brief (a revision replaces the last) is what
    // the roles spawned after the prelude start from. Set before the post's
    // send, which can take several chunks.
    if (run.protocol.isPrelude(advancePhaseFrom)) {
      run._leavingPrelude = true
      run.preludeBrief = attachment ?? post
      run.preludeBriefVersion = briefVersion
      // Words that came after the notes were read (while this post was measured or sent) are the next version's notes.
      run._repliesBeforeBrief = briefVersion && briefVersion > 1 ? notesFrom + notes.length : run.operatorReplies?.length ?? 0
    }

    persistRun(run)

    // Post content to thread — after state advance so a safeSend failure
    // doesn't leave the agent thinking advance failed when state moved.
    const from = sessionId === run.ownerSessionId ? { who: 'session' as const } : { who: 'other' as const, name: registry.get(sessionId)?.tmuxName ?? role }
    // Capture the closing summary whenever the owner advances INTO terminal
    // completion, not only from the cleanup phase — the subagent_review phase
    // also ends at `complete` and its summary must reach CompletionEvent.summary
    // (CompletionEvent.summary). A non-terminal advance is a
    // mid-run post and joins messageIds.
    const summing = isTerminal(run) && result.to !== run.protocol.cancelPhase
    const sentIds = attachment === undefined
      ? await runSend(run, post, { from, tracked: !summing })
      : await sendWithFile(run, post, fileName!, attachment, { from, tracked: !summing })
    if (summing) run.summary = content
    else persistRun(run)

    // A terminal review result needs no deferred critic fallback. Clear the
    // marker before completion, just as the non-terminal cleanup path does.
    if (isTerminal(run)) run._pendingFallback = undefined
    await afterTransition(run, advancePhaseFrom, content, sessionId)

    // Deferred fallback: a non-owner died during a phase without on.fallback
    // (e.g. owner_turn). Now that the owner has advanced to a new phase, check
    // if that phase has on.fallback and fire it.
    if (run._pendingFallback && !isTerminal(run)) {
      const pending = run._pendingFallback
      if (run.protocol.phases[run.phase]?.on?.fallback) {
        run._pendingFallback = undefined
        // enterFallbackPhase commits the phase transition in its synchronous
        // prefix (before its only await, the kill) — see the "no await before the
        // transition" invariant in that function. All four call sites, including
        // this one, `void` it and rely on that: the subagent_review transition is
        // in effect the moment control returns here. Do not add an early await to
        // enterFallbackPhase without revisiting these call sites.
        void enterFallbackPhase(run, pending)
      } else if (run.protocol.isClosing(run.phase)) {
        // Cleanup is the normal successful off-ramp. There is no future actor
        // phase where a deferred fallback should fire.
        run._pendingFallback = undefined
      } else if (!run.protocol.deferFallbackAcrossPhases) {
        // Most protocols retain the historical phase-local behavior. Only a
        // protocol that explicitly needs a later fallback opportunity may
        // carry the marker through an intervening owner phase.
        run._pendingFallback = undefined
      }
      // Opted-in protocols retain the marker until a fallback-capable phase
      // or terminal cleanup.
    }

    return { ok: true, sentIds }
  } finally {
    transitioningRuns.delete(run.id)
    run._leavingPrelude = undefined
    // The operator's words that came while this advance was posting, in order, after it returns.
    if (run.heldOperatorWords) takeHeldOperatorWords(run)
  }
}

/** Split an advance's content into its post and the file after a `--- <name> ---` line; undefined when the file is missing or empty. */
export function splitAttachment(content: string, name: string): { post: string; attachment: string } | undefined {
  const marker = new RegExp(`^---[ \\t]*${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[ \\t]*---[ \\t]*$`, 'm')
  const m = marker.exec(content)
  if (!m) return undefined
  const post = content.slice(0, m.index).trim()
  const attachment = content.slice(m.index + m[0].length).trim()
  return post && attachment ? { post, attachment: attachment + '\n' } : undefined
}

/**
 * The operator's notes a revised post answers, quoted verbatim under 📝 (the mark hydra reacts with when it takes a note).
 * The quote is cut to `max` characters with …: their words are in the thread above, and a long note must not leave the owner no room.
 */
export function formatOperatorNotes(notes: string[], max = Infinity): string {
  const quoted = notes.join('\n\n').split('\n').map(l => l ? `> ${l}` : '>').join('\n')
  const chars = [...quoted]
  const cut = chars.length > max ? `${chars.slice(0, Math.max(0, max - 1)).join('').trimEnd()}…` : quoted
  return `📝 **Your note${notes.length > 1 ? 's' : ''}**\n${cut}`
}

// Post text with one file attached, written to a private temp dir for the send.
async function sendWithFile(run: ProtocolRun, text: string, name: string, body: string, opts: { from: ChatAuthor; tracked: boolean }): Promise<string[]> {
  const dir = mkdtempSync(join(tmpdir(), 'hydra-attach-'))
  try {
    const path = join(dir, name)
    writeFileSync(path, body)
    return await runSend(run, text, { files: [path], ...opts })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

export function onRunExtend(sessionId: string, reason: string, minutes: number): { ok: boolean; reason?: string } {
  const lookup = getRunAndRole(sessionId)
  if (!lookup) return { ok: false, reason: 'no active protocol run' }
  const { run, role } = lookup

  const phaseDef = run.protocol.phases[run.phase]
  if (phaseDef?.actor !== role) {
    return { ok: false, reason: `only the active actor can extend (current: ${phaseDef?.actor}, caller: ${role})` }
  }

  if (run._extensions >= MAX_EXTENSIONS_PER_PHASE) {
    return { ok: false, reason: `max extensions reached (${MAX_EXTENSIONS_PER_PHASE} per phase)` }
  }

  run._extensions++
  run.decisions.push({ phase: run.phase, role, value: EXTEND_RECORD, because: reason, context: `+${minutes}m` })
  resetTimeout(run)
  setProtocolTools(run, sessionId)
  persistRun(run)

  const info = registry.get(sessionId)
  const name = info?.tmuxName ?? sessionId.slice(0, 8)
  void runSend(run, `_⏳ ${name} requested +${minutes}m: ${reason} (${run._extensions}/${MAX_EXTENSIONS_PER_PHASE})_`)
  process.stderr.write(`daemon: ${run.protocol.name} run: ${name} extended phase "${run.phase}" +${minutes}m (${run._extensions}/${MAX_EXTENSIONS_PER_PHASE}): ${reason}\n`)

  return { ok: true }
}

// ---------------------------------------------------------------------------
// The operator's answer to a phase that awaits them
// ---------------------------------------------------------------------------

export type OperatorAnswer = 'approved' | 'cancelled' | 'revision_requested' | 'noted'
const ACK: Record<OperatorAnswer, string> = { approved: '✅', cancelled: '🛑', revision_requested: '📝', noted: '📝' }

/**
 * The operator's message in a thread whose run is in its prelude. While the
 * run awaits them (`awaitsOperator`): `approve`, `cancel`, or anything else as
 * a revision. While the owner writes or revises: `cancel` cancels, and their
 * other words are kept and handed to the owner at once. While the owner's post
 * is still sending, the word is held, and taken in order once it has landed.
 * `ack` is called with an emoji when the word is acted on. Returns what it did
 * ('noted' for a held word too), or undefined when the run is not listening:
 * the message then goes on as usual. The caller has already checked the
 * sender is the operator and taken any leading mention off.
 */
export async function takeOperatorAnswer(threadId: string, text: string, ack?: (emoji: string) => void): Promise<OperatorAnswer | undefined> {
  const run = getRunByThread(threadId)
  const said = text.trim()
  if (!run || !said) return undefined
  const inPrelude = run.protocol.isPrelude(run.phase)
  // The phase moves inside the owner's advance(), before its post has finished
  // sending and, when it leaves the prelude, before the roles are launched: until then, and until the
  // words held meanwhile are taken, a word waits its turn.
  if (((inPrelude || run._leavingPrelude) && transitioningRuns.has(run.id)) || run.heldOperatorWords) {
    ;(run.heldOperatorWords ??= []).push({ said, ack })
    return 'noted'
  }
  return inPrelude ? actOnOperatorWord(run, said, ack) : undefined
}

/** Takes the words held during an advance, oldest first; a word that arrives meanwhile joins the end. */
function takeHeldOperatorWords(run: ProtocolRun): void {
  void (async () => {
    await Promise.resolve()   // after the advance has returned to the owner
    for (let held = run.heldOperatorWords?.shift(); held; held = run.heldOperatorWords?.shift()) {
      await actOnOperatorWord(run, held.said, held.ack).catch(err => process.stderr.write(`protocol-runner: a held operator word failed: ${err}\n`))
    }
    run.heldOperatorWords = undefined
  })()
}

async function actOnOperatorWord(run: ProtocolRun, said: string, ack?: (emoji: string) => void): Promise<OperatorAnswer | undefined> {
  if (getRunByThread(run.threadId) !== run) return undefined
  const answer = run.protocol.isPrelude(run.phase) ? await answerPrelude(run, said) : await afterPrelude(run, said)
  if (answer) ack?.(ACK[answer])
  return answer
}

/** A word held behind one that ended the prelude (an `approve`): `cancel` still cancels, anything else reaches the owner. */
async function afterPrelude(run: ProtocolRun, said: string): Promise<OperatorAnswer | undefined> {
  if (said.toLowerCase().replace(/[.!]+$/, '') === 'cancel') {
    await cancelRun(run, 'cancelled by user')
    return 'cancelled'
  }
  // Every participant hears it, the critic included: one registered while its launch is in flight is queued the note.
  const note = `[system] The operator said, as the run started:\n\n${said.split('\n').map(l => `> ${l}`).join('\n')}`
  let told = false
  for (const sessionId of run.participants.values()) {
    notifyParticipant(run, sessionId, note)
    told = true
  }
  return told ? 'noted' : undefined
}

/**
 * What the starting session may say to its run's prelude, in the operator's place.
 * `by`: the starter's name; the operator's own words carry none.
 */
type Speaker = { by?: string }

const quoted = (said: string) => said.split('\n').map(l => `> ${l}`).join('\n')

async function answerPrelude(run: ProtocolRun, said: string, { by }: Speaker = {}): Promise<OperatorAnswer | undefined> {
  const word = said.toLowerCase().replace(/[.!]+$/, '')
  if (word === 'cancel') {
    await cancelRun(run, by ? `cancelled by ${by}` : 'cancelled by user')
    return 'cancelled'
  }
  if (!run.protocol.phases[run.phase].awaitsOperator) {
    // The owner is writing: there is nothing to approve yet.
    if (word === 'approve') return undefined
    if (!by) { (run.operatorReplies ??= []).push(said); persistRun(run) }
    const owner = run.participants.get(run.protocol.ownerRole)
    if (owner) notifyParticipant(run, owner, `[system] ${by ? `${by}, who started this review and answers for the operator,` : 'The operator'} added, while you write:\n\n${quoted(said)}\n\nFold it into what you post.${by ? " Where it differs from the operator's words, theirs win." : ''}`)
    return 'noted'
  }
  if (word === 'approve') {
    if (by) run.approvedBy = by
    await fireTransition(run, 'approved', '', 'approve could not start the run')
    return 'approved'
  }
  // Anything else asks for a revision: the words go to the next actor. The operator's are also kept for the
  // roles spawned once the prelude ends; the starter's are not, since they are not the operator's own words.
  if (by) run.replyFrom = by
  else { (run.operatorReplies ??= []).push(said); persistRun(run) }
  await fireTransition(run, 'revision_requested', said, 'revision could not reach the owner')
  return 'revision_requested'
}

export type StarterAnswer = { ok: true; answer: OperatorAnswer } | { ok: false; reason: string }

/**
 * The starting session's answer to its run's prelude, in the operator's place: `approve`, `cancel`, or prose that
 * revises the reviewer's prompt. It takes the same path as the operator's words, behind four gates:
 * only the session recorded as the run's starter; only while the run is in its prelude; never once the operator has
 * spoken in it (their word, a held one included, is the run's answer); and never while an advance is still posting
 * (the operator's words wait for it, so the starter's is asked to retry). The answer is posted in the thread as the starter's.
 */
export async function takeStarterAnswer(threadId: string, callerSessionId: string | undefined, text: string): Promise<StarterAnswer> {
  const run = getRunByThread(threadId)
  if (!run) return { ok: false, reason: 'no review is running in this thread' }
  if (!run.starterSessionId || run.starterSessionId !== callerSessionId) {
    return { ok: false, reason: 'only the session that started this review can answer it (or the operator)' }
  }
  if (!run.protocol.isPrelude(run.phase)) return { ok: false, reason: 'the review has already started: its check is over and only the operator can cancel it' }
  const said = text.trim()
  if (!said) return { ok: false, reason: 'answer `approve`, `cancel`, or say what to change in the reviewer\'s prompt' }
  if (run.operatorReplies?.length || run.heldOperatorWords) return { ok: false, reason: 'the operator has replied in this thread: the check is theirs now' }
  if (transitioningRuns.has(run.id)) return { ok: false, reason: 'the owner\'s post is still being sent: retry in a moment' }
  const word = said.toLowerCase().replace(/[.!]+$/, '')
  if (word === 'approve' && isApprovedInAdvance(run.params.ownerPrompted)) {
    return { ok: false, reason: 'this review was started with `+op!`: its prompt is approved in advance, so there is nothing to approve' }
  }
  if (word === 'approve' && !run.protocol.phases[run.phase].awaitsOperator) {
    return { ok: false, reason: 'nothing to approve yet: the owner is still writing the reviewer\'s prompt' }
  }
  // While the owner writes, a starter's prose is told to the owner and posted: one per version of the brief.
  const owing = !run.protocol.phases[run.phase].awaitsOperator && word !== 'cancel'
  if (owing && run._starterNotedAt === (run.preludeBriefVersion ?? 0)) {
    return { ok: false, reason: 'already sent while the owner writes: wait for its post, then answer' }
  }
  const by = run.starterName ?? run.starterSessionId
  const mark = word === 'approve' ? ACK.approved : word === 'cancel' ? ACK.cancelled : ACK.revision_requested
  // No await between the gates above and the act: the line is sent first and the answer commits in the same turn,
  // so nothing the operator says can land between them.
  if (owing) run._starterNotedAt = run.preludeBriefVersion ?? 0
  const line = runSend(run, `${mark} **${by}**, who started this review, answered in the operator's place:\n${quoted(said)}`)
  const answer = await answerPrelude(run, said, { by })
  await line
  return answer ? { ok: true, answer } : { ok: false, reason: 'the review is no longer in its check' }
}

// ---------------------------------------------------------------------------
// Disconnect / reconnect
// ---------------------------------------------------------------------------

export function onRunReconnect(sessionId: string): void {
  const runId = sessionToRun.get(sessionId)
  if (!runId) return
  const run = runs.get(runId)
  if (!run) return

  const timer = run.disconnectTimers.get(sessionId)
  if (timer) {
    clearTimeout(timer)
    run.disconnectTimers.delete(sessionId)
    resetTimeout(run)
    process.stderr.write(`daemon: ${run.protocol.name} run: ${sessionId} reconnected\n`)
  }

  // A deferred fallback may have been armed for this role while its session was
  // gone (grace expired in a phase without on.fallback, e.g. owner_turn). The
  // deferral does NOT retire the participant, so a late reconnect brings the same
  // session back alive — clear the pending flag, or the next owner advance() would
  // fire enterFallbackPhase and kill a healthy critic. Only the pending role clears.
  const role = run.sessionToRole.get(sessionId)
  if (role && run._pendingFallback === role) {
    run._pendingFallback = undefined
    process.stderr.write(`daemon: ${run.protocol.name} run: ${role} reconnected — deferred fallback cancelled\n`)
  }
}


// ---------------------------------------------------------------------------
// Protocol registry integration — register protocols
// ---------------------------------------------------------------------------

function runnerHooks(name: string, protoName: string | readonly string[]) {
  const matches = (candidate: string) => typeof protoName === 'string' ? candidate === protoName : protoName.includes(candidate)
  registerProtocol(name, {
    getByThread: (threadId) => {
      const run = getRunByThread(threadId)
      return !!run && matches(run.protocol.name)
    },
    isParticipant: (sessionId) => {
      const runId = sessionToRun.get(sessionId)
      const run = runId ? runs.get(runId) : undefined
      return !!run && matches(run.protocol.name)
    },
    onSessionContinued: (oldId, newId, newName) => {
      for (const run of runs.values()) if (matches(run.protocol.name) && run.starterSessionId === oldId) { run.starterSessionId = newId; run.starterName = newName }
    },
    onReply: onRunReply,
    onDisconnect: onRunDisconnect,
    onReconnect: onRunReconnect,
    onAdvance: onRunAdvance,
    onChildSpawn: (parentSessionId, childSessionId, metadata) => {
      const runId = sessionToRun.get(parentSessionId)
      const run = runId ? runs.get(runId) : undefined
      return !!run && matches(run.protocol.name) && registerChild(run, parentSessionId, childSessionId, metadata)
    },
    childSpawnRequiresPrivate: (parentSessionId) => {
      const runId = sessionToRun.get(parentSessionId)
      const run = runId ? runs.get(runId) : undefined
      if (!run || !matches(run.protocol.name)) return false
      const role = run.sessionToRole.get(parentSessionId)
      const phase = run.protocol.phases[run.phase]
      return role === phase?.actor && !!phase.privateChildren
    },
    onPrivateChildLaunchStart: markPrivateChildLaunching,
    onPrivateChildLaunchFinish: finishPrivateChildLaunch,
    childRequiresPrivate: (childSessionId) => {
      return privateProtocolChildren.has(childSessionId) || pendingPrivateProtocolChildren.has(childSessionId)
    },
    onChildResult: (childSessionId, targetSessionId, text) => {
      for (const run of runs.values()) {
        if (matches(run.protocol.name) && registerChildResult(run, childSessionId, targetSessionId, text)) return true
      }
      return false
    },
  })
}

// Registry names match what isThreadOccupied() surfaces to users ("A build is already in progress").
function registerRunnerHooks() {
  runnerHooks('review', 'review')
  runnerHooks('build', 'build')
  runnerHooks('spike', 'spike')
  runnerHooks('delegated_build', ['delegated-build', 'delegated-build-quick'])
}
registerRunnerHooks()


// ---------------------------------------------------------------------------
// Exports for testing
// ---------------------------------------------------------------------------

export const __test = process.env.NODE_ENV === 'test'
  ? {
      runs, threadToRun, sessionToRun, resetTimeout, WARNING_BEFORE_TIMEOUT_MS, TOTAL_PHASE_CAP_FACTOR, HEALTH_CHECK_INTERVAL_MS, IDLE_NUDGE_MS, IDLE_ESCALATE_MS, startHealthMonitor, runHealthCheck,
      privateProtocolChildren, pendingPrivateProtocolChildren, markPrivateChildLaunching, finishPrivateChildLaunch, releasePrivateChildWhenGone, registerRunnerHooks, setRunTools, registerChild, retireProtocolChildren, enterFallbackPhase,
      notifyNextActor, notifyActorOfTimeout, notifyParticipant,
      setLifecycle: setRunnerLifecycle,
      resetLifecycle: resetRunnerLifecycle,
    } as const
  : undefined
