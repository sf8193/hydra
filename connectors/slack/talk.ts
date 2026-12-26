// The Slack threads a session is having with people, for the web panel. Read from what the conversation table keeps (entry.talk).

import { getConversationTable, mayAnswerConversation, offlineView, slackConversationLink } from './runtime.js'
import { currentHydraConfig } from '../../infra/hydra-config.js'
import { placeName } from './places.js'
import { boundAs } from '../../sessions/specialists.js'
import type { SessionInfo } from '../../sessions/registry.js'
import { MAIN, currentId } from '../../routing/route.js'
import { appOfEntry, conversationId } from '../../shared/slack-conversation.js'

/** Those this session (none: main) is bound to and something was said in, newest first, at most 10. */
export function talksOf(session: SessionInfo | undefined) {
  const h = currentHydraConfig()
  const me = session ? boundAs(session) : MAIN
  return getConversationTable().list()
    // Whose it may answer, as reply reads it: a conversation's own session sees no sibling's.
    .flatMap(e => e.talk && e.specialist && mayAnswerConversation(h, session, me, currentId(h, e.specialist), conversationId(e)) ? [{ ...e.talk, place: placeName(offlineView(appOfEntry(e)), e.channel), url: slackConversationLink(conversationId(e)) }] : [])
    .sort((a, b) => b.at - a.at).slice(0, 10)
}
