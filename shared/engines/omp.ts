import { claude } from './claude.js'
import { codex } from './codex.js'
import type { EngineProfile } from './profile.js'

/** omp (oh-my-pi) runs the Claude and Codex models, so its aliases are theirs with an `omp-` prefix. */
export const omp: EngineProfile = {
  label: 'omp', limitsAccess: false, forkable: false, enforcesReadOnly: false, takesTemplates: false,
  defaultModel: 'spawn', recordsClaudeSessionId: false, dropsNotificationsAtStart: false, reportsTurnEnd: false, judgesOwnDeath: false,
  hasHourPromptCache: false, losesFirstTurnToExpiredLogin: false, waitsOutLongTools: false, runsOnOtherHost: false, runsHydraMod: false, distrustsMidTurnChannel: false, ownTimersBlocked: false,
  specialistRefusal: 'cannot restrict a session\'s tools, so a specialist cannot use it',
  program: { bin: 'omp', envVar: 'HYDRA_OMP_BIN', runsIn: 'pane' },
  aliases: Object.fromEntries(Object.entries({ ...claude.aliases, ...codex.aliases }).map(([alias, id]) => [`omp-${alias}`, id])),
}
