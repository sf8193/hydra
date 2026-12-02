// `hydra post --as app:<id> --to slack:<channel>:<thread ts> --key <key> --text-file <path> [--json]`: a keyed post into a Slack thread as one
// app's bot, through the daemon (connectors/slack/operator-post.ts). Posted once per key and thread: a retry with the same key posts nothing and
// gives the first post back. With --json, stdout is one line {"ts","permalink","reused"}; a failure exits non-zero with its reason on stderr.
import { readFileSync } from 'fs'
import { randomUUID } from 'crypto'
import { sendRequest } from './helpers.js'

export const POST_USAGE = 'usage: hydra post --as app:<id> --to slack:<channel id>:<thread ts> --key <key> --text-file <path> [--json]'
/** Long text goes in parts, each under its own deadline: room for several. */
const POST_REQUEST_TIMEOUT_MS = 120_000

/** The flags, or why they are not usable. */
export function postFlags(args: string[]): { as: string; to: string; key: string; textFile: string } | { error: string } {
  const out: Record<string, string> = {}
  const names: Record<string, string> = { '--as': 'as', '--to': 'to', '--key': 'key', '--text-file': 'textFile' }
  for (let i = 0; i < args.length; i++) {
    const name = names[args[i]!]
    const value = args[i + 1]
    if (!name || value === undefined || out[name] !== undefined) return { error: POST_USAGE }
    out[name] = value
    i++
  }
  const { as, to, key, textFile } = out
  return as && to && key && textFile ? { as, to, key, textFile } : { error: POST_USAGE }
}

export async function postCommand(args: string[], socketPath: string, json: boolean): Promise<number> {
  const flags = postFlags(args)
  if ('error' in flags) { console.error(`error: ${flags.error}`); return 1 }
  let text: string
  try { text = readFileSync(flags.textFile, 'utf8') } catch (err) { console.error(`error: cannot read --text-file ${flags.textFile}: ${err instanceof Error ? err.message : String(err)}`); return 1 }
  let r
  try {
    r = await sendRequest(socketPath, { type: 'cli', command: 'post', id: randomUUID(), params: { as: flags.as, to: flags.to, key: flags.key, text } }, POST_REQUEST_TIMEOUT_MS)
  } catch (err) {
    // No answer: the post may have landed. A retry with the same key is safe; it finds it.
    console.error(`error: no answer from the daemon (${err instanceof Error ? err.message : String(err)}); the post may have landed: retry with the same --key`)
    return 1
  }
  if (!r.ok) { console.error(`error: ${r.error}`); return 1 }
  const d = r.data as { ts: string; permalink: string; reused: boolean }
  console.log(json ? JSON.stringify({ ts: d.ts, permalink: d.permalink, reused: d.reused }) : `${d.reused ? 'already posted (nothing posted again)' : 'posted'}: ${d.permalink}`)
  return 0
}
