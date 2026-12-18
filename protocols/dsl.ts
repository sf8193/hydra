import { parseDuration } from '../infra/util.js'
import { createStateMachine, type TransitionTable } from '../shared/state-machine.js'
import type { PhaseBehaviorFn, RunState } from '../shared/protocol-types.js'
import { mechanicsBlock } from '../shared/prompts/mechanics.js'
import { CAPABILITY_TOOLS, type Capability } from '../shared/constants.js'

export type { PhaseBehaviorFn, RunState, BehaviorContext } from '../shared/protocol-types.js'
export { mechanicsBlock }

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

type RoleDef = Record<string, string>

type PhaseTransitions = Record<string, string>

export type PhaseBehaviorName = 'killNonOwner' | 'backstopTimer' | 'notifyOwnerSummary'
export type PhaseBehavior = PhaseBehaviorName | PhaseBehaviorFn

type PhaseDef = {
  // Singular: one actor per phase. Fan-out (parallel actors) requires actor: string | string[]
  // with concurrent token tracking — the flat FSM becomes a Petri net. Known ceiling.
  // Absent only on a phase that awaits the operator: there, no session acts.
  actor?: string
  /** Which half of the round: the badge's ▲ (top) or ▼ (bottom). None on a phase that awaits the operator. */
  half?: 'top' | 'bottom'
  /** What the actor is doing, for the status line after its name: "is writing the reviewer's prompt". Default "is working". */
  statusAction?: (run: RunState) => string
  on: PhaseTransitions
  advanceEvent?: string
  finalAdvanceEvent?: string
  /**
   * A run whose `param` is `value` advances this phase with `event` instead of `advanceEvent`:
   * a different way out, chosen by what the run was started with. The event must be one of `on`.
   */
  advanceEventWhen?: { param: string; value: unknown; event: string }
  /** Cancellation reason used when this phase's timeout transition fires. */
  timeoutReason?: string
  capabilities?: readonly Capability[]
  /** Children spawned in this phase must report via send_to_thread(visibility="private"). */
  privateChildren?: boolean
  /**
   * Runs before the run proper, with the owner alone (see ProtocolSpec.preludes);
   * its actor is the owner, or none in a phase that awaits the operator.
   * Its transitions lead only to other prelude phases, initialPhase or the
   * cancelPhase; reaching initialPhase from here is what spawns the other roles.
   */
  prelude?: boolean
  /**
   * No session acts (the phase has no actor); the run waits on the operator for
   * the phase's window. Their `approve` fires `approved`, `cancel` cancels, any
   * other message from them fires `revision_requested` (carrying their words to
   * the next actor), and a window that passes with no word fires `lapsed`.
   */
  awaitsOperator?: boolean
  /**
   * A file the actor's advance() carries beside its post: the content is the
   * post, then a line `--- <name> ---`, then the file. The runner posts the
   * text with the file attached, and refuses an advance without it.
   */
  attachment?: string
  /**
   * A phase in which the owner closes the run, like the cleanupPhase but leading to
   * another ending. It gets the cleanupPhase's default onEnter, and a cancel in it
   * still saves and strikes the run's messages.
   */
  closing?: true
  onEnter?: PhaseBehavior[]
}

/** `reviewer-prompt.md` as version 2: `reviewer-prompt-v2.md` (a name with no extension: `prompt-v2`). Version 1 keeps the plain name. */
export function versionedFileName(name: string, version: number): string {
  if (version <= 1) return name
  const dot = name.indexOf('.')
  return dot < 0 ? `${name}-v${version}` : `${name.slice(0, dot)}-v${version}${name.slice(dot)}`
}

/** The events a phase that awaits the operator answers to, besides `cancel`. */
export const OPERATOR_ANSWER_EVENTS = ['lapsed', 'approved', 'revision_requested'] as const

type WindowDef = Record<string, string>
type GraceDef = Record<string, string>

export type RoleConfig = {
  cadence: 'one-message' | 'per-round' | 'per-phase'
  waits: boolean
  orient?: string
}

const DEFAULT_ROLE_CONFIG: Readonly<RoleConfig> = Object.freeze({ cadence: 'per-round', waits: false })

export type PhaseInteraction = {
  verdict: 'none' | 'required' | 'optional'
  options?: readonly string[]
  descriptions?: Partial<Record<string, string>>
}

// Seed input without `protocol`. Spelled out rather than `Omit<SeedContext, 'protocol'>`:
// Omit over a type with an index signature collapses to the index signature alone.
type SeedInput = {
  name: string
  sessionId: string
  threadId: string
  rounds: number
  topic?: string
  task?: string
  model?: string
  [key: string]: unknown
}

export type SeedContext = SeedInput & { protocol: Protocol }

type SeedFn = (ctx: SeedContext) => string

export type ProtocolSpec<
  Roles extends RoleDef = RoleDef,
  Phases extends Record<string, PhaseDef> = Record<string, PhaseDef>,
> = {
  emoji: string
  display: string
  /** What a person does to start this run again, for the notice that says one was lost (`say \`review\` in this thread`). */
  restart?: string
  roles: Roles
  /** What the run's header calls the session the run spawns, in `reviewer: <model>`. Default: the first non-owner role, `The Critic` → `critic`. */
  spawnedLabel?: string
  phases: Phases
  windows: WindowDef
  grace?: GraceDef
  owner?: keyof Roles & string
  initialPhase?: keyof Phases & string
  /** Phase that marks the start of a new round when transitioned TO. Defaults to initialPhase. */
  roundPhase?: keyof Phases & string
  /**
   * Optional openings before initialPhase, each switched on by a run param set
   * (to `true`, or to a word the protocol reads) and naming the prelude phase the run starts in:
   * `{ ownerPrompted: 'owner_prompts' }`. While the run is in prelude phases
   * only the owner exists; when it reaches initialPhase the other roles are
   * spawned (or the direct fallback entered), with the owner's last prelude
   * brief in their seed as `preludeBrief` (the attachment of a phase that
   * declares one, else the post). Not a round.
   */
  preludes?: Record<string, keyof Phases & string>
  cleanupPhase?: keyof Phases & string
  cancelPhase?: keyof Phases & string
  // What a protocol gives up when the fallback path runs instead of the normal
  // one, in the protocol's own words — e.g. "subagent self-review (no
  // adversarial tension)". Rides on every non-normal CompletionEvent so a
  // consumer can tell the caller what the result is worth without knowing
  // anything about this protocol. Required once a protocol opts into fallback.
  fallbackDegradation?: string
  /** Keep a dead participant marker until a later fallback-capable phase. */
  deferFallbackAcrossPhases?: boolean
  decisions?: Record<string, {
    phase: string
    actor: string
    options: readonly string[]
    descriptions?: Partial<Record<string, string>>
    events?: Record<string, string>
    finalEvent?: string
    finalEvents?: Record<string, string>
  }>
  roleConfig?: Partial<Record<keyof Roles & string, Partial<RoleConfig>>>
  seed?: Partial<Record<keyof Roles, SeedFn>>
  summaryFormat?: (run: RunState) => string[]
  notifications?: {
    onKickoff?: Partial<Record<keyof Roles & string, (run: RunState) => string | null>>
    onTurn?: (run: RunState, prevContent: string) => string
    /** A line hydra adds under the turn notification, when the protocol has something to say about this turn. */
    turnNote?: (run: RunState) => string | undefined
    /** A short note hydra adds after the status line's action: how the run is going. */
    statusNote?: (run: RunState) => string | undefined
    /**
     * What the run leaves open at its end, for its closing lines: the `concluded` line, and the line saying the
     * closing window ran out (`timedOut`: the closing turn's own work is undone too). A closing line that carries
     * it stays in the thread after the strike.
     */
    leftOpen?: (run: RunState, timedOut: boolean) => string | undefined
    onPhaseChange?: (run: RunState, from: string, to: string) => string
    onDisconnect?: (run: RunState, role: string, reason: string) => string
    onExit?: (run: RunState, outcome: 'complete' | 'cancelled', reason?: string) => string
    onFallback?: (run: RunState, ctx: FallbackContext) => string
  }
}

// Passed to notifications.onFallback — the runner-computed context a protocol
// needs to compose its fallback instructions without reaching into RunState
// internals it can't see (the dead participant's label, resume attempts).
//
// Three shapes, because there are three ways to reach the same owner-run phase,
// and each knows a different amount. A union rather than optional fields: the
// hook should not be able to render a fact the path never had.
//
//   death   — the participant exited and auto-resume is exhausted. Only here is
//             `resumeAttempts` a number anyone should print.
//   silence — the participant is alive but its phase window elapsed with nothing
//             posted. The runner retires it the same way, but it did not die,
//             and saying so in the thread would misstate the run's central event.
//   direct  — the caller asked for the owner-run phase up front (`+subagent`).
//             There is no participant at all, hence no role to name.
export type FallbackContext =
  | {
      mode: 'fallback'
      cause: 'death'
      deadRole: string
      deadLabel: string
      resumeAttempts: number
      completedRounds: number
    }
  | {
      mode: 'fallback'
      cause: 'silence'
      deadRole: string
      deadLabel: string
      completedRounds: number
    }
  | { mode: 'direct' }

/** Why a run left the normal path for the fallback phase. */
export type FallbackCause = 'death' | 'silence'

export type Protocol<
  Phase extends string = string,
  Event extends string = string,
> = {
  name: string
  emoji: string
  display: string
  /** See ProtocolSpec.restart. */
  restart?: string
  roles: RoleDef
  /** What the run's header calls the session the run spawns (see ProtocolSpec.spawnedLabel). */
  spawnedLabel?: string
  phases: Record<string, PhaseDef>
  initialPhase: Phase
  roundPhase: Phase
  /** Run param → prelude phase (see ProtocolSpec.preludes). */
  preludes: Readonly<Record<string, string>>
  /** The prelude a run's params switch on, if any. */
  preludeFor: (params: Record<string, unknown>) => string | undefined
  isPrelude: (phase: string) => boolean
  cleanupPhase?: string
  /** The cleanupPhase or a phase marked `closing`. */
  isClosing: (phase: string) => boolean
  cancelPhase?: string
  fallbackDegradation?: string
  deferFallbackAcrossPhases: boolean
  machine: ReturnType<typeof createStateMachine<Phase, Event>>
  windowMs: (phase: string) => number | undefined
  graceMs: (role: string) => number | undefined
  ownerRole: string
  decisions: Record<string, { phase: string; actor: string; options: readonly string[]; descriptions?: Partial<Record<string, string>>; events?: Record<string, string>; finalEvent?: string; finalEvents?: Record<string, string> }>
  phaseInteraction: (phase: string) => PhaseInteraction | undefined
  roleConfig: (role: string) => RoleConfig
  seed: (role: string, ctx: SeedInput & { protocol?: Protocol }) => string | undefined
  summaryFormat: (run: RunState) => string[]
  notifications: {
    onKickoff?: Partial<Record<string, (run: RunState) => string | null>>
    onTurn?: (run: RunState, prevContent: string) => string
    /** A line hydra adds under the turn notification, when the protocol has something to say about this turn. */
    turnNote?: (run: RunState) => string | undefined
    /** A short note hydra adds after the status line's action: how the run is going. */
    statusNote?: (run: RunState) => string | undefined
    /**
     * What the run leaves open at its end, for its closing lines: the `concluded` line, and the line saying the
     * closing window ran out (`timedOut`: the closing turn's own work is undone too). A closing line that carries
     * it stays in the thread after the strike.
     */
    leftOpen?: (run: RunState, timedOut: boolean) => string | undefined
    onPhaseChange?: (run: RunState, from: string, to: string) => string
    onDisconnect?: (run: RunState, role: string, reason: string) => string
    onExit?: (run: RunState, outcome: 'complete' | 'cancelled', reason?: string) => string
    onFallback?: (run: RunState, ctx: FallbackContext) => string
  }
}

// ---------------------------------------------------------------------------
// Builder
// ---------------------------------------------------------------------------

export function protocol<
  R extends RoleDef,
  P extends Record<string, PhaseDef>,
>(name: string, spec: ProtocolSpec<R, P>): Protocol {
  const phaseNames = Object.keys(spec.phases)
  const roleNames = Object.keys(spec.roles)

  if (phaseNames.length === 0) throw new Error(`protocol "${name}": at least one phase required`)
  if (roleNames.length === 0) throw new Error(`protocol "${name}": at least one role required`)

  // Validate actors reference real roles
  for (const [phaseName, phase] of Object.entries(spec.phases)) {
    if (phase.awaitsOperator) {
      if (phase.actor) throw new Error(`protocol "${name}": phase "${phaseName}" awaits the operator, so it has no actor (has "${phase.actor}")`)
    } else if (!phase.actor || !roleNames.includes(phase.actor)) {
      throw new Error(`protocol "${name}": phase "${phaseName}" actor "${phase.actor}" is not a declared role`)
    }
    for (const [event, target] of Object.entries(phase.on)) {
      if (!phaseNames.includes(target)) {
        throw new Error(`protocol "${name}": phase "${phaseName}" event "${event}" → "${target}" targets an unknown phase`)
      }
    }
    for (const capability of phase.capabilities ?? []) {
      if (!(capability in CAPABILITY_TOOLS)) {
        throw new Error(`protocol "${name}": phase "${phaseName}" declares unknown capability "${capability}"`)
      }
    }
  }

  // Build transition table + validate cancel transitions
  const hasCancelEvent = Object.values(spec.phases).some(p => 'cancel' in p.on)
  if (hasCancelEvent && !spec.cancelPhase) {
    throw new Error(`protocol "${name}": phases declare cancel events but no cancelPhase is set`)
  }

  // Fallback is a three-part opt-in, and a partial one is dead config: the
  // runner will not fire a fallback without the owner instructions, and a
  // degraded completion has nothing to call itself without the label. Both
  // halves are refused at registration for the same reason cancel-events-without
  // -a-cancelPhase is, a few lines down — a transition that can never fire is a
  // claim the protocol makes and cannot keep.
  const hasFallbackTransition = Object.values(spec.phases).some(p => 'fallback' in p.on)
  if (hasFallbackTransition && !spec.notifications?.onFallback) {
    throw new Error(`protocol "${name}": declares an on.fallback transition but no notifications.onFallback — the runner requires the hook to fire a fallback, so the transition could never be taken`)
  }
  if (hasFallbackTransition && !spec.fallbackDegradation) {
    throw new Error(`protocol "${name}": declares an on.fallback transition but no fallbackDegradation — a fallback completion would have no name for what it gave up`)
  }

  const table: Record<string, Record<string, string>> = {}
  for (const [phaseName, phase] of Object.entries(spec.phases)) {
    table[phaseName] = { ...phase.on }
    const isTerminal = Object.keys(phase.on).length === 0
    if (!isTerminal && !phase.on.cancel && !phase.on.timeout) {
      process.stderr.write(`protocol "${name}": warning — phase "${phaseName}" has no cancel or timeout transition\n`)
    }
  }

  // Parse windows
  const windows = new Map<string, number>()
  for (const [phase, dur] of Object.entries(spec.windows)) {
    if (!phaseNames.includes(phase)) throw new Error(`protocol "${name}": window on unknown phase "${phase}"`)
    const ms = parseDuration(dur)
    if (ms == null) throw new Error(`protocol "${name}": invalid duration "${dur}" for phase "${phase}"`)
    windows.set(phase, ms)
  }

  // Parse grace
  const grace = new Map<string, number>()
  for (const [role, dur] of Object.entries(spec.grace ?? {})) {
    if (!roleNames.includes(role)) throw new Error(`protocol "${name}": grace for unknown role "${role}"`)
    const ms = parseDuration(dur)
    if (ms == null) throw new Error(`protocol "${name}": invalid grace duration "${dur}" for role "${role}"`)
    grace.set(role, ms)
  }

  // Validate decisions
  const decisions = spec.decisions ?? {}
  const phaseDecisionCount = new Map<string, string>()
  for (const [decName, dec] of Object.entries(decisions)) {
    if (!phaseNames.includes(dec.phase)) throw new Error(`protocol "${name}": decision "${decName}" references unknown phase "${dec.phase}"`)
    if (!roleNames.includes(dec.actor)) throw new Error(`protocol "${name}": decision "${decName}" references unknown role "${dec.actor}"`)
    const existing = phaseDecisionCount.get(dec.phase)
    if (existing) throw new Error(`protocol "${name}": phase "${dec.phase}" has multiple decisions ("${existing}" and "${decName}")`)
    phaseDecisionCount.set(dec.phase, decName)
    if (dec.descriptions) {
      for (const key of Object.keys(dec.descriptions)) {
        if (!dec.options.includes(key)) throw new Error(`protocol "${name}": decision "${decName}" description key "${key}" is not a declared option`)
      }
    }
    const phaseEvents = spec.phases[dec.phase]!.on
    for (const [kind, mapping] of [['event', dec.events], ['final event', dec.finalEvents]] as const) {
      for (const [key, event] of Object.entries(mapping ?? {})) {
        if (!dec.options.includes(key)) throw new Error(`protocol "${name}": decision "${decName}" ${kind} key "${key}" is not a declared option`)
        if (!(event in phaseEvents)) throw new Error(`protocol "${name}": decision "${decName}" ${kind} "${event}" is not an event on phase "${dec.phase}"`)
      }
    }
    if (dec.finalEvent && !(dec.finalEvent in phaseEvents)) {
      throw new Error(`protocol "${name}": decision "${decName}" finalEvent "${dec.finalEvent}" is not an event on phase "${dec.phase}"`)
    }
  }

  // Parse roleConfig
  const roleConfigs = new Map<string, RoleConfig>()
  for (const [role, cfg] of Object.entries(spec.roleConfig ?? {})) {
    if (!roleNames.includes(role)) throw new Error(`protocol "${name}": roleConfig for unknown role "${role}"`)
    const resolved = { ...DEFAULT_ROLE_CONFIG, ...cfg }
    if (resolved.cadence === 'per-phase' && !resolved.orient) {
      throw new Error(`protocol "${name}": roleConfig for "${role}" has cadence "per-phase" but no orient`)
    }
    roleConfigs.set(role, resolved)
  }

  const ownerRole = spec.owner ?? roleNames[roleNames.length - 1]
  if (!roleNames.includes(ownerRole)) throw new Error(`protocol "${name}": owner role "${ownerRole}" is not a declared role`)

  const initialPhase = (spec.initialPhase as string) ?? phaseNames[0]
  if (!phaseNames.includes(initialPhase)) throw new Error(`protocol "${name}": initialPhase "${initialPhase}" is not a declared phase`)
  const roundPhase = (spec.roundPhase as string) ?? initialPhase
  if (!phaseNames.includes(roundPhase)) throw new Error(`protocol "${name}": roundPhase "${roundPhase}" is not a declared phase`)

  // Prelude phases are the owner's alone, and lead only onward to the run
  // proper (initialPhase), to each other, or to cancel: the runner spawns the
  // other roles exactly when a prelude phase reaches initialPhase, so any other
  // exit would leave a run whose roles were never started.
  const allPhases = spec.phases as Record<string, PhaseDef>
  const preludePhases = new Set(phaseNames.filter(p => allPhases[p]!.prelude))
  for (const phaseName of preludePhases) {
    const def = allPhases[phaseName]!
    if (phaseName === initialPhase) throw new Error(`protocol "${name}": initialPhase "${initialPhase}" cannot be a prelude`)
    if (def.actor !== undefined && def.actor !== ownerRole) throw new Error(`protocol "${name}": prelude phase "${phaseName}" actor "${def.actor}" is not the owner "${ownerRole}"`)
    for (const [event, target] of Object.entries(def.on)) {
      if (target !== initialPhase && target !== spec.cancelPhase && !preludePhases.has(target)) {
        throw new Error(`protocol "${name}": prelude phase "${phaseName}" event "${event}" → "${target}" leaves the prelude other than by initialPhase or cancel`)
      }
    }
  }
  const preludes: Record<string, string> = { ...(spec.preludes ?? {}) }
  for (const [param, phaseName] of Object.entries(preludes)) {
    if (!preludePhases.has(phaseName)) throw new Error(`protocol "${name}": prelude "${param}" names "${phaseName}", which is not a phase marked prelude`)
  }
  for (const [phaseName, def] of Object.entries(allPhases)) {
    const when = def.advanceEventWhen
    if (when && !def.advanceEvent) throw new Error(`protocol "${name}": phase "${phaseName}" has advanceEventWhen but no advanceEvent`)
    if (when && !(when.event in def.on)) throw new Error(`protocol "${name}": phase "${phaseName}" advanceEventWhen event "${when.event}" is not one of its transitions`)
    if (def.attachment !== undefined && !/^[\w-]+(\.[\w-]+)+$/.test(def.attachment)) throw new Error(`protocol "${name}": phase "${phaseName}" attachment "${def.attachment}" is not a plain file name`)
    if (!def.awaitsOperator) continue
    const events = Object.keys(def.on).sort()
    const want = [...OPERATOR_ANSWER_EVENTS, 'cancel'].sort()
    if (events.join() !== want.join()) throw new Error(`protocol "${name}": phase "${phaseName}" awaits the operator, so it must answer exactly ${want.join(', ')} (has ${events.join(', ')})`)
    if (def.advanceEvent) throw new Error(`protocol "${name}": phase "${phaseName}" awaits the operator: no session acts, so it takes no advance()`)
    if (def.half) throw new Error(`protocol "${name}": phase "${phaseName}" awaits the operator: no session is up, so it has no half`)
    if (!spec.windows[phaseName]) throw new Error(`protocol "${name}": phase "${phaseName}" awaits the operator and needs a window`)
  }

  if (spec.cleanupPhase && !phaseNames.includes(spec.cleanupPhase as string)) {
    throw new Error(`protocol "${name}": cleanupPhase "${spec.cleanupPhase}" is not a declared phase`)
  }

  if (spec.cancelPhase && !phaseNames.includes(spec.cancelPhase as string)) {
    throw new Error(`protocol "${name}": cancelPhase "${spec.cancelPhase}" is not a declared phase`)
  }

  // The cleanupPhase and any phase marked `closing`: where the owner closes the run.
  const closingPhases = new Set(phaseNames.filter(p => p === spec.cleanupPhase || (spec.phases as Record<string, PhaseDef>)[p]?.closing))
  for (const phaseName of closingPhases) {
    const def = (spec.phases as Record<string, PhaseDef>)[phaseName]
    if (def && !def.onEnter) {
      ;(spec.phases as Record<string, PhaseDef>)[phaseName] = { ...def, onEnter: ['killNonOwner', 'backstopTimer', 'notifyOwnerSummary'] }
    }
  }

  // Pre-compute phase interaction classification — the single derivation
  // consumed by resolveAdvanceEvent, onRunAdvance, protocolSeed, and warnings.
  const interactions = new Map<string, PhaseInteraction>()
  for (const phaseName of phaseNames) {
    const phaseDef = (spec.phases as Record<string, PhaseDef>)[phaseName]
    if (!phaseDef || Object.keys(phaseDef.on).length === 0) continue

    const decisionEntry = Object.entries(decisions).find(([, d]) => d.phase === phaseName)
    const decision = decisionEntry?.[1]

    if (decision) {
      if (decision.actor !== phaseDef.actor) {
        throw new Error(`protocol "${name}": decision "${decisionEntry![0]}" actor "${decision.actor}" does not match phase "${phaseName}" actor "${phaseDef.actor}"`)
      }

      const decisionEvents = new Set(Object.values(decision.events ?? {}))
      if (decision.finalEvent) decisionEvents.add(decision.finalEvent)
      for (const event of Object.values(decision.finalEvents ?? {})) decisionEvents.add(event)
      const advanceCoexists = phaseDef.advanceEvent && !decisionEvents.has(phaseDef.advanceEvent)

      if (advanceCoexists) {
        interactions.set(phaseName, { verdict: 'optional', options: decision.options, descriptions: decision.descriptions })
      } else {
        interactions.set(phaseName, { verdict: 'required', options: decision.options, descriptions: decision.descriptions })
      }
    } else if (phaseDef.advanceEvent) {
      interactions.set(phaseName, { verdict: 'none' })
    }
  }

  const built: Protocol = {
    name,
    emoji: spec.emoji,
    display: spec.display,
    restart: spec.restart,
    roles: spec.roles,
    spawnedLabel: spec.spawnedLabel ?? roleNames.filter(r => r !== ownerRole).map(r => spec.roles[r].replace(/^The\s+/i, '').toLowerCase())[0],
    phases: spec.phases as Record<string, PhaseDef>,
    initialPhase,
    roundPhase,
    preludes: Object.freeze(preludes),
    preludeFor: (params) => Object.entries(preludes).find(([param]) => !!params[param])?.[1],
    isPrelude: (phase) => preludePhases.has(phase),
    cleanupPhase: spec.cleanupPhase as string | undefined,
    isClosing: (phase) => closingPhases.has(phase),
    cancelPhase: spec.cancelPhase as string | undefined,
    fallbackDegradation: spec.fallbackDegradation,
    deferFallbackAcrossPhases: spec.deferFallbackAcrossPhases ?? false,
    ownerRole,
    machine: createStateMachine(name, table as TransitionTable<string, string>),
    windowMs: (phase: string) => windows.get(phase),
    graceMs: (role: string) => grace.get(role),
    decisions,
    phaseInteraction: (phase: string) => interactions.get(phase),
    roleConfig: (role: string) => roleConfigs.get(role) ?? DEFAULT_ROLE_CONFIG,
    seed: (role: string, ctx: SeedInput & { protocol?: Protocol }) => {
      const fullCtx: SeedContext = { ...ctx, protocol: ctx.protocol ?? built }
      const fn = spec.seed?.[role as keyof R]
      if (fn) return fn(fullCtx)
      // Default: generate from protocol declarations when the role has active phases
      const hasAdvancePhases = Object.entries(built.phases).some(([p, def]) => def.actor === role && built.phaseInteraction(p))
      if (hasAdvancePhases) {
        return protocolSeed(built, role, fullCtx)
      }
      return undefined
    },
    summaryFormat: spec.summaryFormat ?? ((run) => [
      `**${spec.emoji} ${spec.display} Summary** (${run.rounds} round${run.rounds > 1 ? 's' : ''})`,
      ``,
      `Post your closing summary.`,
    ]),
    notifications: spec.notifications ?? {},
  }
  return Object.freeze(built)
}

// ---------------------------------------------------------------------------
// Protocol-derived seed generation
// ---------------------------------------------------------------------------

export function protocolSeed(proto: Protocol, role: string, ctx: SeedContext): string {
  const cfg = proto.roleConfig(role)

  const block = mechanicsBlock({
    tmuxName: ctx.name,
    role,
    protocol: `${proto.display.toLowerCase()} (up to ${ctx.rounds} round${ctx.rounds === 1 ? '' : 's'})`,
    sessionId: ctx.sessionId,
    threadId: ctx.threadId,
    cadence: cfg.cadence,
    waits: cfg.waits ? true : undefined,
    orient: cfg.orient,
  })

  // Derive advance() instructions from phase interactions and decisions.
  const sections: string[] = []

  const actorPhases = Object.entries(proto.phases)
    .filter(([, def]) => def.actor === role)
    .map(([phase]) => ({ phase, ia: proto.phaseInteraction(phase) }))
    .filter((t): t is { phase: string; ia: PhaseInteraction } => !!t.ia)

  const formatVerdictOptions = (options: readonly string[], descriptions?: Partial<Record<string, string>>) =>
    options.map(o => {
      const desc = descriptions?.[o]
      return desc ? `  - \`advance({ content: "...", verdict: "${o}" })\` — ${desc}` : `  - \`advance({ content: "...", verdict: "${o}" })\``
    }).join('\n')

  for (const { phase, ia } of actorPhases) {
    if (ia.verdict === 'optional' && ia.options) {
      sections.push(`**${phase}:** Call \`advance({ content: "your progress" })\` for checkpoints. To finish:\n${formatVerdictOptions(ia.options, ia.descriptions)}`)
    } else if (ia.verdict === 'required' && ia.options) {
      sections.push(`**${phase}:** You MUST include a verdict:\n${formatVerdictOptions(ia.options, ia.descriptions)}`)
    } else if (ia.verdict === 'none') {
      sections.push(`**${phase}:** Call \`advance({ content: "your deliverable" })\` to post and advance.`)
    }
  }

  if (sections.length === 0) return block

  return block + `\n\n**How to advance:** Use the \`advance\` tool — it posts your deliverable to the thread AND fires the protocol transition. \`reply()\` is conversational only; it never advances the protocol.\n\n${sections.join('\n\n')}`
}
