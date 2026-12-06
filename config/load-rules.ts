import { pinnersOf } from './pins.js'
import { spelledApp, whoSpelled } from '../shared/value-kind.js'
import { isCatchAll, isChannelName, isEvery, parsePlace, placeKey, placeShadows, type Person, type Place, type Rule, type SlackApp, type Specialist , type PlaceOptions } from './types.js'
import { MAIN_TARGET, type Values, type makeTargetOf } from './load-values.js'
import { has, isTable, join2, type Table, type Readers } from './readers.js'

// Reads [[rules]] and each Slack app's router, and refuses or warns about rules that clash or never match.

export function readRules(doc: Table, r: Readers, v: Values, targetOf: ReturnType<typeof makeTargetOf>, specialists: Record<string, Specialist>, slackApps: Record<string, SlackApp>, people: Record<string, Person>, places: Record<string, PlaceOptions>, routerAt: ReadonlyMap<string, { raw: string; path: string }>) {
  const { error, warn, unknownKeys, str } = r
  const { place, appValue, whoValue, appList } = v
  /** The rules with no place that send to main (the old shape of `router = "main"`), warned about once the routers are read. */
  const legacyCatchAlls: { path: string; app?: string }[] = []
  // --- rules (checked now, applied by a later step) ------------------------------------------------------------------

  const rules: Rule[] = []
  /** Where each rule in `rules` was written: `rules[2]`. */
  const ruleAt: string[] = []
  /** One rule's table checked and added. `at` names the key an error is about: `<path>.<key>`. */
  const readRule = (t: Table, path: string, at: (key: string) => string) => {
    unknownKeys(t, ['place', 'app', 'person', 'target'], path)
    const placeRaw = str(t, 'place', path)
    const appRaw = str(t, 'app', path)
    if (t.place === undefined && t.app === undefined) error(path, 'a rule needs `place`, `app` or both; `person` only narrows who it applies to')
    const rulePlace = placeRaw === undefined ? undefined : place(placeRaw, at('place'))
    let app: string | undefined
    if (appRaw !== undefined) {
      app = appValue(appRaw, at('app'))
      if (rulePlace && rulePlace.platform !== 'slack') error(at('app'), `an app is a Slack app, but ${placeKey(rulePlace)} is not a Slack place: set \`place\` to a \`slack:\` place, remove \`place\`, or remove \`app\``)
    }
    const personRaw = str(t, 'person', path)
    const person = personRaw === undefined ? undefined : whoValue(personRaw, at('person'))
    const ruleTargetRaw = str(t, 'target', path)
    if (t.target === undefined) error(at('target'), 'is required: specialist:<name>, or main')
    const ruleTarget = ruleTargetRaw === undefined ? undefined : targetOf(ruleTargetRaw, at('target'), 'rule')
    // Whether `target` can ever take what the rule matches: a pinned specialist only through its `pinned_to` apps, and an app that any specialist is pinned to delivers only to them.
    const specialist = ruleTarget !== undefined ? specialists[ruleTarget] : undefined
    if (specialist && ruleTarget !== undefined) {
      const pin = !app ? '' : `add ${spelledApp(app)} to ${ruleTarget}'s \`pinned_to\`, or change the rule's \`app\``
      if (app && specialist.pinnedTo && !specialist.pinnedTo.includes(app)) error(at('target'), `${ruleTarget} is pinned to ${appList(specialist.pinnedTo)}, so ${spelledApp(app)} can never deliver to it: ${pin}`)
      else if (app && !specialist.pinnedTo && pinnersOf(specialists, app).length) error(at('target'), `${spelledApp(app)} serves only specialists pinned to it (${pinnersOf(specialists, app).join(', ')}), and ${ruleTarget} is not pinned to it: ${pin}`)
      else if (specialist.pinnedTo && !app && rulePlace && rulePlace.platform !== 'slack') error(at('target'), `${ruleTarget} is pinned to Slack apps, so it can never take a message at ${placeKey(rulePlace)}: remove \`pinned_to\` from ${ruleTarget}, or send it a \`slack:\` place instead`)
    }
    if ((rulePlace || app) && ruleTarget) {
      ruleAt.push(path)
      rules.push({ target: ruleTarget, ...(rulePlace && { place: rulePlace }), ...(app && { app }), ...(person !== undefined && { person }) })
      if (isCatchAll({ place: rulePlace, target: ruleTarget })) legacyCatchAlls.push({ path, ...(app && { app }) })
    }
  }
  if (doc.rules !== undefined && !(Array.isArray(doc.rules) && doc.rules.every(isTable))) error('rules', 'must be [[rules]] tables')
  else for (const [i, t0] of ((doc.rules ?? []) as Table[]).entries()) {
    const path = `rules[${i}]`
    readRule(t0, path, k => join2(path, k))
  }
  // Each app's `router`: where a tag goes that no conversation binds and no rule takes. It binds conversations to other sessions, so it is main or a specialist whose reach is not cut down.
  for (const [id, { raw, path }] of routerAt) {
    const to = slackApps[id] ? targetOf(raw, path, 'router') : undefined
    if (to === undefined) continue
    const s = to === MAIN_TARGET ? undefined : specialists[to]
    if (s?.restricted) error(path, `${to} is restricted, and a router binds conversations to other sessions, which a restricted specialist cannot do. Set \`restricted = false\` on it, or name another specialist or main`)
    else if (s?.canOnlyWriteTo) error(path, `${to} is write-confined (\`can_only_write_to\`), and a router spawns and binds sessions beyond its folder. Remove \`can_only_write_to\` from it, or name another specialist or main`)
    else if (s?.pinnedTo && !s.pinnedTo.includes(id)) error(path, `${to} is pinned to ${appList(s.pinnedTo)}, so ${spelledApp(id)} can never deliver to it: add ${spelledApp(id)} to ${to}'s \`pinned_to\`, or name another router`)
    else if (s && !s.pinnedTo && pinnersOf(specialists, id).length) error(path, `${spelledApp(id)} serves only specialists pinned to it (${pinnersOf(specialists, id).join(', ')}), and ${to} is not pinned to it: add ${spelledApp(id)} to ${to}'s \`pinned_to\`, or name another router`)
    else slackApps[id] = { ...slackApps[id], router: to }
  }
  for (const { path, app } of legacyCatchAlls) {
    const shadowed = Object.values(slackApps).filter(a => a.router !== undefined && (app === undefined || a.id === app))
    warn(path, `a rule with no place that sends to main still works as a catch-all, but a later release will not read it: set \`router = "main"\` on ${app ? `[slack.apps.${app}]` : 'each Slack app it should serve'} and remove this rule${shadowed.length ? `. Until then it takes every tag first, so the router of ${shadowed.map(a => spelledApp(a.id)).join(', ')} is never reached` : ''}`)
  }
  // A DM with one app's bot is heard through that app only, so a rule at `slack:app-dm:sales` is a rule for `sales` whether or not it says `app`.
  const impliedApp = (r: Rule): string | undefined => r.place?.platform === 'slack' && r.place.kind === 'app-dm' && !isEvery(r.place) ? r.place.ref : undefined
  // A rule at `slack:app-dm:<app>` that names another app can never match: a DM with that app's bot comes through that app.
  for (const [j, r] of rules.entries()) {
    const implied = impliedApp(r)
    if (implied && r.app && r.app !== implied) warn(ruleAt[j], `never matches: a DM with ${spelledApp(implied)}'s bot is heard through ${spelledApp(implied)}, and this rule says ${spelledApp(r.app)}`)
  }
  // One group DM can be written two ways, and a message in it matches both: say so, with which `[places]` entry wins.
  {
    const forms = new Map<string, { channel?: string; group?: string }>()
    const note = (p: Place, where: string) => {
      if (p.platform !== 'slack') return
      if (p.kind === 'channel' && !isChannelName(p)) { const f = forms.get(p.ref) ?? {}; f.channel ??= where; forms.set(p.ref, f) }
      if (p.kind === 'group-dm' && !isEvery(p)) { const f = forms.get(p.ref) ?? {}; f.group ??= where; forms.set(p.ref, f) }
    }
    for (const [j, r] of rules.entries()) if (r.place) note(r.place, ruleAt[j])
    for (const key of Object.keys(places)) { const r = parsePlace(key); if (r.ok) note(r.place, `places."${key}"`) }
    for (const [id, f] of forms) if (f.channel && f.group) warn(f.group, `slack:${id} and slack:group-dm:${id} name the same group DM (the loader cannot tell a group DM's id from a channel's), so a message there matches both; for [places] settings the entry for slack:${id} is read first, and slack:group-dm:${id}'s only when that has none. Write one`)
  }
  // A rule never matches when an earlier one takes everything it would: its place and app are the same or wider, and who `later`
  // names is a subset of who `earlier` names. Absent and `anyone` include strangers; `people` is the roster; a role, its holders.
  const senders = (person: string | undefined): Set<string> | 'everyone' => {
    if (person === undefined || person === 'anyone') return 'everyone'
    if (person === 'people') return new Set(Object.keys(people))
    if (has(people, person)) return new Set([person])
    return new Set(Object.values(people).filter(p => p.roles.includes(person)).map(p => p.id))
  }
  const covers = (earlier: string | undefined, later: string | undefined): boolean => {
    const e = senders(earlier), l = senders(later)
    if (e === 'everyone') return true
    if (l === 'everyone') return false
    return [...l].every(id => e.has(id))
  }
  const where = (r: Rule) => r.place && r.app ? `at ${placeKey(r.place)} through ${spelledApp(r.app)}` : r.place ? `at ${placeKey(r.place)}` : `through ${spelledApp(r.app!)}`
  // The apps a rule applies to: its own `app`; else, to a pinned specialist, that specialist's apps; else, to anyone else, every app
  // that no specialist is pinned to (an app that has pinned specialists skips a rule to anyone else). 'any' when pins play no part.
  const appsOf = (r: Rule): string[] | 'any' => {
    if (r.app) return [r.app]
    const implied = impliedApp(r)
    if (implied) return [implied]
    const target = specialists[r.target]
    if (target?.pinnedTo) return target.pinnedTo
    if (!target || !Object.values(specialists).some(x => x.pinnedTo)) return 'any'
    return Object.keys(slackApps).filter(a => pinnersOf(specialists, a).length === 0)
  }
  const appsCover = (earlier: Rule, later: Rule): boolean => {
    const e = appsOf(earlier), l = appsOf(later)
    return e === 'any' || (l !== 'any' && l.every(a => e.includes(a)))
  }
  // Two rules that take every message at one place through one app are a mistake, not a preference: the earlier wins and the later never gets
  // them. That is an error, naming both.
  const takesEveryone = (r: Rule) => senders(r.person) === 'everyone'
  const clashApps = (earlier: Rule, later: Rule): string | undefined => {
    const e = appsOf(earlier), l = appsOf(later)
    const shared = e === 'any' ? l : l === 'any' ? e : l.filter(a => e.includes(a))
    // Both name apps (a pin, or an `app`): sharing one is a clash even if each also has another. 'any' on one side clashes only when the other is wholly covered.
    if (e !== 'any' && l !== 'any') return shared.length ? appList(shared as string[]) : undefined
    return appsCover(earlier, later) && !(l !== 'any' && l.length === 0) ? 'any app' : undefined
  }
  const clashed = new Set<number>()
  for (const [j, later] of rules.entries()) {
    if (later.place === undefined || !takesEveryone(later)) continue
    for (const [i, earlier] of rules.slice(0, j).entries()) {
      // The same target twice is a redundant rule, not a shadowed one: it keeps its `never matches` warning.
      if (earlier.place === undefined || !placeShadows(earlier.place, later.place) || !takesEveryone(earlier) || earlier.target === later.target) continue
      const via = clashApps(earlier, later)
      if (via === undefined) continue
      const named = (r: Rule) => r.target === MAIN_TARGET ? 'main' : `specialist:${r.target}`
      error(ruleAt[j], `sends every message at ${placeKey(later.place)} through ${via} to ${named(later)}, but ${ruleAt[i]} already sends them to ${named(earlier)}: give ${ruleAt[j]} a \`person\`, or remove it`)
      clashed.add(j)
      break
    }
  }
  for (const [j, later] of rules.entries()) {
    if (clashed.has(j)) continue
    // A catch-all is tried after every other rule (`isCatchAll`), so it shadows only another catch-all.
    const i = rules.findIndex((earlier, k) => k < j && (!isCatchAll(earlier) || isCatchAll(later)) && (earlier.place === undefined || (later.place !== undefined && placeShadows(earlier.place, later.place))) && appsCover(earlier, later) && covers(earlier.person, later.person))
    if (i >= 0) warn(ruleAt[j], `never matches: ${ruleAt[i]} already takes ${later.person ? `${whoSpelled(people, later.person)}'s messages` : 'every message'} ${where(later)}`)
  }
  return { rules, ruleAt }
}
