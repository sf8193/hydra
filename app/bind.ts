/**
 * Everything the daemon switches on at boot instead of at import: each module defines its listeners in a bind
 * function, and this is the one list of them. daemon.ts calls bindDaemon() once, before the engines start.
 * (The delivery gate is armed separately in daemon.ts: it must be set before queued messages are restored.)
 */
import { bindDeliveryNotice } from '../sessions/delivery-notice.js'
import { bindSpecialistPointers } from '../sessions/specialists.js'
import { bindToolSurface } from '../sessions/tool-surface.js'
import { bindLinkIcons, bindPreviewConfig, bindVoiceConfig } from '../infra/hydra-config.js'
import { bindRestrictedLog } from './restricted.js'
import { bindPiggybackCleanup } from '../sessions/codex-piggyback.js'
import { bindRouter } from './router.js'
import { bindCliIdempotency } from './cli-handler.js'
import { bindPermissionCleanup } from './permission.js'
import { bindReplyGuard, rearmReportsOwed } from './reply-guard.js'
import { bindSpecialistThreadDrop } from './specialist-thread.js'
import { bindTypedDeliveryFlush } from './typed-delivery.js'
import { bindDeliveryExpectations } from './delivery-expectation.js'
import { bindWelcome } from './welcome.js'
import { bindDecisionWithdrawals } from './decisions.js'
import { bindHomeCommand } from './home-command.js'
import { bindDecisionNotices } from './decision-notices.js'
import { bindDecisions } from './decisions.js'
import { bindRollingNotes } from './rolling-notes.js'
import { bindFeeds } from './feeds.js'
import { bindProgressLog } from './progress-log.js'
import { bindHandoffLog } from '../infra/handoff-log.js'
import { bindDashboard } from './dashboard.js'
import { bindItemClosers } from './item-closers.js'
import { bindWebQuiet } from './web-quiet.js'

export function bindDaemon(): void {
  bindPreviewConfig()
  bindLinkIcons()
  bindVoiceConfig()
  bindSpecialistPointers()
  bindToolSurface()
  bindRestrictedLog()
  bindDeliveryNotice()
  bindPiggybackCleanup()
  bindRouter()
  bindCliIdempotency()
  bindPermissionCleanup()
  bindReplyGuard()
  rearmReportsOwed()  // reports owed when the daemon stopped (persisted on the records)
  bindSpecialistThreadDrop()
  bindTypedDeliveryFlush()
  bindDeliveryExpectations()
  bindWelcome()
  bindDecisionWithdrawals()
  bindHomeCommand()
  bindDecisionNotices()
  bindDecisions()
  bindRollingNotes()
  bindFeeds()
  bindProgressLog()
  bindHandoffLog()
  bindDashboard()
  bindItemClosers()
  bindWebQuiet()
}
