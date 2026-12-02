// `hydra post --as app:<id> --to slack:<channel>:<thread root ts> --key <key> --text-file <path> [--file <image>]… [--json]`: a keyed post into a
// Slack thread as one app's bot, through the daemon (connectors/slack/operator-post.ts): one message with the text and the pictures, posted once
// per key and thread (a retry finds it). Exit 0: the message is in the thread (with --json, stdout is one line {"ts","permalink","reused"}).
// Exit 1: nothing was posted, with why on stderr. Exit EX_TEMPFAIL (75): not confirmed; Slack may have posted it, and a retry with the same key finds it once Slack has it.
import { readFileSync } from 'fs'
import { resolve } from 'path'
import { randomUUID } from 'crypto'
import { sendRequest } from './helpers.js'
import { EX_TEMPFAIL } from '../shared/exit-codes.js'
import type { CLIPostResult } from '../shared/cli-protocol.js'
import { SLACK_UPLOAD_BACKSTOP_MS } from '../shared/constants.js'

export const POST_USAGE = 'usage: hydra post --as app:<id> --to slack:<channel id>:<thread root ts> --key <key> --text-file <path> [--file <image>]... [--json]'
/** The read and the post, with room; then each picture's upload, which can take up to SLACK_UPLOAD_BACKSTOP_MS. */
const postTimeoutMs = (files: number) => 120_000 + files * SLACK_UPLOAD_BACKSTOP_MS

/** The flags, or why they are not usable. `--file` may repeat; each is made absolute here (the daemon reads it from its own directory). */
export function postFlags(args: string[]): { as: string; to: string; key: string; textFile: string; files: string[] } | { error: string } {
  const out: Record<string, string> = {}
  const files: string[] = []
  const names: Record<string, string> = { '--as': 'as', '--to': 'to', '--key': 'key', '--text-file': 'textFile', '--file': 'file' }
  for (let i = 0; i < args.length; i++) {
    const name = names[args[i]!]
    const value = args[i + 1]
    if (!name || value === undefined || out[name] !== undefined) return { error: POST_USAGE }
    if (name === 'file') files.push(resolve(value))
    else out[name] = value
    i++
  }
  const { as, to, key, textFile } = out
  return as && to && key && textFile ? { as, to, key, textFile, files } : { error: POST_USAGE }
}

export async function postCommand(args: string[], socketPath: string, json: boolean): Promise<number> {
  const flags = postFlags(args)
  if ('error' in flags) { console.error(`error: ${flags.error}`); return 1 }
  let text: string
  try { text = readFileSync(flags.textFile, 'utf8') } catch (err) { console.error(`error: nothing was posted: cannot read --text-file ${flags.textFile}: ${err instanceof Error ? err.message : String(err)}`); return 1 }
  let r
  try {
    r = await sendRequest(socketPath, { type: 'cli', command: 'post', id: randomUUID(), params: { as: flags.as, to: flags.to, key: flags.key, text, ...(flags.files.length && { files: flags.files }) } }, postTimeoutMs(flags.files.length))
  } catch (err) {
    const why = err instanceof Error ? err.message : String(err)
    // No daemon to connect to: the request was never sent.
    if (/ENOENT|ECONNREFUSED/.test(why)) { console.error(`error: nothing was posted: the daemon could not be reached (${why})`); return 1 }
    // Sent, and no answer: the daemon may still post it. A retry with the same key waits for that one, then finds it.
    console.error(`error: not confirmed: no answer from the daemon (${why}), and Slack may have posted it; a retry with the same --key finds it once Slack has it (wait a minute to be sure)`)
    return EX_TEMPFAIL
  }
  if (!r.ok) { console.error(`error: ${r.error}`); return r.exitCode === EX_TEMPFAIL ? EX_TEMPFAIL : 1 }
  console.log(postOutput(r.data as CLIPostResult, json))
  return 0
}

/** What a post prints on stdout: `{ts, permalink, reused}` as one JSON line with --json, else whether it was posted now or found, and its link. */
export function postOutput(d: CLIPostResult, json: boolean): string {
  return json ? JSON.stringify({ ts: d.ts, permalink: d.permalink, reused: d.reused }) : `${d.reused ? 'already posted (found by its key, nothing posted again)' : 'posted'}: ${d.permalink}`
}
