// `hydra deliver --to slack:[<app>:]<channel>:<thread root ts>`: the operator's keyed post into a Slack thread (and, with `--at`, a held post: below), as the app the conversation names
// (`default` when it names none): one message, posted once per key and thread (post-once.ts), the same path as a `reply` with `idempotency_key`.
// Who may post or hold here, app/cli-handler.ts decides first (a keyed post: the operator; a held post: the operator, or a session into a
// conversation it answers). What is held here is what this door adds: a declared app, and a thread, not a channel's top level. `hydra post` is a wrapper over it (cli/post.ts).
import { currentHydraConfig } from '../../infra/hydra-config.js'
import { TOP_LEVEL, parseConversation, appOfEntry } from '../../shared/slack-conversation.js'
import { KEYED_TOP_LEVEL, onceSlack, postOnce, type Posted } from './post-once.js'
import { slackRuntimeDeps } from './runtime.js'
import { cancelHeld, heldSlack, heldStore, holdPost, type HeldPost, type HeldRequest } from './held.js'
import { declaredApp } from './bind-check.js'

export { namesConversation } from '../../shared/slack-conversation.js'

export async function operatorPost(conversation: string, key: string, text: string, files: readonly string[] = [], broadcast = false): Promise<Posted> {
  const c = parseConversation(conversation)
  if (c.threadTs === TOP_LEVEL) throw new Error(`${KEYED_TOP_LEVEL} (--to must be slack:[<app>:]<channel>:<thread root ts>)`)
  const app = appOfEntry(c)
  declaredApp(currentHydraConfig(), app)
  return postOnce(onceSlack(slackRuntimeDeps, app), { channel: c.channel, root: c.threadTs, key, text, files, ...(broadcast && { broadcast }) })
}

/**
 * `hydra deliver --at`: a held post into the conversation's thread, as its app (held.ts). What this door adds: a declared app, and a thread. Who may
 * hold one there, how many, and for when, app/cli-handler.ts decides (`terms`, run in the key's turn).
 */
export function holdInConversation(conversation: string, key: string, terms: (all: readonly HeldPost[]) => Omit<HeldRequest, 'app' | 'channel' | 'root'>): Promise<{ held: HeldPost; already: boolean }> {
  const c = parseConversation(conversation)
  if (c.threadTs === TOP_LEVEL) throw new Error('nothing was scheduled: a held post goes into a thread, where the check after its time reads it again (--to must be slack:[<app>:]<channel>:<thread root ts>)')
  const app = appOfEntry(c)
  declaredApp(currentHydraConfig(), app)
  return holdPost(heldStore(), a => heldSlack(slackRuntimeDeps, a), key, all => ({ ...terms(all), app, channel: c.channel, root: c.threadTs }))
}

/** `hydra deliver --cancel <key>`: the held post never posts, and stays listed as cancelled, its key taken (held.ts says when Slack will not let it go). */
export const cancelHeldPost = (key: string, may: (h: HeldPost) => boolean): Promise<{ cancelled: HeldPost }> => cancelHeld(heldStore(), a => heldSlack(slackRuntimeDeps, a), key, may)

/** Every held post the daemon keeps, settled ones for KEEP_SETTLED_MS after. */
export const heldPosts = (): HeldPost[] => heldStore().all()
