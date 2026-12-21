import { HOLDER_GROUPS, HOME_MODULES, REFUSED_LAYOUT_KEYS, layoutProblem, type HolderGroup, type HomeLayout, type HomeModule } from '../shared/home-layout.js'
import { has, join2, type Readers, type Table } from './readers.js'
import { DEFAULT_TICKET_KEY, ticketKeyProblem, ticketUrlProblem, type TicketLinks } from '../shared/tickets.js'

// Reads `[home.<surface>]`: the layout a surface draws Home in (shared/home-layout.ts). A layout picks and orders modules from a closed list; it
// can never draw text, group by anything but holder, drop On you, or hide a need, a session in trouble, a wait past a day or the count of what was cut.

/** The surfaces that draw Home: Discord's `/action_items` and Slack's Home tab. Each gateway names its own (`homeDrawing.surface`). Slack's tab is the classic board unless its table is set here. */
export const HOME_SURFACES = ['discord', 'slack'] as const
const SURFACE_KEYS = ['layout', 'tree_root']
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

/** `[home.discord]`, `[home.slack]`: each an optional `layout` (modules, in order) and `tree_root` (the one session the tree is rooted at). Absent: the surface draws its default. */
export function readHome(doc: Table, r: Readers): Record<string, HomeLayout> {
  const out: Record<string, HomeLayout> = {}
  const home = r.table(doc.home, 'home')
  if (!home) return out
  r.unknownKeys(home, HOME_SURFACES, 'home')
  for (const surface of HOME_SURFACES) {
    const t = r.table(home[surface], `home.${surface}`)
    if (!t) continue
    const path = `home.${surface}`
    refuseLayoutKeys(t, path, r)
    r.unknownKeys(t, [...SURFACE_KEYS, ...Object.keys(REFUSED_LAYOUT_KEYS)], path)
    const modules = readModules<HomeModule>(t, 'layout', path, HOME_MODULES, r)
    const treeRoot = r.str(t, 'tree_root', path)
    if (treeRoot !== undefined && modules && !modules.includes('tree')) r.error(join2(path, 'tree_root'), 'roots the tree, and this layout draws no "tree"')
    if (modules) out[surface] = { modules, ...(treeRoot !== undefined ? { treeRoot } : {}) }
    else if (treeRoot !== undefined && !has(t, 'layout')) r.error(join2(path, 'tree_root'), 'needs a "layout" that draws the "tree"')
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
