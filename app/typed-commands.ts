import {
  SPAWN_RE, SPAWN_MOD_RE, SPAWN_MODEL_RE, SPAWN_CODEX_RE, SPAWN_WT_RE, SPAWN_WT_MODEL_RE, ENGINE_ALIAS_FORMS, KILL_RE, LIST_RE, TEMPLATES_RE, RESTART_RE,
  HEALTH_RE, PROTOCOLS_RE, HISTORY_RE, RECONNECT_RE, RECOVER_RE, COMMANDS_RE, THREAD_KILL_RE, DESTROY_RE, KILL_REVIEW_RE, USAGE_RE, FORK_RE, FORKS_RE,
  FORK_MODEL_RE, FORK_EPH_RE, REVIEW_RE, BUILD_RE, DELEGATE_QUICK_RE, DELEGATE_RE, KILL_DELEGATE_RE, KILL_BUILD_RE, SPIKE_RE, KILL_SPIKE_RE, UNWATCH_RE,
  WATCHES_RE, RESUME_RE, PEEK_RE, LISTEN_RE, PAUSE_RE, KEYS_RE, PERM_REPLY_RE, parseHandoffCommand,
} from './command-patterns.js'
import { PERMISSION_REPLY_RE } from '../infra/config.js'
import { LOGIN_WORD } from './login-outage.js'
import { RESPAWN_RE } from '../infra/recovery-selection.js'
import { modifiersLast } from '../protocols/modifiers.js'
import { decisionsEnabled } from '../infra/hydra-config.js'
import { parseTemplateCommand } from './templates.js'
import { decisionsAsked } from './commands/decisions.js'
import { parseWatchCommand } from './commands/watch.js'
import { safeSend } from '../infra/util.js'
import type { InboundMessage } from '../gateways/gateway.js'

/** The words that answer a review run's prelude: it reads them with the tag stripped and `.`/`!` trimmed. */
const PRELUDE_WORD_RE = /^(?:approve|reject|cancel)[.!]*\s*$/i

/**
 * What a typed command in plain chat is as the router reads it: the one place that says "this text is a command, not a message for a session".
 * Whole-text patterns only: the router's `COMMAND_RE` also matches prose that merely starts with a command word, and the router lets that through.
 */
const PATTERNS: readonly RegExp[] = [
  SPAWN_RE, SPAWN_MOD_RE, SPAWN_MODEL_RE, SPAWN_CODEX_RE, SPAWN_WT_RE, SPAWN_WT_MODEL_RE, ...ENGINE_ALIAS_FORMS.flatMap(f => [f.spawn, f.spawnWt]),
  KILL_RE, LIST_RE, TEMPLATES_RE, RESTART_RE, HEALTH_RE, PROTOCOLS_RE, HISTORY_RE, RECONNECT_RE, RECOVER_RE, COMMANDS_RE, THREAD_KILL_RE, DESTROY_RE,
  KILL_REVIEW_RE, USAGE_RE, FORK_RE, FORKS_RE, FORK_MODEL_RE, FORK_EPH_RE, REVIEW_RE, BUILD_RE, DELEGATE_QUICK_RE, DELEGATE_RE, KILL_DELEGATE_RE,
  KILL_BUILD_RE, SPIKE_RE, KILL_SPIKE_RE, UNWATCH_RE, WATCHES_RE, RESUME_RE, PEEK_RE, RESPAWN_RE, LISTEN_RE, PAUSE_RE, KEYS_RE, PERM_REPLY_RE,
  PRELUDE_WORD_RE, PERMISSION_REPLY_RE,
]

/** Whether a thread's text, tag stripped, would answer a review run's prelude if typed now. */
export const isPreludeWord = (bare: string): boolean => PRELUDE_WORD_RE.test(bare)

/** Whether the operator's text would be run as a command if typed now. `bare`: the text without the bot's leading tag. */
export function isTypedCommand(bare: string, where: { liveThread: boolean }): boolean {
  const text = bare.trim()
  return PATTERNS.some(p => p.test(text)) || REVIEW_RE.test(modifiersLast(text)) || parseHandoffCommand(text) !== null || parseWatchCommand(text) !== null
    || (text.startsWith('!') && text.length > 1) || text.toLowerCase() === LOGIN_WORD
    || (!where.liveThread && parseTemplateCommand(text) !== null) || (decisionsEnabled() && decisionsAsked(text))
}

/** Whether hydra answers the text itself, so no session is waited on: `!` text reaches the session, and so can a review's answer words and, with a session there, what only looks like a permission reply ("yes merge"). */
export const hydraAnswers = (bare: string, where: { liveThread: boolean }): boolean =>
  !bare.trim().startsWith('!') && !isPreludeWord(bare.trim()) && !(where.liveThread && PERMISSION_REPLY_RE.test(bare.trim()))
  && isTypedCommand(bare, where)

/**
 * A typed command the gateway fetched after an outage is not run: it was typed for a moment that has passed. The operator is told once, in
 * the conversation it was typed in, and sends it again if it still stands.
 */
export function refuseLateCommand(msg: InboundMessage, bare: string): 'not-run' {
  const command = bare.trim().replace(/`/g, "'").replace(/\s+/g, ' ').slice(0, 80)
  const at = msg.createdAt.toISOString().slice(0, 16).replace('T', ' ')
  void safeSend(msg.channelId, `Not run: \`${command}\` was typed at ${at} UTC during an outage. Send it again to run it.`, { replyTo: msg.id })
  return 'not-run'
}
