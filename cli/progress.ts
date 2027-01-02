// `hydra progress <platform>`: the calling session sets its own progress on the Home board from a script, with no model step. It reads one
// object on stdin (what set_progress takes: `now` and `items`, or a `progress`, bare or under that name) and sends it with the session's own identity (HYDRA_SESSION_ID and HYDRA_SESSION_TOKEN, which the
// session's shell and any script it runs inherit); the daemon applies it through the one writer set_progress uses (app/own-record.ts).
// Exit codes (docs/exit-codes.md): 0 set (an overview cut or with links dropped is stored, and the note is on stdout); 1 refused or unusable (including no daemon running for the platform) (the reason on stderr; the old progress is kept), or
// an overview refused whole while the rest was stored (stderr says which: `overview refused, ...` then `stored anyway: ...`; the board keeps its last overview); 75 the daemon did not
// answer (restarting or timed out: it may or may not have been applied, and progress is last-write-wins, so the script's next write is the retry).

import { randomUUID } from 'crypto'
import { readFileSync } from 'fs'
import { sendRequest } from './helpers.js'
import { EX_TEMPFAIL } from '../shared/exit-codes.js'
import { GATEWAY_PLATFORMS, isChatPlatform } from '../shared/gateways/index.js'

/** Far above the largest progress hydra keeps (24 items, each field a few hundred characters): a bound on what a script can hand the daemon. */
export const MAX_PROGRESS_BYTES = 256 * 1024

export const PROGRESS_USAGE = `usage: hydra progress <${GATEWAY_PLATFORMS.join('|')}>   (one progress object as JSON on stdin: {"in_flight": "...", "next": "...", "needs_you": [], "holder": "me"}, or {"now": "...", "items": []}, as set_progress takes it)`

/** What the confined launches' sandbox does to this command, said plainly: they cannot reach the daemon's socket, and nothing here widens that. */
const CONFINED_WHY = 'this session is restricted or write-confined, so it cannot reach the daemon\'s socket; use the set_progress tool (or a reply\'s progress) instead'

type Env = Record<string, string | undefined>

/** The one progress object on stdin, or why it is not one. `null` is an object the daemon refuses (it keeps what the session last said). */
export function parseProgressInput(text: string): { progress: unknown } | { error: string } {
  if (Buffer.byteLength(text) > MAX_PROGRESS_BYTES) return { error: `stdin is over ${MAX_PROGRESS_BYTES / 1024} KB: a progress is a few short lines (the overview holds at most 24 items)` }
  if (!text.trim()) return { error: 'no progress on stdin: send one JSON object, {"in_flight": "...", "next": "...", "needs_you": [], "holder": "me"} or {"now": "...", "items": []}' }
  try { return { progress: JSON.parse(text) } } catch (e) { return { error: `stdin is not JSON (${(e as Error).message})` } }
}

export type ProgressIO = {
  env: Env
  readStdin: () => string
  send: typeof sendRequest
}

export const progressIO: ProgressIO = { env: process.env, readStdin: () => readFileSync(0, 'utf8'), send: sendRequest }

/** `socket` throws when no daemon is there to talk to (it is down or restarting): that is the 75 below, not a refusal. */
export async function progressCommand(args: string[], socket: () => string, io: ProgressIO = progressIO): Promise<number> {
  const [platform, ...extra] = args
  if (!platform || extra.length || !isChatPlatform(platform)) { console.error(PROGRESS_USAGE); return 1 }
  const sessionId = io.env.HYDRA_SESSION_ID
  if (!sessionId || !io.env.HYDRA_SESSION_TOKEN) {
    console.error(`error: progress not changed: this is not a session's shell (HYDRA_SESSION_ID and HYDRA_SESSION_TOKEN are not both set). \`hydra progress\` sets the progress of the session that runs it`)
    return 1
  }
  const input = parseProgressInput(io.readStdin())
  if ('error' in input) { console.error(`error: progress not changed: ${input.error}`); return 1 }
  let sock: string
  try { sock = socket() } catch (err) {
    // No daemon is running for this platform: a retry cannot help until one is started (a daemon that is up but restarting has its socket, and is the 75 below).
    console.error(`error: progress not changed: no ${platform} daemon is running (${err instanceof Error ? err.message.split('\n')[0] : err}); start it, or name the platform whose daemon this session runs under`)
    return 1
  }
  let r
  try {
    r = await io.send(sock, { type: 'cli', command: 'progress', id: randomUUID(), params: { sessionId, progress: input.progress } })
  } catch (err) {
    const why = err instanceof Error ? err.message : String(err)
    if (io.env.HYDRA_RESTRICTED === '1' || io.env.HYDRA_WRITE_CONFINED === '1') { console.error(`error: progress not changed: ${CONFINED_WHY} (${why})`); return 1 }
    console.error(`error: not confirmed: the daemon did not answer (${why}), so the progress may or may not have been set; it is last-write-wins, so sending it again with your next write is safe`)
    return EX_TEMPFAIL
  }
  if (!r.ok) { console.error(`error: ${r.error}${/^unknown command: progress/.test(r.error ?? '') ? ' (this daemon predates `hydra progress`: restart it)' : ''}`); return 1 }
  console.log(typeof r.data === 'string' ? r.data : 'progress set, nothing posted')
  return 0
}
