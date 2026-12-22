import { FEED_STYLES, HANDOFF_SIZES, STEP_NUMBERS, type Feed, type FeedPlace, type FeedScope, type FeedStyle } from '../shared/feed.js'
import { ID_RE, has, join2, type Readers, type Table } from './readers.js'
import { isChannelName, parsePlace, placeKey, type Place } from './types.js'

// Reads [feeds.<id>]: where the changes of sessions' state are posted, and whose. No table, no feed: nothing is posted.
const FEED_KEYS = ['place', 'scope', 'style', 'numbers', 'size']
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

/** A feed's `scope` as written: `all`, `specialist:<name>` or `under:<name>`; undefined when it is none of them (an empty name included). */
function scopeOf(raw: string): FeedScope | undefined {
  if (raw === 'all') return 'all'
  const [, kind, name] = /^(specialist|under):(.+)$/.exec(raw) ?? []
  return !name ? undefined : kind === 'under' ? { under: name } : { specialist: name }
}
const nameOf = (s: Exclude<FeedScope, 'all'>): string => 'under' in s ? s.under : s.specialist

export function readFeeds(doc: Table, r: Readers, specialists: Readonly<Record<string, unknown>>, declared: ReadonlySet<string>): Record<string, Feed> {
  const { error, warn, unknownKeys, table, str, oneOf } = r
  const out = Object.create(null) as Record<string, Feed>
  for (const [id, value] of Object.entries(table(doc.feeds, 'feeds') ?? {})) {
    const path = `feeds.${id}`
    if (!ID_RE.test(id)) { error(path, `"${id}" is not a valid id: lowercase letters, digits and "-"`); continue }
    const t = table(value, path)
    if (!t) continue
    unknownKeys(t, FEED_KEYS, path)
    const [place, scope] = [str(t, 'place', path), str(t, 'scope', path)]
    if (!has(t, 'place')) error(join2(path, 'place'), 'is required: the channel or thread the lines are posted in, or "own" for each session\'s own thread')
    if (!has(t, 'scope')) error(join2(path, 'scope'), 'is required: "all", "specialist:<name>" for its sessions and the sessions under them, or "under:<name>" for only the sessions under them')
    const at = place === undefined ? undefined : placeOf(place)
    if (at && 'why' in at) error(join2(path, 'place'), at.why)
    if (at && !('why' in at) && !isDeclared(at, declared)) warn(join2(path, 'place'), `"${place}" is not a channel under [places]: check it is where you mean, since whoever reads it reads what the sessions say. (A Discord thread always gets this warning: its id does not say its channel)`)
    const parsed = scope === undefined ? undefined : scopeOf(scope)
    const scopeOk = parsed === 'all' || (parsed !== undefined && has(specialists, nameOf(parsed)))
    if (scope !== undefined && !scopeOk) error(join2(path, 'scope'), parsed ? `"${nameOf(parsed)}" is not a specialist: declare [specialists.${nameOf(parsed)}]` : `"${scope}" must be "all", "specialist:<name>" or "under:<name>"`)
    // `style` is `changes` unless it says otherwise; `numbers` numbers a holder's steps and `size` says how big the cases are drawn, which only hand-offs take.
    const [kind, numbers, size] = [oneOf(t, 'style', path, FEED_STYLES), oneOf(t, 'numbers', path, STEP_NUMBERS), oneOf(t, 'size', path, HANDOFF_SIZES)]
    if (numbers && kind !== 'handoffs') error(join2(path, 'numbers'), 'numbers a holder\'s steps, which only style = "handoffs" draws')
    if (size && kind !== 'handoffs') error(join2(path, 'size'), 'says how big a hand-off\'s cases are drawn, which only style = "handoffs" draws')
    const style: FeedStyle = kind === 'handoffs' ? { kind, numbers: numbers ?? STEP_NUMBERS[0], size: size ?? HANDOFF_SIZES[0] } : { kind: 'changes' }
    if (at && !('why' in at) && parsed && scopeOk) out[id] = { id, place: at, scope: parsed, style }
  }
  return out
}
