import { isAbsolute, join, resolve } from 'path'
import { engineOfModel, parseIdleTtl, modelRefusal } from '../shared/constants.js'
import { offLimitRoots, workdirRestrictionIssues } from './restricted-workdir.js'
import { macosGateIssue, sandboxIssues, unquotablePath } from './server-sandbox.js'
import { ENGINES, ENGINE_PROFILES, engineLabel, engineLimitsAccess } from '../shared/engines/index.js'
import { CAN_ONLY_WRITE_TO_VALUES, KNOWN_BUILTIN_TOOLS, browserProfileProblem, managedMcpNameClashes, readDenyRoots, unreadableWorkdir } from './write-confinement.js'
import { emojiProblem } from '../shared/emoji.js'
import { invalidSpecialistName } from '../shared/specialist-name.js'
import { spelledApp } from '../shared/value-kind.js'
import { parsePlace, placeKey, type LoadEnv, type McpServer, type SlackApp, type Specialist, SESSIONS_MODES, WORKDIR_TOOLS, HANDOFF_PROTOCOLS, type HandoffProtocol, type HandoffWithoutTool } from './types.js'
import type { Values } from './load-values.js'
import { readSpecialistLayout } from './load-home.js'
import { has, type Table, type Readers } from './readers.js'

// Reads [defaults.specialist] and [specialists]: each specialist's folder, reach, tools and confinement.
const SPECIALIST_KEYS = ['workdir', 'kickoff', 'kickoff_file', 'pinned_to', 'speaks_as', 'reachable_by', 'sessions', 'max_sessions', 'idle', 'home_place', 'model', 'emoji', 'engine', 'env_file', 'renamed_from', 'handoff_at_pct', 'handoff_protocol', 'restricted', 'can_only_write_to', 'cannot_read', 'deny_commands', 'browser_profile', 'tools', 'mcp_servers', 'sends_to', 'home_layout']
export const RESTRICTION_KEYS = ['restricted', 'can_only_write_to', 'cannot_read', 'deny_commands', 'browser_profile', 'tools', 'mcp_servers', 'sends_to'] as const

/** The engines a specialist can run on, as an error message lists them. */
const SPECIALIST_ENGINES = new Intl.ListFormat('en', { type: 'disjunction' }).format(ENGINES.filter(e => !ENGINE_PROFILES[e].specialistRefusal))
const TOOL_REFUSALS: Readonly<Record<string, string>> = {
  Bash: 'runs code outside the workdir', PowerShell: 'runs code outside the workdir', Monitor: 'runs code outside the workdir',
  Edit: 'writes files', Write: 'writes files', NotebookEdit: 'writes files',
  Task: 'starts agents that carry other tools', Agent: 'starts agents that carry other tools',
  WebSearch: 'reaches the open web with whatever it was asked',
}
/** Warned, not refused: a fetch can carry data to a URL the readers chose. */
const TOOL_WARNINGS: Readonly<Record<string, string>> = {
  WebFetch: 'can fetch an outside URL with data in it; anyone who can reach this specialist can choose that URL',
}
function withoutTool(h: { handoffAtPct?: number; handoffProtocol?: HandoffProtocol }): HandoffWithoutTool {
  if (h.handoffProtocol === 'kill_and_respawn') return { handoffProtocol: 'kill_and_respawn', ...(h.handoffAtPct !== undefined && { handoffAtPct: h.handoffAtPct }) }
  return h.handoffProtocol === 'letter' ? { handoffProtocol: 'letter' } : {}
}
/** A Slack app's keys, as `[slack.apps.<id>]` spells them. */

function fillId(v: unknown, id: string): unknown {
  if (typeof v === 'string') return v.replaceAll('{id}', id)
  if (Array.isArray(v)) return v.map(x => fillId(x, id))
  return v
}

export function readSpecialists(doc: Table, r: Readers, env: LoadEnv, v: Values, mcpServers: Record<string, McpServer>, slackApps: Record<string, SlackApp>, offLimits: readonly string[], allowUnprovenMacos: boolean) {
  const { errors, error, warn, unknownKeys, table, str, strList, bool, oneOf, expand, positiveInt } = r
  const { roleValue, appValue, appList } = v
  // --- specialists, with [defaults.specialist] -----------------------------------------------------------------------

  const defaultsTable = table(doc.defaults, 'defaults') ?? {}
  unknownKeys(defaultsTable, ['specialist'], 'defaults')
  const defaults = table(defaultsTable.specialist, 'defaults.specialist') ?? {}
  unknownKeys(defaults, SPECIALIST_KEYS, 'defaults.specialist')
  // A default reaches every specialist, including ones nobody meant to scope: these are set on one specialist's own table.
  for (const k of RESTRICTION_KEYS) if (has(defaults, k)) error(`defaults.specialist.${k}`, `can't be a default: ${k} says what one specialist's session may reach. Set it under [specialists.<id>] by editing hydra.toml`)
  if (has(defaults, 'emoji')) error('defaults.specialist.emoji', "can't be a default: an emoji tells one specialist's threads from the others'. Set it under [specialists.<id>]")
  if (has(defaults, 'handoff_at_pct')) error('defaults.specialist.handoff_at_pct', "can't be a default: it sets when one specialist's sessions hand off. Set it under [specialists.<id>]")
  if (has(defaults, 'home_layout')) error('defaults.specialist.home_layout', "can't be a default: it sets the order of the holder groups one specialist's overviews draw. Set it under [specialists.<id>]")
  if (has(defaults, 'handoff_protocol')) error('defaults.specialist.handoff_protocol', "can't be a default: it sets how one specialist's sessions hand off. Set it under [specialists.<id>]")
  if (defaults.workdir !== undefined && typeof defaults.workdir === 'string' && !defaults.workdir.includes('{id}')) {
    warn('defaults.specialist.workdir', 'has no {id}, so every specialist without its own workdir shares one folder')
  }
  if (defaults.kickoff !== undefined && defaults.kickoff_file !== undefined) error('defaults.specialist', 'set kickoff or kickoff_file, not both')
  // Defaults are type-checked once, here, so a bad default is reported once, not once per specialist.
  const goodDefaults: Table = {}
  for (const k of Object.keys(defaults)) {
    if (!SPECIALIST_KEYS.includes(k) || k === 'emoji' || k === 'home_layout' || k === 'handoff_at_pct' || k === 'handoff_protocol' || (RESTRICTION_KEYS as readonly string[]).includes(k)) continue
    const n = errors.length
    readSpecialistKeyTypes({ [k]: defaults[k] }, 'defaults.specialist')
    if (errors.length === n && k === 'idle') checkIdle(defaults.idle as string, 'defaults.specialist.idle')
    if (errors.length === n && k === 'reachable_by') { goodDefaults[k] = readReachableBy(defaults.reachable_by as string[], 'defaults.specialist.reachable_by'); continue }
    if (errors.length === n) goodDefaults[k] = defaults[k]
  }

  function checkIdle(raw: string, path: string): number | undefined {
    const ms = parseIdleTtl(raw)
    if (ms === null) error(path, `"${raw}" must be a duration like 90m, 12h or 4d, at most 7d`)
    return ms ?? undefined
  }
  /** `reachable_by` as the loaded config holds it: bare role names, each checked. */
  function readReachableBy(roles: string[], path: string): string[] {
    return roles.flatMap((r, i) => roleValue(r, `${path}[${i}]`) ?? [])
  }

  function readSpecialistKeyTypes(t: Table, path: string) {
    str(t, 'workdir', path); str(t, 'kickoff', path); str(t, 'kickoff_file', path); strList(t, 'pinned_to', path); str(t, 'speaks_as', path); strList(t, 'reachable_by', path)
    oneOf(t, 'sessions', path, SESSIONS_MODES); positiveInt(t, 'max_sessions', path); str(t, 'idle', path); str(t, 'home_place', path); str(t, 'model', path)
    oneOf(t, 'engine', path, ENGINES); str(t, 'env_file', path); strList(t, 'renamed_from', path)
    bool(t, 'restricted', path); strList(t, 'cannot_read', path); strList(t, 'deny_commands', path); strList(t, 'tools', path); strList(t, 'mcp_servers', path); strList(t, 'sends_to', path)
  }
  const checkWorkdirRestriction = (at: string, workdir: string) => { for (const why of workdirRestrictionIssues(env, workdir, offLimits)) error(at, why) }

  const specialists: Record<string, Specialist> = {}
  const formerly = new Map<string, string>()
  const specialistTables = table(doc.specialists, 'specialists') ?? {}
  for (const [id, raw] of Object.entries(specialistTables)) {
    const path = `specialists.${id}`
    const why = invalidSpecialistName(id, env.sessionNames)
    if (why) error(path, why)
    const own = table(raw, path)
    if (!own) continue
    unknownKeys(own, SPECIALIST_KEYS, path)
    if (own.kickoff !== undefined && own.kickoff_file !== undefined) error(path, 'set kickoff or kickoff_file, not both')
    // Its own keys win; its own kickoff or kickoff_file replaces both defaults.
    const inherited = Object.fromEntries(Object.entries(goodDefaults)
      .filter(([k]) => !((k === 'kickoff' || k === 'kickoff_file') && (own.kickoff !== undefined || own.kickoff_file !== undefined)))
      .map(([k, v]) => [k, fillId(v, id)]))
    const t: Table = { ...inherited, ...own }
    const at = (k: string) => has(own, k) ? `${path}.${k}` : `${path}.${k} (from defaults.specialist)`

    const workdirRaw = str(t, 'workdir', path)
    let workdir = ''
    if (t.workdir === undefined) error(`${path}.workdir`, 'is required: the folder it runs in')
    else if (workdirRaw !== undefined) {
      workdir = expand(workdirRaw)
      if (!isAbsolute(workdir)) error(at('workdir'), `"${workdirRaw}" must be an absolute path or start with ~`)
      else if (!env.isDir(workdir)) error(at('workdir'), `${workdir} is not a folder`)
      // Its sessions run there, where today's spawns run too (SPAWN_CWD), but hydra won't mark a whole home folder trusted.
      else if (resolve(workdir) === resolve(env.home) || resolve(workdir) === '/') warn(at('workdir'), `${workdir} is ${resolve(workdir) === '/' ? 'the whole disk' : 'your whole home folder'}: its sessions can read everything there, and hydra won't pre-approve Claude's trust for it; give the specialist a folder of its own`)
    }
    const kickoff = str(t, 'kickoff', path)
    const kickoffFileRaw = str(t, 'kickoff_file', path)
    const underWorkdir = (p: string) => isAbsolute(expand(p)) ? expand(p) : join(workdir, p)
    const kickoffFile = kickoffFileRaw === undefined ? undefined : underWorkdir(kickoffFileRaw)

    // `pinned_to` pins it: it takes only messages that come through those Slack apps, and those apps deliver only to specialists pinned to them. Absent: unpinned.
    let pinnedTo: string[] | undefined
    const pinnedRaw = strList(t, 'pinned_to', path)
    if (pinnedRaw !== undefined) {
      if (pinnedRaw.length === 0) error(at('pinned_to'), 'must name at least one app; leave `pinned_to` out to take every app that no specialist is pinned to')
      const apps = pinnedRaw.flatMap((a, i) => appValue(a, `${at('pinned_to')}[${i}]`) ?? [])
      if (pinnedRaw.length) pinnedTo = [...new Set(apps)]
    }

    // `speaks_as`: the app it posts as when no message came in (its `home_place`, a new thread). It names a declared app, one it is pinned to if it is pinned.
    const speaksAsRaw = str(t, 'speaks_as', path)
    const speaksAs = speaksAsRaw === undefined ? undefined : appValue(speaksAsRaw, at('speaks_as'))
    if (speaksAs !== undefined) {
      if (pinnedTo && !pinnedTo.includes(speaksAs)) error(at('speaks_as'), `${spelledApp(speaksAs)} is not one of the apps ${id} is pinned to (${appList(pinnedTo)}): a pinned specialist speaks only through its own apps`)
    }

    // An inherited `reachable_by` was read once, at the default.
    const reachableByRaw = strList(t, 'reachable_by', path) ?? ['people']
    const reachableBy = has(own, 'reachable_by') ? readReachableBy(reachableByRaw, `${path}.reachable_by`) : reachableByRaw

    const idleRaw = str(t, 'idle', path)
    // An inherited idle was checked once, at the default.
    const idleMs = idleRaw === undefined ? undefined : has(own, 'idle') ? checkIdle(idleRaw, `${path}.idle`) : parseIdleTtl(idleRaw) ?? undefined

    const renamedFrom = strList(t, 'renamed_from', path) ?? []
    for (const [i, old] of renamedFrom.entries()) {
      const bad = invalidSpecialistName(old, env.sessionNames)
      if (bad) { error(`${at('renamed_from')}[${i}]`, bad); continue }
      if (has(specialistTables, old)) error(`${at('renamed_from')}[${i}]`, `"${old}" is a current specialist; an old id can't be in use`)
      else if (formerly.has(old) && formerly.get(old) !== id) error(`${at('renamed_from')}[${i}]`, `"${old}" is already an old id of ${formerly.get(old)}`)
      else formerly.set(old, id)
    }

    const envFile = str(t, 'env_file', path)
    const homePlace = str(t, 'home_place', path)
    // A place, or a channel by its platform id: where it posts when nobody wrote to it first (a new thread).
    const homeParsed = homePlace === undefined ? undefined : parsePlace(homePlace)
    if (homeParsed && !homeParsed.ok && !/^\d+$/.test(homePlace!)) error(at('home_place'), `${homeParsed.error}; \`home_place\` may also be a bare channel id`)
    else if (homeParsed?.ok && homeParsed.place.kind !== 'channel') error(at('home_place'), `"${homePlace}" is ${homeParsed.place.kind === 'repository' || homeParsed.place.kind === 'cli' ? 'not a channel' : 'a DM, not a channel'}: a new thread opens in a channel (slack:#name, slack:C…, discord:#name, discord:<id>), or a bare channel id`)
    const model = str(t, 'model', path)
    // One emoji character, for its threads' names (shared/emoji.ts). Read raw, so an empty or spaced value gets what to write, not the generic string message.
    const emojiWhy = t.emoji === undefined ? undefined : emojiProblem(t.emoji)
    if (emojiWhy) error(at('emoji'), emojiWhy)
    const homeLayout = readSpecialistLayout(t, path, r)
    const engine = oneOf(t, 'engine', path, ENGINES)
    // One rule for the engine a specialist runs on: its `engine`, else the one its model names. A model no engine places is refused unless `engine` names another
    // engine, whose own CLI judges it: on Claude it would launch as `--model <it>`. omp can't be restricted or pinned to a thread's tools, so no specialist runs on it.
    const aliased = model === undefined ? undefined : engineOfModel(model)
    const runsOn = engine ?? aliased
    if (model !== undefined && aliased === undefined && (engine ?? 'claude') === 'claude') error(at('model'), modelRefusal(model)!)
    const refusal = runsOn === undefined ? undefined : ENGINE_PROFILES[runsOn].specialistRefusal
    if (runsOn && refusal) error(engine === runsOn ? at('engine') : at('model'), `${engineLabel(runsOn)} ${refusal}; use ${SPECIALIST_ENGINES}`)

    // `restricted`: its session runs in its folder, with only what it lists. Everything below refuses what would let a restricted session reach past its folder.
    const restricted = bool(t, 'restricted', path) ?? false
    const keyed = t.can_only_write_to !== undefined   // asks to be write-confined (the value is checked below)
    // Two engines named: said once. Not when the restricted or write-confined refusal below already stands for the same specialist (it names the engine to leave).
    if (engine !== undefined && aliased !== undefined && aliased !== engine && !((restricted || keyed) && !engineLimitsAccess(engine))) error(at('model'), `"${model}" is a ${aliased} model, but engine = "${engine}": set engine = "${aliased}", or use a model for ${engine}`)
    const toolsRaw = strList(t, 'tools', path)
    const mcpServerNamesRaw = strList(t, 'mcp_servers', path)
    const sendsToRaw = strList(t, 'sends_to', path)
    let tools: string[] | undefined
    let mcpServerNames: string[] | undefined
    // `can_only_write_to`: the operator's account, tools and servers, with Bash and Edit/Write writes confined to the folder and Claude Code's tools and shell
    // denied the operator's credential places (the launch's settings). `cannot_read` adds places to those and `deny_commands` adds commands to refuse; neither means
    // anything alone. `restricted` already does all of it.
    const writeKey = t.can_only_write_to
    let canOnlyWriteTo: 'workdir' | undefined
    if (writeKey !== undefined) {
      const items = typeof writeKey === 'string' ? [writeKey] : Array.isArray(writeKey) && writeKey.every(x => typeof x === 'string') ? (writeKey as string[]) : undefined
      if (!items || items.length === 0 || items.some(x => !(CAN_ONLY_WRITE_TO_VALUES as readonly string[]).includes(x))) error(`${path}.can_only_write_to`, 'must be "workdir" (or a list holding only "workdir")')
      else canOnlyWriteTo = 'workdir'
    }
    const cannotReadRaw = strList(t, 'cannot_read', path)
    const denyCommandsRaw = strList(t, 'deny_commands', path)
    if (restricted && keyed) error(`${path}.can_only_write_to`, 'a specialist is restricted or write-confined, never both: restricted = true already limits its writes and reads (and more); remove can_only_write_to, or set restricted = false')
    const confinesWrites = keyed && !restricted
    for (const k of ['cannot_read', 'deny_commands', 'browser_profile'] as const) {
      if (t[k] === undefined || confinesWrites) continue
      error(`${path}.${k}`, restricted ? `belongs to can_only_write_to, and restricted = true already limits its reads and commands (and more); remove ${k}, or set restricted = false and can_only_write_to` : `has no effect without can_only_write_to = "workdir"; it ${k === 'cannot_read' ? 'adds to the places that layer denies reading' : k === 'browser_profile' ? 'names the folder that layer gives its listed servers as their browser profile' : 'adds to the commands that layer denies'}`)
    }
    const cannotRead: string[] = []
    if (confinesWrites) for (const [i, raw] of (cannotReadRaw ?? []).entries()) {
      const root = expand(raw)
      if (!isAbsolute(root)) error(`${path}.cannot_read[${i}]`, `"${raw}" must be an absolute path or start with ~`)
      else if (unquotablePath(root)) error(`${path}.cannot_read[${i}]`, unquotablePath(root)!)
      else if (!cannotRead.includes(root)) cannotRead.push(root)
    }
    // `browser_profile`: the folder its listed servers get as {profile_dir}, named by the operator, inside the workdir, one per specialist (checked after every specialist is read).
    const browserProfileRaw = confinesWrites ? str(t, 'browser_profile', path) : undefined   // an empty string is an error, as for any other key
    let browserProfile: string | undefined
    if (browserProfileRaw !== undefined) {
      const resolved = underWorkdir(browserProfileRaw)
      const why = unquotablePath(resolved) ?? browserProfileProblem(workdir, resolved, env.realpath, readDenyRoots(env, workdir, [], cannotRead))
      if (why) error(`${path}.browser_profile`, why)
      else browserProfile = resolved
    }
    const denyCommands: string[] = []
    if (confinesWrites) for (const [i, c] of (denyCommandsRaw ?? []).entries()) {
      if (c.trim() === '') error(`${path}.deny_commands[${i}]`, 'must not be empty')
      else if (/[()]/.test(c)) error(`${path}.deny_commands[${i}]`, `"${c}" has a parenthesis, which a Bash rule cannot hold; write the command without it`)
      else if (!denyCommands.includes(c)) denyCommands.push(c)
    }
    // `handoff_at_pct`: the context percent at which its idle sessions are replaced; `handoff_protocol`: how. A letter needs the handoff
    // tool, which a restricted or write-confined session does not hold: such a specialist's line comes only with kill_and_respawn.
    const handoffProtocol = oneOf(t, 'handoff_protocol', path, HANDOFF_PROTOCOLS)
    let handoffAtPct: number | undefined
    if (t.handoff_at_pct !== undefined) {
      const v = t.handoff_at_pct
      const byLetter = handoffProtocol !== 'kill_and_respawn'
      if (typeof v !== 'number' || !Number.isInteger(v) || v < 1 || v > 99) error(`${path}.handoff_at_pct`, 'must be a whole number from 1 to 99 (a context percent)')
      else if (restricted && byLetter) error(`${path}.handoff_at_pct`, `a restricted session has no handoff tool, so it can't write a letter. Set handoff_protocol = "kill_and_respawn" (a fresh session from the kickoff at the line), or remove handoff_at_pct`)
      else if (keyed && byLetter) error(`${path}.handoff_at_pct`, `a write-confined session has no handoff tool, so it can't write a letter. Set handoff_protocol = "kill_and_respawn" (a fresh session from the kickoff at the line), or remove handoff_at_pct`)
      else handoffAtPct = v
    }
    const handoff = { ...(handoffAtPct !== undefined && { handoffAtPct }), ...(handoffProtocol !== undefined && { handoffProtocol }) }
    // The engine actually used comes from thread history and `handoff <model>` can switch it, so launch checks it again (as it does a restricted one).
    if (confinesWrites && runsOn !== undefined && !ENGINE_PROFILES[runsOn].specialistRefusal && !engineLimitsAccess(runsOn)) error(engine !== undefined ? at('engine') : at('model'), `${runsOn} can't run a write-confined specialist: only Claude Code's own sandbox does the confining; use claude (engine = "claude", or a Claude model), or remove can_only_write_to`)
    // A folder the layer would deny reading is no folder for the specialist: it could not read its own workdir.
    if (confinesWrites && workdirRaw !== undefined && isAbsolute(workdir)) {
      const inside = unreadableWorkdir(workdir, readDenyRoots(env, workdir, [], cannotRead), env.realpath)
      if (inside) error(at('workdir'), `${workdir} is, or holds, ${inside}, which the layer denies reading: the specialist could not read its own folder; give it a folder of its own`)
    }
    if (!restricted) {
      for (const k of ['tools', 'mcp_servers', 'sends_to'] as const) {
        if (t[k] === undefined) continue
        // A write-confined specialist's `tools` (its built-in tools: absent means all, as for any unrestricted session) and `mcp_servers` (the only servers it sees, each started
        // with its own browser profile if it declares one) are its allowlist.
        if ((k === 'mcp_servers' || k === 'tools') && confinesWrites) continue
        error(`${path}.${k}`, `has no effect while restricted = false: it already has every tool and server the operator does${k === 'sends_to' ? ', and send_to_thread to any session' : ''}; set restricted = true to choose them`)
      }
      if (confinesWrites) {
        // Built-in tools by name (Bash, Edit, Write, Read, ...): a name Claude Code does not have is not caught here, and the start check does not see tools; the live smoke test does.
        if (toolsRaw !== undefined) {
          tools = []
          for (const [i, name] of toolsRaw.entries()) {
            if (!/^[A-Z][A-Za-z]*$/.test(name)) error(`${path}.tools[${i}]`, `"${name}" must be the name of a built-in tool, like Bash, Edit or Read`)
            else if (!tools.includes(name)) tools.push(name)
            if (/^[A-Z][A-Za-z]*$/.test(name) && !(KNOWN_BUILTIN_TOOLS as readonly string[]).includes(name)) warn(`${path}.tools[${i}]`, `${name} is not a built-in tool hydra knows (${KNOWN_BUILTIN_TOOLS.join(', ')}): a typo leaves the session without the tool it meant`)
          }
          if (toolsRaw.length === 0) error(`${path}.tools`, 'is empty: a session with no built-in tool cannot do anything; list the tools it may use, or leave tools out for all of them')
        }
        mcpServerNames = [...new Set(mcpServerNamesRaw ?? [])]
        for (const [i, name] of (mcpServerNamesRaw ?? []).entries()) {
          if (!Object.hasOwn(mcpServers, name)) { error(`${path}.mcp_servers[${i}]`, `no [mcp_servers.${name}]: declare the server in hydra.toml first`); continue }
          const server = mcpServers[name]
          // A managed MCP config (managed-mcp.json) is admitted without being listed and takes exclusive control, so a server of this name there would run in this one's place; the operator's own config is not admitted (it has another command).
          const probe = managedMcpNameClashes(env, [name])
          for (const c of probe.clashes) error(`${path}.mcp_servers[${i}]`, `${c.file} already declares an MCP server named ${name}; Claude Code's own text says a managed MCP config's servers are admitted without listing them (not shown live), so that one could run in place of [mcp_servers.${name}]: rename [mcp_servers.${name}]`)
          // A file that cannot be read is not "no clash": the check fails closed.
          for (const u of probe.unreadable) error(`${path}.mcp_servers[${i}]`, `${u.why}, so hydra cannot tell whether it declares an MCP server named ${name} (Claude Code's own text says a managed MCP config's servers are admitted without listing them (not shown live)): fix or remove the file`)
          // `tools` limits nothing at this level; `deny_tools` is what denies a tool here (a `mcp__<server>__<tool>` rule in the launch settings).
          if (server.tools.length) warn(`${path}.mcp_servers[${i}]`, `[mcp_servers.${name}] lists tools, which limit nothing at this level: every tool of the server is callable here except those in deny_tools (only a restricted specialist is held to the tools list)`)
          for (const v of server.tokenEnv) if (!env.envFileHas(v)) warn(`${path}.mcp_servers[${i}]`, `[mcp_servers.${name}] needs ${v}, and ${join(env.stateDir, '.env')} does not set it, so no session of this specialist can start until it does: add ${v}=<value> there and restart the daemon`)
          // A server that says nothing about its profile keeps its own default one, which is the operator's: only a declared profile is the specialist's.
          if (!server.profileArgs?.length && !Object.keys(server.profileEnv ?? {}).length) warn(`${path}.mcp_servers[${i}]`, `[mcp_servers.${name}] declares no profile_args or profile_env, so it keeps its own default browser profile (the operator's, if it is a browser): declare how it takes a profile folder, or accept that`)
          // Its profile is one folder in the workdir: two sessions of the specialist at once would share it, and a browser locks its profile.
          else if (t.sessions === 'per-conversation') error(`${path}.sessions`, `"per-conversation" would start several sessions at once, all sharing the one browser profile [mcp_servers.${name}] is given in the workdir, which a browser locks: use sessions = "shared", or drop ${name} from mcp_servers`)
        }
      }
    } else {
      tools = [...new Set(toolsRaw ?? WORKDIR_TOOLS)]
      for (const [i, name] of (toolsRaw ?? []).entries()) {
        if ((WORKDIR_TOOLS as readonly string[]).includes(name)) continue
        if (Object.hasOwn(TOOL_WARNINGS, name)) { warn(`${path}.tools[${i}]`, `${name} ${TOOL_WARNINGS[name]}`); continue }
        error(`${path}.tools[${i}]`, `${name} ${Object.hasOwn(TOOL_REFUSALS, name) ? TOOL_REFUSALS[name] : `is not a tool a restricted specialist may use (${WORKDIR_TOOLS.join(', ')})`}; remove it or set restricted = false`)
      }
      mcpServerNames = [...new Set(mcpServerNamesRaw ?? [])]
      for (const [i, name] of (mcpServerNamesRaw ?? []).entries()) {
        if (!Object.hasOwn(mcpServers, name)) error(`${path}.mcp_servers[${i}]`, `no [mcp_servers.${name}]: declare the server in hydra.toml first`)
        else if (mcpServers[name].tools.length === 0) error(`${path}.mcp_servers[${i}]`, `[mcp_servers.${name}] lists no tools, so a specialist could call none of them: set its \`tools\``)
        else if (mcpServers[name].denyTools?.some(n => mcpServers[name].tools.includes(n))) error(`${path}.mcp_servers[${i}]`, `[mcp_servers.${name}] deny_tools names ${mcpServers[name].denyTools!.filter(n => mcpServers[name].tools.includes(n)).join(', ')}, which its tools list allows a restricted specialist, and deny_tools is not applied to one (it may call only the tools listed): remove it from tools or from deny_tools (a server needed with the tool by one specialist and without it by another: declare it twice under two [mcp_servers.*] names)`)
        else for (const v of mcpServers[name].tokenEnv) if (!env.envFileHas(v)) warn(`${path}.mcp_servers[${i}]`, `[mcp_servers.${name}] needs ${v}, and ${join(env.stateDir, '.env')} does not set it, so no session of this specialist can start until it does: add ${v}=<value> there and restart the daemon`)
      }
      // A listed server runs under sandbox-exec; a machine without it cannot host the specialist (the launch checks again).
      if (mcpServerNames.length) {
        const why = sandboxIssues(env.isCommand, offLimitRoots(env, offLimits))
        if (why) error(`${path}.mcp_servers`, why)
        const unproven = macosGateIssue(env.macosVersion, allowUnprovenMacos)
        if (unproven) warn(`${path}.mcp_servers`, unproven)
      }
      // The engine actually used comes from thread history and `handoff <model>` can switch it, so launch checks it again.
      if (runsOn !== undefined && !ENGINE_PROFILES[runsOn].specialistRefusal && !engineLimitsAccess(runsOn)) error(engine !== undefined ? at('engine') : at('model'), `${runsOn} can't run a restricted specialist: that engine cannot restrict its tools; use claude (engine = "claude", or a Claude model), or set restricted = false`)
      if (workdirRaw !== undefined && isAbsolute(workdir) && env.isDir(workdir)) checkWorkdirRestriction(at('workdir'), workdir)
    }
    const base = {
      id, workdir, reachableBy,
      ...(pinnedTo && { pinnedTo }),
      ...(speaksAs !== undefined && Object.hasOwn(slackApps, speaksAs) && { speaksAs }),
      sessions: oneOf(t, 'sessions', path, SESSIONS_MODES) ?? 'shared',
      maxSessions: positiveInt(t, 'max_sessions', path) ?? 20,
      renamedFrom,
      ...(kickoff !== undefined && { kickoff }),
      ...(kickoffFile !== undefined && { kickoffFile }),
      ...(idleMs !== undefined && { idleMs }),
      ...(homePlace !== undefined && { homePlace: homeParsed?.ok ? placeKey(homeParsed.place) : homePlace }),
      ...(model !== undefined && { model }),
      ...(t.emoji !== undefined && !emojiWhy && { emoji: t.emoji as string }),
      ...(homeLayout && { homeLayout }),
      ...(engine !== undefined && { engine }),
      ...(envFile !== undefined && { envFile: underWorkdir(envFile) }),
    }
    // One of the three, never a mix: a table that sets both restricted and can_only_write_to is refused above, by name, and loads nothing.
    specialists[id] = restricted
      ? { ...base, restricted, tools: tools!, mcpServerNames: mcpServerNames!, ...(sendsToRaw && { sendsTo: [...new Set(sendsToRaw)] }), ...withoutTool(handoff) }
      : confinesWrites
        ? {
            ...base, restricted, canOnlyWriteTo: 'workdir', cannotRead,
            ...(denyCommands.length && { denyCommands }),
            ...(browserProfile !== undefined && { browserProfile }),
            ...(tools && { tools }),
            mcpServerNames: mcpServerNames!,
            ...withoutTool(handoff),
          }
        : { ...base, restricted, ...handoff }
  }
  return specialists
}
