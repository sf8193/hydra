// `hydra post --as app:<id> --to slack:<channel>:<thread ts> --key <key> --text-file <path> [--file <path>]… [--json]`: a keyed post into a Slack
// thread as one app's bot, through the daemon (connectors/slack/operator-post.ts), with its files after the text. Posted once per key and thread:
// a retry with the same key posts nothing, sends only the files that did not go, and gives the first post back. Files are matched by name.
// With --json, stdout is one line {"ts","permalink","reused","thread_ts" (the thread's root, whichever of its messages --to named),"files":[{"name","id"}],"unknown":[{"name","why"}],"failed":[{"name","why"}],"files_known","text_known"}, printed whenever the text
// is there; a file that did not attach exits 2 with what to do on stderr; any other failure exits 1 with its reason on stderr.
import { readFileSync } from 'fs'
import { resolve } from 'path'
import { randomUUID } from 'crypto'
import { sendRequest } from './helpers.js'
import { POST_FILES_FAILED } from '../shared/exit-codes.js'
import type { CLIPostResult } from '../shared/cli-protocol.js'
import { SLACK_UPLOAD_BACKSTOP_MS } from '../shared/constants.js'

export const POST_USAGE = 'usage: hydra post --as app:<id> --to slack:<channel id>:<thread ts> --key <key> --text-file <path> [--file <path>]... [--json]'
/** Long text goes in parts, each under its own deadline: room for several; then each file, which can take up to SLACK_UPLOAD_BACKSTOP_MS. */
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
  try { text = readFileSync(flags.textFile, 'utf8') } catch (err) { console.error(`error: cannot read --text-file ${flags.textFile}: ${err instanceof Error ? err.message : String(err)}`); return 1 }
  let r
  try {
    r = await sendRequest(socketPath, { type: 'cli', command: 'post', id: randomUUID(), params: { as: flags.as, to: flags.to, key: flags.key, text, ...(flags.files.length && { files: flags.files }) } }, postTimeoutMs(flags.files.length))
  } catch (err) {
    // No answer: the post may have landed, and its files may still be going. A retry with the same key is safe: it waits for that one, then finds it.
    console.error(`error: no answer from the daemon (${err instanceof Error ? err.message : String(err)}); the post may have landed${flags.files.length ? ' and its files may still be uploading' : ''}: retry with the same --key (it waits for any post still in progress under it)`)
    return 1
  }
  if (!r.ok) { console.error(`error: ${r.error}`); return 1 }
  const out = postOutput(r.data as CLIPostResult, json, flags.files.length > 0)
  if (out.stdout) console.log(out.stdout)
  if (out.stderr) console.error(out.stderr)
  return out.code
}

/**
 * What a post prints, and its exit code: the post (JSON with --json, its link otherwise) on stdout, always. On stderr, an `error:` for each file that did
 * not attach, with what to do: exit POST_FILES_FAILED (shared/exit-codes.ts), as a retry with the key sends it. And a `note:` for what a retry cannot
 * change, so it exits 0: a file Slack gave no clear answer for (never sent again), and, on a post found by its key, that which files went or whether all
 * of its text landed is not known.
 */
export function postOutput(d: CLIPostResult, json: boolean, askedFiles: boolean): { stdout: string; stderr: string; code: number } {
  const stdout = json ? JSON.stringify({ ts: d.ts, permalink: d.permalink, reused: d.reused, thread_ts: d.thread_ts, files: d.files, unknown: d.unknown, failed: d.failed, files_known: d.files_known, text_known: d.text_known })
    : `${d.reused ? 'already posted (its text not posted again)' : 'posted'}: ${d.permalink}${d.files.length ? ` with ${d.files.map(f => f.id ? `${f.name} ${f.id}` : f.name).join(', ')}` : ''}`
  const lines = d.failed.map(f => `error: ${f.name} did not attach: ${f.why}. ` + (/files:write|missing_scope/.test(f.why)
    ? 'Add the files:write bot scope to the app and reinstall it, then retry with the same --key'
    : 'Retry with the same --key: only the files that did not go are sent'))
  for (const f of d.unknown) lines.push(`note: ${f.name} may have attached (no clear answer from Slack${f.why ? `: ${f.why}` : ''}): check the thread; it is not sent again under this key`)
  if (askedFiles && !d.files_known) lines.push('note: no files were sent: which of its files went is not known (the post was found by its key in the thread, or stored before hydra kept its files)')
  if (!d.text_known) lines.push('note: whether all of its text landed is not known (the post was found by its key in the thread, or stored before hydra kept that): check the thread')
  return { stdout, stderr: lines.join('\n'), code: d.failed.length ? POST_FILES_FAILED : 0 }
}
