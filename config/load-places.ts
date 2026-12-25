import { reactionNameProblem } from '../shared/emoji.js'
import { namesDmWithOthers, placeKey, type ChannelGate, type Person, type Place, type PlaceAccess, type PlaceOptions } from './types.js'
import type { Values } from './load-values.js'
import { has, join2, type Table, type Readers } from './readers.js'

// Reads [places]: per-place options, and who the daemon hears in a channel it admits.

export function readPlaces(doc: Table, r: Readers, v: Values, people: Record<string, Person>) {
  const { error, warn, unknownKeys, table, str, strList, bool, linkPreviews, oneOf } = r
  const { place, appValue } = v
  // --- places --------------------------------------------------------------------------------------------------------

  // `[places."<platform>:<id>".access]`: who the daemon hears in a channel it admits. The gate sees channel ids, never names.
  const placeAccess = (p: Place, t: Table, path: string): PlaceAccess | undefined => {
    const a = table(t.access, join2(path, 'access'))
    if (!a) return undefined
    const apath = join2(path, 'access')
    if (p.kind !== 'channel' || (p.platform !== 'slack' && p.platform !== 'discord') || p.ref.startsWith('#')) {
      error(apath, `${placeKey(p)} is not a Slack or Discord channel given by id: the gate sees ids, never names, so name it like slack:C0123ABC`)
      return undefined
    }
    unknownKeys(a, ['mention', 'allow', 'listen'], apath)
    const mention = bool(a, 'mention', apath) ?? true
    const listen = bool(a, 'listen', apath)
    const names = strList(a, 'allow', apath)
    if (names === undefined) {
      if (a.allow === undefined) error(join2(apath, 'allow'), 'is required: the people who may be heard here, or ["anyone"] to hear everyone who tags')
      return undefined
    }
    if (names.length === 0) { error(join2(apath, 'allow'), 'must not be empty: an empty list would hear everyone. Write ["anyone"] to do that on purpose'); return undefined }
    if (names.includes('anyone')) {
      if (names.length > 1) { error(join2(apath, 'allow'), '"anyone" stands alone: it is everyone who tags, so naming people beside it means nothing'); return undefined }
      return { mention, allow: 'anyone', ...(listen !== undefined && { listen }) }
    }
    if (new Set(names).size !== names.length) { error(join2(apath, 'allow'), 'names someone twice'); return undefined }
    const unknown = names.filter(n => !Object.hasOwn(people, n))
    if (unknown.length) { error(join2(apath, 'allow'), `${unknown.join(', ')} ${unknown.length === 1 ? 'is' : 'are'} not in [people]: add ${unknown.length === 1 ? 'them' : 'each'} there first`); return undefined }
    const noAddress = names.filter(n => !people[n].addresses.some(a => a.startsWith(`${p.platform}:`)))
    if (noAddress.length) { error(join2(apath, 'allow'), `${noAddress.join(', ')} ${noAddress.length === 1 ? 'has' : 'have'} no ${p.platform}: address, so ${noAddress.length === 1 ? 'they' : 'each'} could never be heard here: add one to people.<id>.addresses`); return undefined }
    return { mention, allow: names, ...(listen !== undefined && { listen }) }
  }

  const CONNECTOR_KEYS = ['ack', 'files', 'messages', 'reactions', 'default_app', 'link_previews']
  const places: Record<string, PlaceOptions> = {}
  const channels: Record<string, ChannelGate> = {}
  for (const [rawPlace, raw] of Object.entries(table(doc.places, 'places') ?? {})) {
    const path = `places."${rawPlace}"`
    const p = place(rawPlace, path)
    const t = table(raw, path)
    if (!p || !t) continue
    if (has(places, placeKey(p))) { error(path, `${placeKey(p)} is already set: places compare without case on GitHub`); continue }
    unknownKeys(t, [...CONNECTOR_KEYS, 'thread_reply', 'latest_status', 'access', 'bots'], path)
    // `bots` was removed; `bots = false` (the old default, in configs copied from the example) loads with a warning.
    if (Object.hasOwn(t, 'bots')) { if (t.bots === false) warn(join2(path, 'bots'), 'was removed and `false` was its default: delete the line'); else error(join2(path, 'bots'), 'was removed: another app is heard when hydra.toml declares it as a person. Give the app a [people] entry (addresses = ["<platform>:<its user id>"]) and delete this line') }
    const ack = str(t, 'ack', path)
    const ackWhy = ack === undefined ? undefined : reactionNameProblem(ack)
    if (ackWhy) error(join2(path, 'ack'), ackWhy)
    // Which app answers an unmentioned message when several apps are in this channel.
    const defaultAppRaw = str(t, 'default_app', path)
    let defaultApp: string | undefined
    if (defaultAppRaw !== undefined) {
      if (p.platform !== 'slack' || p.kind !== 'channel') error(`${path}.default_app`, `${placeKey(p)} is not a Slack channel: \`default_app\` picks among the apps in a channel`)
      else defaultApp = appValue(defaultAppRaw, `${path}.default_app`)
    }
    if (Object.hasOwn(t, 'reactions') && p.platform !== 'slack' && p.platform !== 'discord') error(`${path}.reactions`, `${placeKey(p)} is not a Slack or Discord place: \`reactions\` is heard only from Slack and Discord`)
    // Hydra places a Discord reaction by its channel's id: a place named `discord:#name` would never hear one.
    if (Object.hasOwn(t, 'reactions') && p.platform === 'discord' && p.kind === 'channel' && p.ref.startsWith('#')) error(`${path}.reactions`, 'cannot be set on a Discord channel by name: hydra reads a Discord channel by id, so name it discord:<channel id>')
    // Hydra reads a Discord channel by id: a place named `discord:#name` can never be matched to a channel, so previews could not be switched off there.
    if (namesDmWithOthers(p)) for (const key of ['link_previews', 'messages', 'reactions', 'thread_reply', 'latest_status']) if (Object.hasOwn(t, key)) error(`${path}.${key}`, `${key} does not apply to ${placeKey(p)}: only ack and files do. Remove it.`)
    if (p.platform === 'discord' && p.kind === 'channel' && p.ref.startsWith('#') && (t.link_previews === false || t.link_previews === 'single')) error(`${path}.link_previews`, 'cannot be set on a Discord channel by name: hydra reads a Discord channel by id, so name it discord:<channel id>')
    const access = placeAccess(p, t, path)
    const threadReply = bool(t, 'thread_reply', path)
    if (threadReply !== undefined && !Object.hasOwn(t, 'access')) error(join2(path, 'thread_reply'), 'needs an access table: it applies only to a channel hydra admits')
    const latestStatus = bool(t, 'latest_status', path)
    if (latestStatus !== undefined && p.platform !== 'discord') error(join2(path, 'latest_status'), `${placeKey(p)} is not a Discord channel: latest status is shown only on Discord`)
    if (latestStatus !== undefined && !Object.hasOwn(t, 'access')) error(join2(path, 'latest_status'), 'needs an access table: it applies only to a channel hydra admits')
    if (access) channels[placeKey(p)] = { access, ...(threadReply !== undefined && { threadReply }), ...(latestStatus && { latestStatus: true as const }) }
    // A place that only says who the daemon hears is not named for the connectors: it has no [places] entry.
    if (access && !CONNECTOR_KEYS.some(k => Object.hasOwn(t, k))) continue
    places[placeKey(p)] = {
      ...(ack !== undefined && !ackWhy && { ack }),
      ...(defaultApp !== undefined && { defaultApp }),
      files: bool(t, 'files', path) ?? false,
      messages: oneOf(t, 'messages', path, ['addressed', 'all'] as const) ?? 'addressed',
      reactions: oneOf(t, 'reactions', path, ['off', 'bot-messages', 'all'] as const) ?? 'off',
      linkPreviews: linkPreviews(t, path) ?? true,
    }
  }
  return { places, channels }
}
