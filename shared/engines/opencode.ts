import { claude } from './claude.js'
import { codex } from './codex.js'
import type { EngineProfile } from './profile.js'

/** OpenCode runs the Claude and Codex models through its own providers, so its aliases are theirs with an `oc-` prefix.
 *  It runs a specialist with the operator's access, as Codex does; it cannot restrict or write-confine one (limitsAccess). */
export const opencode: EngineProfile = {
  label: 'OpenCode', limitsAccess: false, forkable: false, enforcesReadOnly: false, takesTemplates: false,
  defaultModel: 'spawn', recordsClaudeSessionId: false, dropsNotificationsAtStart: false, reportsTurnEnd: false, judgesOwnDeath: false,
  hasHourPromptCache: false, losesFirstTurnToExpiredLogin: false, waitsOutLongTools: false, distrustsMidTurnChannel: false,
  program: { bin: 'opencode', envVar: 'HYDRA_OPENCODE_BIN', install: 'curl -fsSL https://opencode.ai/install | bash', runsIn: 'pane' },
  aliases: Object.fromEntries(Object.entries({ ...claude.aliases, ...codex.aliases }).map(([alias, id]) => [`oc-${alias}`, id])),
}
