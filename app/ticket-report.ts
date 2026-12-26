// report_linear_ticket: which chat a ticket the hydra mod saw belongs to.

import { recordTicket } from '../infra/linear-tickets.js'
import { DEFAULT_SESSION_CHANNEL } from '../infra/config.js'
import { registry } from '../sessions/registry.js'
import { engineProfile } from '../shared/engines/index.js'

export function reportLinearTicket(callerSessionId: string | undefined, said: Parameters<typeof recordTicket>[1]): string {
  const caller = callerSessionId ?? 'main'
  const info = registry.get(caller)
  // Only the mod can tell Linear's words from the model's, so an engine without it reports nothing.
  const thread = caller === 'main' ? DEFAULT_SESSION_CHANNEL : info && engineProfile(info.engine).runsHydraMod ? info.threadId : undefined
  if (!thread) throw new Error('report_linear_ticket: only a session running hydra\'s mod reports tickets')
  return recordTicket(thread, said)
}
