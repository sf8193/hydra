import { existsSync, mkdirSync, realpathSync } from 'fs'
import { defuseAt } from '../../shared/text.js'
import { join, posix, resolve as resolvePath } from 'path'
import { gateway } from '../../infra/config.js'
import { handoffsDirOf } from '../../infra/state-dir.js'
import { hosts } from '../../infra/host/pool.js'
import type { HostName } from '../../shared/host-protocol.js'
import { safeSend } from '../../infra/util.js'
import { declaredEngineOf, sessionSpecialist, withThreadLock } from '../../sessions/specialists.js'
import { registry, threadRegistry } from '../../sessions/registry.js'
import { repointChildren } from '../../sessions/lineage.js'
import type { SessionInfo, SpawnOpts, SpawnResult } from '../../sessions/registry.js'
import type { SessionEnd } from '../parent-notice.js'
import { transport } from '../../sessions/bridge-transport.js'
import { engineProfile } from '../../shared/engines/index.js'
import { formatContextPercent, type ProviderId } from '../../engines/engine-adapter.js'
import { successorEligibilityRefusal } from '../placement.js'
import { readHandoffTemplate } from '../handoff-templates.js'
import { carryOver, predecessorOf, READ_ONLY_DISALLOWED_TOOLS } from './channel.js'
import { preHandoffRefusal, sessionDir, type PreHandoffAnswer } from '../../infra/hooks.js'
import { parseContextPct, recordHandoffAsked, recordHandoffFailed, recordHandoffFinished, recordHandoffRefusal, recordHandoffStarted, type HandoffSubject, type HandoffTrigger } from '../../infra/handoff-log.js'
import { killSession, restoreIfNotStarted } from './kill.js'
import { doSpawnSession } from './spawn.js'
import { nowDate, nowMs } from '../../shared/clock.js'

/** Identity and current context % for a worker's handoff-log entry (no message or letter text). */
export function handoffSubjectOf(info: SessionInfo, contextPct?: number | null): HandoffSubject {
  let pct: number | null = contextPct !== undefined ? contextPct : null
  if (contextPct === undefined && typeof info.adapter?.usage === 'function') {
    try { pct = parseContextPct(formatContextPercent(info.adapter, info)) } catch { pct = null }
  }
  return { session: info.tmuxName, sessionId: info.sessionId, threadId: info.threadId, engine: info.engine, contextPct: pct }
}

/** Record a pre-handoff check refusal in handoffs.jsonl and return the error message for the session. */
export function onHandoffRefused(info: SessionInfo, answer: Exclude<PreHandoffAnswer, { ok: true }>): string {
  recordHandoffRefusal(handoffSubjectOf(info), answer)
  return preHandoffRefusal(answer)
}

/** Record that a worker passed the pre-handoff check and is now handing off; returns its note fate and handoff record id. */
export function beginWorkerHandoff(info: SessionInfo, artifact: string): { fate: HandoffNoteFate; recordId: string } {
  const recordId = recordHandoffStarted(handoffSubjectOf(info))
  return { fate: handoffNoteFate(info, artifact), recordId }
}

/** Same file, however each side spelled it (/var vs /private/var). Remote hosts compare normalized POSIX absolute paths without local realpathSync/resolve. */
function sameLetter(a: string, b: string, host?: HostName): boolean {
  if (host && host !== hosts.localName) {
    return posix.isAbsolute(a) && posix.isAbsolute(b)
      && posix.normalize(a).replace(/\/+$/, '') === posix.normalize(b).replace(/\/+$/, '')
  }
  const canon = (p: string) => { try { return realpathSync(p) } catch { return resolvePath(p) } }
  return a === b || canon(a) === canon(b)
}

/** What happens to `handoff: <note>`'s note for this letter, with the data each outcome needs. */
export type HandoffNoteFate =
  | { kind: 'none' }
  | { kind: 'carried'; text: string }        // the successor of this letter gets the note
  | { kind: 'dropped'; requested: string }   // the session wrote another letter than the one the request named

export function handoffNoteFate(info: SessionInfo, artifact: string): HandoffNoteFate {
  const note = info.handoffNote
  if (!note) return { kind: 'none' }
  return sameLetter(note.artifact, artifact, hosts.nameOf(info)) ? { kind: 'carried', text: note.text } : { kind: 'dropped', requested: note.artifact }
}


function withoutReadOnly(tools: string[] | undefined): string[] | undefined {
  const rest = tools?.filter(t => !READ_ONLY_DISALLOWED_TOOLS.includes(t))
  return rest?.length ? rest : undefined
}

/**
 * The model and engine of a session's successor: what `handoff <model>` typed, else (a specialist's session) the specialist's `model` and its
 * engine as hydra.toml gives them now, else the predecessor's own. The predecessor's model rides along only on the engine it was made for.
 * A running session is never touched by an edit: this is where the edit reaches it.
 */
function successorSelection(info: SessionInfo): { model?: string; engine: ProviderId; configuredBy?: string } {
  const typed = info.handoffSelection
  if (typed) return typed
  const own = { model: info.sessionMetadata?.model, engine: info.engine }
  const found = sessionSpecialist(info)
  const declared = found?.specialist
  if (!found || (!declared?.model && !declared?.engine)) return own
  const engine = declaredEngineOf(declared) ?? own.engine
  return { model: declared.model ?? (engine === own.engine ? own.model : undefined), engine, configuredBy: found.id }
}

/** Spawn opts for the successor: same thread/label/worktree and carried deliverables; model+engine from `successorSelection`. */
export function handoffSpawnOpts(info: SessionInfo, artifact: string): SpawnOpts {
  const { model, engine } = successorSelection(info)
  const host = hosts.nameOf(info)
  const isLocal = host === hosts.localName
  const predecessor = predecessorOf(info)
  const fate = handoffNoteFate(info, artifact)
  const reuseWorktree = info.worktree
  return {
    existingThreadId: info.threadId,
    sessionType: info.sessionType,
    handedOffFrom: info.tmuxName,
    handoffFromClaudeSessionId: engineProfile(info.engine).recordsClaudeSessionId ? info.claudeSessionId : undefined,
    ...(predecessor && { predecessor }),
    artifact,
    // Only for the letter that request asked for: an abandoned request's note must not reach a later handoff.
    ...(fate.kind === 'carried' && { handoffNote: fate.text }),
    model,
    engine,
    host,
    inheritedLabel: info.label,
    // An ephemeral session's successor ends the same way, and is told it may post [done] (withDoneNotice).
    ...(info.ephemeral && { ephemeral: true, idleTtlMs: info.idleTtlMs }),
    // killSession deletes the record, so the spawn can't snapshot these itself (same as recovery.ts)
    // The successor is the same session continuing, so it answers to the same parent.
    // A resume keeps read_only; a handoff successor starts without it (the documented contract). Other blocked tools stay.
    // Its predecessor is the session it replaces (`predecessorOf`, above), never that session's own predecessor.
    carryOver: { ...carryOver(info), predecessor: undefined, disallowedTools: withoutReadOnly(info.disallowedTools) },
    ...(reuseWorktree && { preserveWorktree: true, reuseWorktree }),
    // The successor starts where its predecessor launched (a specialist's workdir, a fork's source dir), while
    // that folder is still there (on remote hosts, skip local existsSync); a kept worktree wins.
    ...(info.launchCwd && (!isLocal || existsSync(info.launchCwd)) && { cwd: info.launchCwd }),
  }
}

// Injectable for tests (like recoveryDeps): the real ones kill tmux and spawn sessions.
export const handoffIO = { killSession: (i: SessionInfo, r: string, o: { skipWorktreeDestroy: boolean; keepWatches: boolean; ended: SessionEnd }) => killSession(i, r, o), doSpawnSession: (t: string, c?: string, m?: string, o?: SpawnOpts) => doSpawnSession(t, c, m, o) }

/**
 * Replace a live session with a fresh one in the same thread, seeded from a
 * handoff file the old session wrote. The kill reason 'handed off' is not a
 * human Kill, so the on-kill retro skips it. PR watches move to the successor.
 * Holds the thread's target lock from kill to spawn, so no revive slips into the gap.
 */
export async function handOff(info: SessionInfo, artifact: string, recordId?: string): Promise<SpawnResult> {
  return withThreadLock(info.threadId, async () => {
    try {
      // A second handoff of the same session waited behind the first, which has since replaced it.
      if (registry.get(info.sessionId) !== info) throw new Error(`${info.tmuxName} is already handing off (or gone)`)
      const opts = handoffSpawnOpts(info, artifact)
      // Before the old session ends: a successor that cannot start would leave the thread with nothing.
      const refusal = successorEligibilityRefusal(opts.host ?? hosts.nameOf(info), opts.engine, opts.model)
      if (refusal) throw new HandoffNotStarted(refusal, successorSelection(info).configuredBy)
      await handoffIO.killSession(info, 'handed off', { skipWorktreeDestroy: true, keepWatches: true, ended: 'handed off' })
      const r = await restoreIfNotStarted(info, () => handoffIO.doSpawnSession(info.topic, undefined, undefined, opts), 'handoff')
      repointChildren(info, r.sessionId)  // its children now answer to the successor
      if (recordId) recordHandoffFinished(recordId)
      return r
    } catch (err) {
      if (recordId) recordHandoffFailed(recordId, err)
      throw err
    }
  })
}

/** The handoff was refused before anything was ended: the session is alive. Thrown only by handOff's check, ahead of the kill; a failure after it is never this. */
export class HandoffNotStarted extends Error {
  /** The specialist whose `[specialists.<id>]` model or engine chose the successor, when the refusal is about what hydra.toml says (not a model typed with `handoff`). */
  constructor(message: string, readonly configuredBy?: string) { super(message) }
}

/**
 * What a handoff that failed after the session was told it was handing off says, to the thread and the session. Not started (the successor's program is
 * missing): nothing was ended, the session is alive and is told to carry on, and a model typed with `handoff` that cannot start is forgotten (one from hydra.toml is not: the report says where it comes from). Any other failure
 * left the session ended or broken: the thread is told how to recover from the letter.
 */
export function reportHandoffFailure(info: SessionInfo, letter: string, err: unknown): Promise<unknown> {
  if (!(err instanceof HandoffNotStarted)) {
    return safeSend(info.threadId, `⚠️ handoff from \`${info.tmuxName}\` failed: ${err instanceof Error ? err.message : err}\nRecover: type \`respawn\`, then tell it to read \`${letter}\` and continue from its Next action.`)
  }
  info.handoffSelection = undefined
  info.handoffNote = undefined
  // A typed model is forgotten, so the next plain handoff is not refused for it. A configured one is not: it is hydra.toml's, and says so.
  const why = err.configuredBy ? `${err.message} That model comes from [specialists.${err.configuredBy}] in hydra.toml, so a plain handoff is refused the same way until it is fixed there.` : err.message
  transport.sendOrQueue(info.sessionId, { type: 'notification', content: `[system] The handoff did not happen, and you are still running: ${why} Carry on with your work.`, meta: { chat_id: info.threadId, message_id: '', user: 'system', user_id: 'system', ts: nowDate().toISOString() } })
  return safeSend(info.threadId, `⚠️ handoff from \`${info.tmuxName}\` was refused, and nothing was ended: ${why}\n\`${info.tmuxName}\` is still running. Type \`handoff <another model>\`, or let it carry on.`)
}

/**
 * kill_and_respawn's departing step, in place of a letter: mark the session's conversation as never to be continued (on disk, before
 * anything ends it, so a daemon restart mid-swap cannot resume it), then end the session as a handoff ends one. False, with nothing
 * ended: there was no history entry to mark. Not deliberate: its
 * PR watches, the messages held for its specialist and its bound conversations stay with the thread for the fresh session. A fresh
 * start continues no worktree, so a clean one goes (one with work at risk is kept, as on any kill). The caller holds the thread's lock.
 */
export async function endForFreshStart(info: SessionInfo): Promise<boolean> {
  // Fail closed: with no entry to mark, a later revive could find an older, unmarked one; nothing is ended.
  if (!threadRegistry.markRestartedFresh(info.threadId, info.sessionId)) return false
  // The thread stops pointing at it first: a message arriving while the kill runs finds nobody home (and is held for the specialist),
  // instead of landing in a conversation that will never be continued. Put back if the kill throws with the thread still unclaimed.
  const mapped = registry.getByThread(info.threadId) === info.sessionId
  if (mapped) registry.deleteThread(info.threadId)
  try {
    await handoffIO.killSession(info, 'restarting fresh: handoff_protocol = "kill_and_respawn" starts a new session here from the kickoff, with no letter', { skipWorktreeDestroy: false, keepWatches: true, ended: 'handed off' })
  } catch (err) {
    if (mapped && registry.get(info.sessionId) === info && registry.getByThread(info.threadId) === undefined) registry.setThread(info.threadId, info.sessionId)
    throw err
  }
  return true
}

/**
 * Appended to automatic handoff asks and converge nudges: a finished session that never set a phase can mark itself
 * complete instead of writing a letter and spawning an idle successor. Never sent on an operator-typed `handoff`.
 */
export const FINISHED_SESSION_ESCAPE =
  'If your work is finished and nothing is pending (no open asks, no report owed), call set_progress with phase "complete" (where it takes now and items: now null and every item on "done") and stop — do not write a letter or hand off.'

export function handoffRequest(artifact: string, requester: string | undefined, note?: string): string {
  return [
    requester ? `[system] ${requester} asked you to hand off this thread to a fresh session.` : `[system] hydra is handing this thread off to a fresh session automatically.`,
    ...(note ? [`Their note for the next session: "${note}". Carry it into Next action.`] : []),
    `Write ${artifact} with these sections: Goal; Non-goals (what is explicitly out of scope); State (branch, last commit, current step);`,
    `Decisions & constraints (including rejected ideas); Open questions for ${requester ?? 'the user'}; Next action.`,
    `Then call the handoff tool with path="${artifact}". Do nothing else after that.`,
  ].join(' ')
}

/**
 * Ask the live session to write its state and hand off; returns the path it is asked to write. `msgId` is the
 * command message to react and reply to; absent for a daemon-started handoff, which also has no `requester` and no
 * `options`: only the `handoff` command writes the model choice and note, so an automatic ask keeps a pending one. If the automatic letter is the one that lands, `handoffNoteFate` reports the note as not carried.
 */
export function requestHandoff(info: SessionInfo, { channelId, msgId, threadId, requester, options, trigger, contextPct, retry }: { channelId: string; msgId?: string; threadId: string; requester?: string; options?: { selection?: { model: string; engine: ProviderId }; note?: string }; trigger?: HandoffTrigger; contextPct?: number | null; retry?: boolean }): string {
  const { selection, note } = options ?? {}
  const host = hosts.of(info)
  const baseStateDir = host.stateDir()
  if (!baseStateDir) {
    throw new Error(`cannot start handoff for ${info.tmuxName}: remote host ${hosts.nameOf(info)} has no known state dir yet`)
  }
  const handoffsDir = handoffsDirOf(baseStateDir)
  const artifact = join(handoffsDir, `${info.tmuxName}-${nowMs()}.md`)
  if (host === hosts.local) mkdirSync(handoffsDir, { recursive: true })
  info.handoffArtifact = artifact
  if (options) {
    info.handoffSelection = selection
    info.handoffNote = note ? { text: note, artifact } : undefined
  }
  if (!retry) {
    recordHandoffAsked({ ...handoffSubjectOf(info, contextPct), protocol: 'letter', trigger: trigger ?? (requester ? 'manual' : 'auto-full') })
  }
  const vars = {
    artifact, session: info.tmuxName, requester: requester ?? 'hydra', model: selection?.model ?? '', note: note ?? '',
    cwd: sessionDir(info) ?? '', worktree: info.worktree?.path ?? '', branch: info.worktree?.branch ?? '', label: info.label ?? '',
  }
  const body = readHandoffTemplate('departing', vars) ?? handoffRequest(artifact, requester, note)
  transport.sendOrQueue(info.sessionId, {
    type: 'notification',
    content: requester ? body : `${body}\n${FINISHED_SESSION_ESCAPE}`,
    meta: { chat_id: threadId, message_id: msgId ?? '', user: 'system', user_id: 'system', ts: nowDate().toISOString() },
  })
  if (msgId) void gateway.react(channelId, msgId, '🤝').catch(() => {})
  // A kill mid-handoff loses whatever the session has not yet written down, so look before killing.
  const notice = readHandoffTemplate('notice', vars)
    ?? `_Asked \`${info.tmuxName}\` to write \`${artifact}\` and hand off. If nothing happens in a few minutes, \`peek\` it before you \`kill\` and \`respawn\`._`
  // Echoed under any notice, local or built-in, so a note that didn't parse can't look like one that did.
  // Whether it reached the successor is said when the handoff lands. Mentions are defused: an echo must not ping.
  const confirmed = note ? `${notice}\n> Note to pass on: ${defuseAt(note).replace(/\n/g, '\n> ')}` : notice
  // safeSend: a local notice can run past the platform's length limit; chunk it and log failures.
  void safeSend(channelId, confirmed, msgId ? { replyTo: msgId } : undefined)
  return artifact
}
