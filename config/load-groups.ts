// Reads [groups.<id>]: the collapsible sections of the web app, and the rules that put a chat in one (shared/session-group.ts).
import { isAbsolute, resolve } from 'path'
import { NO_GROUP_ID, OTHER_GROUP_ID } from '../shared/session-group.js'
import { join2, type Table, type Readers } from './readers.js'
import type { GroupDef, SlackApp, Specialist } from './types.js'

// No ':', so a declared id never equals a synthetic `slack:<app>` one.
const GROUP_ID_RE = /^[a-z0-9][a-z0-9_-]{0,34}$/
const GROUP_KEYS = ['label', 'description', 'specialists', 'slack_apps', 'paths']

export function readGroups(doc: Table, r: Readers, specialists: Record<string, Specialist>, slackApps: Record<string, SlackApp>): GroupDef[] {
  const { error, unknownKeys, table, str, strList, expand } = r
  const groups: GroupDef[] = []
  /** Which group took each specialist and Slack app: a chat must have one answer. */
  const taken = new Map<string, string>()
  const members = (t: Table, key: 'specialists' | 'slack_apps', group: string, declared: object, header: string): string[] | undefined =>
    strList(t, key, `groups.${group}`)?.filter((id, i) => {
      const at = `groups.${group}.${key}[${i}]`
      const first = taken.get(`${key} ${id}`)
      if (!Object.hasOwn(declared, id)) error(at, `no [${header}.${id}]: declare it in hydra.toml first`)
      else if (first) error(at, `"${id}" is already in [groups.${first}]`)
      else { taken.set(`${key} ${id}`, group); return true }
      return false
    })
  const text = (t: Table, key: string, path: string, max: number): string | undefined => {
    const v = str(t, key, path)?.trim()
    if (v === undefined || [...v].length <= max) return v
    error(join2(path, key), `must be at most ${max} characters`)
    return undefined
  }

  for (const [id, raw] of Object.entries(table(doc.groups, 'groups') ?? {})) {
    const path = `groups.${id}`
    // A JS object lists a whole-number key before the others, whatever the file says, so such an id would lose its place.
    if (!GROUP_ID_RE.test(id) || /^\d+$/.test(id)) { error(path, `"${id}" is not a valid group id: lowercase letters, digits, "-" and "_", starting with a letter or digit, not only digits, at most 35 characters`); continue }
    if (id === OTHER_GROUP_ID) { error(path, `"${id}" is where chats in no group go: name this group something else`); continue }
    if (id === NO_GROUP_ID) { error(path, `"${id}" means no group: name this group something else`); continue }
    const t = table(raw, path)
    if (!t) continue
    unknownKeys(t, GROUP_KEYS, path)
    const label = text(t, 'label', path, 32)
    if (t.label === undefined) error(`${path}.label`, 'is required')
    const description = text(t, 'description', path, 200)
    const inSpecialists = members(t, 'specialists', id, specialists, 'specialists')
    const inSlackApps = members(t, 'slack_apps', id, slackApps, 'slack.apps')
    const paths = strList(t, 'paths', path)?.flatMap((p, i) => {
      const expanded = expand(p)
      if (isAbsolute(expanded)) return [resolve(expanded)]
      error(`${path}.paths[${i}]`, `"${p}" must be an absolute path or start with ~`)
      return []
    })
    if (label) groups.push({ id, label, ...(description && { description }), ...(inSpecialists?.length && { specialists: inSpecialists }), ...(inSlackApps?.length && { slackApps: inSlackApps }), ...(paths?.length && { paths }) })
  }
  return groups
}
