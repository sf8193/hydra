// `hydra post`: the operator's keyed post into a Slack thread, as one app's bot. The same once-per-key mechanism as a `reply` with
// `idempotency_key` (reply-once.ts: one store, one metadata stamp, one queue per key), so a caller that retries with its key gets one message.
// The CLI is the operator's: no conversation binding is asked. What is held is what any keyed post needs: a declared, connected app, a thread
// (a top-level post could not be found again after a lost store), and a link to give back.
import { currentHydraConfig } from '../../infra/hydra-config.js'
import { TOP_LEVEL, parseConversation, appOfEntry } from '../../shared/slack-conversation.js'
import { checkKey, postKeyed } from './reply-once.js'
import { declaredApp, keyedDeps, postParts } from './runtime.js'

/** What `hydra post --json` prints: the first message, its link, and whether it was there already (nothing was posted this time). */
export type OperatorPost = { ts: string; permalink: string; reused: boolean }

export async function operatorPost(as: string, to: string, key: string, text: string): Promise<OperatorPost> {
  const app = as.startsWith('app:') ? as.slice('app:'.length) : ''
  if (!app) throw new Error(`--as must be app:<id>, an app [slack.apps.<id>] in hydra.toml declares (got ${as})`)
  declaredApp(currentHydraConfig(), app)
  const c = parseConversation(to)
  if (c.threadTs === TOP_LEVEL) throw new Error(`--to must be a thread, slack:<channel>:<thread ts>: a top-level post could not be found again by its key`)
  if (c.app && appOfEntry(c) !== app) throw new Error(`--to names app ${c.app}, but --as is app:${app}: name the thread without an app, or through the same one`)
  if (!text.trim()) throw new Error('nothing to post: the text is empty')
  checkKey(key)
  if (!keyedDeps.workspaceUrl(app)) throw new Error(`nothing was posted: app ${app} is not connected yet (its workspace address is not known), so there is no link to give back; try again once it is`)
  const r = await postKeyed(keyedDeps, { app, channel: c.channel, thread: c.threadTs }, key, 'cli', landed =>
    postParts(app, c.channel, c.threadTs, text, to, false, () => true, landed, key))
  // A post that returned landed (postParts throws otherwise), and a link exists: the workspace address was checked above.
  const p = r.posted!
  return { ts: p.ts, permalink: p.permalink!, reused: r.reused }
}
