import { registry } from '../sessions/registry.js'
import { isThreadOccupied } from '../sessions/protocol-registry.js'
import { resolveModifiers, partitionFlagModifiers, listLensNames, isApprovedInAdvance, type FlagValue } from '../protocols/modifiers.js'
import { DEFAULT_REVIEW_ROUNDS, normalizeReviewRounds, resolveAnyEngineAlias, reviewDefault, unknownModelMessage } from '../shared/constants.js'
import type { ToolArgsMap } from '../shared/tool-args.js'
import type { ProviderId } from '../engines/engine-adapter.js'
import reviewProto from '../protocols/review.js'
import { startProtocolRun, getRunByThread, takeStarterAnswer } from './protocol-runner.js'
import type { SessionInfo } from '../sessions/registry.js'
import { callerRefusal, isSelf } from './destroy.js'

export type ReviewRequest = {
  rounds: number; topic?: string; model?: string; modifierNames?: string[]; engine?: ProviderId
  /** The session starting the review for the operator (the `review_session` tool); unset when the operator typed `review`. */
  starterSessionId?: string
}

/** Starts a review in the session's thread. Returns the refusal text, or undefined once the run has started. */
export async function startReview(sessionId: string, req: ReviewRequest): Promise<string | undefined> {
  const info = registry.get(sessionId)
  if (!info) return `Session not found.`

  const threadId = info.threadId
  const occupied = isThreadOccupied(threadId)
  if (occupied) return `A ${occupied} is already in progress in this thread.`

  const clampedRounds = normalizeReviewRounds(req.rounds)

  let resolvedMods: ReturnType<typeof resolveModifiers>['resolved'] | undefined
  // Flags (`+subagent`, `+no-fallback`) become run params rather than modifiers:
  // they steer the run, they don't add a lens. See partitionFlagModifiers.
  let flagParams: Record<string, FlagValue> = {}
  if (req.modifierNames && req.modifierNames.length > 0) {
    const { resolved, unknown } = resolveModifiers(req.modifierNames)
    if (unknown.length > 0) {
      return `Unknown modifier${unknown.length > 1 ? 's' : ''}: ${unknown.map(p => `\`+${p}\``).join(', ')}. Lenses are automatic. Force: ${listLensNames().map(n => `\`+${n}\``).join(' ')}. Opt out: \`+no-ponytail\` or \`+no-lenses\`.`
    }
    const { params, rest } = partitionFlagModifiers(resolved)
    flagParams = params
    resolvedMods = rest.length > 0 ? rest : undefined
  }

  // `+subagent` means "no adversary"; `+no-fallback` means "an adversary or
  // nothing". Together they ask for opposite things, and the run would honour
  // the first and drop the second without saying so. Whichever the caller meant,
  // they should find out now rather than from the summary.
  if (flagParams.directSubagent && flagParams.noFallback) {
    return `\`+subagent\` and \`+no-fallback\` contradict each other — \`+subagent\` skips the critic, so there is no death for \`+no-fallback\` to refuse. Pick one.`
  }

  const forcedLensNames = (resolvedMods ?? []).map(mod => mod.name)
  if (flagParams.noAutoLenses && forcedLensNames.length > 0) {
    return `\`+no-lenses\` contradicts explicitly requested lenses (${forcedLensNames.map(name => `\`+${name}\``).join(' ')}). Remove the positive lenses or use \`+no-ponytail\` to disable only the default Ponytail helper.`
  }
  if (flagParams.noPonytail && forcedLensNames.includes('ponytail')) {
    return `\`+no-ponytail\` contradicts \`+ponytail\`. Pick one.`
  }

  // The review's model is decided once, here, and kept on the run: its reviewers' launch, a resumed reviewer and the run's header read it.
  const { model, engine } = req.model ? { model: req.model, engine: req.engine } : reviewDefault()
  try {
    await startProtocolRun(reviewProto, threadId, sessionId, {
      rounds: clampedRounds, topic: req.topic, model, engine,
      modifiers: resolvedMods,
      strike: true,
      autoReviewLenses: true,
      ...flagParams,
    }, req.starterSessionId)
  } catch (err) {
    return `Review failed to start: ${err instanceof Error ? err.message : String(err)}`
  }
}

/**
 * The `review_session` tool. Without `answer` it starts a review of a child the caller spawned or of itself (main: any session) and
 * records the caller as its starter. With `answer` it answers the prelude of the review the caller started in that child's
 * thread, in the operator's place (`takeStarterAnswer` holds the gates). Throws the refusal.
 * Unlike peek_session, which only reads, a start holds the rule that `kill_session` holds: a caller with no record is refused, and so is a protocol participant.
 */
export async function reviewChildSession(callerSessionId: string | undefined, args: ToolArgsMap['review_session']): Promise<string> {
  const name = args.name?.trim()
  if (!name) throw new Error('name is required')
  const found = [...registry.values()].find(s => s.tmuxName === name)
  if (!found) throw new Error(`no session named "${name}"`)
  if (args.answer !== undefined) return answerReviewPrelude(callerSessionId, found, args)
  const self = isSelf(callerSessionId, found)
  if (callerSessionId && callerSessionId !== 'main') {
    const refusal = callerRefusal(registry.get(callerSessionId), found, 'review')
    if (refusal) throw new Error(refusal)
  }
  const selection = args.model ? resolveAnyEngineAlias(args.model.toLowerCase()) : undefined
  if (args.model && !selection) throw new Error(unknownModelMessage(args.model))
  const refusal = await startReview(found.sessionId, {
    rounds: args.rounds ?? DEFAULT_REVIEW_ROUNDS, topic: args.topic, model: selection?.model, engine: selection?.engine, modifierNames: args.modifiers,
    // A session reviewing itself records no starter: the check is the operator's, as if they had typed `review`.
    starterSessionId: self ? undefined : callerSessionId,
  })
  if (refusal) throw new Error(refusal)
  const ownerPrompted = getRunByThread(found.threadId)?.params.ownerPrompted
  if (self) return selfReviewNote(found.threadId, ownerPrompted)
  const prelude = preludeNote(name, ownerPrompted)
  return `review started in ${name}'s thread (${found.threadId}). Its result goes to ${name}, not to you: read that thread or ask ${name}. Once the review itself has started you cannot cancel it from here, and until it ends you cannot kill ${name} either.${prelude}`
}

/** What a session is told of the review it started on itself: it has no starter, so a `+op` check is the operator's alone. */
export function selfReviewNote(threadId: string, ownerPrompted: unknown): string {
  return `review started in your own thread (${threadId}); its messages arrive here.${ownerPrompted && !isApprovedInAdvance(ownerPrompted) ? ' Only the operator can answer its check.' : ''}`
}

/** What the starter is told of its run's prelude: a check to answer (`+op`), none (`+op!`), or nothing (a plain review). `ownerPrompted`: the run's param of that name. */
export function preludeNote(name: string, ownerPrompted: unknown): string {
  if (isApprovedInAdvance(ownerPrompted)) return ` ${name} posts its reading and the reviewer's prompt first, then the review starts on its own: nothing waits on the operator or on you, and there is no check to answer (review_session(name, answer: "cancel") still cancels it).`
  if (ownerPrompted) return ` ${name} posts its reading and the reviewer's prompt first, and you will be told when it is ready: you answer that check with review_session(name, answer: "approve" | "cancel" | what to change), unless the operator replies first.`
  return ''
}

const ANSWERED = {
  approved: 'approved: the review has started',
  cancelled: 'cancelled: the review is over',
  revision_requested: 'sent: the owner is revising the reviewer\'s prompt and will repost it for the check',
  noted: 'noted: the owner is writing the prompt and was told',
} as const

/** `review_session` with `answer`: the starter's answer to the prelude of its review of `child`. The caller's identity is the gate, not the name it passed. */
async function answerReviewPrelude(callerSessionId: string | undefined, child: SessionInfo, args: ToolArgsMap['review_session']): Promise<string> {
  if (args.rounds !== undefined || args.topic !== undefined || args.model !== undefined || args.modifiers !== undefined) {
    throw new Error('answer answers a review already started; it takes no rounds, topic, model or modifiers')
  }
  const run = getRunByThread(child.threadId)
  if (run && run.ownerSessionId !== child.sessionId) throw new Error(`no review of ${child.tmuxName} is running`)
  const result = await takeStarterAnswer(child.threadId, callerSessionId, args.answer ?? '')
  if (!result.ok) throw new Error(result.reason)
  return `${child.tmuxName}: ${ANSWERED[result.answer]}`
}
