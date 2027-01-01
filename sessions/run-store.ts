/**
 * Protocol runs on disk. A run (a review, a build…) lives in the daemon's memory; this is what lets the next daemon pick it up:
 * one file per run in `<state dir>/runs/`, written as the run takes each step and removed when it ends (app/protocol/persist.ts
 * is the writer, app/protocol/resume.ts the reader at boot). The registry reads the participants only, to leave a run's live guest
 * running through boot instead of ending it as an orphan.
 *
 * Plain JSON, no run types: this layer knows the shape of the file and nothing of protocols.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync } from 'fs'
import { join } from 'path'
import { STATE_DIR, STATE_WRITABLE } from '../infra/config.js'
import { tmuxSync } from '../infra/tmux.js'
import { exactTarget } from '../infra/tmux-target.js'
import { atomicWriteFileSync } from '../infra/util.js'
import { LOCAL_HOST, type HostName } from '../shared/host-protocol.js'

export const RUN_FILE_VERSION = 1

/** One non-owner participant as the run knew it. `claudeSessionId`: what a resume continues when its session is gone. */
export type RunParticipantRecord = { role: string; sessionId: string; claudeSessionId?: string; host?: HostName }

export type RunRecord = {
  v: typeof RUN_FILE_VERSION
  id: string
  /** The protocol's name (`review`): the next daemon looks it up to rebuild the run. */
  protocol: string
  threadId: string
  ownerSessionId: string
  starterSessionId?: string
  starterName?: string
  approvedBy?: string
  replyFrom?: string
  phase: string
  currentRound: number
  rounds: number
  startedAt: number
  phaseStartedAt: number
  extensions: number
  resumeAttempts?: number
  enteredFallback?: boolean
  begun?: boolean
  /** A non-owner died in a phase with no fallback: the role whose fallback waits for the next phase that has one. */
  pendingFallback?: string
  /** The helpers the turn holder spawned in this phase (session id → what hydra recorded of it). */
  children?: Array<[string, Record<string, unknown>]>
  params: Record<string, unknown>
  /** Every participant, the owner included. */
  participants: RunParticipantRecord[]
  decisions: Array<{ phase: string; role: string; value: string; because: string; context?: string }>
  strike: boolean
  stayInThread?: string[]
  messageIds: string[]
  statusHistory: string[]
  posts?: RunPost[]
  preludeBrief?: string
  preludeBriefVersion?: number
  repliesBeforeBrief?: number
  operatorReplies?: string[]
  starterNotedAt?: number
  summary?: string
  savedAt: number
}

/** A post hydra made for a run, kept on web (app/protocol/run-posts.ts). `from` absent: hydra's own line. */
export type RunPost = { id: string; at: string; from?: import('../shared/chat-entry.js').ChatAuthor; text: string }

const runsDir = () => join(STATE_DIR, 'runs')
const fileOf = (id: string) => join(runsDir(), `${id}.json`)

/** A run id comes from `crypto.randomUUID()`; anything else is not a name this store writes or reads. */
const ID = /^[0-9a-f-]{8,64}$/i

export function writeRunRecord(record: RunRecord): void {
  if (!STATE_WRITABLE || !ID.test(record.id)) return
  mkdirSync(runsDir(), { recursive: true })
  atomicWriteFileSync(fileOf(record.id), JSON.stringify(record) + '\n')
}

export function removeRunRecord(id: string): void {
  if (!STATE_WRITABLE || !ID.test(id)) return
  try { unlinkSync(fileOf(id)) } catch (err) { if ((err as NodeJS.ErrnoException).code !== 'ENOENT') process.stderr.write(`daemon: run file ${id} not removed: ${err}\n`) }
}

/** The run files in the state dir: those this build can read (oldest run first), and the names of those it cannot (damaged, or from a later format). */
function scanRuns(): { records: RunRecord[]; unreadable: string[] } {
  const records: RunRecord[] = [], unreadable: string[] = []
  if (!existsSync(runsDir())) return { records, unreadable }
  for (const name of readdirSync(runsDir()).filter(n => n.endsWith('.json'))) {
    try {
      const rec = JSON.parse(readFileSync(join(runsDir(), name), 'utf8')) as RunRecord
      if (rec.v !== RUN_FILE_VERSION || !ID.test(rec.id) || !Array.isArray(rec.participants)) throw new Error('not a run file of this version')
      records.push(rec)
    } catch (err) {
      unreadable.push(name)
      process.stderr.write(`daemon: run file ${name} skipped: ${err instanceof Error ? err.message : err}\n`)
    }
  }
  return { records: records.sort((a, b) => a.startedAt - b.startedAt), unreadable }
}

/** Every run file this build can read, oldest first. A file it cannot is named in the log and left where it is (see `hasUnreadableRunFiles`). */
export const readRunRecords = (): RunRecord[] => scanRuns().records

/** Some run file could not be read: a guest no readable file names may be the one it names. */
export const hasUnreadableRunFiles = (): boolean => scanRuns().unreadable.length > 0

/** Moves each unreadable run file to `<name>.bad`, once its guests are handled: left in place it would spare and end unrelated guests at every later boot. Returns the names. */
export function setAsideUnreadableRunFiles(): string[] {
  const { unreadable } = scanRuns()
  if (!STATE_WRITABLE) return []
  return unreadable.filter(name => { try { renameSync(join(runsDir(), name), join(runsDir(), `${name}.bad`)); return true } catch { return false } })
}

/** The guests sessions.json held at this boot that a run file names, with the Claude session id their record held. */
const guestsAtBoot = new Map<string, string | undefined>()

/** The Claude session id the registry's record held at boot for a run's guest: what a resume continues (the run file may hold an older one). */
export const savedClaudeId = (sessionId: string): string | undefined => guestsAtBoot.get(sessionId)

/** A run's guest that sessions.json held at this boot. One it did not hold was ended after the run was saved (by a hydra rolled back in between, or by a kill): the run is over. */
export const heldAtBoot = (sessionId: string): boolean => guestsAtBoot.has(sessionId)

/** Remote orphan guests whose kill was deferred during synchronous boot load until their host connects. */
export type PendingRemoteGuestKill = { tmuxName: string; host: HostName }
const pendingKillsFile = () => join(STATE_DIR, 'pending-remote-guest-kills.json')
let pendingKillsLoaded = false
const pendingRemoteGuestKills: PendingRemoteGuestKill[] = []

function pushIfMissing(kill: PendingRemoteGuestKill): boolean {
  if (pendingRemoteGuestKills.some(x => x.host === kill.host && x.tmuxName === kill.tmuxName)) return false
  pendingRemoteGuestKills.push(kill)
  return true
}

function loadPendingRemoteGuestKills(): void {
  if (pendingKillsLoaded) return
  pendingKillsLoaded = true
  try {
    const raw = JSON.parse(readFileSync(pendingKillsFile(), 'utf8')) as PendingRemoteGuestKill[]
    if (Array.isArray(raw)) {
      for (const g of raw) {
        if (g && typeof g.tmuxName === 'string' && typeof g.host === 'string') pushIfMissing(g)
      }
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') process.stderr.write(`daemon: pending remote guest kills load failed: ${err}\n`)
  }
}

function savePendingRemoteGuestKills(): void {
  if (!STATE_WRITABLE) return
  try {
    if (pendingRemoteGuestKills.length === 0) unlinkSync(pendingKillsFile())
    else { mkdirSync(STATE_DIR, { recursive: true }); atomicWriteFileSync(pendingKillsFile(), JSON.stringify(pendingRemoteGuestKills) + '\n') }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') process.stderr.write(`daemon: pending remote guest kills save failed: ${err}\n`)
  }
}

export function requeueRemoteGuestKill(kill: PendingRemoteGuestKill): void {
  loadPendingRemoteGuestKills()
  if (pushIfMissing(kill)) savePendingRemoteGuestKills()
}

/** Returns and clears queued orphan guest kills waiting on `host`. */
export function takePendingRemoteGuestKills(host: HostName): PendingRemoteGuestKill[] {
  loadPendingRemoteGuestKills()
  const due: PendingRemoteGuestKill[] = []
  for (let i = pendingRemoteGuestKills.length - 1; i >= 0; i--) {
    if (pendingRemoteGuestKills[i]!.host === host) due.push(...pendingRemoteGuestKills.splice(i, 1))
  }
  if (due.length > 0) savePendingRemoteGuestKills()
  return due.reverse()
}

/**
 * Whether a guest in sessions.json keeps running through boot: one a run file names, on a tmux that is not gone; or, while some run
 * file cannot be read, any guest still running (resume.ts ends it in the open once it knows no run claims it). Any other is ended here
 * (its tmux killed locally, or persisted & queued for async `hosts.of(g).stop` on remote hosts). Only the state's owner kills.
 */
export function keepGuest(info: { sessionId: string; tmuxName: string; claudeSessionId?: string; host?: HostName }, tmuxGone: boolean): boolean {
  const { records, unreadable } = scanRuns()
  const mine = records.some(r => r.participants.some(p => p.sessionId === info.sessionId && p.sessionId !== r.ownerSessionId))
  if (mine) guestsAtBoot.set(info.sessionId, info.claudeSessionId)
  if ((mine || unreadable.length > 0) && !tmuxGone) return true
  if (info.host && info.host !== LOCAL_HOST) {
    if (STATE_WRITABLE) requeueRemoteGuestKill({ tmuxName: info.tmuxName, host: info.host })
    return false
  }
  // Raw on purpose: this runs inside the registry's synchronous boot load (its rewrite is open as #1189), where no host call can be awaited.
  if (STATE_WRITABLE) try { tmuxSync(['kill-session', '-t', exactTarget(info.tmuxName)]) } catch {}
  return false
}

/** The sessions a run file names as non-owner participants. */
export function guestsClaimedByRuns(): Set<string> {
  const claimed = new Set<string>()
  for (const rec of readRunRecords()) for (const p of rec.participants) if (p.sessionId !== rec.ownerSessionId) claimed.add(p.sessionId)
  return claimed
}
