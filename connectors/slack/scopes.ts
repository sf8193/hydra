// Which scopes one app needs for what hydra.toml has it do. Pure: read from the config and the app's needs (app.ts).
import { DEFAULT_SLACK_APP, isChannelName, mustParsePlace, placeCovers, placeOf, placesAnsweredBy, samePlace, type HydraConfig } from '../../config/types.js'
import { reachableBy } from '../../routing/route.js'
import { SLACK_APP_NEEDS, type ScopeNeed } from './app.js'
import { dmsDeclared, hearsDms, namedChannels } from './places.js'

/**
 * The scopes the options of one app need (from `SLACK_APP_NEEDS`), so a missing one is a read at startup rather than a guess later.
 * Each app is asked only for what it does (`reachableBy`): channel history when it reads a named channel, serves a rule for any
 * place, or serves a specialist that hears no place (it answers only threads bound to it); DMs when something it serves names
 * `slack:app-dm:<app>` or `slack:app-dm:*`, or the operator has a Slack address; files when a place it reaches has them; reply attachments always (never alerted); the private-channel read only when one of
 * its places is private. One app's missing scope is never another's.
 */
export function scopesNeeded(h: HydraConfig, app: string = DEFAULT_SLACK_APP): ScopeNeed[] {
  const several = Object.keys(h.slackApps).length > 1
  const r = reachableBy(h, app)
  const places = namedChannels(h, app)
  const dms = hearsDms({ hydra: h, app })
  const everyPlace = r.rules.some(x => x.place === undefined)
  const channels = places.length > 0 || everyPlace || r.specialists.some(sp => placesAnsweredBy(h, sp.id).length === 0)
  const groupDms = r.rules.some(x => x.place?.kind === 'group-dm')
  const mine = placeOf('slack', 'app-dm', app)
  const slackOpts = Object.entries(h.places).flatMap(([key, o]) => {
    const p = mustParsePlace(key)
    return p.platform === 'slack' && (everyPlace || places.some(q => samePlace(q, p)) || (p.kind === 'app-dm' && dms && placeCovers(p, mine)) || (p.kind === 'group-dm' && groupDms)) ? [o] : []
  })
  const s = SLACK_APP_NEEDS.botScopes
  return [
    ...(channels ? [s.channels] : []),
    ...(places.some(isChannelName) ? [s.channelNames] : []),
    s.senderNames,
    ...(dms ? [s.dms, s.dmCatchUp] : []),
    ...(groupDms ? [s.groupDms] : []),
    ...(slackOpts.some(o => o.files) ? [s.files] : []),
    s.reactions,
    ...(slackOpts.some(o => o.reactions !== 'off') ? [s.reactionsRead] : []),
    s.replies, s.replyFiles,
    ...(several && channels ? [SLACK_APP_NEEDS.membership.public, ...(places.some(p => p.ref.startsWith('G')) ? [SLACK_APP_NEEDS.membership.private] : [])] : []),
  ]
}

/**
 * The options of `scopesNeeded` nothing in hydra.toml declares: the operator's own Slack address (their DMs to `main`) when nothing declares a DM with the bot
 * (`slack:app-dm:…`), and the files a reply attaches. A token without them still runs everything that was declared, so they are shown in health, never alerted:
 * a hydra.toml that ran before must not start paging for an option nobody asked for.
 */
export function implicitScopeOptions(h: HydraConfig, app: string = DEFAULT_SLACK_APP): string[] {
  const view = { hydra: h, app }
  return [...(hearsDms(view) && !dmsDeclared(view) ? [SLACK_APP_NEEDS.botScopes.dms.option, SLACK_APP_NEEDS.botScopes.dmCatchUp.option] : []), SLACK_APP_NEEDS.botScopes.replyFiles.option]
}
