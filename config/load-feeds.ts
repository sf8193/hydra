import type { Feed, FeedPlace } from '../shared/feed.js'
import { ID_RE, has, join2, type Readers, type Table } from './readers.js'
import { isChannelName, parsePlace, placeKey, type Place } from './types.js'

// Reads [feeds.<id>]: where the changes of sessions' state are posted, and whose. No table, no feed: nothing is posted.
const FEED_KEYS = ['place', 'scope']
/** A channel or thread by its bare id, as the platform writes it: a Discord id, or a Slack conversation, alone or with a thread's ts. */
const BARE_ID_RE = /^(\d{17,20}|[CDG][A-Z0-9]+(:\d+\.\d+)?)$/

/** A feed's `place`: `own`, each session's own thread; a bare channel or thread id; or a channel as a Place (`discord:<id>`), which also says the platform. */
function placeOf(raw: string): FeedPlace | { why: string } {
  if (raw === 'own') return { kind: 'own' }
  if (BARE_ID_RE.test(raw)) return { kind: 'channel', channel: raw }
  const parsed = parsePlace(raw)
  const why = `"${raw}" must be "own", a channel or thread id, or a channel like discord:<id>`
  if (!parsed.ok || parsed.place.kind !== 'channel') return { why }
  if (isChannelName(parsed.place)) return { why: `${why}: a channel's name is not looked up` }
  return BARE_ID_RE.test(parsed.place.ref) ? { kind: 'channel', channel: parsed.place.ref, platform: parsed.place.platform } : { why }
}

/** Whether `[places]` names the channel (of a Slack thread, its channel). A bare id names no platform, so either one's counts. Each session's own thread is declared by being its thread. */
const isDeclared = (at: FeedPlace, declared: ReadonlySet<string>): boolean => at.kind === 'own' ||
  (['discord', 'slack'] as const).some(platform => (at.platform ?? platform) === platform && declared.has(placeKey({ kind: 'channel', platform, ref: at.channel.split(':')[0]! } satisfies Place)))

export function readFeeds(doc: Table, r: Readers, specialists: Readonly<Record<string, unknown>>, declared: ReadonlySet<string>): Record<string, Feed> {
  const { error, warn, unknownKeys, table, str } = r
  const out = Object.create(null) as Record<string, Feed>
  for (const [id, value] of Object.entries(table(doc.feeds, 'feeds') ?? {})) {
    const path = `feeds.${id}`
    if (!ID_RE.test(id)) { error(path, `"${id}" is not a valid id: lowercase letters, digits and "-"`); continue }
    const t = table(value, path)
    if (!t) continue
    unknownKeys(t, FEED_KEYS, path)
    const [place, scope] = [str(t, 'place', path), str(t, 'scope', path)]
    if (!has(t, 'place')) error(join2(path, 'place'), 'is required: the channel or thread the lines are posted in, or "own" for each session\'s own thread')
    if (!has(t, 'scope')) error(join2(path, 'scope'), 'is required: "all", or "specialist:<name>" for its sessions and the sessions under them')
    const at = place === undefined ? undefined : placeOf(place)
    if (at && 'why' in at) error(join2(path, 'place'), at.why)
    if (at && !('why' in at) && !isDeclared(at, declared)) warn(join2(path, 'place'), `"${place}" is not a channel under [places]: check it is where you mean, since whoever reads it reads what the sessions say. (A Discord thread always gets this warning: its id does not say its channel)`)
    const specialist = scope?.startsWith('specialist:') ? scope.slice('specialist:'.length) : undefined
    const scopeOk = scope === 'all' || (specialist !== undefined && has(specialists, specialist))
    if (scope !== undefined && !scopeOk) error(join2(path, 'scope'), specialist ? `"${specialist}" is not a specialist: declare [specialists.${specialist}]` : `"${scope}" must be "all" or "specialist:<name>"`)
    if (at && !('why' in at) && scopeOk) out[id] = { id, place: at, scope: specialist === undefined ? 'all' : { specialist } }
  }
  return out
}
