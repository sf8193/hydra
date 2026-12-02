// What a thread is told when a resume puts its session back: the `resume` command and the health poll's automatic resume
// (session-health.ts) both run reviveThread and announce its outcome here, as a reply to the message that asked for it.
import { gateway } from '../infra/config.js'
import { registry } from '../sessions/registry.js'
import { transport } from '../sessions/bridge-transport.js'
import { COUNT_EMOJI, emojiOfName } from '../sessions/anchor-state.js'
import { reportError, safeSend } from '../infra/util.js'
import { debouncedRefreshListDisplay } from './commands/status.js'
import type { InboundMessage } from '../gateways/gateway.js'
import type { ReviveOutcome } from './recovery.js'

/** The message a recovery answers: the operator's command, or the health poll's notice. */
export type RecoveryAnchor = Pick<InboundMessage, 'id' | 'channelId' | 'isThread' | 'effectiveThreadId'>

/** A resume's outcome, told in reply to the message that asked for it. */
export async function announceResume(msg: RecoveryAnchor, outcome: ReviveOutcome, thread: { respawnCount: number; threadId?: string }): Promise<void> {
  if (outcome.ok) {
    const { result } = outcome
    const note = result.bridgeOrphan ? registry.get(result.sessionId)?.channelNote : undefined
    const [method, emoji] = outcome.method === 'resumed'
      ? [result.bridgeOrphan
        ? `resumed — context restored, but bridge not yet connected (may need a moment)${note ? `. ${note}` : ''}`
        : 'resumed — full context restored', '⏯️']
      : outcome.method === 'forked'
        ? ['resumed (forked from dead session — transcript preserved)', '⏯️']
        : ['respawned (resume unavailable — reading thread history)', '🔁']
    await announceRecovery(msg, result, thread, method, emoji, outcome.lastTmuxName)
  } else if (outcome.busy) {
    await safeSend(msg.channelId, `⏳ A resume of this session is already in progress.`, { replyTo: msg.id })
  } else {
    await reportError(msg.channelId, msg.id, 'resume', outcome.worktree ? outcome.reason : 'all recovery methods failed')
  }
}

export async function announceRecovery(
  msg: RecoveryAnchor,
  result: { name: string },
  thread: { respawnCount: number; threadId?: string },
  method: string,
  emoji: string,
  lastTmuxName: string,
): Promise<void> {
  const e = emojiOfName(result.name)
  const count = thread.respawnCount
  const countLabel = count > 0 ? ` ${COUNT_EMOJI[Math.min(count - 1, COUNT_EMOJI.length - 1)]}` : ''
  const [sentId] = await safeSend(msg.channelId, `${emoji} ${e} \`${result.name}\` ${method}${countLabel}.\nView in any terminal: \`tmux attach -t ${result.name}\``, { replyTo: msg.id })
  if (count > 0 && sentId) void gateway.react(msg.channelId, sentId, '🧟').catch(() => {})
  const mainBridge = transport.get('main')
  if (mainBridge) {
    transport.sendToBridge(mainBridge, {
      type: 'notification',
      content: `[system] ${emoji} ${e} \`${result.name}\` ${method} in thread (was ${lastTmuxName})`,
      meta: { chat_id: msg.channelId, message_id: msg.id, user: 'system', user_id: 'system', ts: new Date().toISOString() },
    })
  }
  debouncedRefreshListDisplay()
}
