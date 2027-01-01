/** Hook events Codex registers in per-session CODEX_HOME/hooks.json (PostToolUse is omitted: background PostToolUse can fire after Stop). */
export const CODEX_HOOK_EVENTS = ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'Stop'] as const
export type CodexHookEvent = typeof CODEX_HOOK_EVENTS[number]
export const isCodexHookEvent = (event: string | undefined): event is CodexHookEvent =>
  CODEX_HOOK_EVENTS.includes(event as CodexHookEvent)
