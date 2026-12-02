// `hydra post`: the operator's keyed post into a Slack thread, as one app's bot: one message, posted once per key and thread (post-once.ts),
// the same path as a `reply` with `idempotency_key`. The CLI is the operator's (app/cli-handler.ts holds that gate): no conversation binding is
// asked. What is held here is what this door adds: a declared app, and --to a thread through that app.
import { currentHydraConfig } from '../../infra/hydra-config.js'
import { TOP_LEVEL, parseConversation, appOfEntry } from '../../shared/slack-conversation.js'
import type { CLIPostResult } from '../../shared/cli-protocol.js'
import { KEYED_TOP_LEVEL, onceSlack, postOnce } from './post-once.js'
import { declaredApp, slackRuntimeDeps } from './runtime.js'

export async function operatorPost(as: string, to: string, key: string, text: string, files: readonly string[] = []): Promise<CLIPostResult> {
  const app = as.startsWith('app:') ? as.slice('app:'.length) : ''
  if (!app) throw new Error(`nothing was posted: --as must be app:<id>, an app [slack.apps.<id>] in hydra.toml declares (got ${as})`)
  declaredApp(currentHydraConfig(), app)
  const c = parseConversation(to)
  if (c.threadTs === TOP_LEVEL) throw new Error(`${KEYED_TOP_LEVEL} (--to must be slack:<channel>:<thread root ts>)`)
  if (c.app && appOfEntry(c) !== app) throw new Error(`nothing was posted: --to names app ${c.app}, but --as is app:${app}; name the thread without an app, or through the same one`)
  return postOnce(onceSlack(slackRuntimeDeps, app), { channel: c.channel, root: c.threadTs, key, text, files })
}
