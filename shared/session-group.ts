// Which group of the web app a root chat sits in. Pure: the config's groups and what is known of the chat in, a group id out.
import type { GroupDef, SlackApp } from '../config/types.js'

export type BoardGroup = { id: string; label: string }

/** The id of the group hydra makes for a Slack app. No declared id can start with it (config/load-groups.ts). */
export const SYNTHETIC_SLACK_PREFIX = 'slack:'

/** Where chats in no group go on the page, and what "no group" is written as to a model or `--group`. Neither can be declared. */
export const OTHER_GROUP_ID = 'other'
export const NO_GROUP_ID = 'none'

type Apps = Readonly<Record<string, Pick<SlackApp, 'id' | 'displayName'>>>

/** The declared groups in file order, then, with two or more Slack apps, one for each app no declared group claims. Empty: no grouping. */
export function effectiveGroups(groups: readonly GroupDef[] = [], slackApps: Apps): BoardGroup[] {
  const apps = Object.values(slackApps)
  const unclaimed = apps.length < 2 ? [] : apps.filter(a => !groups.some(g => g.slackApps?.includes(a.id)))
  return [
    ...groups.map(g => ({ id: g.id, label: g.label })),
    ...unclaimed.map(a => ({ id: SYNTHETIC_SLACK_PREFIX + a.id, label: a.displayName })),
  ]
}

/** Whether a chat can be moved to `id`: a declared group, or a Slack app's. */
export const isGroup = (id: string, groups: readonly GroupDef[] | undefined, slackApps: Apps): boolean => effectiveGroups(groups, slackApps).some(g => g.id === id)

export type RootGroupInput = {
  /** The operator's move: a group id, or '' for none. */
  manualGroup?: string
  /** A model's guess: the last resort. */
  inferredGroup?: string
  specialist?: string
  /** The Slack apps the chat is bound to. */
  slackApps?: readonly string[]
  /** Folders the chat works in, absolute. */
  paths?: readonly (string | undefined)[]
}

/**
 * The chat's group id, or undefined for none. The first that answers wins: the operator's move, the specialist, the Slack app, the
 * folder, the guess. A stored id that names no group now is passed over.
 * Several Slack apps: a declared group beats a synthetic one, and among declared groups the file's order decides.
 * Several folders: the longest matching group path wins, then the file's order.
 */
export function resolveRootGroup(input: RootGroupInput, groups: readonly GroupDef[] = [], slackApps: Apps): string | undefined {
  const valid = new Set(effectiveGroups(groups, slackApps).map(g => g.id))
  if (!valid.size) return undefined
  const { manualGroup, inferredGroup, specialist, slackApps: bound = [], paths = [] } = input
  if (manualGroup === '') return undefined
  if (manualGroup && valid.has(manualGroup)) return manualGroup
  return (specialist !== undefined ? groups.find(g => g.specialists?.includes(specialist))?.id : undefined)
    ?? groups.find(g => g.slackApps?.some(a => bound.includes(a)))?.id
    ?? bound.map(a => SYNTHETIC_SLACK_PREFIX + a).find(id => valid.has(id))
    ?? byPath(paths, groups)
    ?? (inferredGroup && valid.has(inferredGroup) ? inferredGroup : undefined)
}

/** The group with the longest path that is, or holds, one of the chat's folders. */
function byPath(paths: readonly (string | undefined)[], groups: readonly GroupDef[]): string | undefined {
  const folders = paths.flatMap(p => p ? [p.replace(/(?<=.)\/+$/, '')] : [])
  let best: string | undefined
  let length = 0
  for (const g of groups) {
    for (const prefix of g.paths ?? []) {
      if (prefix.length > length && folders.some(f => f === prefix || f.startsWith(prefix === '/' ? '/' : `${prefix}/`))) [best, length] = [g.id, prefix.length]
    }
  }
  return best
}
