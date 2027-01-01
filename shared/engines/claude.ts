import type { EngineProfile } from './profile.js'

export const claude: EngineProfile = {
  label: 'Claude', limitsAccess: true, forkable: true, enforcesReadOnly: true, takesTemplates: true,
  defaultModel: 'spawn', recordsClaudeSessionId: true, dropsNotificationsAtStart: true, reportsTurnEnd: true, judgesOwnDeath: false,
  hasHourPromptCache: true, losesFirstTurnToExpiredLogin: true, waitsOutLongTools: true, runsOnOtherHost: true, runsHydraMod: true, distrustsMidTurnChannel: true, ownTimersBlocked: true,
  // Measured on Claude Code 2.1.358: server instructions past this length are cut with "[truncated]".
  maxInstructionChars: 4096,
  aliases: {
    'sonnet': 'claude-sonnet-5-6[1m]',
    'sonnet-5-6': 'claude-sonnet-5-6[1m]',
    'sonnet-5-5': 'claude-sonnet-5-5[1m]',
    'sonnet-5': 'claude-sonnet-5[1m]',
    'haiku': 'claude-haiku-4-5-20251001',
    'opus': 'claude-opus-5-6[1m]',
    'opus-5-6': 'claude-opus-5-6[1m]',
    'fable': 'claude-fable-5-2[1m]',
    'fable-5-1': 'claude-fable-5-1[1m]',
    'fable-5-2': 'claude-fable-5-2[1m]',
    'opus-5': 'claude-opus-5[1m]',
    'opus-5-5': 'claude-opus-5-5[1m]',
    'opus-4-7': 'claude-opus-4-7[1m]',
    'opus-4-8': 'claude-opus-4-8[1m]',
  },
  idPrefix: 'claude-',
  // Claude Code's own aliases, a Bedrock id (`anthropic.claude-…`, or with a region prefix: `us.anthropic.claude-…`) and a Bedrock inference profile ARN.
  cliNames: /^(?:opusplan|default)$|anthropic\.claude-|^arn:aws:bedrock:/i,
}
