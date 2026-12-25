/**
 * The Home board on demand (a gateway's `onHomeRequest`, Discord's `/action_items`): the operator gets the board, anyone else a refusal.
 * Where the gateway has no such command (Slack keeps its Home tab live instead), this binds nothing.
 */

import { gateway } from '../infra/config.js'
import { operatorIds } from '../sessions/access.js'
import { homeBoardFor, homeHoldersFor } from './dashboard.js'
import type { HomeAutocompleteRequest, HomeRequest } from '../gateways/gateway.js'

export const HOME_REFUSAL = "Not authorized: only hydra.toml's operator can open the Home board."

export async function answerHomeRequest(req: HomeRequest): Promise<void> {
  if (!operatorIds().includes(req.userId)) return req.refuse(HOME_REFUSAL)
  await req.answer(await homeBoardFor(req.channelId, req.all, req.rows, req.layout, req.who))
}

export async function answerHomeAutocomplete(req: HomeAutocompleteRequest): Promise<string[]> {
  if (!operatorIds().includes(req.userId)) return []
  const holders = await homeHoldersFor(req.channelId, req.all)
  const q = req.query.trim().toLowerCase()
  const matches = q
    ? [...holders.filter(h => h.toLowerCase().startsWith(q)), ...holders.filter(h => !h.toLowerCase().startsWith(q) && h.toLowerCase().includes(q))]
    : holders
  return matches.slice(0, 25)
}

export function bindHomeCommand(): void {
  gateway.onHomeRequest?.(operatorIds, answerHomeRequest, answerHomeAutocomplete)
}
