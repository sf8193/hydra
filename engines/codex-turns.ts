// What a Codex thread's turn history says (`thread/resume`): the turn in progress, the last one that ended, and whether a start whose outcome was
// never learned is in it. Pure: codex-engine.ts asks for the history and acts on the answer.

type CodexTurnItemPart = { type?: unknown; text?: unknown }
type CodexTurnItem = {
  type?: unknown
  role?: unknown
  text?: unknown
  content?: unknown
}
export type CodexTurn = {
  id?: unknown
  status?: unknown
  completedAt?: unknown
  items?: unknown
}

function turnStatusOf(turn: CodexTurn | null | undefined): string | undefined {
  const s = turn?.status
  if (typeof s === 'string') return s
  if (s && typeof s === 'object' && typeof (s as { type?: unknown }).type === 'string') {
    return (s as { type: string }).type
  }
  return undefined
}

/** ID of the newest in-progress turn in a thread/resume history, if any. */
export function activeTurnId(turns: readonly unknown[]): string | null {
  const found = turns.findLast(raw => {
    const status = turnStatusOf(raw as CodexTurn | null | undefined)
    return status === 'inProgress' || status === 'active'
  }) as CodexTurn | undefined
  return typeof found?.id === 'string' ? found.id : null
}

export type ReconciledTurn = { turnId: string; status: string; completedAt: number | null; lastAgentText: string | null }
const TERMINAL_TURN = new Set(['completed', 'interrupted', 'failed'])

/** The last turn of a thread/resume history when it is terminal and nothing is
 *  in progress, else null. Text comes from its last agentMessage item; resume
 *  returns items with itemsView "full" (live-checked on codex-cli 0.157.1), and a
 *  "notLoaded" turn has none, so its text is null. completedAt is epoch seconds. */
export function reconciledTurn(turns: readonly unknown[]): ReconciledTurn | null {
  if (activeTurnId(turns)) return null
  const last = turns.at(-1) as CodexTurn | null | undefined
  const status = turnStatusOf(last)
  if (typeof last?.id !== 'string' || !status || !TERMINAL_TURN.has(status)) return null
  const items = Array.isArray(last.items) ? (last.items as CodexTurnItem[]) : []
  const msg = items.findLast(i => i?.type === 'agentMessage' && typeof i.text === 'string' && i.text.trim())
  const text = typeof msg?.text === 'string' ? msg.text : null
  return { turnId: last.id, status, completedAt: typeof last.completedAt === 'number' ? last.completedAt : null, lastAgentText: text }
}

/**
 * Determine whether an uncertain start appears in authoritative history.
 * Only exact user-input text on turns newer than the pre-send boundary counts.
 * null means the supplied history cannot establish that boundary.
 */
export function findUncertainDelivery(turns: readonly CodexTurn[], afterTurnId: string | null, text: string): boolean | null {
  let candidates: readonly CodexTurn[] = turns
  if (afterTurnId) {
    const boundary = turns.findIndex(turn => turn?.id === afterTurnId)
    if (boundary < 0) return null
    candidates = turns.slice(boundary + 1)
  }
  const found = candidates.some(turn => {
    const items = Array.isArray(turn?.items) ? (turn.items as CodexTurnItem[]) : []
    return items.some(item => {
      const isUser = item?.type === 'userMessage' || item?.type === 'user_message' ||
        (item?.type === 'message' && item?.role === 'user')
      if (!isUser) return false
      if (typeof item.text === 'string' && item.text === text) return true
      if (typeof item.content === 'string') return item.content === text
      if (!Array.isArray(item.content)) return false
      return (item.content as CodexTurnItemPart[]).some(part => {
        const isText = part?.type === 'inputText' || part?.type === 'input_text' || part?.type === 'text'
        return isText && part?.text === text
      })
    })
  })
  return found ? true : candidates.some(turn => !Array.isArray(turn?.items)) ? null : false
}
