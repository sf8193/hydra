// `hydra post`: the operator's keyed post into a Slack thread, as one app's bot. The same once-per-key mechanism as a `reply` with
// `idempotency_key` (reply-once.ts: one store, one metadata stamp, one queue per key), so a caller that retries with its key gets one message.
// The CLI is the operator's: no conversation binding is asked. What is held is what any keyed post needs: a declared, connected app, a thread
// (a top-level post could not be found again after a lost store), and a link to give back. Its files go into the thread after the text, under the
// same key: a file that failed is sent again by the next call with the key, and one that went is never sent twice. --to may name any message of
// the thread: the key, the post and the link are the thread's root's (reply-once.ts), and the root comes back as thread_ts.
import { currentHydraConfig } from '../../infra/hydra-config.js'
import { TOP_LEVEL, parseConversation, appOfEntry } from '../../shared/slack-conversation.js'
import { checkUploads } from './files.js'
import type { CLIPostResult } from '../../shared/cli-protocol.js'
import { checkKey, postKeyed, postedAt } from './reply-once.js'
import { declaredApp, keyedDeps, postParts, replyFiles } from './runtime.js'

/** The root of the thread --to names: always there, as --to is a thread (postKeyed reads it first). Never stood in for by --to's own ts. */
const rootOf = (root: string | undefined): string => {
  if (!root) throw new Error(`hydra post: the thread's root is not known, so nothing more is posted or reported`)
  return root
}

export async function operatorPost(as: string, to: string, key: string, text: string, files: readonly string[] = []): Promise<CLIPostResult> {
  const app = as.startsWith('app:') ? as.slice('app:'.length) : ''
  if (!app) throw new Error(`--as must be app:<id>, an app [slack.apps.<id>] in hydra.toml declares (got ${as})`)
  declaredApp(currentHydraConfig(), app)
  const c = parseConversation(to)
  if (c.threadTs === TOP_LEVEL) throw new Error(`--to must be a thread, slack:<channel>:<thread ts>: a top-level post could not be found again by its key`)
  if (c.app && appOfEntry(c) !== app) throw new Error(`--to names app ${c.app}, but --as is app:${app}: name the thread without an app, or through the same one`)
  if (!text.trim()) throw new Error('nothing to post: the text is empty')
  checkKey(key)
  const uploads = checkUploads(files)
  if (!keyedDeps.workspaceUrl(app)) throw new Error(`nothing was posted: app ${app} is not connected yet (its workspace address is not known), so there is no link to give back; try again once it is`)
  const r = await postKeyed(keyedDeps, { app, channel: c.channel, thread: c.threadTs }, key, 'cli', (landed, root) =>
    postParts(app, c.channel, rootOf(root), text, to, false, () => true, landed, key), replyFiles(uploads, app, () => true, false))
  // A post that returned landed its first part (postParts throws otherwise); its link is known, as the workspace address was checked above.
  const p = r.posted
  if (!p) throw new Error('hydra post: the post returned without landing: nothing is known of it')
  const now = r.sent?.failed ?? []
  return {
    ts: p.ts, permalink: postedAt(p), reused: r.reused, thread_ts: rootOf(p.threadTs),
    files: (p.files ?? []).filter(f => !f.unknown).map(f => ({ name: f.name, ...(f.id && { id: f.id }) })),
    unknown: (p.files ?? []).filter(f => f.unknown).map(f => { const why = now.find(n => n.name === f.name)?.why; return { name: f.name, ...(why && { why }) } }),
    failed: now.filter(f => !f.unknown).map(f => ({ name: f.name, why: f.why })),
    files_known: !!p.files, text_known: !r.reused || r.text === 'complete',
  }
}
