import { HOLDER_GROUPS, HOME_MODULES, REFUSED_LAYOUT_KEYS, layoutProblem, type HolderGroup, type HomeLayout, type HomeModule } from '../shared/home-layout.js'
import { has, join2, type Readers, type Table } from './readers.js'

// Reads `[home.<surface>]`: the layout a surface draws Home in (shared/home-layout.ts). A layout picks and orders modules from a closed list; it
// can never draw text, group by anything but holder, drop On you, or hide a need, a session in trouble, a wait past a day or the count of what was cut.

/** The surfaces that draw Home: Discord's `/action_items` and Slack's Home tab. Each gateway names its own (`homeDrawing.surface`). Slack's tab is the classic board unless its table is set here. */
export const HOME_SURFACES = ['discord', 'slack'] as const
const SURFACE_KEYS = ['layout', 'tree_root']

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
    // With no tree, no row draws a session's items: each holder group must be listed, or an item held by me or by others is drawn nowhere.
    const dropped = modules && !modules.includes('tree') ? (['on_me', 'on_others'] as const).filter(g => !modules.includes(g)) : []
    if (dropped.length) r.error(join2(path, 'layout'), `draws no "tree", so ${dropped.map(g => `"${g}"`).join(' and ')} must be listed: an item held by ${dropped.includes('on_me') ? 'me' : 'others'} would be drawn nowhere`)
    if (modules && !dropped.length) out[surface] = { modules, ...(treeRoot !== undefined ? { treeRoot } : {}) }
    else if (treeRoot !== undefined && !has(t, 'layout')) r.error(join2(path, 'tree_root'), 'needs a "layout" that draws the "tree"')
  }
  return out
}

/** A specialist's `home_layout`: the order of the three holder groups its overview draws. It sets their order only: a group left out would hide its items. Undefined when absent or refused. */
export function readSpecialistLayout(t: Table, path: string, r: Readers): HolderGroup[] | undefined {
  const order = readModules<HolderGroup>(t, 'home_layout', path, HOLDER_GROUPS, r)
  const missing = order && HOLDER_GROUPS.filter(g => !order.includes(g))
  if (missing?.length) { r.error(join2(path, 'home_layout'), `must list ${HOLDER_GROUPS.map(g => `"${g}"`).join(', ')}: it sets their order, and leaving ${missing.map(g => `"${g}"`).join(' or ')} out would hide the items it holds`); return undefined }
  return order
}
