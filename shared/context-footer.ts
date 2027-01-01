// Pure parser for Claude Code's bottom context-usage footer. Zero I/O, safe for Tier 0 and remote host workers.

// Only labeled forms count: `ctx: N%` (hydra's mod, mod/hooks/register.ts) and a progress bar followed
// by `N%` (an operator's own statusline). A bare `N%` is not enough — Claude Code's own "Context left until
// auto-compact: N%" shares the footer and reports REMAINING, not used.
const INPUT_RULE_RE = /^\s*─{8,}\s*$/
const CTX_LABEL_RE = /\bctx:\s*(\d+(?:\.\d+)?)%/
const CTX_BAR_RE = /[█░]+\s*(\d+(?:\.\d+)?)%/

// Which footer form matched: 'ctx' (a `ctx: N%` label) or 'bar' (a progress bar then N%); 'ctx' wins when both render.
export type ContextFooter = { percent: number; shape: 'ctx' | 'bar' }

export function parseContextFooter(pane: string): ContextFooter | null {
  const lines = pane.trimEnd().split('\n')
  let rule = -1
  for (let i = lines.length - 1; i >= 0; i--) {
    if (INPUT_RULE_RE.test(lines[i])) { rule = i; break }
  }
  if (rule === -1) return null
  const footer = lines.slice(rule + 1).join('\n')
  const label = footer.match(CTX_LABEL_RE)
  if (label) return { percent: Math.round(parseFloat(label[1])), shape: 'ctx' }
  const bar = footer.match(CTX_BAR_RE)
  return bar ? { percent: Math.round(parseFloat(bar[1])), shape: 'bar' } : null
}

export const parseContextPercent = (pane: string): number | null => parseContextFooter(pane)?.percent ?? null

export type ResolvedContext = {
  usedTokens: number
  contextWindow: number
  percent: number
  switched: boolean
  diverged: boolean
}

// Window suffix and a trailing date stripped: `claude-x-5-20260101` and `claude-x-5[1m]` are the model `claude-x-5`.
export const baseModel = (id: string): string => id.replace(/\[1m\]$/, '').replace(/-\d{8}$/, '')

/**
 * Single owner for Claude context-% resolution (shared by local and remote `ClaudeEngine.usage()`):
 * transcript-primary when launch window is known and unswitched; `ctx:` footer overrides on `/model` switch;
 * operator `bar` footers never override the transcript (they can rescale to 100% at auto-compact).
 */
export function resolveClaudeContext(
  launchModel: string | undefined,
  turn: { tokens: number; model: string } | null | undefined,
  footer: ContextFooter | null | undefined,
  contextWindowOf: (model: string | undefined) => number | null | undefined,
): ResolvedContext | null {
  const window = contextWindowOf(launchModel)
  if (!window || !turn) {
    return footer ? { usedTokens: 0, contextWindow: 0, percent: footer.percent, switched: false, diverged: false } : null
  }
  const switched = baseModel(turn.model) !== baseModel(launchModel!) || turn.tokens > window
  const contextWindow = switched && turn.tokens > 200_000 ? Math.max(window, 1_000_000) : window
  const transcriptPct = Math.min(100, Math.round(turn.tokens * 100 / contextWindow))
  if (switched && footer?.shape === 'ctx') {
    return { usedTokens: 0, contextWindow: 0, percent: footer.percent, switched: true, diverged: false }
  }
  const diverged = footer?.shape === 'ctx' && Math.abs(footer.percent - transcriptPct) >= 2
  return { usedTokens: turn.tokens, contextWindow, percent: transcriptPct, switched, diverged }
}
