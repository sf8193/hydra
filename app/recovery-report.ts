import { registry } from '../sessions/registry.js'
import { transport } from '../sessions/bridge-transport.js'
import { operatorIds } from '../sessions/access.js'
import { gateway } from '../infra/config.js'
import type { LateReport } from '../gateways/gateway.js'

/** The DM operators get when the gateway comes back after an outage (and at boot after a long gap). */
export function sendRecoveryReport(gapMs: number, late?: LateReport): void {
  const hrs = Math.floor(gapMs / 3_600_000)
  const mins = Math.floor((gapMs % 3_600_000) / 60_000)
  const duration = hrs > 0 ? `${hrs}h ${mins}m` : `${mins}m`
  const connected = [...registry.values()].filter(s => transport.has(s.sessionId)).length
  const disconnected = [...registry.values()].filter(s => !transport.has(s.sessionId)).length
  const queuedMsgCount = [...transport.messageQueues.values()].reduce((sum, q) => sum + q.length, 0)
  const report = [
    `**Recovery report** — back online after ${duration} outage`,
    `• Sessions: ${registry.size} total (${connected} connected, ${disconnected} disconnected)`,
    `• Queued messages: ${queuedMsgCount}`,
    ...(late ? lateLines(late) : []),
  ].join('\n')
  for (const userId of operatorIds()) {
    void gateway.sendDM(userId, report).catch(e =>
      process.stderr.write(`daemon: recovery report DM failed: ${e}\n`),
    )
  }
  process.stderr.write(`daemon: sent recovery report (offline ${duration})\n`)
}

/** The late account alone, for a boot whose recovery summary comes from auto-recovery: the operator must still hear of messages left behind. */
export function sendLateNote(late: LateReport): void {
  const lines = lateLines(late)
  if (lines.length === 0) return
  for (const userId of operatorIds()) {
    void gateway.sendDM(userId, ['**Messages while offline**', ...lines].join('\n')).catch(e => process.stderr.write(`daemon: late note DM failed: ${e}\n`))
  }
}

/** What the gateway fetched again after the outage, and what it left: the operator must know a message did not arrive. */
function lateLines(late: LateReport): string[] {
  return [
    ...(late.replayed > 0 ? [`• ${late.replayed} message${late.replayed === 1 ? '' : 's'} replayed (sent while offline, marked late)`] : []),
    ...(late.notRun > 0 ? [`• ${late.notRun} typed command${late.notRun === 1 ? '' : 's'} not run (typed during the outage): send again to run`] : []),
    ...(late.lost > 0 ? [`• ${late.lost} message${late.lost === 1 ? '' : 's'} may not have been delivered: read them in the chat`] : []),
    ...(late.overCap > 0 ? [`• ${late.overCap} older not replayed: over the cap, read them in the chat`] : []),
    ...(late.tooLong ? ['• The gap was over 24 hours: nothing was replayed, read the chat'] : []),
  ]
}
