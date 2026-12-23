import { HOLDER_GROUPS, HOME_MODULES, LINE_MODULES, REFUSED_LAYOUT_KEYS, layoutProblem, lineProblem, type HolderGroup, type HomeModule, type HomeSetting, type ItemField, type LineModule } from '../shared/home-layout.js'
import { has, isTable, join2, type Readers, type Table } from './readers.js'
import { LINK_KINDS, type LinkKind } from '../shared/home-board.js'
import { HANDOFF_SIZES } from '../shared/feed.js'
import type { LinkIcons } from '../shared/link-icons.js'
import { DEFAULT_TICKET_KEY, ticketKeyProblem, ticketUrlProblem, type TicketLinks } from '../shared/tickets.js'

// Reads `[home.<surface>]`: the layout a surface draws Home in (shared/home-layout.ts). A layout picks and orders modules from a closed list; it
// can never draw text, group by anything but holder, drop On you, or hide a need, a session in trouble, a wait past a day or the count of what was cut.

/** The surfaces that draw Home: Discord's `/action_items` and Slack's Home tab. Each gateway names its own (`homeDrawing.surface`). Slack's tab is the classic board unless its table is set here. */
export const HOME_SURFACES = ['discord', 'slack'] as const
const SURFACE_KEYS = ['layout', 'tree_root', 'line', 'size']
/** The surfaces whose holder groups may draw `small` (each case a block of numbered steps): Discord's `/action_items`. Slack's Home tab keeps its own. */
const SIZED_SURFACES: readonly string[] = ['discord']
/** What an icon may not hold: whitespace, or a mark that would open markup or a link on either platform (a custom `<:emoji:id>` draws only on Discord). */
const ICON_BAD = /[\s<>[\]()*_~`|\\@#]/
const ICON_MAX = 32

/**
 * `[home] link_icons`: the icon a kind of link draws with on the board and in every feed, in place of the ↗ after its name (shared/link-icons.ts). A kind left out
 * keeps its default. Absent: every kind its default.
 */
export function readLinkIcons(doc: Table, r: Readers): LinkIcons | undefined {
  if (!isTable(doc.home)) return undefined
  const path = 'home.link_icons'
  const t = r.table(doc.home.link_icons, path)
  if (!t) return undefined
  r.unknownKeys(t, LINK_KINDS, path)
  const out: Partial<Record<LinkKind, string>> = {}
  for (const kind of LINK_KINDS) {
    const icon = r.str(t, kind, path)
    if (icon === undefined) continue
    if (ICON_BAD.test(icon) || icon.length > ICON_MAX) r.error(join2(path, kind), `"${icon}" must be one emoji that every platform draws, like "🔗": no spaces or markup, and no custom emoji (<:name:id> draws only on Discord)`)
    else out[kind] = icon
  }
  return Object.keys(out).length ? out : undefined
}

/** The keys of `[tickets]`: where a ticket key opens, and what a key looks like. */
const TICKET_KEYS = ['url', 'key']

/** One list of modules, read at `path`: the closed list it may name is `allowed`. Undefined when absent or refused (the refusal is reported). */
export function readModules<T extends string>(t: Table, key: string, path: string, allowed: readonly T[], r: Readers): T[] | undefined {
  if (!has(t, key)) return undefined
  const problem = layoutProblem(t[key], allowed)
  if (problem) { r.error(join2(path, key), problem); return undefined }
  return t[key] as T[]
}

/** The keys a layout table may not set, refused by name with the reason; any other unknown key is refused by the generic check. */
export function refuseLayoutKeys(t: Table, path: string, r: Readers): void {
  for (const k of Object.keys(t)) if (Object.hasOwn(REFUSED_LAYOUT_KEYS, k)) r.error(join2(path, k), `${REFUSED_LAYOUT_KEYS[k]}`)
}

/** A `line` (the order of an item's fields), read at `path`; undefined when absent or refused (the refusal is reported). */
function readLine(t: Table, path: string, r: Readers): ItemField[] | undefined {
  if (!has(t, 'line')) return undefined
  const problem = lineProblem(t.line)
  if (problem) { r.error(join2(path, 'line'), problem); return undefined }
  return t.line as ItemField[]
}

/**
 * `[home.discord]`, `[home.slack]`: each an optional `layout` (modules, in order), `tree_root` (the one session the tree is rooted at), `line` (the order of an item's fields)
 * and, on Discord only, `size` (`small`: each case a block of numbered steps, as a small hand-off feed draws it),
 * and a table per module whose items are lines (`[home.discord.on_you]`, `.on_me`, `.on_others`, `.tree`) with its own `line`. Absent: the surface draws its default.
 */
export function readHome(doc: Table, r: Readers): Record<string, HomeSetting> {
  const out: Record<string, HomeSetting> = {}
  const home = r.table(doc.home, 'home')
  if (!home) return out
  r.unknownKeys(home, [...HOME_SURFACES, 'link_icons'], 'home')
  for (const surface of HOME_SURFACES) {
    const t = r.table(home[surface], `home.${surface}`)
    if (!t) continue
    const path = `home.${surface}`
    refuseLayoutKeys(t, path, r)
    r.unknownKeys(t, [...SURFACE_KEYS, ...LINE_MODULES, ...Object.keys(REFUSED_LAYOUT_KEYS)], path)
    const modules = readModules<HomeModule>(t, 'layout', path, HOME_MODULES, r)
    const treeRoot = r.str(t, 'tree_root', path)
    if (treeRoot !== undefined && modules && !modules.includes('tree')) r.error(join2(path, 'tree_root'), 'roots the tree, and this layout draws no "tree"')
    else if (treeRoot !== undefined && !has(t, 'layout')) r.error(join2(path, 'tree_root'), 'needs a "layout" that draws the "tree"')
    const line = readLine(t, path, r)
    const size = r.oneOf(t, 'size', path, HANDOFF_SIZES)
    if (size !== undefined && !SIZED_SURFACES.includes(surface)) r.error(join2(path, 'size'), `draws only on ${SIZED_SURFACES.map(s => `[home.${s}]`).join(', ')}: this surface keeps its own layout`)
    const lines: Partial<Record<LineModule, ItemField[]>> = {}
    for (const m of LINE_MODULES) {
      const mt = r.table(t[m], join2(path, m))
      if (!mt) continue
      r.unknownKeys(mt, ['line'], join2(path, m))
      const l = readLine(mt, join2(path, m), r)
      if (l) lines[m] = l
    }
    if (surface === 'slack' && !modules && (line || Object.keys(lines).length)) r.warn(path, 'sets a `line` and no `layout`: the Slack Home tab is the classic board until `layout` is set, so the `line` draws nothing')
    const setting: HomeSetting = { ...(modules ? { modules } : {}), ...(modules && treeRoot !== undefined ? { treeRoot } : {}), ...(line ? { line } : {}), ...(Object.keys(lines).length ? { lines } : {}), ...(size === 'small' && SIZED_SURFACES.includes(surface) ? { size } : {}) }
    if (Object.keys(setting).length) out[surface] = setting
  }
  return out
}

/** A specialist's `home_layout`: the order of the three holder groups its overview draws (all three, once each: readModules requires them). Undefined when absent or refused. */
export const readSpecialistLayout = (t: Table, path: string, r: Readers): HolderGroup[] | undefined => readModules<HolderGroup>(t, 'home_layout', path, HOLDER_GROUPS, r)

/** `[tickets]`: `url` (where a key such as NOCF-123 opens, `{key}` in its place) and `key` (what a key looks like; the default is capital letters, a dash and a number). Absent `url`: no key is linked. */
export function readTickets(doc: Table, r: Readers): TicketLinks | undefined {
  const t = r.table(doc.tickets, 'tickets')
  if (!t) return undefined
  r.unknownKeys(t, TICKET_KEYS, 'tickets')
  const url = r.str(t, 'url', 'tickets')
  const key = r.str(t, 'key', 'tickets')
  const problem = (k: string, v: string | undefined, why: (s: string) => string | undefined): boolean => { const p = v === undefined ? undefined : why(v); if (p) r.error(join2('tickets', k), p); return !!p }
  const bad = [problem('url', url, ticketUrlProblem), problem('key', key, ticketKeyProblem)].some(Boolean)
  if (key !== undefined && url === undefined) r.error('tickets.key', 'says what a key looks like, and nothing links without "url"')
  return url !== undefined && !bad ? { url, key: key ?? DEFAULT_TICKET_KEY } : undefined
}
