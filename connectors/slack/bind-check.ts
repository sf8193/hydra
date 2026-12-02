// Whether the operator's bind of a Slack conversation would be taken, decided apart from doing it: `operatorBind` (runtime.ts) asks it and then
// binds; `hydra deliver --bind` asks it before posting, so a bind it would refuse posts nothing. Reads only: hydra.toml and whether the thread is
// a hydra session's own.
import { noSuchApp } from '../../config/pins.js'
import type { HydraConfig } from '../../config/types.js'
import { notServedBy } from '../../routing/route.js'
import { appOfEntry, conversationId, parseConversation, TOP_LEVEL, type ConversationRef } from '../../shared/slack-conversation.js'
import { bareOf, readTarget, type TargetValue } from '../../shared/target-kind.js'
import { isDm } from './places.js'

/** The app a conversation went through, checked against hydra.toml: its name, or why there is no such app. */
export function declaredApp(h: HydraConfig, app: string): void {
  if (!Object.hasOwn(h.slackApps, app)) throw new Error(noSuchApp(app, Object.keys(h.slackApps)))
}

/** What a bind would do: the conversation, the app it is through, the target as stored state holds it (`to`), and as read (`ref`). */
export type BindPlan = { c: ConversationRef; app: string; to: string; ref: TargetValue }

/** The bind of `conversation` to `target`, as things stand, or throws why not. `isHosted`: whether a thread is a hydra session's own. */
export function checkBind(h: HydraConfig, conversation: string, target: string, why: string | undefined, isHosted: (channel: string, threadTs: string) => boolean): BindPlan {
  // The target must say its kind (a bare `ops` is an error); a binding stores the bare form.
  const read = readTarget(target, id => Object.hasOwn(h.specialists, id))
  if (!read.ok) throw new Error(read.error ?? `no specialist "${read.undeclared}" in hydra.toml (or a session's thread id)`)
  if (why !== undefined && read.ref.kind !== 'thread') throw new Error(`--why gives the reason in the notice that a bind to a session's thread (thread:<id>) posts in that thread; a bind to ${target} posts no notice`)
  const to = bareOf(read.ref)
  const c = parseConversation(conversation)
  const app = appOfEntry(c)
  declaredApp(h, app)
  // A specialist pinned to other apps can't be reached through this one (`main` and a session's thread are exempt).
  const apart = notServedBy(h, to, app, 'this conversation is through')
  if (apart) throw new Error(`${conversationId(c)} can't be bound to ${to}: ${apart}`)
  // A channel has no top-level conversation: every one is a thread (a DM's top level is one, and may be moved).
  if (!isDm(c.channel) && c.threadTs === TOP_LEVEL) throw new Error(`${conversationId(c)} names a channel, not a conversation: add the thread's ts`)
  if (isHosted(c.channel, c.threadTs)) throw new Error(`${conversationId(c)} is a hydra session's own thread: nothing new can be bound to it`)
  return { c, app, to, ref: read.ref }
}
