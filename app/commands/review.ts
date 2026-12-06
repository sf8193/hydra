import { gateway } from '../../infra/config.js'
import { safeSend } from '../../infra/util.js'
import { registry } from '../../sessions/registry.js'
import { assertChildOf } from '../child-access.js'
import { startProtocolRun, getRunByThread, cancelRun } from '../protocol-runner.js'
import { isThreadOccupied } from '../../sessions/protocol-registry.js'
import { resolveModifiers, partitionFlagModifiers, listLensNames } from '../../protocols/modifiers.js'
import type { InboundMessage } from '../../gateways/gateway.js'
import { DEFAULT_REVIEW_ROUNDS, normalizeReviewRounds } from '../../shared/constants.js'
import type { ToolArgsMap } from '../../shared/tool-args.js'
import type { ProviderId } from '../../engines/engine-adapter.js'
import reviewProto from '../../protocols/review.js'

export type ReviewRequest = { rounds: number; topic?: string; model?: string; modifierNames?: string[]; engine?: ProviderId }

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
  let flagParams: Record<string, true> = {}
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

  try {
    await startProtocolRun(reviewProto, threadId, sessionId, {
      rounds: clampedRounds, topic: req.topic, model: req.model, engine: req.engine,
      modifiers: resolvedMods,
      strike: true,
      autoReviewLenses: true,
      ...flagParams,
    })
  } catch (err) {
    return `Review failed to start: ${err instanceof Error ? err.message : String(err)}`
  }
}

/** The `review_session` tool: starts a review of a child the caller spawned (main: any session). Throws the refusal. */
export async function reviewChildSession(callerSessionId: string | undefined, args: ToolArgsMap['review_session']): Promise<string> {
  const name = args.name?.trim()
  if (!name) throw new Error('name is required')
  const found = [...registry.values()].find(s => s.tmuxName === name)
  if (!found) throw new Error(`no session named "${name}"`)
  assertChildOf(callerSessionId, found, 'review')
  const refusal = await startReview(found.sessionId, {
    rounds: args.rounds ?? DEFAULT_REVIEW_ROUNDS, topic: args.topic, model: args.model, modifierNames: args.modifiers,
  })
  if (refusal) throw new Error(refusal)
  return `review started in ${name}'s thread`
}

export async function handleReviewIntercept(msg: InboundMessage, rounds: number, topic?: string, model?: string, modifierNames?: string[], engine?: ProviderId): Promise<void> {
  void gateway.react(msg.channelId, msg.id, '⚔️').catch(() => {})

  const sessionId = registry.getByThread(registry.resolveThreadId(msg))
  if (!sessionId) {
    await safeSend(msg.channelId, `No session owns this thread. Use \`review\` in a session thread.`, { replyTo: msg.id })
    return
  }

  const refusal = await startReview(sessionId, { rounds, topic, model, modifierNames, engine })
  if (refusal) await safeSend(msg.channelId, refusal, { replyTo: msg.id })
}

export async function handleCancelReviewIntercept(msg: InboundMessage): Promise<void> {
  void gateway.react(msg.channelId, msg.id, '🛑').catch(() => {})

  const threadId = registry.resolveThreadId(msg)
  const run = getRunByThread(threadId)

  if (!run || run.protocol.name !== 'review') {
    await safeSend(msg.channelId, `No review in progress in this thread.`, { replyTo: msg.id })
    return
  }

  await cancelRun(run, 'cancelled by user')
}
