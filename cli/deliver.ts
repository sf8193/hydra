// `hydra deliver`: a message to a target (`main`, `specialist:<name>`, `thread:<id>`, or a session by --session/--thread/--specialist), or, with
// `--to slack:[<app>:]<channel>:<thread root ts>`, a keyed post into that Slack thread (the operator's; connectors/slack/operator-post.ts).
// With `--at`, `--cancel` or `--held`, a held post: sent as the daemon's `held` command, which a daemon that predates it refuses, so a held post is
// never posted at once. The daemon decides every refusal it can see (app/cli-handler.ts); this reads the flags, refuses the ones a held post does
// not take (the `held` command has no field for them), reads the message file, and says what an unanswered request means.
import { readFileSync } from 'fs'
import { resolve } from 'path'
import { randomUUID } from 'crypto'
import { printResponse, sendRequest, SPAWNING_REQUEST_TIMEOUT_MS } from './helpers.js'
import { EX_TEMPFAIL } from '../shared/exit-codes.js'
import { namesConversation } from '../shared/slack-conversation.js'
import { parseIdempotencyTtl, PICTURE_WAITS_TOTAL_MS, SLACK_UPLOAD_BACKSTOP_MS } from '../shared/constants.js'
import type { CLIDeliverParams, CLIHeldParams, CLIResponse } from '../shared/cli-protocol.js'

export type DeliverFlags = {
  to?: string; thread?: string; session?: string; specialist?: string
  message?: string; messageFile?: string; initiator?: string
  idempotencyKey?: string; idempotencyTtl?: string; conversation?: string; sessionName?: string; bind?: string
  /** `--at` and `--not-after`: a held post's times (ISO, with a zone). `--cancel <key>` and `--held`: a held post cancelled, or the caller's listed. */
  at?: string; notAfter?: string; cancel?: string; held?: boolean
  /** `--broadcast`: a keyed post into a Slack thread is also sent to the channel. */
  broadcast?: boolean
  /** On/off flags given a value (`--broadcast=false`): refused, never read as on. */
  inlineOnOff?: string[]
  queue: boolean; revive: boolean
  /** `--file`, repeated, each made absolute here: the daemon reads it from its own directory. */
  files: string[]
}

/** The on/off flags: given alone, on; given a value (`--broadcast=false`), refused. */
const ON_OFF: Record<string, 'queue' | 'revive' | 'held' | 'broadcast'> = { '--queue': 'queue', '--revive': 'revive', '--held': 'held', '--broadcast': 'broadcast' }

/**
 * The flags after `deliver`. A flag it does not know is passed over, as it always was; a value flag at the end with no value is dropped, except
 * those the daemon must see given empty (and refuses). `--flag=value` reads as `--flag value`: passed over, `--at=<time>` would post at once.
 */
export function deliverFlags(given: string[]): DeliverFlags {
  const f: DeliverFlags = { queue: false, revive: false, files: [] }
  const value: Record<string, Exclude<keyof DeliverFlags, 'queue' | 'revive' | 'held' | 'broadcast' | 'files' | 'inlineOnOff'>> = {
    '--to': 'to', '--thread': 'thread', '--session': 'session', '--specialist': 'specialist', '--message': 'message', '--message-file': 'messageFile',
    '--initiator': 'initiator', '--idempotency-key': 'idempotencyKey', '--session-name': 'sessionName',
  }
  // Given with no value: refused by the daemon (or by the checks below), never silently dropped. A held post's flags among them: `--at` dropped
  // would post at once.
  const valueOrEmpty: Record<string, 'idempotencyTtl' | 'conversation' | 'bind' | 'at' | 'notAfter' | 'cancel'> = {
    '--idempotency-ttl': 'idempotencyTtl', '--conversation': 'conversation', '--bind': 'bind', '--at': 'at', '--not-after': 'notAfter', '--cancel': 'cancel',
  }
  for (let i = 0; i < given.length; i++) {
    // Split at its `=` only here, where a flag stands: a value (`--message "--x=y"`) is taken whole.
    const eq = /^--[^=]+=/.test(given[i]!) ? given[i]!.indexOf('=') : -1
    const a = eq < 0 ? given[i]! : given[i]!.slice(0, eq)
    const inline = eq < 0 ? undefined : given[i]!.slice(eq + 1)
    const has = inline !== undefined || i + 1 < given.length
    const next = () => inline ?? given[++i]
    if (value[a] && has) f[value[a]] = next()
    else if (valueOrEmpty[a]) f[valueOrEmpty[a]] = next() ?? ''
    else if (a === '--file' && has) f.files.push(resolve(next()!))
    else if (ON_OFF[a] && inline !== undefined) (f.inlineOnOff ??= []).push(given[i]!)
    else if (ON_OFF[a]) f[ON_OFF[a]] = true
  }
  return f
}

/** One request the daemon is sent, and how long to wait for its answer. */
export type DeliverRequest =
  | { command: 'deliver'; params: CLIDeliverParams; timeoutMs?: number; toConversation: boolean }
  | { command: 'held'; params: CLIHeldParams; timeoutMs?: number; toConversation: boolean }

/** The flags given, by name, for a refusal: those a held post's request has no field for. */
function given(f: DeliverFlags, allowed: readonly (keyof DeliverFlags)[]): string[] {
  const names: Partial<Record<keyof DeliverFlags, string>> = {
    to: '--to', thread: '--thread', session: '--session', specialist: '--specialist', message: '--message', messageFile: '--message-file',
    idempotencyKey: '--idempotency-key', idempotencyTtl: '--idempotency-ttl', conversation: '--conversation', sessionName: '--session-name', bind: '--bind',
    at: '--at', notAfter: '--not-after', cancel: '--cancel', held: '--held', broadcast: '--broadcast', queue: '--queue', revive: '--revive', files: '--file',
  }
  const set = (k: keyof DeliverFlags) => k === 'files' ? f.files.length > 0 : k === 'queue' || k === 'revive' || k === 'held' || k === 'broadcast' ? !!f[k] : f[k] !== undefined
  return (Object.keys(names) as (keyof DeliverFlags)[]).filter(k => !allowed.includes(k) && set(k)).map(k => names[k]!)
}

/** One request the daemon is sent, and how long to wait for its answer; or why it is not sent. `read` reads `--message-file`. */
export function deliverRequest(f: DeliverFlags, read: (path: string) => string = p => readFileSync(p, 'utf8')): DeliverRequest | { error: string } {
  if (f.inlineOnOff?.length) return { error: `${f.inlineOnOff.join(', ')}: ${f.inlineOnOff.length === 1 ? 'this flag takes' : 'these flags take'} no value; give the flag alone for on, leave it out for off` }
  if (f.message !== undefined && f.messageFile !== undefined) return { error: '--message and --message-file: give one' }
  // A cancel or a list takes nothing else.
  if (f.cancel !== undefined || f.held) {
    const flag = f.cancel !== undefined ? '--cancel' : '--held'
    const extra = given(f, f.cancel !== undefined ? ['cancel', 'initiator'] : ['held', 'initiator'])
    if (extra.length) return { error: `${flag} takes nothing else (given: ${extra.join(', ')})` }
    if (f.cancel !== undefined) return { command: 'held', params: { action: 'cancel', key: f.cancel }, timeoutMs: postTimeoutMs(0), toConversation: true }
    return { command: 'held', params: { action: 'list' }, toConversation: false }
  }
  if (f.notAfter !== undefined && f.at === undefined) return { error: '--not-after goes with --at' }
  let message = f.message
  if (f.messageFile !== undefined) {
    try { message = read(f.messageFile) } catch (err) { return { error: `cannot read --message-file ${f.messageFile}: ${err instanceof Error ? err.message : String(err)}` } }
  }
  if (!message) return { error: '--message or --message-file is required' }
  if (f.at !== undefined) {
    if (!f.to || !namesConversation(f.to)) return { error: '--at goes with --to a Slack conversation (slack:[<app>:]<channel>:<thread root ts>), where Slack holds the post until its time; a held delivery to a session is not built (#1072)' }
    const extra = given(f, ['to', 'message', 'messageFile', 'idempotencyKey', 'at', 'notAfter', 'initiator'])
    if (extra.length) return { error: `${extra.join(', ')} ${extra.length === 1 ? 'does' : 'do'} not go with --at; a held post takes --to, --message, --idempotency-key, --at and --not-after` }
    if (!f.idempotencyKey) return { error: 'a held post needs --idempotency-key: it is the post\'s name, to find, cancel and list it by' }
    return { command: 'held', params: { action: 'hold', to: f.to, message, key: f.idempotencyKey, at: f.at, ...(f.notAfter !== undefined && { notAfter: f.notAfter }) }, timeoutMs: postTimeoutMs(0), toConversation: true }
  }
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
    ...(f.broadcast && { broadcast: true }),
  }
  const timeoutMs = toConversation ? postTimeoutMs(f.files.length, f.bind !== undefined) : f.to || f.specialist || f.revive ? SPAWNING_REQUEST_TIMEOUT_MS : undefined
  return { command: 'deliver', params, ...(timeoutMs && { timeoutMs }), toConversation }
}

/**
 * A post's read and post, with room; then each picture's upload, which can take up to SLACK_UPLOAD_BACKSTOP_MS, and the waits for Slack to read them; then a bind's notice (two Slack
 * posts at most, each up to 35 s), when it binds to a session's thread.
 */
export const postTimeoutMs = (files: number, bind = false): number => 120_000 + files * SLACK_UPLOAD_BACKSTOP_MS + (files ? PICTURE_WAITS_TOTAL_MS : 0) + (bind ? 70_000 : 0)

/**
 * Sends a deliver or held request. To a session, or a list of held posts, a request that gets no answer throws (the CLI's `fatal:`, exit 1). To a
 * Slack conversation, it returns the exit code instead, having said why: 1 when the request never went (no daemon to connect to: nothing reached
 * Slack), else 75 (EX_TEMPFAIL): sent, with no answer, so Slack may still have it, and a retry with the same key finds it.
 */
export async function sendDeliver(socketPath: string, r: DeliverRequest): Promise<CLIResponse | number> {
  const request = { type: 'cli' as const, command: r.command, id: randomUUID(), params: r.params }
  if (!r.toConversation) return sendRequest(socketPath, request, r.timeoutMs)
  try { return await sendRequest(socketPath, request, r.timeoutMs) } catch (err) {
    const why = err instanceof Error ? err.message : String(err)
    if (/ENOENT|ECONNREFUSED/.test(why)) { console.error(`error: nothing was ${r.command === 'deliver' ? 'posted' : 'sent to Slack'}: the daemon could not be reached (${why})`); return 1 }
    const cancel = r.command === 'held' && r.params.action === 'cancel'
    const did = r.command === 'deliver' ? 'posted it' : cancel ? 'deleted it (or not)' : 'scheduled it'
    console.error(`error: not confirmed: no answer from the daemon (${why}), and Slack may have ${did}; ${cancel ? 'retry the cancel' : 'a retry with the same key finds what Slack did'} (wait a minute to be sure)`)
    return EX_TEMPFAIL
  }
}

/**
 * Why a --broadcast request's answer fails, or undefined: the daemon found or made the post but does not say it is in the channel. A fresh post
 * (not reused) means the daemon dropped the flag: one older than this CLI does so without a word, posting into the thread only. A post found by
 * its key (reused) went into the thread only when it was first made, because that call did not ask for --broadcast or an older daemon dropped
 * it; the daemon is not at fault now. Either way the key is used, so a retry with it finds that post and never broadcasts.
 */
export function unbroadcast(r: DeliverRequest, response: CLIResponse): string | undefined {
  if (r.command !== 'deliver' || !r.params.broadcast) return undefined
  const data = response.data as { permalink?: string; broadcast?: true; reused?: boolean } | undefined
  if (!data?.permalink || data.broadcast) return undefined
  const head = `--broadcast was asked, but the post is in the thread only, not the channel: ${data.permalink}.`
  if (data.reused) return `${head} This key found a post made earlier into the thread only (that call did not ask for --broadcast, or an older daemon dropped it); a retry with this key finds the same post, so use a new key to broadcast`
  return `${head} The daemon may be older than this CLI (restart it); the key is used, so a retry with it finds this post and does not broadcast`
}

/**
 * `hydra deliver <flags>`: the exit code. Text mode exits with the daemon's code; --json prints the answer and exits 0 whenever the daemon answers,
 * except when --broadcast was asked and the post is in the thread only: then the answer is printed failed (ok: false, the reason as its error,
 * exitCode 1, result failed) and the CLI exits 1, so a JSON reader never takes it for done.
 */
export async function deliverCommand(args: string[], socketPath: string, json: boolean): Promise<number> {
  const r = deliverRequest(deliverFlags(args))
  if ('error' in r) { console.error(`error: ${r.error}`); return 1 }
  const response = await sendDeliver(socketPath, r)
  if (typeof response === 'number') return response
  const missing = unbroadcast(r, response)
  if (missing) {
    // The daemon's own line first: on exit 2 it names what --bind did ("; bound: …"), which the broadcast error does not.
    if (!response.ok && response.error) console.error(`error: ${response.error}`)
    if (json) console.log(JSON.stringify({ ...response, ok: false, error: missing, exitCode: 1, result: 'failed' }, null, 2))
    console.error(`error: ${missing}`)
    return 1
  }
  printResponse(response, json)
  return 0
}
