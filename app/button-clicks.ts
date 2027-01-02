// A gateway has one slot for button clicks: `onButtonClick` replaces the handler, it does not add one (gateways/discord.ts,
// gateways/slack.ts). So the daemon binds it once, here, and every feature's buttons are offered each click; each takes only the
// ids that are its own (`perm:` tool permissions, `cfgprop:` hydra.toml proposals) and ignores the rest. A feature with buttons
// adds its handler to BUTTON_HANDLERS, never calls onButtonClick itself (a test holds that to this file).
import type { ButtonClick, ChatGateway } from '../gateways/gateway.js'
import { STATE_DIR } from '../infra/config.js'
import { permissionClick } from './permission.js'
import { onConfigClick, type TellProposer } from './config-proposals.js'
import { toThread } from './targets.js'
import { decisionClick } from './decisions.js'
import { nowMs } from '../shared/clock.js'

/** The proposing session's thread hears how its proposal ended: queued for a session still starting, never a revive of one that ended.
 *  Wired here, not in app/config-proposals.ts, so that module loads no session registry when it is imported. */
const tellThread: TellProposer = async (thread, text) => {
  const r = await toThread(thread, text, { initiator: 'config-propose', source: 'config-propose', queue: true }, false)
  return r.ok ? undefined : r.failure.reason
}

/** A click on a proposal's button (`cfgprop:`); any other id is not its own. */
export function configProposalClick(click: ButtonClick): void { void onConfigClick(click, nowMs(), STATE_DIR, tellThread) }

/** A click on a decision's option button (`decision:`); any other id is not its own. */
export function decisionButtonClick(click: ButtonClick): void { void decisionClick(click) }

export const BUTTON_HANDLERS: ReadonlyArray<(click: ButtonClick) => void> = [permissionClick, configProposalClick, decisionButtonClick]

export function bindButtonClicks(g: ChatGateway, handlers = BUTTON_HANDLERS): void {
  g.onButtonClick(click => { for (const h of handlers) h(click) })
}
