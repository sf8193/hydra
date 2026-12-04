// `hydra deliver`: a message to a target (`main`, `specialist:<name>`, `thread:<id>`, or a session by --session/--thread/--specialist), or, with
// `--to slack:[<app>:]<channel>:<thread root ts>`, a keyed post into that Slack thread (the operator's; connectors/slack/operator-post.ts).
// The daemon decides every refusal (app/cli-handler.ts); this reads the flags, the message file, and what an unanswered request means.
import { readFileSync } from 'fs'
import { resolve } from 'path'
import { randomUUID } from 'crypto'
import { printResponse, sendRequest, SPAWNING_REQUEST_TIMEOUT_MS } from './helpers.js'
import { EX_TEMPFAIL } from '../shared/exit-codes.js'
import { namesConversation } from '../shared/slack-conversation.js'
import { parseIdempotencyTtl, PICTURE_WAITS_TOTAL_MS, SLACK_UPLOAD_BACKSTOP_MS } from '../shared/constants.js'
import type { CLIDeliverParams, CLIResponse } from '../shared/cli-protocol.js'

export type DeliverFlags = {
  to?: string; thread?: string; session?: string; specialist?: string
  message?: string; messageFile?: string; initiator?: string
  idempotencyKey?: string; idempotencyTtl?: string; conversation?: string; sessionName?: string; bind?: string
  queue: boolean; revive: boolean
  /** `--file`, repeated, each made absolute here: the daemon reads it from its own directory. */
  files: string[]
}

/** The flags after `deliver`. A flag it does not know is passed over, as it always was; a value flag at the end with no value is dropped, except those the daemon must see given empty (and refuses). */
export function deliverFlags(args: string[]): DeliverFlags {
  const f: DeliverFlags = { queue: false, revive: false, files: [] }
  const value: Record<string, Exclude<keyof DeliverFlags, 'queue' | 'revive' | 'files'>> = {
    '--to': 'to', '--thread': 'thread', '--session': 'session', '--specialist': 'specialist', '--message': 'message', '--message-file': 'messageFile',
    '--initiator': 'initiator', '--idempotency-key': 'idempotencyKey', '--session-name': 'sessionName',
  }
  // Given with no value: refused by the daemon (or by the checks below), never silently dropped.
  const valueOrEmpty: Record<string, 'idempotencyTtl' | 'conversation' | 'bind'> = { '--idempotency-ttl': 'idempotencyTtl', '--conversation': 'conversation', '--bind': 'bind' }
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!
    if (value[a] && i + 1 < args.length) f[value[a]] = args[++i]
    else if (valueOrEmpty[a]) f[valueOrEmpty[a]] = args[++i] ?? ''
    else if (a === '--file' && i + 1 < args.length) f.files.push(resolve(args[++i]!))
    else if (a === '--queue') f.queue = true
    else if (a === '--revive') f.revive = true
  }
  return f
}

/** One request the daemon is sent, and how long to wait for its answer; or why it is not sent. `read` reads `--message-file`. */
export function deliverRequest(f: DeliverFlags, read: (path: string) => string = p => readFileSync(p, 'utf8')): { params: CLIDeliverParams; timeoutMs?: number; toConversation: boolean } | { error: string } {
  if (f.message !== undefined && f.messageFile !== undefined) return { error: '--message and --message-file: give one' }
  let message = f.message
  if (f.messageFile !== undefined) {
    try { message = read(f.messageFile) } catch (err) { return { error: `cannot read --message-file ${f.messageFile}: ${err instanceof Error ? err.message : String(err)}` } }
  }
  if (!message) return { error: '--message or --message-file is required' }
  if (!f.to && !f.thread && !f.session && !f.specialist) return { error: '--to, --session, --thread or --specialist is required' }
  if (f.idempotencyTtl !== undefined && (!f.idempotencyKey || parseIdempotencyTtl(f.idempotencyTtl) === null)) {
    return { error: f.idempotencyKey ? `--idempotency-ttl "${f.idempotencyTtl}" must be a duration like 90m, 12h or 2d, at most 7d` : '--idempotency-ttl needs --idempotency-key' }
  }
  const toConversation = !!f.to && namesConversation(f.to)
  const params: CLIDeliverParams = {
    ...(f.to && { to: f.to }),
    ...(f.thread && { thread: f.thread }),
    ...(f.session && { session: f.session }),
    ...(f.specialist && { specialist: f.specialist }),
    message,
    initiator: f.initiator ?? process.env.USER ?? 'unknown',
    ...(f.idempotencyKey && { idempotencyKey: f.idempotencyKey }),
    ...(f.idempotencyTtl !== undefined && { idempotencyTtl: f.idempotencyTtl }),
    ...(f.conversation !== undefined && { conversation: f.conversation }),
    ...(f.sessionName !== undefined && { sessionName: f.sessionName }),
    ...(f.queue && { queue: true }),
    ...(f.revive && { revive: true }),
    ...(f.files.length && { files: f.files }),
    ...(f.bind !== undefined && { bind: f.bind }),
  }
  const timeoutMs = toConversation ? postTimeoutMs(f.files.length, f.bind !== undefined) : f.to || f.specialist || f.revive ? SPAWNING_REQUEST_TIMEOUT_MS : undefined
  return { params, ...(timeoutMs && { timeoutMs }), toConversation }
}

/**
 * A post's read and post, with room; then each picture's upload, which can take up to SLACK_UPLOAD_BACKSTOP_MS, and the waits for Slack to read them; then a bind's notice (two Slack
 * posts at most, each up to 35 s), when it binds to a session's thread.
 */
export const postTimeoutMs = (files: number, bind = false): number => 120_000 + files * SLACK_UPLOAD_BACKSTOP_MS + (files ? PICTURE_WAITS_TOTAL_MS : 0) + (bind ? 70_000 : 0)

/**
 * Sends a deliver request. To a session, a request that gets no answer throws (the CLI's `fatal:`, exit 1). To a Slack conversation, it returns the
 * exit code instead, having said why: 1 when the request never went (no daemon to connect to: nothing was posted), else 75 (EX_TEMPFAIL): sent, with
 * no answer, so the daemon may still post it, and a retry with the same key finds it.
 */
export async function sendDeliver(socketPath: string, r: { params: CLIDeliverParams; timeoutMs?: number; toConversation: boolean }): Promise<CLIResponse | number> {
  const request = { type: 'cli' as const, command: 'deliver' as const, id: randomUUID(), params: r.params }
  if (!r.toConversation) return sendRequest(socketPath, request, r.timeoutMs)
  try { return await sendRequest(socketPath, request, r.timeoutMs) } catch (err) {
    const why = err instanceof Error ? err.message : String(err)
    if (/ENOENT|ECONNREFUSED/.test(why)) { console.error(`error: nothing was posted: the daemon could not be reached (${why})`); return 1 }
    console.error(`error: not confirmed: no answer from the daemon (${why}), and Slack may have posted it; a retry with the same key finds it once Slack has it (wait a minute to be sure)`)
    return EX_TEMPFAIL
  }
}

/** `hydra deliver <flags>`: the exit code. Text mode exits with the daemon's code; --json prints the answer and exits 0 whenever the daemon answers. */
export async function deliverCommand(args: string[], socketPath: string, json: boolean): Promise<number> {
  const r = deliverRequest(deliverFlags(args))
  if ('error' in r) { console.error(`error: ${r.error}`); return 1 }
  const response = await sendDeliver(socketPath, r)
  if (typeof response === 'number') return response
  printResponse(response, json)
  return 0
}
