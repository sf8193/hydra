// report_linear_ticket: which chat a ticket the hydra mod saw belongs to. Who may report is sessions/tool-surface.ts reportsTickets.

import { recordTicket } from '../infra/linear-tickets.js'
import { DEFAULT_SESSION_CHANNEL } from '../infra/config.js'
import { registry } from '../sessions/registry.js'

export function reportLinearTicket(callerSessionId: string | undefined, said: Parameters<typeof recordTicket>[1]): string {
  const caller = callerSessionId ?? 'main'
  const thread = caller === 'main' ? DEFAULT_SESSION_CHANNEL : registry.get(caller)?.threadId
  if (!thread) throw new Error('report_linear_ticket: the caller has no chat to list it beside')
  return recordTicket(thread, said)
}
