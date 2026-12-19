/**
 * The Home layout: the third layer of the Home design language (docs/home-board-language.md). Primitives (a session, its turn, a need, an
 * item) make modules (a row, an item line, a holder group, a tree, an overview); a layout is an ordered list of modules from the closed
 * list below, and each surface a gateway draws Home on draws the one it is given. A layout holds no text and no data: it
 * picks and orders, and the board's data fills each module. What a layout can never do is set here too, so the config loader and the
 * renderers read one rule.
 */

/** A holder group, as a module: whose turn its items wait on. The order of this list is the order a session's overview draws them in. */
export const HOLDER_GROUPS = ['on_you', 'on_me', 'on_others'] as const
export type HolderGroup = (typeof HOLDER_GROUPS)[number]

/** Every module a surface's layout may name: the holder groups drawn board-wide, the tree of sessions (where a gateway nests children under their parent, it nests them; otherwise a session is a row with its builders), the line of sessions idle over a day, and the finished sessions. */
export const HOME_MODULES = [...HOLDER_GROUPS, 'tree', 'idle', 'recent'] as const
export type HomeModule = (typeof HOME_MODULES)[number]

/** A surface's layout: its modules in the order they are drawn, and the one session its tree is rooted at, when it is not every session. */
export type HomeLayout = { modules: readonly HomeModule[]; treeRoot?: string }

/** Every surface's default: the three holder groups board-wide, then every session, those idle over a day, and the finished ones. (A surface that has an older board of its own keeps it until its config opts in.) */
export const DEFAULT_LAYOUT: HomeLayout = { modules: ['on_you', 'on_me', 'on_others', 'tree', 'idle', 'recent'] }

/** What waits on whom: the three holder groups, and nothing else. A session in trouble is still drawn (a layout without a tree draws only those), and a session's own turn of "you" is in On you. The default of Discord's `/action_items`. */
export const NEEDS_LAYOUT: HomeLayout = { modules: ['on_you', 'on_me', 'on_others'] }

/** Who is running: the tree of sessions and those idle over a day. The fixed layout of Discord's `/sessions`; `recent` stays an opt-in module (a finished result reaches the operator as an item from its parent). It has no holder group, so a row draws its own needs: no module above lists them for it. */
export const SESSIONS_LAYOUT: HomeLayout = { modules: ['tree', 'idle'] }

/**
 * What no layout may do, by the key someone would reach for, each with the reason the loader gives. The closed list of modules is
 * the whole of what a layout says; these keys are refused by name so the refusal says why, not only "unknown key".
 */
export const REFUSED_LAYOUT_KEYS: Readonly<Record<string, string>> = {
  text: 'a layout draws no text of its own: it picks modules from the closed list',
  title: 'a layout draws no text of its own: it picks modules from the closed list',
  markdown: 'a layout draws no text of its own: it picks modules from the closed list',
  header: 'a layout draws no text of its own: it picks modules from the closed list',
  footer: 'a layout draws no text of its own: it picks modules from the closed list',
  group_by: 'a layout groups by holder only (on_you, on_me, on_others)',
  sort: 'a layout cannot reorder inside a group: each is oldest first',
  order_by: 'a layout cannot reorder inside a group: each is oldest first',
  hide: 'a layout cannot hide a need, a session in trouble, a wait past a day or the count of what was cut',
  hide_needs: 'a layout cannot hide a need',
  hide_trouble: 'a layout cannot hide a session in trouble',
  hide_old: 'a layout cannot hide a wait past a day',
  hide_counts: 'a layout cannot hide the count of what was cut',
  hide_cut: 'a layout cannot hide the count of what was cut',
  max_age: 'a layout cannot hide a wait past a day',
  fields: 'a layout cannot add fields to an item',
}

/** Why `modules` is no layout from `allowed`, or undefined when it is one: a list of modules from the closed list, each once, with the three holder groups among them and On you first: every held item is then in a board-wide group, whatever happens to its row (idle, folded or cut). */
export function layoutProblem(modules: unknown, allowed: readonly string[]): string | undefined {
  if (!Array.isArray(modules) || !modules.every(m => typeof m === 'string')) return `must be a list of modules, from: ${allowed.join(', ')}`
  const unknown = modules.filter(m => !allowed.includes(m))
  if (unknown.length) return `${unknown.map(m => `"${m}"`).join(', ')} ${unknown.length === 1 ? 'is' : 'are'} not in the closed list of modules: ${allowed.join(', ')}`
  const twice = modules.find((m, i) => modules.indexOf(m) !== i)
  if (twice !== undefined) return `"${twice}" is listed twice: a module is drawn once`
  const missing = HOLDER_GROUPS.filter(g => !modules.includes(g))
  if (missing.length) return `must include ${missing.map(g => `"${g}"`).join(', ')}: leaving ${missing.length === 1 ? 'it' : 'them'} out would hide the items held by ${missing.map(g => g === 'on_you' ? 'the operator' : g === 'on_me' ? 'me' : 'others').join(' or ')}`
  if (modules[0] !== 'on_you') return 'must put "on_you" first: what waits on the operator leads, so a page cut never takes it before the rest'
  return undefined
}

