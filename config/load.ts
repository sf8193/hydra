// Loads `<state>/hydra.toml`: parse, fill defaults, check. Pure but for `env` (the machine's answers: in production,
// infra/load-env.ts systemEnv), so the same text and machine give the same answer.
// Strict: an unknown key, a malformed address or place, or a reference to nothing is an error, and any error rejects the whole file.

import { isAbsolute, resolve } from 'path'
import { DEFAULT_SESSION_NOTES, SESSION_NOTES } from '../shared/rolling-notes.js'
import { engineOfModel, modelRefusal } from '../shared/constants.js'
import { ALLOW_UNPROVEN_MACOS, unquotablePath } from './server-sandbox.js'
import { RESTRICTION_KEYS, readSpecialists } from './load-specialists.js'
import { readSlack } from './load-slack.js'
import { readGroups } from './load-groups.js'
import { readStandards } from './load-standards.js'
import { readVoice } from './load-voice.js'
import { readMcpServers } from './load-mcp.js'
import { normalizeAddress, readPeople } from './load-people.js'
import { makeTargetOf, makeValues } from './load-values.js'
import { readPlaces } from './load-places.js'
import { readSchedules } from './load-schedules.js'
import { readRules } from './load-rules.js'
import { VITALS_DEFAULTS, readHost } from './load-host.js'
import { readHome, readLinkIcons, readTickets } from './load-home.js'
import { readHostServer, readHosts } from './load-hosts.js'
import { readFeeds } from './load-feeds.js'
import { wholeFileChecks } from './load-warnings.js'
import { has, makeReaders, type Table } from './readers.js'
import type { ConfigIssue, HydraConfig, LoadEnv, LoadResult, MainOptions } from './types.js'

export { RESTRICTION_KEYS, VITALS_DEFAULTS, normalizeAddress }

export const EMPTY_CONFIG: HydraConfig = Object.freeze({ connectors: {}, gateways: {}, slackApps: {}, people: {}, specialists: {}, places: {}, schedules: {}, rules: [] }) as HydraConfig

const TOP_KEYS = ['operator', 'main', 'gateways', 'connectors', 'slack', 'people', 'specialists', 'defaults', 'places', 'schedules', 'rules', 'guard', 'vitals', 'events', 'mcp_servers', 'restricted', 'threads', 'agy', 'home', 'tickets', 'decisions', 'experiments', 'operator_rules', 'host_server', 'hosts', 'feeds', 'groups', 'standards', 'voice']
/** Keys a file may set without an operator: the operator itself, `[main]`, which says how main runs, `[threads]`, which says what the operator's CLI may do to a thread, not who reaches what, and `[agy]`, which says what an agy launch may write. */
const OPERATOR_FREE_KEYS = ['operator', 'main', 'threads', 'agy', 'home', 'tickets', 'decisions', 'experiments', 'groups', 'standards', 'voice']
/** `[main]`: the operator's harness, as `[specialists.<id>]` is a specialist. */
const MAIN_KEYS = ['model']

/** One line per issue, for an alert or a CLI. */
export function formatIssues(issues: ConfigIssue[]): string {
  return issues.map(i => `hydra.toml${i.path ? ` ${i.path}` : ''}: ${i.message}`).join('\n')
}

export function loadHydraConfig(text: string, env: LoadEnv): LoadResult {
  const errors: ConfigIssue[] = []
  const warnings: ConfigIssue[] = []
  let doc: Table
  try {
    doc = Bun.TOML.parse(text) as Table
  } catch (e) {
    return { ok: false, errors: [{ path: '', message: `not valid TOML: ${(e as Error).message}` }], warnings }
  }
  const r = makeReaders(env, errors, warnings)
  const { error, unknownKeys, table, str, bool, strList, expand, oneOf } = r

  unknownKeys(doc, TOP_KEYS, '')

  const { tailscaleLogin, tailscaleDevices, hydras, pages, connectors, gateways, gateSettings, slackApps, slackLineEmoji, slackDeliverEdits, envOwner, routerAt } = readSlack(doc, r, env)
  const voice = readVoice(doc, r, env, envOwner)
  const mcpServers = readMcpServers(doc, r, env, envOwner)
  const { people, isRole } = readPeople(doc, r)
  const v = makeValues(r, people, isRole, slackApps)

  // --- operator ------------------------------------------------------------------------------------------------------

  let operator: string | undefined
  if (doc.operator !== undefined) {
    if (typeof doc.operator !== 'string') error('operator', 'must be a quoted person id')
    else if (!has(people, doc.operator)) error('operator', `"${doc.operator}" is not a person: declare [people.${doc.operator}]`)
    else operator = doc.operator
  } else if (Object.keys(doc).some(k => !OPERATOR_FREE_KEYS.includes(k))) {
    error('operator', 'is required: name the person whose DMs reach main and who may reach every specialist')
  }

  // --- main: how the operator's harness runs (read by whatever starts it, not by the daemon) ---------------------------

  let main: MainOptions | undefined
  const mainTable = table(doc.main, 'main')
  if (mainTable) {
    unknownKeys(mainTable, MAIN_KEYS, 'main')
    // Kept as written, as a specialist's `model` (the start resolves an alias). Main starts `claude --model <model>` (cli/lifecycle.ts byteLaunch), so a model of another engine, or one no engine places, would reach Claude as a literal.
    const model = str(mainTable, 'model', 'main')
    const mainEngine = model === undefined ? undefined : engineOfModel(model)
    if (model !== undefined && mainEngine !== 'claude') error('main.model', modelRefusal(model) ?? `"${model}" is a ${mainEngine} model, and main runs on Claude: use a Claude model (opus, sonnet, ...) or a full Claude model id`)
    else if (model !== undefined) main = { model }
  }


  // [threads]: `allow_destroy` lets `hydra kill <name or thread id> --destroy` and main's `kill_session` delete a thread whose session record is gone (a killed session, or none ever).
  const threadsTable = table(doc.threads, 'threads') ?? {}
  unknownKeys(threadsTable, ['allow_destroy', 'session_notes', 'latest_status'], 'threads')
  const allowThreadDestroy = bool(threadsTable, 'allow_destroy', 'threads') ?? false
  // `session_notes`: what a thread shows of the sends between sessions (shared/rolling-notes.ts). Absent: "lines".
  const sessionNotes = oneOf(threadsTable, 'session_notes', 'threads', SESSION_NOTES)
  // `latest_status`: a turn's unposted closing words are shown (shared/closing-turn.ts). Absent: off.
  const latestStatusOn = bool(threadsTable, 'latest_status', 'threads') === true
  // [decisions]: `enabled` turns on the decision cards (docs/decisions.md). Absent or false: nothing of them is offered, drawn, swept or written.
  const decisionsTable = table(doc.decisions, 'decisions') ?? {}
  unknownKeys(decisionsTable, ['enabled'], 'decisions')
  const decisionsOn = bool(decisionsTable, 'enabled', 'decisions') ?? false
  // [experiments]: opt-in experimental features, all off by default.
  const experimentsTable = table(doc.experiments, 'experiments') ?? {}
  unknownKeys(experimentsTable, ['legibility_gate'], 'experiments')
  const legibilityGateOn = bool(experimentsTable, 'legibility_gate', 'experiments') ?? false
  const agyTable = table(doc.agy, 'agy') ?? {}
  unknownKeys(agyTable, ['link_claude'], 'agy')
  const agyLinkClaude = bool(agyTable, 'link_claude', 'agy') ?? false
  const restrictedTable = table(doc.restricted, 'restricted') ?? {}
  unknownKeys(restrictedTable, ['off_limits', ALLOW_UNPROVEN_MACOS], 'restricted')
  const allowUnprovenMacos = bool(restrictedTable, ALLOW_UNPROVEN_MACOS, 'restricted') ?? false
  // Folders no restricted specialist may use, beyond the built-in ones: per-operator, so they live here and never in code.
  const offLimits: string[] = []
  for (const [i, raw] of (strList(restrictedTable, 'off_limits', 'restricted') ?? []).entries()) {
    const root = expand(raw)
    if (!isAbsolute(root)) error(`restricted.off_limits[${i}]`, `"${raw}" must be an absolute path or start with ~`)
    else if (unquotablePath(root)) error(`restricted.off_limits[${i}]`, unquotablePath(root)!)
    else offLimits.push(root)
  }

  const rulesTable = table(doc.operator_rules, 'operator_rules') ?? {}
  unknownKeys(rulesTable, ['files', 'ask_only', 'confirm'], 'operator_rules')
  const rulePath = (f: string) => { const x = expand(f); return isAbsolute(x) ? resolve(x) : x }
  const operatorRules = (strList(rulesTable, 'files', 'operator_rules') ?? []).map(rulePath)
  // One file once: after `~` and the absolute form, and after symlinks and the disk's case (`realpath`, which leaves a file that does not exist as listed).
  // A file listed twice would hold every quoted rule twice, and refuse them all.
  const ruleFiles = operatorRules.map(f => isAbsolute(f) ? env.realpath(f) : f)
  for (const [i, f] of operatorRules.entries()) {
    if (!isAbsolute(f)) error(`operator_rules.files[${i}]`, `"${f}" must be an absolute path or start with ~`)
    else if (ruleFiles.indexOf(ruleFiles[i]!) !== i) error(`operator_rules.files[${i}]`, `"${f}" is listed twice`)
  }
  // The highest kind of decision a file's rules may back: ask_only files only an ask, confirm files an ask or a confirm-first.
  const operatorRuleCeilings: Record<string, 'ask' | 'confirm'> = {}
  for (const key of ['ask_only', 'confirm'] as const) {
    for (const [i, f] of (strList(rulesTable, key, 'operator_rules') ?? []).map(rulePath).entries()) {
      if (!operatorRules.includes(f)) error(`operator_rules.${key}[${i}]`, `"${f}" is not in operator_rules.files`)
      else if (operatorRuleCeilings[f]) error(`operator_rules.${key}[${i}]`, operatorRuleCeilings[f] === (key === 'ask_only' ? 'ask' : 'confirm') ? `"${f}" is listed twice` : `"${f}" is in both ask_only and confirm`)
      else operatorRuleCeilings[f] = key === 'ask_only' ? 'ask' : 'confirm'
    }
  }

  const specialists = readSpecialists(doc, r, env, v, mcpServers, slackApps, offLimits, allowUnprovenMacos)
  const groups = readGroups(doc, r, specialists, slackApps)
  const standards = readStandards(doc, r)
  const targetOf = makeTargetOf(r, specialists)
  const { places, channels } = readPlaces(doc, r, v, people)
  const schedules = readSchedules(doc, r, targetOf, specialists)
  const { rules } = readRules(doc, r, v, targetOf, specialists, slackApps, people, places, routerAt)
  const { guard, vitals, events } = readHost(doc, r, env)
  const home = readHome(doc, r)
  const linkIcons = readLinkIcons(doc, r)
  const tickets = readTickets(doc, r)
  const hostServer = readHostServer(doc, r)
  const hosts = readHosts(doc, r, envOwner, mcpServers)
  if (Object.keys(hosts).length > 0 && doc.host_server === undefined) {
    r.error('host_server', 'is required when [hosts.*] declares remote hosts: set port (and optional hostname)')
  }
  const feeds = readFeeds(doc, r, specialists, new Set([...Object.keys(places), ...Object.keys(channels)]))

  wholeFileChecks({ operator, people, specialists, slackApps, mcpServers, rules, schedules, places, connectors, gateways }, r, env)

  if (errors.length) return { ok: false, errors, warnings }
  return { ok: true, config: { ...(operator && { operator }), ...(main && { main }), connectors, gateways, ...(Object.keys(gateSettings).length && { gateSettings }), ...(tailscaleLogin && { tailscaleLogin }), ...(tailscaleDevices && { tailscaleDevices }), ...(hydras && { hydras }), ...(pages && { pages }), ...(Object.keys(channels).length && { channels }), slackApps, ...(slackLineEmoji && { slackLineEmoji }), ...(slackDeliverEdits === false && { slackDeliverEdits: false as const }), people, specialists, ...(groups.length && { groups }), ...(standards.length && { standards }), ...(voice && { voice }), places, schedules, rules, ...(Object.keys(mcpServers).length && { mcpServers }), ...(offLimits.length && { offLimits }), ...(operatorRules.length && { operatorRules }), ...(Object.keys(operatorRuleCeilings).length && { operatorRuleCeilings }), ...(allowUnprovenMacos && { allowUnprovenMacos }), ...(Object.keys(home).length && { home }), ...(linkIcons && { linkIcons }), ...(tickets && { tickets }), ...(hostServer && { hostServer }), ...(Object.keys(hosts).length && { hosts }), ...(Object.keys(feeds).length && { feeds }), ...(allowThreadDestroy && { allowThreadDestroy }), ...(sessionNotes && sessionNotes !== DEFAULT_SESSION_NOTES && { sessionNotes }), ...(decisionsOn && { decisions: { enabled: true } }), ...(legibilityGateOn && { experiments: { legibilityGate: true } }), ...(latestStatusOn && { latestStatus: true as const }), ...(agyLinkClaude && { agyLinkClaude }), ...(guard && { guard }), ...(vitals && { vitals }), ...(events && { events }) }, warnings }
}
