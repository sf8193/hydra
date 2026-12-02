// Where a Slack channel sits in hydra.toml: its places, whether a place is named or a DM is heard, who listens there, and which apps a text tags. Pure reads of the config and directory; nothing is stored.
import { DEFAULT_SLACK_APP, isChannelName, optionsAt, optionsOf, placeCovers, placeKey, placeOf, type Address, type HydraConfig, type Place, type PlaceOptions, type SlackApp } from '../../config/types.js'
import { appKey } from './app.js'
import { appOfEntry } from '../../shared/slack-conversation.js'
import { reachableBy, route } from '../../routing/route.js'
import type { ConversationConfig, DmOtherParty } from './conversation-types.js'

/** Slack DM channel ids start with D, in events and in history alike. */
export const isDm = (channel: string): boolean => /^D[A-Z0-9]+$/.test(channel)

/**
 * Every name a Slack channel goes by, most specific first, and the one place that turns a channel into places:
 *  - a channel: `slack:C0ABC`, then `slack:#help` once its name is known;
 *  - a DM with this app's bot: `slack:app-dm:<app>`;
 *  - a DM with a person in `[people]`: `slack:person-dm:<person>`;
 *  - a group DM: `slack:C0ABC` (and its name), then `slack:group-dm:<id>`.
 * A rule or `[places]` entry written with `*` (`slack:app-dm:*`, `slack:group-dm:*`) names every place of its kind, so it matches these (`placeCovers`).
 * A DM with someone not in `[people]`, or one whose other party is not known yet, goes by no name: nothing can name it, so it is dropped.
 */
export function placesOf(cfg: Pick<ConversationConfig, 'hydra' | 'directory' | 'app'>, channel: string): Place[] {
  const d = cfg.directory
  if (isDm(channel)) {
    const other: DmOtherParty | undefined = d.otherPartyOf ? d.otherPartyOf(channel) : 'bot'
    if (other === 'bot') return [placeOf('slack', 'app-dm', cfg.app ?? DEFAULT_SLACK_APP)]
    const who = other && Object.values(cfg.hydra.people).find(p => p.addresses.includes(`slack:${other.user}`))
    return who ? [placeOf('slack', 'person-dm', who.id)] : []
  }
  const name = d.nameOf(channel)
  return [placeOf('slack', 'channel', channel), ...(name ? [placeOf('slack', 'channel', `#${name}`)] : []), ...(d.isGroupDm?.(channel) ? [placeOf('slack', 'group-dm', channel)] : [])]
}

/** How a place reads to a person (the string hydra.toml writes it as): by name when known. */
export const placeName = (cfg: Pick<ConversationConfig, 'hydra' | 'directory' | 'app'>, channel: string): string => placeKey(placesOf(cfg, channel).at(-1) ?? placeOf('slack', 'channel', channel))

/**
 * The Slack channels hydra.toml names in `[[rules]]` (those with a `place`), as written: channels only, to be read by id
 * (not DMs, and not `namedPlace`, which asks whether one event's place is named at all). For one `app`: only those it
 * can deliver to (`reachableBy`), so an app is not asked to read a channel it has nothing to do in.
 */
export function namedChannels(h: HydraConfig, app?: string): Place[] {
  const r = reachableBy(h, app)
  return [...new Map(r.rules.flatMap(x => x.place && x.place.platform === 'slack' && x.place.kind === 'channel' ? [[placeKey(x.place), x.place] as const] : [])).values()]
}

const channelIdOf = (cfg: Pick<ConversationConfig, 'directory'>, place: Place): string | undefined =>
  isChannelName(place) ? cfg.directory.idOf(place.ref.slice(1)) : place.ref

/** The channels hydra.toml names that this config's app can reach, by id: what catch-up scans and the listener holds. A `#name` not yet resolved is left out. */
export function routedChannels(cfg: Pick<ConversationConfig, 'hydra' | 'directory' | 'app'> | null | undefined): string[] {
  if (!cfg) return []
  return [...new Set(namedChannels(cfg.hydra, cfg.app).flatMap(p => channelIdOf(cfg, p) ?? []))]
}

/** `#name` places no channel answers to: the bot isn't in it, it was renamed, or names can't be read (no channels:read). */
export function unresolvedPlaces(cfg: Pick<ConversationConfig, 'hydra' | 'directory' | 'app'>): Place[] {
  return namedChannels(cfg.hydra, cfg.app).filter(p => !channelIdOf(cfg, p))
}

/** Whether a rule that app (none: the app named `default`) serves names a DM with its bot (`slack:app-dm:<app>` or `slack:app-dm:*`): DMs someone declared they want, as opposed to the operator's own. */
export function dmsDeclared(cfg: Pick<ConversationConfig, 'hydra' | 'app'>): boolean {
  const r = reachableBy(cfg.hydra, cfg.app)
  const mine = placeOf('slack', 'app-dm', cfg.app ?? DEFAULT_SLACK_APP)
  return r.rules.some(x => x.place !== undefined && placeCovers(x.place, mine))
}

/**
 * Whether one event's places (`placesOf`) are named: by a rule this app delivers to, or by a `[places]` entry
 * (an option set for the place is a name too, wider than `namedChannels`). The early gate asks it of every kind of place.
 */
export function namedPlace(cfg: Pick<ConversationConfig, 'hydra' | 'app'>, at: Place[], app?: string): boolean {
  const r = reachableBy(cfg.hydra, app ?? cfg.app)
  return at.some(p => optionsOf(cfg.hydra.places, p) !== undefined || r.rules.some(x => x.place !== undefined && placeCovers(x.place, p)))
}

/**
 * Whether DMs are heard: some specialist or rule names a DM with the bot (`dmsDeclared`), or the operator has a Slack address (their DMs
 * reach `main` through any app: pins don't bind `main`).
 */
export function hearsDms(cfg: Pick<ConversationConfig, 'hydra' | 'app'> | null | undefined): boolean {
  if (!cfg) return false
  const h = cfg.hydra
  return dmsDeclared({ hydra: h, app: cfg.app }) || (!!h.operator && !!h.people[h.operator]?.addresses.some(a => a.startsWith('slack:')))
}

/** A Slack user, as hydra.toml addresses them. */
export const addressOf = (user: string | undefined): Address | undefined => user ? `slack:${user}` : undefined

/** The `[places]` options that apply to a channel: a specific entry before one with `*`, then the most specific name that has any. */
export function placeOptions(cfg: Pick<ConversationConfig, 'hydra' | 'directory' | 'app'>, channel: string): PlaceOptions | undefined {
  return optionsAt(cfg.hydra.places, placesOf(cfg, channel))
}

/** Slack's answer when the bot is not in a channel: the operator's token may still read it. */
export const NOT_A_MEMBER = /not_in_channel|channel_not_found/

/**
 * Why a thread can't be heard, and what to do: one sentence, so the bind's refusal and the later alert say the same.
 * Only the operator can act on it; a session can only pass it on.
 */
export function cantRead(apps: Readonly<Record<string, SlackApp>>, appId: string, place: string, why: string, botUserId?: string, then: 'bind' | 'tag' = 'bind'): string {
  const app = Object.hasOwn(apps, appId) ? apps[appId] : undefined
  if (!NOT_A_MEMBER.test(why)) return `it can't be read (${why})`
  const bot = botUserId ? `the bot (<@${botUserId}>)` : 'the bot'
  // A session binds again; a specialist's conversation opens again on a tag.
  const after = then === 'bind' ? 'then bind again' : 'then a tag in the thread opens it again'
  return app?.operatorTokenEnv
    ? `neither ${bot} nor the operator is in ${place} (${why}). Ask the operator to invite the bot or join ${place}, ${after}`
    : `${bot} isn't in ${place} (${why}). Ask the operator to invite it, or to set the ${appKey(apps, appId, 'operator_token_env')}, ${after}`
}

/** How a refused operator token is said, so catch-up can tell it from a thread that is gone. */
export const OPERATOR_TOKEN_REFUSED = "the operator's Slack token was refused"

/** The specialist that would answer a new conversation here, whoever asks: where an alert about this channel goes. */
export function listenerOf(cfg: ConversationConfig | null | undefined, channel: string): string | undefined {
  if (!cfg) return undefined
  const d = route(cfg.hydra, { at: placesOf(cfg, channel), addressed: true, app: appOfEntry(cfg), ...(cfg.hydra.operator && { from: cfg.hydra.people[cfg.hydra.operator]?.addresses[0] }) })
  return d.fate === 'deliver' || d.fate === 'refused' ? d.to : undefined
}

/** The apps whose bot a text tags, first tag first. `identities` is every known app's bot ids. */
export function mentionedApps(identities: Record<string, { botUserId: string }>, text: string | undefined): string[] {
  if (!text) return []
  return Object.entries(identities).flatMap(([a, i]) => { const m = tagRe(i.botUserId).exec(text); return m ? [{ a, at: m.index }] : [] }).sort((x, y) => x.at - y.at).map(x => x.a)
}
export const tagRe = (botUserId: string) => new RegExp(`<@${botUserId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:\\|[^>]*)?>`)

/** For `hydra route`: the names a place goes by, most specific first, as the watcher would see them through `v`'s channel names. */
export function aliasesOf(v: Pick<ConversationConfig, 'directory'>, place: Place): Place[] {
  if (place.platform !== 'slack') return [place]
  if (place.kind === 'channel' && isChannelName(place)) {
    const id = v.directory.idOf(place.ref.slice(1))
    return id ? [placeOf('slack', 'channel', id), place] : [place]
  }
  // A group DM is also a channel by its id, and by its name when it has one (`placesOf`).
  const id = place.kind === 'channel' || place.kind === 'group-dm' ? place.ref : undefined
  const name = id && id !== '*' ? v.directory.nameOf(id) : undefined
  const byName = name ? [placeOf('slack', 'channel', `#${name}`)] : []
  if (place.kind === 'group-dm' && id !== '*') return [placeOf('slack', 'channel', id!), ...byName, place]
  return [place, ...byName]
}
