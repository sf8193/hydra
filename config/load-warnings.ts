import { browserDownloadDir, browserProfileDir, browserProfilesOverlap, canonicalFolder, confinementWarning } from './write-confinement.js'
import { pinnersOf, speaksAsOf, whyNotServed } from './pins.js'
import { spelledApp, spelledPerson, spelledRole } from '../shared/value-kind.js'
import { homePlaceOf, isChannelName, isDmPlace, isEvery, namesDmWithOthers, optionsOf, placeKey, placesAnsweredBy, samePlace, type Connectors, type Gateways, type LoadEnv, type McpServer, type Person, type Place, type PlaceOptions, type Platform, type Rule, type Schedule, type SlackApp, type Specialist } from './types.js'
import { has, type Readers } from './readers.js'

// Checks that need the whole file: who can reach an operator's account, shared browser profiles, unreachable specialists.
/** What the sections read, as the warnings that need the whole file see it. */
export interface LoadedFile {
  operator: string | undefined
  people: Record<string, Person>
  specialists: Record<string, Specialist>
  slackApps: Record<string, SlackApp>
  mcpServers: Record<string, McpServer>
  rules: Rule[]
  schedules: Record<string, Schedule>
  places: Record<string, PlaceOptions>
  connectors: Connectors
  gateways: Gateways
}

export function wholeFileChecks(m: LoadedFile, r: Readers, env: LoadEnv) {
  const { error, warn } = r
  const { operator, people, specialists, slackApps, mcpServers, rules, schedules, places, connectors, gateways } = m
  /** Where a specialist answers every message (see `placesAnsweredBy`). */
  const answered = (id: string): Place[] => placesAnsweredBy({ rules }, id)
  /** Whether hydra connects the platform: Slack through any app it declares; the local chat needs nothing declared. */
  const connected = (platform: Platform): boolean => platform === 'slack' ? Object.keys(slackApps).length > 0 : platform === 'discord' ? !!gateways.discord : platform === 'local' ? true : !!connectors.github

  // --- warnings that need the whole file -----------------------------------------------------------------------------

  // The operator passes admin checks only through an address on the platform a daemon runs: on a connected platform
  // with none, nobody is in charge there.
  if (operator) for (const platform of ['discord', 'slack'] as const) {
    if (connected(platform) && !people[operator].addresses.some(a => a.startsWith(`${platform}:`))) {
      warn('operator', `${operator} has no ${platform}: address, so on ${platform} nobody passes admin checks or reaches main by DM`)
    }
  }

  // A post that answers no message (a specialist's `home_place`, a new thread) goes out through its `speaks_as` app (see speaksAsOf), and
  // the thread it opens must be one that app can deliver back to the specialist: checked for every specialist with a Slack home_place.
  const declaredApps = Object.keys(slackApps)
  for (const s of Object.values(specialists)) {
    const home = homePlaceOf(s)
    const slackHomePlace = home?.platform === 'slack' && home.kind === 'channel'
    if (!slackHomePlace && !s.speaksAs) continue
    const app = speaksAsOf(s, declaredApps)
    const path = `specialists.${s.id}.speaks_as`
    if (!app) { if (declaredApps.length) error(path, `${s.id} has a Slack home_place, and ${declaredApps.length} Slack apps are declared and none is \`default\`: set \`speaks_as\` to the app it posts as`); continue }
    // A pinned specialist's own `speaks_as` was checked against its `pinned_to` above.
    const apart = s.pinnedTo && s.speaksAs ? undefined : whyNotServed(specialists, s, app, 'it would post through')
    if (apart) error(path, `${apart}: set \`speaks_as\` to an app ${s.id} can be reached through, or pin ${s.id} to ${spelledApp(app)}`)
  }

  /**
   * Who, besides the operator, can reach this specialist: the people `reachable_by` lets in (other than the operator), anyone if
   * `reachable_by` says so (with where they would be: a shared or public place, a repo).
   * Reading its replies is not talking to it: a place others only read adds nothing here.
   */
  function reachedBy(s: Specialist): string[] {
    const shared = answered(s.id).filter(p => p.kind !== 'cli' && !isDmPlace(p) && p.kind !== 'person-dm')
    const others = (people_: Person[]) => people_.filter(p => p.id !== operator).map(p => spelledPerson(p.id))
    const who: string[] = []
    if (s.reachableBy.includes('anyone')) {
      const where = shared.map(p => p.kind === 'repository' ? `who can comment on ${placeKey(p)}` : `in ${placeKey(p)}`)
      // "anyone in A and B", "anyone who can comment on R"; one phrase per kind of place.
      const inPlaces = where.filter(w => w.startsWith('in '))
      const onRepos = where.filter(w => w.startsWith('who '))
      who.push(`anyone${inPlaces.length ? ` ${inPlaces[0]}${inPlaces.slice(1).map(w => ` and ${w.slice(3)}`).join('')}` : ''}${onRepos.length ? `${inPlaces.length ? ', ' : ' '}${onRepos.join(' and ')}` : ''}`)
    } else {
      const named = new Set<string>()
      for (const role of s.reachableBy) {
        const holders = others(role === 'people' ? Object.values(people) : Object.values(people).filter(p => p.roles.includes(role)))
        const fresh = holders.filter(id => !named.has(id))
        if (!fresh.length) continue
        fresh.forEach(id => named.add(id))
        who.push(role === 'people' ? `${listJoin(fresh)} (reachable_by = ${JSON.stringify(s.reachableBy.map(spelledRole))})` : `${listJoin(fresh)} (${spelledRole(role)})`)
      }
    }
    return who
  }
  const listJoin = (items: string[]) => items.length <= 2 ? items.join(' and ') : `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`

  // `sends_to`: the specialists a restricted session may send to (send_to_thread). Only specialists: never `main`, byte or a session by name. The
  // target must be a shared-session specialist, which has one session to land in. A target that runs under the operator's account is a way in for
  // whatever a restricted session was talked into saying, so it loads with a warning that says so.
  for (const s of Object.values(specialists)) {
    for (const [i, target] of (s.sendsTo ?? []).entries()) {
      const id = s.id
      const at = `specialists.${id}.sends_to[${i}]`
      if (target === id) { error(at, `${id} cannot send to itself`); continue }
      if (target === 'main' || !has(specialists, target)) { error(at, target === 'main' ? 'main is the operator\'s own session: sends_to names specialists only' : `no [specialists.${target}]: sends_to names a specialist declared in hydra.toml`); continue }
      if (specialists[target].sessions !== 'shared') { error(at, `${target} has sessions = "per-conversation": a hand-off needs one session to land in; send to a shared specialist`); continue }
      if (!specialists[target].restricted) warn(at, `${target} runs under the operator's account (restricted = false): whatever ${id} is talked into sending reaches that account, quoted and labelled but read by a session that can act as the operator; make ${target} restricted = true, with the broader folder it needs`)
    }
  }

  // One browser profile folder per specialist. Only a specialist given a server that declares a profile has one (it is what `{profile_dir}` fills). Folders are compared resolved and case-folded,
  // and a profile folder is compared with every other's profile AND downloads folder (`<folder>-downloads` could be another's profile); two that are, hold or sit in one another would share what a
  // browser locks, and each other's logins. A profile may not lie inside another specialist's workdir either.
  const declaresProfile = (x: Specialist) => (x.mcpServerNames ?? []).some(n => { const sv = mcpServers[n]; return sv && (sv.profileArgs?.length || Object.keys(sv.profileEnv ?? {}).length) })
  const profiled = Object.values(specialists).filter(x => x.canOnlyWriteTo && declaresProfile(x))
  const folders = (x: Specialist) => [{ kind: 'profile', dir: browserProfileDir(x.workdir, x.browserProfile) }, { kind: 'downloads', dir: browserDownloadDir(x.workdir, x.browserProfile) }]
  for (const [i, a] of profiled.entries()) for (const b of profiled.slice(i + 1)) {
    const hit = folders(a).flatMap(fa => folders(b).map(fb => ({ fa, fb }))).find(({ fa, fb }) => browserProfilesOverlap(fa.dir, fb.dir, env.realpath))
    if (hit) error(`specialists.${b.id}.${b.browserProfile !== undefined ? 'browser_profile' : 'workdir'}`, `its browser ${hit.fb.kind} folder ${hit.fb.dir} overlaps the ${hit.fa.kind} folder ${hit.fa.dir} of specialists.${a.id}: two specialists would share a browser profile and each other's logins; give each its own browser_profile`)
  }
  for (const x of Object.values(specialists)) if (x.canOnlyWriteTo && x.browserProfile !== undefined && !declaresProfile(x)) warn(`specialists.${x.id}.browser_profile`, 'no server it lists declares profile_args or profile_env, so nothing is given this folder: declare how a listed server takes its profile, or remove browser_profile')
  for (const a of profiled) for (const o of Object.values(specialists)) {
    if (o.id === a.id || o.workdir === a.workdir) continue
    const profile = browserProfileDir(a.workdir, a.browserProfile)
    if (browserProfilesOverlap(profile, o.workdir, env.realpath) && canonicalFolder(profile, env.realpath).startsWith(canonicalFolder(o.workdir, env.realpath) + '/')) error(`specialists.${a.id}.${a.browserProfile !== undefined ? 'browser_profile' : 'workdir'}`, `its browser profile folder ${profile} is inside the workdir ${o.workdir} of specialists.${o.id}: that specialist's own tools could read its logins`)
  }

  const ruleOrSendsToTargets = new Set([...rules.map(r => r.target), ...Object.values(slackApps).flatMap(a => a.router ? [a.router] : []), ...Object.values(specialists).flatMap(s => s.sendsTo ?? [])])
  const scheduleTargets = new Set(Object.values(schedules).map(s => s.target))
  for (const s of Object.values(specialists)) {
    const path = `specialists.${s.id}`
    const answeredAt = answered(s.id)
    if (!ruleOrSendsToTargets.has(s.id) && !scheduleTargets.has(s.id)) warn(path, 'nobody can reach it: no rule, schedule or `sends_to` names it')
    // An unrestricted session runs under the operator's account, so whoever can reach it can use that account through it.
    if (!s.restricted) {
      const who = reachedBy(s)
      // At its own level: a write-confined specialist is still the operator's account, and the warning says what is and is not confined.
      if (who.length) warn(path, s.canOnlyWriteTo ? `${listJoin(who)} ${confinementWarning(s.workdir)}` : `${listJoin(who)} can reach the operator's account through it; ${Object.values(slackApps).some(a => a.router === s.id) ? 'it is a router, so it cannot be restricted: narrow reachable_by to who may have a thread routed' : 'set restricted = true'}`)
    }
    // A restricted specialist's answer can carry a link; where previews are on, the preview shows readers content they could not open themselves.
    // Previews can be switched off in a Slack channel (by id or name) and a Discord channel by id; a Discord channel given by name is not one hydra can match.
    if (s.restricted && s.reachableBy.includes('anyone')) {
      const chat = answeredAt.filter(p => (p.platform === 'slack' || p.platform === 'discord') && optionsOf(places, p)?.linkPreviews !== false)
      const byDiscordName = (p: Place) => p.platform === 'discord' && isChannelName(p)
      const open = chat.filter(p => !byDiscordName(p) && !namesDmWithOthers(p))
      const named = chat.filter(byDiscordName)
      const lead = `anyone can reach it in`
      const why = 'where a link in its answer unfurls a preview that can show readers content they could not open themselves'
      if (open.length) warn(path, `${lead} ${listJoin(open.map(placeKey))}, ${why}; set link_previews = false in ${open.map(p => `[places.${JSON.stringify(placeKey(p))}]`).join(' and ')}`)
      const noSwitch = chat.filter(namesDmWithOthers)
      if (noSwitch.length) warn(path, `${lead} ${listJoin(noSwitch.map(placeKey))}, ${why}; previews cannot be switched off there, so let it hear another place, or narrow \`reachable_by\``)
      if (named.length) warn(path, `${lead} ${listJoin(named.map(placeKey))}, ${why}; hydra can switch previews off in a Discord channel only by id, so list it as discord:<channel id> and set link_previews = false there`)
    }
    if (s.sessions === 'shared') {
      if (answeredAt.length >= 2) warn(path, `one shared session hears ${answeredAt.map(placeKey).join(', ')}, so what's said in one place is remembered in the others; use sessions = "per-conversation" or one specialist per place`)
      else if (answeredAt.some(p => p.kind === 'group-dm' && isEvery(p)) && s.reachableBy.length > 0) warn(path, `one shared session hears every group DM (reachable_by = ${JSON.stringify(s.reachableBy.map(spelledRole))}), so what one group says is remembered in another; use sessions = "per-conversation" or reachable_by = []`)
      else if (answeredAt.some(isDmPlace) && s.reachableBy.length > 0) warn(path, `one shared session hears everyone's DMs (reachable_by = ${JSON.stringify(s.reachableBy.map(spelledRole))}), so one person's DM is remembered in another's; use sessions = "per-conversation" or reachable_by = []`)
    }
    // Without idle, a per-conversation session never ends on its own, so its slot under max_sessions never frees.
    if (s.sessions === 'per-conversation' && s.idleMs === undefined) warn(path, `conversations past max_sessions (${s.maxSessions}) will wait until a session is ended by hand; set idle`)
    // Pinning an app takes it from every unpinned specialist: one that answers a place where no pinned specialist does has lost that app there.
    // (A rule with its own `app` answers through that app only, so it is not a place every app delivers.)
    const answeredViaEveryApp = (id: string) => placesAnsweredBy({ rules: rules.filter(r => r.app === undefined) }, id)
    if (!s.pinnedTo) for (const app of Object.keys(slackApps)) {
      const by = pinnersOf(specialists, app)
      const lost = answeredViaEveryApp(s.id).find(p => p.platform === 'slack' && !by.some(y => answeredViaEveryApp(y).some(q => samePlace(q, p))))
      if (by.length && lost) warn(path, `${s.id} is unpinned, and ${spelledApp(app)} is pinned by ${by.join(', ')}, so ${s.id} no longer hears ${spelledApp(app)} on ${placeKey(lost)}`)
    }
    for (const p of answeredAt) {
      const platform = p.platform
      if (platform === 'cli') continue
      if (!connected(platform)) warn(path, platform === 'slack' ? `a rule sends ${placeKey(p)} to it, but hydra.toml declares no Slack app: add [slack.apps.<id>], or it won't hear it` : `a rule sends ${placeKey(p)} to it, but [${platform === 'discord' ? 'gateways' : 'connectors'}.${platform}] isn't set, so it won't hear it`)
      else if (p.kind === 'repository' && !connectors.github!.repos.includes(p.ref)) warn(path, `a rule sends ${placeKey(p)} to it, but connectors.github.repos doesn't include it`)
    }
  }


}
