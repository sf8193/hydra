// A gateway has one slot for button clicks: `onButtonClick` replaces the handler, it does not add one (gateways/discord.ts,
// gateways/slack.ts). So the daemon binds it once, here, and every feature's buttons are offered each click; each takes only the
// ids that are its own (`perm:` tool permissions, `cfgprop:` hydra.toml proposals) and ignores the rest. A feature with buttons
// adds its handler to BUTTON_HANDLERS, never calls onButtonClick itself (a test holds that to this file).
import type { ButtonClick, ChatGateway } from '../gateways/gateway.js'
import { permissionClick } from './permission.js'
import { configProposalClick } from './config-proposals.js'

export const BUTTON_HANDLERS: ReadonlyArray<(click: ButtonClick) => void> = [permissionClick, configProposalClick]

export function bindButtonClicks(g: ChatGateway, handlers = BUTTON_HANDLERS): void {
  g.onButtonClick(click => { for (const h of handlers) h(click) })
}
