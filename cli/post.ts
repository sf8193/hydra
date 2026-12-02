// `hydra post --as app:<id> --to slack:<channel>:<thread root ts> --key <key> --text-file <path> [--file <image>]… [--json]`: deprecated, kept for one
// release so its callers keep working. It is `hydra deliver --to slack:[<app>:]<channel>:<thread root ts>` (cli/deliver.ts) with its own flags,
// output and exit codes: --as names the app the conversation goes through, and a post found by its key (deliver's exit 2) is exit 0 with
// `reused: true`. Exit 0: the message is in the thread (with --json, stdout is one line {"ts","permalink","reused"}). Exit 1: nothing was posted,
// with why on stderr. Exit EX_TEMPFAIL (75): not confirmed; Slack may have posted it, and a retry with the same key finds it once Slack has it.
import { readFileSync } from 'fs'
import { resolve } from 'path'
import { deliverRequest, sendDeliver } from './deliver.js'
import { EX_TEMPFAIL } from '../shared/exit-codes.js'
import { appOfEntry, conversationId, parseConversation } from '../shared/slack-conversation.js'
import type { CLIConversationPost } from '../shared/cli-protocol.js'

export const POST_USAGE = 'usage: hydra post --as app:<id> --to slack:<channel id>:<thread root ts> --key <key> --text-file <path> [--file <image>]... [--json]'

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

/** `--as app:<id> --to slack:<channel>:<ts>` as the one conversation `hydra deliver` takes (`slack:<id>:<channel>:<ts>`; `default` is left out), or why not. */
export function postConversation(as: string, to: string): string | { error: string } {
  const app = as.startsWith('app:') ? as.slice('app:'.length) : ''
  if (!app) return { error: `nothing was posted: --as must be app:<id>, an app [slack.apps.<id>] in hydra.toml declares (got ${as})` }
  let c
  try { c = parseConversation(to) } catch (err) { return { error: err instanceof Error ? err.message : String(err) } }
  if (c.app && appOfEntry(c) !== app) return { error: `nothing was posted: --to names app ${c.app}, but --as is app:${app}; name the thread without an app, or through the same one` }
  return conversationId({ ...c, app })
}

export async function postCommand(args: string[], socketPath: string, json: boolean): Promise<number> {
  const flags = postFlags(args)
  if ('error' in flags) { console.error(`error: ${flags.error}`); return 1 }
  let text: string
  try { text = readFileSync(flags.textFile, 'utf8') } catch (err) { console.error(`error: nothing was posted: cannot read --text-file ${flags.textFile}: ${err instanceof Error ? err.message : String(err)}`); return 1 }
  if (!text) { console.error(`error: nothing was posted: --text-file ${flags.textFile} is empty`); return 1 }
  const to = postConversation(flags.as, flags.to)
  if (typeof to !== 'string') { console.error(`error: ${to.error}`); return 1 }
  const req = deliverRequest({ to, message: text, idempotencyKey: flags.key, files: flags.files, queue: false, revive: false })
  if ('error' in req) { console.error(`error: nothing was posted: ${req.error}`); return 1 }
  const r = await sendDeliver(socketPath, req)
  if (typeof r === 'number') return r
  // deliver's 2 is a post found by its key: the message is in the thread, as on 0.
  if (!r.ok && r.exitCode !== 2) { console.error(`error: ${r.error}`); return r.exitCode === EX_TEMPFAIL ? EX_TEMPFAIL : 1 }
  console.log(postOutput(r.data as CLIConversationPost, json))
  return 0
}

/** What a post prints on stdout: `{ts, permalink, reused}` as one JSON line with --json, else whether it was posted now or found, and its link. */
export function postOutput(d: CLIConversationPost, json: boolean): string {
  return json ? JSON.stringify({ ts: d.ts, permalink: d.permalink, reused: d.reused }) : `${d.reused ? 'already posted (found by its key, nothing posted again)' : 'posted'}: ${d.permalink}`
}
