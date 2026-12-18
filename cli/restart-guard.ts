import { randomUUID } from 'crypto'
import { readFileSync } from 'fs'
import { join } from 'path'
import { sendRequest } from './helpers.js'
import { guestsRefusal, restartRefusal, type GuestHeld, type RunInProgress } from '../shared/run-in-progress.js'

/** What the live daemon says is running. `reported: false`: it answers, but has no word on runs (a build from before runs were kept). `undefined`: it is there and would not answer. */
type Reply = { reported: true; runs: RunInProgress[] } | { reported: false }

/** No daemon there (no socket, or nothing listening) has no run a restart could cut: `reported: true` with none. */
async function ask(sockPath: string): Promise<Reply | undefined> {
  try {
    const response = await sendRequest(sockPath, { type: 'cli', command: 'health', id: randomUUID(), params: {} })
    if (!response.ok) return undefined
    const runs = (response.data as { runs?: unknown }).runs
    return Array.isArray(runs) ? { reported: true, runs: runs as RunInProgress[] } : { reported: false }
  } catch (err) {
    return /ENOENT|ECONNREFUSED/.test(String(err)) ? { reported: true, runs: [] } : undefined
  }
}

/** The guest sessions the state dir records: what an older daemon, which keeps no run files, would have ended at its restart. */
function guestsHeld(stateDir: string): GuestHeld[] {
  try {
    const records = JSON.parse(readFileSync(join(stateDir, 'sessions.json'), 'utf8')) as Array<{ sessionType?: string; isJoinMember?: boolean; tmuxName?: string; threadId?: string; deadAt?: number }>
    return records.filter(r => (r.sessionType === 'thread_guest' || r.isJoinMember) && !r.deadAt).map(r => ({ name: r.tmuxName ?? '?', thread: r.threadId ?? '?' }))
  } catch { return [] }
}

/** The refusal `hydra restart` prints when a run would be cut (or the daemon will not say); undefined when it may go on. */
export async function restartRefusedBy(platform: string, sockPath: string, stateDir: string): Promise<string | undefined> {
  const reply = await ask(sockPath)
  if (!reply) return `refusing to restart: the daemon is up but did not say whether a run is in progress. To restart anyway: hydra restart ${platform} --force`
  if (reply.reported) return reply.runs.length ? restartRefusal(platform, reply.runs) : undefined
  const guests = guestsHeld(stateDir)
  return guests.length ? guestsRefusal(platform, guests) : undefined
}
