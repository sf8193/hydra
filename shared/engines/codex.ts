import type { EngineProfile } from './profile.js'

// forkable: false: a Codex fork would need a copy of the source CODEX_HOME rollout and a fresh thread id.
export const codex: EngineProfile = {
  label: 'Codex', limitsAccess: false, forkable: false, enforcesReadOnly: false, takesTemplates: true,
  defaultModel: 'own', recordsClaudeSessionId: false, dropsNotificationsAtStart: false, reportsTurnEnd: false, judgesOwnDeath: false,
  hasHourPromptCache: false, losesFirstTurnToExpiredLogin: false, waitsOutLongTools: false, runsOnOtherHost: false, runsHydraMod: false, distrustsMidTurnChannel: false, ownTimersBlocked: false,
  program: { bin: 'codex', envVar: 'HYDRA_CODEX_BIN', install: 'npm install -g @openai/codex', runsIn: 'pane' },
  aliases: {
    'astra': 'gpt-6-astra',
    'sol': 'gpt-6.1-sol',
    'terra': 'gpt-5.6-terra',
    'luna': 'gpt-5.6-luna',
  },
  idPrefix: 'gpt-',
}
