import { safeSend } from '../infra/util.js'
import { emojiOf } from '../sessions/anchor-state.js'
import { formatContextPercent } from '../engines/engine-adapter.js'
import { formatMessageCounts } from '../sessions/message-tally.js'
import { parentSessionOf, type SessionInfo } from '../sessions/registry.js'
import type { SessionEnd } from '../sessions/session-end.js'
export type { SessionEnd }


/**
 * Notify a session's parent thread when the child ends (kill, finish, handoff, or crash).
 * Gated on authority (`parentSessionOf`), never on `originFrom` — plain-spawned children
 * have `parentId` without `originFrom` (#736). Guests and same-thread children are skipped
 * because their end is already reported in that thread.
 */
export function notifyParentOfEnd(info: SessionInfo, ended: SessionEnd | undefined, reason: string): void {
  if (info.sessionType === 'thread_guest') return
  const parent = parentSessionOf(info)
  if (!parent || parent.threadId === info.threadId) return
  const emoji = emojiOf(info)
  void safeSend(
    parent.threadId,
    `${emoji} \`${info.tmuxName}\` ${ended ?? 'died'}${ended === 'handed off' ? '' : ` — _${reason}_`} (${formatMessageCounts(info, { viewer: 'owner', ctx: formatContextPercent(info.adapter, info) })})`,
  )
}
