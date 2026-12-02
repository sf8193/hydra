// `hydra deliver --to slack:[<app>:]<channel>:<thread root ts>`: the operator's keyed post into a Slack thread, as the app the conversation names
// (`default` when it names none): one message, posted once per key and thread (post-once.ts), the same path as a `reply` with `idempotency_key`.
// The CLI is the operator's (app/cli-handler.ts holds that gate): no conversation binding is asked. What is held here is what this door adds:
// a declared app, and a thread, not a channel's top level. `hydra post` is a wrapper over it (cli/post.ts).
import { currentHydraConfig } from '../../infra/hydra-config.js'
import { TOP_LEVEL, parseConversation, appOfEntry } from '../../shared/slack-conversation.js'
import { KEYED_TOP_LEVEL, onceSlack, postOnce, type Posted } from './post-once.js'
import { slackRuntimeDeps } from './runtime.js'
import { declaredApp } from './bind-check.js'

export { namesConversation } from '../../shared/slack-conversation.js'

export async function operatorPost(conversation: string, key: string, text: string, files: readonly string[] = []): Promise<Posted> {
  const c = parseConversation(conversation)
  if (c.threadTs === TOP_LEVEL) throw new Error(`${KEYED_TOP_LEVEL} (--to must be slack:[<app>:]<channel>:<thread root ts>)`)
  const app = appOfEntry(c)
  declaredApp(currentHydraConfig(), app)
  return postOnce(onceSlack(slackRuntimeDeps, app), { channel: c.channel, root: c.threadTs, key, text, files })
}
