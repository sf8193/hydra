// The icon a link draws with on the board and in every feed (`[home] link_icons`): a kind with an icon draws it before the link, outside the link's text, and
// no ↗. A leaf module: the gateways draw links and cannot import hydra.toml's loader (config.ts builds the gateway), so the daemon registers where the
// config comes from (infra/hydra-config.ts bindLinkIcons). Until then, and for a kind the config leaves out, each kind has its default.

import { linkKind, type LinkKind } from './home-board.js'
import { actFace, type Act } from './acts.js'

/** Each kind's icon when `[home] link_icons` sets none. Plain emoji, which every platform draws. */
export const DEFAULT_LINK_ICONS: Readonly<Record<LinkKind, string>> = { slack: '🔗', task: '⚙️' }
/** `[home] link_icons` as written: an icon per kind it names. */
export type LinkIcons = Readonly<Partial<Record<LinkKind, string>>>

let source: () => LinkIcons | undefined = () => undefined
/** The daemon says where the live hydra.toml's `[home] link_icons` is. */
export const registerLinkIcons = (icons: () => LinkIcons | undefined): void => { source = icons }

/**
 * A link as a board line or a feed draws it, `link` drawing a name linked to its URL in the gateway's markup: with an icon, the icon and then the link
 * named for what it opens; without, the link alone, its name followed by ↗ when it is a direct link (`direct`: where the move is done). The direct link of
 * a step with an act (shared/acts.ts) draws the act's icon and word in place of its kind's.
 */
export function linkFace(l: { url: string; label: string }, direct: boolean, link: (text: string) => string, act?: Act): string {
  const f = direct ? actFace(act, l.label) : undefined
  if (f) return `${f.icon} ${link(f.word)}`
  const kind = linkKind(l.url)
  const icon = kind ? source()?.[kind] ?? DEFAULT_LINK_ICONS[kind] : undefined
  return icon ? `${icon} ${link(l.label)}` : link(direct ? `${l.label} ↗` : l.label)
}
