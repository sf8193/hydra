import type { EngineProfile } from './profile.js'

/** hydra's id for Helium, which agy knows by another name with an API key (engines/agy-engine.ts). */
export const AGY_HELIUM = 'gemini-helium-high'
/** Also what agy's hooks report as its `modelName` then (captured from agy 1.6.4). */
export const AGY_HELIUM_BY_KEY = 'gemini-api://gemini-helium'

/** agy (Google Antigravity CLI). Gemini models run only on agy, so an alias needs no prefix. The ids are agy's: Google's model id plus a thinking level (`-high`). `agy models` can list a stale subset of what a login runs, so it is not the source of this table. */
export const agy: EngineProfile = {
  label: 'agy', limitsAccess: false, forkable: false, enforcesReadOnly: false, takesTemplates: false,
  defaultModel: { alias: 'hydrogen' }, recordsClaudeSessionId: false, dropsNotificationsAtStart: false, reportsTurnEnd: false, judgesOwnDeath: false,
  hasHourPromptCache: false, losesFirstTurnToExpiredLogin: false, waitsOutLongTools: false, runsOnOtherHost: false, runsHydraMod: false, distrustsMidTurnChannel: false, ownTimersBlocked: false,
  program: { bin: 'agy', envVar: 'HYDRA_AGY_BIN', install: 'curl -fsSL https://antigravity.google/cli/install.sh | bash', runsIn: 'pane' },
  aliases: {
    'neon': 'gemini-4-neon-high',
    'carbon': 'gemini-4-carbon-high',
    'hydrogen': 'gemini-4-hydrogen-high',
    'argon': 'gemini-4-argon-high',
    'helium': AGY_HELIUM,
    'flash': 'gemini-3.8-flash-high',
  },
  idPrefix: 'gemini-',
}
