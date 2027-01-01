// The shape of `<state>/hydra.toml` once loaded: who Hydra recognizes, the specialists that answer, and where.
// Every default is filled in and every reference checked (config/load.ts), so a consumer reads these as facts.
// Keys are camelCase here; the file's are snake_case (`kickoff_file` → `kickoffFile`).
// Content (what may be said, approvals) is out of scope: it belongs to each specialist. What a specialist's session may
// reach is not: `restricted` says whether it runs in its folder alone, `tools` and `mcp_servers` (with `[mcp_servers.*]`) list what a restricted
// specialist may use, and `sends_to` names the specialists it may send to.
import type { EngineName } from '../shared/engines/index.js'
import type { HolderGroup, HomeSetting } from '../shared/home-layout.js'
import type { LinkIcons } from '../shared/link-icons.js'
import type { TicketLinks } from '../shared/tickets.js'
import type { SessionNotes } from '../shared/rolling-notes.js'
import type { HostName } from '../shared/host-protocol.js'
import type { Feed } from '../shared/feed.js'

/** A platform hydra can connect to. A person's address and most places start with one. */
export const PLATFORMS = ['discord', 'slack', 'web', 'github'] as const
export type Platform = typeof PLATFORMS[number]
/** A platform a daemon can run as its chat gateway (`CHAT_PLATFORM`): every Platform but the code host. */
export type ChatPlatform = Exclude<Platform, 'github'>

/** Where a person can be reached: `discord:<user id>`, `slack:<user id>`, `web:<name>`, `github:<login>` (lowercased). One address, one person. */
export type Address = `${Platform}:${string}`

/** A Slack app's id: lowercase, so it can never be taken for a channel id (`C0TEST`); at most 35, since it can become the app's display name. */
export const SLACK_APP_ID_RE = /^[a-z][a-z0-9_-]{0,34}$/
/** A person's id in `[people]`: lowercase letters, digits and dashes. */
export const PERSON_ID_RE = /^[a-z0-9][a-z0-9-]*$/
const REPO_RE = /^[a-z0-9][a-z0-9-]*\/[a-z0-9._-]+$/
const CHANNEL_NAME_RE = /^#[a-z0-9][a-z0-9_-]*$/
/** A Slack conversation id as a group DM or private channel has it: `G…` (older workspaces) or `C…`, then capitals and digits. */
const SLACK_CONVERSATION_ID_RE = /^[CG][A-Z0-9]+$/

/**
 * What a place is. `channel`: a channel by name or by the platform's id. `person-dm`: the operator's DM with one `[people]` person. `app-dm`: a DM with one
 * Slack app's bot, from anyone (Discord has one bot, so only every one of them). `group-dm`: one group DM. `repository`: a code repository. `cli`: the command line.
 */
export const PLACE_KINDS = ['channel', 'person-dm', 'app-dm', 'group-dm', 'repository', 'cli'] as const
export type PlaceKind = typeof PLACE_KINDS[number]
/** The kinds written with `*` for every one of them. A channel or a repository has no such form: a rule that means every place leaves `place` out. */
export const EVERY_KINDS = ['person-dm', 'app-dm', 'group-dm'] as const
/** The ref that, on a kind of `EVERY_KINDS`, means every place of that kind. */
export const EVERY = '*'

/**
 * Where something happened, once parsed from its toml string (`parsePlace`): the platform, what kind of place, and which one (`ref`).
 * A concrete place is what an inbound message happened at; a place with ref `*` (`isEvery`) is only ever written, in a rule or `[places]`, and covers every concrete place of its kind.
 * `ref` is a channel name with its `#` (`#help`), a platform id, a person id, an app id, or `owner/repo` (lowercased); `cli` has the ref `cli`.
 * A place is data hydra keeps, not something declared: a `[[rules]]` entry names the ones a specialist hears.
 */
export type Place = { readonly platform: Platform | 'cli'; readonly kind: PlaceKind; readonly ref: string }

/** The one string a place is keyed by (`[places]`, log lines, `hydra route`): what the operator writes. `parsePlace(placeKey(p))` is `p`. */
export function placeKey(p: Place): string {
  if (p.kind === 'cli') return 'cli'
  if (p.kind === 'channel' || p.kind === 'repository') return `${p.platform}:${p.ref}`
  return `${p.platform}:${p.kind}:${p.ref}`
}

export const placeOf = (platform: Platform | 'cli', kind: PlaceKind, ref: string): Place => ({ platform, kind, ref })
/** Whether this place is `*` of its kind. */
export const isEvery = (p: Place): boolean => p.ref === EVERY
/** `p`'s kind with `*`, when its kind has one: the place that covers `p`. */
export const everyOf = (p: Place): Place | undefined => (EVERY_KINDS as readonly PlaceKind[]).includes(p.kind) && !isEvery(p) ? { ...p, ref: EVERY } : undefined
export const samePlace = (a: Place, b: Place): boolean => placeKey(a) === placeKey(b)
/** A channel written by its name (`#help`), as opposed to its platform id. */
export const isChannelName = (p: Place): boolean => p.kind === 'channel' && p.ref.startsWith('#')
/**
 * Whether a rule at `earlier` takes every message a rule at `later` would: `placeCovers`, or the same Slack conversation by id. The loader cannot tell a
 * group DM's id from a channel's, so the channel key `slack:G0X` and `slack:group-dm:G0X` name one conversation, and neither is worth more than the other.
 */
export const placeShadows = (earlier: Place, later: Place): boolean => {
  if (placeCovers(earlier, later)) return true
  const byId = (p: Place) => p.platform === 'slack' && ((p.kind === 'channel' && !isChannelName(p)) || (p.kind === 'group-dm' && !isEvery(p)))
  return byId(earlier) && byId(later) && earlier.ref === later.ref
}
/** Whether `pattern` names `place`: the same platform and kind, and the same ref or `*`. */
export const placeCovers = (pattern: Place, place: Place): boolean =>
  pattern.platform === place.platform && pattern.kind === place.kind && (pattern.ref === place.ref || isEvery(pattern))
/** Whether any of `at` is named by `pattern`. */
export const coversAny = (pattern: Place, at: readonly Place[]): boolean => at.some(a => placeCovers(pattern, a))
/** A DM with the bot of an app (on Discord, its one bot). */
export const isDmPlace = (p: Place): boolean => p.kind === 'app-dm'
/** A DM between other people: the operator's with one person, or a group DM. The bot is not part of the first. */
export const namesDmWithOthers = (p: Place): boolean => p.kind === 'person-dm' || p.kind === 'group-dm'

const PLACE_FORMS = 'slack:#channel, slack:<channel id>, slack:person-dm:<person>, slack:app-dm:<app>, slack:group-dm:<G id>, discord:#channel, discord:<channel id>, discord:app-dm:*, github:owner/repo or cli (person-dm, app-dm and group-dm also take * for every one)'

/**
 * The one reader of a place's toml string, `platform:thing` (or `cli`). Syntax only: whether a person, an app or a repo exists is the loader's to check.
 * A form an earlier version wrote (`slack:dm`, `slack:dm:<person>`, `slack:group-dm`, `discord:dm`) is an error that names the form to write now.
 */
export function parsePlace(raw: string): { ok: true; place: Place } | { ok: false; error: string } {
  const bad = (why: string) => ({ ok: false as const, error: `"${raw}" ${why}` })
  if (raw === 'cli') return { ok: true, place: placeOf('cli', 'cli', 'cli') }
  const colon = raw.indexOf(':')
  const platform = raw.slice(0, colon) as Platform
  const rest = raw.slice(colon + 1)
  if (colon < 0 || !(PLATFORMS as readonly string[]).includes(platform)) return bad(`is not a place: use ${PLACE_FORMS}`)
  const ok = (kind: PlaceKind, ref: string) => ({ ok: true as const, place: placeOf(platform, kind, ref) })
  if (platform === 'github') {
    const repo = rest.toLowerCase()
    return REPO_RE.test(repo) ? ok('repository', repo) : bad('is not a place: a GitHub place is a repository, github:owner/repo')
  }
  if (platform === 'web') return bad('is not a place: the web app has no places yet')
  // The forms an earlier version wrote, each with its replacement.
  const gone = 'slack:dm is gone: it named a DM without saying whose. Write slack:person-dm:<person> (the operator\'s DM with one person), slack:app-dm:<app> (a DM with one app\'s bot; a single-app setup\'s app is `default`) or slack:group-dm:<G id> (one group DM); each also takes * for every one'
  if (rest === 'dm') return bad(platform === 'slack' ? `is the old form of a DM with a Slack app. ${gone}; slack:app-dm:* is what slack:dm meant` : 'is the old form: write discord:app-dm:*')
  if (platform === 'slack' && rest.startsWith('dm:')) {
    const person = rest.slice(3)
    return bad(PERSON_ID_RE.test(person) ? `is the old form of the operator's DM with a person: write slack:person-dm:${person}` : `is not a place. ${gone}`)
  }
  if (platform === 'slack' && rest === 'group-dm') return bad('is the old form of every group DM: write slack:group-dm:* (or slack:group-dm:<G id> for one)')
  if (CHANNEL_NAME_RE.test(rest) || (platform === 'slack' ? SLACK_CONVERSATION_ID_RE.test(rest) : /^\d+$/.test(rest))) return ok('channel', rest)
  const kind = (['person-dm', 'app-dm', 'group-dm'] as const).find(k => rest.startsWith(`${k}:`))
  if (!kind) return bad(`is not a place: use ${PLACE_FORMS}`)
  const ref = rest.slice(kind.length + 1)
  if (platform === 'discord') {
    if (kind !== 'app-dm') return bad(`is not a Discord place: Discord has one bot, so there is no ${kind === 'person-dm' ? 'DM with one person' : 'group DM'} to name; its DM is discord:app-dm:*`)
    return ref === EVERY ? ok(kind, ref) : bad('is not a Discord place: Discord has one bot, so its DM is discord:app-dm:*')
  }
  if (ref === EVERY) return ok(kind, ref)
  if (kind === 'person-dm') return PERSON_ID_RE.test(ref) ? ok(kind, ref) : bad('is not a place: person-dm takes a person id from [people] (lowercase letters, digits, dashes) or *')
  if (kind === 'app-dm') return SLACK_APP_ID_RE.test(ref) ? ok(kind, ref) : bad('is not a place: app-dm takes the id of a Slack app declared in [slack.apps.<id>] (lowercase) or *')
  return SLACK_CONVERSATION_ID_RE.test(ref) ? ok(kind, ref) : bad('is not a place: group-dm takes a Slack conversation id (G… or C…) or *')
}

/** A specialist's `home_place` as a Place, or undefined when it has none or is a bare channel id (which names no platform). */
export function homePlaceOf(s: { homePlace?: string }): Place | undefined {
  const r = s.homePlace === undefined ? undefined : parsePlace(s.homePlace)
  return r?.ok ? r.place : undefined
}

/** A place known to parse, for code and tests that write one out. Throws on a malformed string. */
export function mustParsePlace(raw: string): Place {
  const r = parsePlace(raw)
  if (!r.ok) throw new Error(r.error)
  return r.place
}

/**
 * The options set for one place: its own entry, else the entry of every place of its kind. The entry is taken whole, so a setting the
 * specific entry leaves out is not read from the wildcard one. Entries are keyed by `placeKey`.
 */
export function optionsOf(places: Readonly<Record<string, PlaceOptions>>, p: Place): PlaceOptions | undefined {
  const own = placeKey(p)
  if (Object.hasOwn(places, own)) return places[own]
  const every = everyOf(p)
  return every !== undefined && Object.hasOwn(places, placeKey(every)) ? places[placeKey(every)] : undefined
}

/** The options that apply to a message that happened at `at` (concrete places, most specific first): a specific entry before a wildcard one, then the earliest place. */
export function optionsAt(places: Readonly<Record<string, PlaceOptions>>, at: readonly Place[]): PlaceOptions | undefined {
  for (const p of at) if (Object.hasOwn(places, placeKey(p))) return places[placeKey(p)]
  for (const p of at) { const every = everyOf(p); if (every && Object.hasOwn(places, placeKey(every))) return places[placeKey(every)] }
  return undefined
}

/** Labels anyone holds without declaring them: everyone on the roster holds `people`; anyone at all holds `anyone`. */
export const BUILTIN_ROLES = ['people', 'anyone'] as const
export type BuiltinRole = typeof BUILTIN_ROLES[number]

export type Person = {
  id: string
  /** Addresses on each platform. */
  addresses: Address[]
  /** Labels used only by a specialist's `reachable_by` (and a rule's `person`). */
  roles: string[]
  /** Shown in the metadata a specialist receives. Absent: the sender's Slack display name, else the id. Only a label: a display name is the sender's own text, so trust `person`, `roles` and `operator`, not this. */
  name?: string
}

export const SESSIONS_MODES = ['shared', 'per-conversation'] as const
export type SessionsMode = typeof SESSIONS_MODES[number]
/**
 * `handoff_protocol`: what replaces a specialist's session at its handoff line. `letter` (the default): the session writes a letter
 * and a successor starts from it. `kill_and_respawn`: hydra ends the session and starts a fresh one in its thread from the kickoff,
 * with no letter; the old conversation is never resumed or forked.
 */
export const HANDOFF_PROTOCOLS = ['letter', 'kill_and_respawn'] as const
export type HandoffProtocol = typeof HANDOFF_PROTOCOLS[number]

/**
 * What fires a schedule's slot. launchd (the default): a launchd calendar entry runs the check at each slot, once on wake
 * for a slot missed asleep, and leaves its result for the daemon to deliver. daemon: the daemon's clock, which retries a slot until it is done.
 */
export const RUNNERS = ['launchd', 'daemon'] as const
export type Runner = typeof RUNNERS[number]
/** A daemon schedule's alert_after when it names none, and the most it may name. */
export const DEFAULT_ALERT_AFTER_MS = 24 * 60 * 60_000
export const MAX_ALERT_AFTER_DAYS = 30
export const MAX_ALERT_AFTER_MS = MAX_ALERT_AFTER_DAYS * 24 * 60 * 60_000

/** A precondition the daemon checks before a daemon schedule's slot runs. */
export const NEEDS = ['internet'] as const
export type Need = typeof NEEDS[number]

/** The built-in tools a restricted specialist (`restricted = true`) may list. Anything else runs code or reaches past its folder. */
export const WORKDIR_TOOLS = ['Read', 'Grep', 'Glob'] as const

/** A server specialists may list in `mcp_servers`, declared `[mcp_servers.<name>]`. Per-operator: only hydra.toml declares one. */
export type McpServer = {
  name: string
  /** The executable (a path or a name on PATH). */
  command: string
  /** Names in the state dir's `.env`; only these reach the server. */
  tokenEnv: string[]
  /** The server's tools a specialist may call. */
  tools: string[]
  /** For a `can_only_write_to` specialist: arguments added to the server's command, with {profile_dir} and {download_dir} for its own browser folders. */
  profileArgs?: string[]
  /** `hydra specialist browser`: a command (argv, no placeholders) it runs first, to install what the server needs on this machine (a pinned browser build, say). Safe to repeat. Per-operator: hydra names no installer. */
  setupCommand?: string[]
  /** `hydra specialist browser`: the command (argv, `{profile_dir}`/`{download_dir}` placeholders) that opens this server's browser, headed, on the specialist's profile folder, for the operator to log it in. Per-operator: no browser is named in hydra's code. */
  loginCommand?: string[]
  /** `hydra specialist browser`: file names a running browser leaves in a profile folder in use (Chromium's `SingletonLock`, Firefox's `.parentlock`): if one is there, the profile is in use and the command refuses. */
  profileLocks?: string[]
  /** For a `can_only_write_to` specialist: variables set for the server, same placeholders. */
  profileEnv?: Record<string, string>
  /** For a `can_only_write_to` specialist: tools of this server its session may not call, each written as a `permissions.deny` rule `mcp__<server>__<tool>`. */
  denyTools?: string[]
}

/** What every specialist has, whatever it may reach. */
type SpecialistBase = {
  id: string
  /** The folder it runs in, `~` expanded. Its knowledge and tools live there. */
  workdir: string
  /** What it is told on a fresh start (a revive resumes instead). At most one of the two is set. */
  kickoff?: string
  /** `~` expanded; a relative path is under `workdir`. Read when it's needed, so it's not checked on load. */
  kickoffFile?: string
  /**
   * Pins it to Slack apps (ids). It answers only messages that come through those apps. Those apps deliver only to specialists pinned to them.
   * Absent: unpinned. It answers messages through every app that no specialist is pinned to.
   */
  pinnedTo?: string[]
  /** The Slack app it posts as when no message came in (its `home_place`, a new thread). Absent: its first pinned app, else `default`. If pinned, one of `pinned_to`. */
  speaksAs?: string
  /** Roles (never people) that may reach it: `reachable_by`. Default `["people"]`. The operator is always allowed. */
  reachableBy: string[]
  /** `shared`: one session for everything (default). `per-conversation`: one per thread. */
  sessions: SessionsMode
  /** Per-conversation cap. Extra messages stay owed. Default 20. */
  maxSessions: number
  /** End a session after this long without activity, and resume on the next message. Absent: never. */
  idleMs?: number
  /** The Place it posts to when nobody wrote to it first (a new thread), and where replies with no conversation go: a place or a channel id. toml key `home_place`. Absent: the operator's channel. */
  homePlace?: string
  model?: string
  /** Shown in its sessions' thread names in place of the default session emoji: one emoji character. Absent: the default. */
  emoji?: string
  /** `home_layout`: the order of the three holder groups its sessions' overviews draw on Home (all three, once each, `on_you` first). Absent: on_you, on_me, on_others. */
  homeLayout?: HolderGroup[]
  engine?: EngineName
  /** `~` expanded; a relative path is under `workdir`. */
  envFile?: string
  /** Old ids, so a rename keeps its thread, session and owed messages. */
  renamedFrom: string[]
}

/**
 * When and how its sessions are replaced, for a specialist whose sessions have no handoff tool (restricted, write-confined): they cannot
 * write a letter, so a line (`handoffAtPct`) comes only with `kill_and_respawn`. On every specialist, `handoffAtPct` (toml `handoff_at_pct`)
 * is the context percent (1-99) at which an idle session of it is replaced (app/auto-handoff.ts), whatever AUTO_HANDOFF_FULL and
 * AUTO_HANDOFF_FULL_PCT say, read on each health poll and not part of the launch policy; absent, the env vars decide.
 * `handoffProtocol` absent is `letter`.
 */
export type HandoffWithoutTool =
  | { handoffProtocol: 'kill_and_respawn'; handoffAtPct?: number }
  | { handoffProtocol?: 'letter'; handoffAtPct?: never }

/** The write-confined layer's keys: only a write-confined specialist has them. */
type WriteConfinedKeys = 'canOnlyWriteTo' | 'cannotRead' | 'browserProfile' | 'denyCommands'

/**
 * `restricted = true`: its session runs in its folder with only the tools and servers it lists, and it can answer only its own conversation.
 * Never write-confined: restricted already limits its writes and reads (and more).
 */
export type RestrictedSpecialist = SpecialistBase & {
  restricted: true
  /** The built-in tools it may use (default Read, Grep, Glob). */
  tools: string[]
  /** The `[mcp_servers.<name>]` servers it may use (default none). */
  mcpServerNames: string[]
  /** The specialists its session may send to with `send_to_thread` (default none). Shared-session specialists; never `main`. */
  sendsTo?: string[]
} & HandoffWithoutTool & { [K in WriteConfinedKeys]?: never }

/**
 * `restricted = false` with `can_only_write_to = "workdir"`: the operator's account and tools, with Bash and Edit/Write writes confined to `workdir`
 * and its own browser profile in it. Never restricted.
 */
export type WriteConfinedSpecialist = SpecialistBase & {
  restricted: false
  canOnlyWriteTo: 'workdir'
  /** Paths Claude Code's tools and shell may not read, added to the built-in credential places (those, and the other specialists' workdirs, are worked out at launch). */
  cannotRead: string[]
  /** The folder (inside `workdir`, `~` expanded, relative to `workdir`) given to its listed servers as `{profile_dir}`; its downloads go beside it as `<folder>-downloads`. Absent: `<workdir>/.browser/profile` and `.../downloads`. Names the folder; does not confine the browser process. */
  browserProfile?: string
  /** Bash command patterns it may not run, on top of the confinement. */
  denyCommands?: string[]
  /** Its built-in tools. Absent: all, as for any unrestricted session. */
  tools?: string[]
  /** The servers started for it, each with its own browser profile if it declares one. */
  mcpServerNames: string[]
  sendsTo?: never
} & HandoffWithoutTool

/** `restricted = false` with no `can_only_write_to`: operator access, the operator's whole account, with all their tools, servers and files (its policy id is `operator`). */
export type OperatorSpecialist = SpecialistBase & {
  restricted: false
  /** `handoff_at_pct`: the context percent (1-99) at which an idle session of it is replaced, whatever the env vars say (see HandoffWithoutTool). */
  handoffAtPct?: number
  /** `handoff_protocol`: what replaces it there. Absent: `letter`. */
  handoffProtocol?: HandoffProtocol
  tools?: never
  mcpServerNames?: never
  sendsTo?: never
} & { [K in WriteConfinedKeys]?: never }

/**
 * A specialist is restricted, write-confined, or neither: never restricted and write-confined at once. `restricted` tells the
 * restricted one apart; `canOnlyWriteTo` tells the write-confined one from the one with operator access.
 */
export type Specialist = RestrictedSpecialist | WriteConfinedSpecialist | OperatorSpecialist

/**
 * One Slack app this hydra runs as, declared `[slack.apps.<id>]`.
 * The token fields name environment variables; the tokens themselves stay in `.env`. Defaults are filled in.
 */
export type SlackApp = {
  /** The table's key: lowercase `[a-z][a-z0-9_-]*`, at most 35 characters, so it can never be taken for a Slack channel id (uppercase). */
  id: string
  botTokenEnv: string
  /** Socket Mode's app-level token. Required for Slack to connect; not for `hydra slack manifest`. */
  socketTokenEnv?: string
  /** The operator's token (a Slack user token), used only to read threads the bot is not in; never to post. */
  operatorTokenEnv?: string
  /** What the app is called: in `hydra slack manifest`, and in every alert, health line and notice hydra says about it. As set, else `hydra` for `default` and the id for any other. */
  displayName: string
  /** What the manifest says the app does: as set, else a default (which mentions the operator token when there is one). */
  description: string
  /** `router`: where a tag of this app goes when no conversation binds the thread and no rule takes it. `main`, or a declared specialist that is neither restricted nor write-confined (bare id). */
  router?: string
}

/** The specialist declared under this id now, or under an old one (`renamed_from`): undefined when none is. */
export function declaredSpecialist(config: Pick<HydraConfig, 'specialists'>, id: string): Specialist | undefined {
  return (Object.hasOwn(config.specialists, id) ? config.specialists[id] : undefined) ?? Object.values(config.specialists).find(s => s.renamedFrom.includes(id))
}

/** What replaces a specialist's session at its handoff line: its `handoff_protocol`, else `letter` (and `letter` for a session that fills no specialist). */
export function handoffProtocolOf(specialist: Specialist | undefined): HandoffProtocol {
  return specialist?.handoffProtocol ?? 'letter'
}

/** The app named `default`, used where nothing names an app. */
export const DEFAULT_SLACK_APP = 'default'

/**
 * What the app is called and says it does when `display_name` or `description` is unset. With an operator token the
 * description says so: the app then reads threads as its installer.
 * An app other than `default` is called by its id. Every message names an app by this name too (`appName`).
 */
export const SLACK_APP_DEFAULTS = {
  name: 'hydra',
  description: 'Answers the Slack threads it is tagged in, and its DMs, using Claude.',
  operatorTokenNote: ' It can also read the threads, DMs and group DMs its installer can see.',
} as const

/** The Slack app hydra connects (`default`), or undefined when hydra.toml declares none. */
export function defaultSlackApp(config: Pick<HydraConfig, 'slackApps'>): SlackApp | undefined {
  return Object.hasOwn(config.slackApps, DEFAULT_SLACK_APP) ? config.slackApps[DEFAULT_SLACK_APP] : undefined
}

/** Whether hydra.toml declares any Slack app: Slack is on. */
export const slackConfigured = (config: Pick<HydraConfig, 'slackApps'>): boolean => Object.keys(config.slackApps).length > 0

/** Event sources hydra hears from. */
export type Connectors = {
  /** `repos` are `owner/repo`, lowercased. */
  github?: { repos: string[]; pollMs: number }
}

/** How the operator talks to hydra. The Slack gateway reads its tokens from `.env`, so only Discord is declared. */
export type Gateways = {
  discord?: { botTokenEnv: string }
}

/**
 * What a daemon's gate settles for the whole platform, `[gateways.<platform>]`. Separate from `Gateways`: a table of only these
 * settings does not connect Discord (that needs `bot_token_env`).
 */
export type GateSettings = {
  /** Reaction added to every message a session picks up: an emoji, unicode or a Discord custom emoji. Not the Slack connector's per-place `ack`. */
  ackReaction?: string
  /** Drop every message, channels too (today's `dmPolicy: "disabled"`). Default false. */
  off: boolean
  /** Default for whether a session thread listens without a tag; a place's `access.listen` overrides it. */
  listen?: boolean
  mentionPatterns?: string[]
}

/** Who the daemon hears in one channel, `[places."<platform>:<id>".access]`. The table existing is what admits the channel. */
export type PlaceAccess = {
  /** Whether a top-level message must tag the bot. Default true. */
  mention: boolean
  /** `'anyone'`, or the people (ids in `[people]`) who may be heard. Never empty. */
  allow: 'anyone' | string[]
  /** Whether a session thread started here listens without a tag. Absent: the gateway's `listen`, else false. */
  listen?: boolean
}

/** Optional platform options for one place. */
export type PlaceOptions = {
  /** The Slack reaction name added when a message is picked up, like `eyes`: the name, never the character or `:eyes:`. Only the Slack connector reads it. Only the Slack connector reads it. */
  ack?: string
  /** Download attachments. Default false. */
  files: boolean
  /** Which messages open a conversation: `addressed` (a DM or a tag of the app) or `all` (any top-level message). Default `addressed`. */
  messages: 'addressed' | 'all'
  /**
   * A Slack channel or the bot's DM, or a Discord channel given by id. Whether a person's emoji reaction is delivered to the session that owns
   * the conversation it is in (on Discord, the session whose thread it is in): `bot-messages` (only on a message the bot posted), `all` (on any
   * message there), or `off`. Default `off`. Who may be heard is the place's rules, as for a message.
   */
  reactions: 'off' | 'bot-messages' | 'all'
  /**
   * Whether links in what hydra posts here unfurl into previews (Slack `unfurl_links`/`unfurl_media`, Discord's suppress-embeds flag), on each
   * gateway's one sending point: replies, new threads, DMs, buttons, alerts, Discord edits and button clicks. Not Slack edits (`chat.update` has
   * no such argument), and not a Discord channel given by name. Default true. A preview can show readers content they could not open themselves, and fetches the URL with whatever is in it.
   * `'single'`: at most one preview per post; a post with 2+ links (as the platform counts them, shared/link-previews.ts) goes out with previews off.
   */
  linkPreviews: boolean | 'single'
  /**
   * A Slack channel only. Which app answers an unmentioned message when several apps are in the channel.
   * Absent: the app named `default` if it is there, else the first app in hydra.toml order that is.
   */
  defaultApp?: string
}

/** A channel the daemon admits (`[places."<id>".access]`): who may talk to it, and how a session answers there. */
export type ChannelGate = {
  access: PlaceAccess
  /** Whether a session posts its replies in a thread of the message. */
  threadReply?: boolean
}

/** A clock that sends a message to a specialist. Loaded and checked here; run by the daemon. */
export type Schedule = {
  id: string
  /** 5 fields, local time. */
  cron: string
  /** A specialist or `main`. Absent: a sensor. Its check runs and its result is recorded; a failure alerts the operator. */
  target?: string
  /** Instead of `target`: a fresh session each run (docs/schedules.md). */
  spawn?: { model?: string; idleMs: number }
  /** What is sent each run (after a check's output, when there is one). */
  message: string
  /** A script run first: empty output sends nothing; its output is appended. */
  check?: string
  /** Absolute, `~` expanded. A relative `envFile` is under it. */
  workdir?: string
  envFile?: string
  runner: Runner
  /** Defined and validated, but never fires on either runner: its launchd entry is unregistered, the daemon clock skips it. */
  paused?: true
  /** An IANA zone name: `cron` is that zone's wall-clock time, not the host's. Daemon runner only. */
  timezone?: string
  /** Daemon runner only: preconditions checked before a run; unmet is deferred, and the slot stays owed. */
  needs?: Need[]
  /** Daemon runner only: how long a failure run lasts before the operator is alerted, once. Default 1 day. */
  alertAfterMs?: number
  /** `session_name`: the name each run's session takes (shared/session-name.ts), its `{isoweek}` rendered at the run. Only with a per-conversation specialist `target`. */
  sessionName?: string
}

/**
 * Who answers what: the one home of "which target answers a place". Checked when hydra.toml loads, applied by `route()`. First match in file order.
 * A rule names a place, an app, or both; identity (`person`) only refines them. A rule with `person` alone is an error.
 * Two rules that take every message at one place through one app are an error: the later could never match.
 */
export type Rule = {
  /** A place. Absent: every place. At least one of `place` and `app` is set: identity can refine them, never take them over. */
  place?: Place
  /** A Slack app id (`default`, or a `[slack.apps.<id>]`). Absent: every app. */
  app?: string
  /** A person or a role. Absent: anyone there. */
  person?: string
  /** A specialist or `main`. */
  target: string
}

/**
 * A rule that sends every place to `main` (no `place`): a catch-all. It takes what nothing else holds or claims, and claims no place itself:
 * routing tries it after every other rule wherever it is written, it never makes its app the owning app of a channel's untagged messages,
 * and it never takes back a thread a session holds (connectors/slack/intake.ts). The loader reads rule order the same way.
 * Read for one release more: `router = "main"` on the app (`routerOf`) says the same, and the loader names it.
 */
export const isCatchAll = (r: Pick<Rule, 'place' | 'target'>): boolean => r.place === undefined && r.target === 'main'

/** Where `app` sends a tag that no conversation binds and no rule takes: `main`, or a specialist (the router). Absent: nowhere (it is unrouted). */
export const routerOf = (cfg: Pick<HydraConfig, 'slackApps'>, app: string | undefined): string | undefined => cfg.slackApps[app ?? DEFAULT_SLACK_APP]?.router

/** Whether specialist `id` is a router: some app's `router` names it. Its power to hand a conversation on comes from that, not from anything on the specialist. */
export const isRouter = (cfg: Pick<HydraConfig, 'slackApps'>, id: string): boolean => id !== 'main' && Object.values(cfg.slackApps).some(a => a.router === id)

/**
 * The places where specialist `id` answers every message: the `place` of its `[[rules]]` that name no `person` (or `anyone`), in file order.
 * A rule with a `person` takes only those people's messages, so it does not make the place the specialist's to answer.
 */
export const placesAnsweredBy = (cfg: Pick<HydraConfig, 'rules'>, id: string): Place[] =>
  [...new Map(cfg.rules.flatMap(r => r.target === id && r.place !== undefined && (r.person === undefined || r.person === 'anyone') ? [[placeKey(r.place), r.place] as const] : [])).values()]

/** The operator's hook, run after routing and the `reachable_by` check. Checked when hydra.toml loads, run by the Slack watcher after routing. */
export type Guard = {
  command: string
  timeoutMs: number
  includeText: boolean
  /** How long a deferred (exit 75) may keep a message owed. */
  owedMaxMs: number
}

/** When the vitals tick tells the operator the host is in trouble. Every key has a default (config/load.ts `VITALS_DEFAULTS`). */
export type Vitals = {
  /** Overload: the 15-minute load at least this many times the core count... */
  overloadLoadPerCore: number
  /** ...while host CPU idle is under this %. macOS load counts waiting threads, so load alone is no overload. */
  overloadIdlePct: number
  /**
   * Memory off macOS (Linux): swap used at least this % of the swap total, for `ticks` in a row. Not used on macOS, whose
   * swap total grows by whole swap files on demand, so used/total moves with allocation, not with pressure. There the
   * OS's pressure level is judged: warn or critical for `ticks` in a row alerts; critical alerts at once, even after a
   * warn alert; each has its own `memory_cooldown`. A missing level there is no reading.
   */
  swapUsedPct: number
  /** Consecutive vitals ticks (one a minute) a condition must hold before it alerts. */
  ticks: number
  /**
   * Overload is not judged for this long after the machine wakes from sleep: every due job fires at once on wake. A loop
   * stall does not count as a wake where the OS can tell them apart (macOS); elsewhere a stall of 60 s or more does.
   */
  resumeSettleMs: number
  /** At most one memory alert this often while the daemon runs, even across episodes (a restart starts afresh). */
  memoryCooldownMs: number
}

/** `[main]`. `model` as written (an alias, or a full ID); whatever starts main resolves it as a specialist's `model` is. */
export type MainOptions = { model: string }

/** `[host_server]`: the daemon's localhost WSS hub that remote hosts connect to. `hostname` defaults to `'127.0.0.1'`. */
export type HostServerConfig = { port: number; hostname: string }

/** `[hosts.<name>]`: another machine that runs sessions, connected outbound to the daemon's WSS hub. `tokenEnv` names the bearer-token env var; `maxSessions` caps placement; `spawnCwd` overrides default cwd; `ssh` is strictly for `hydra attach`. */
export type HostConfig = {
  name: HostName
  tokenEnv: string
  maxSessions?: number
  spawnCwd?: string
  ssh?: string
  expectedHostname?: string
  expectedStateDir?: string
}

/** `[standards.<name>]`: a file of the operator's (an absolute path) that a Claude session is shown before its first use, each day, of a tool it applies to. */
export type Standard = { name: string; file: string; appliesTo: readonly string[] }

export const VOICE_PROVIDERS = ['local', 'openai', 'deepgram', 'elevenlabs'] as const
export const DEFAULT_LOCAL_TRANSCRIBE_URL = 'http://127.0.0.1:8123/transcribe'
export const DEEPGRAM_MAX_KEYTERMS = 25
export { MAX_VOICE_HINTS, MAX_VOICE_HINT_CHARS } from '../shared/web-api.js'
export const deepgramSupportsKeyterms = (model?: string): boolean => /^nova-3/i.test(model ?? 'nova-3')
/** `[voice]`: speech-to-text provider for dictation and web voice input. */
export type VoiceConfig = { model?: string; hints?: string[] } & (
  | { provider: 'local' | 'openai'; url: string; apiKeyEnv?: string }
  | { provider: 'openai' | 'deepgram' | 'elevenlabs'; apiKeyEnv: string; url?: string }
)

/** `[groups.<id>]`: a section of the web app, and what puts a chat in it. */
export type GroupDef = {
  id: string
  label: string
  description?: string
  specialists?: readonly string[]
  slackApps?: readonly string[]
  /** Absolute folders with no trailing slash except "/": a chat working in one, or below it, is in this group. */
  paths?: readonly string[]
}

export type HydraConfig = {
  /** The one person whose DMs reach `main` and who may reach every specialist. Required once anything else is declared. */
  operator?: string
  /** `[main]`: how main (the operator's harness) runs. Absent when it sets nothing. */
  main?: MainOptions
  connectors: Connectors
  gateways: Gateways
  /** `[gateways.<platform>]` gate settings, by platform. Absent when none sets any. */
  gateSettings?: Partial<Record<ChatPlatform, GateSettings>>
  /** `[gateways.web] tailscale_login`: the one Tailscale login that may open the web app from another device. */
  tailscaleLogin?: string
  /** `[gateways.web] tailscale_devices`: the Tailscale addresses that may, signed in as that login. None listed: no device. */
  tailscaleDevices?: string[]
  /** `[gateways.web] hydras`: the other hydras this one's page also shows, by name, each an https origin. */
  hydras?: Record<string, string>
  /** `[gateways.web] pages`: the origins of other hydras' pages that may read and write here. Who may come in is still the login's and the devices' to say. */
  pages?: string[]
  /** Every Slack app, by id (no prototype: look one up with Object.hasOwn). */
  slackApps: Record<string, SlackApp>
  /** `[slack] line_emoji`: what stands for Slack in the lines a session's thread shows about its Slack traffic. Absent: `DEFAULT_LINE_EMOJI`. A custom emoji exists in one Discord server only: the line falls back when the gateway cannot render it. */
  slackLineEmoji?: string
  /** `[slack] deliver_edits`: deliver the operator's edits to their own messages in already-bound Slack threads. Absent: true (on); `false` turns it off. */
  slackDeliverEdits?: false
  people: Record<string, Person>
  specialists: Record<string, Specialist>
  /** `[standards.<name>]`, in file order: the order their files are shown in. Absent when none is declared: no session is shown one. */
  standards?: readonly Standard[]
  /** `[voice]`: STT provider for dictation and web voice. Absent: `voiceConfigured`/`transcribeAudio` need `HYDRA_TRANSCRIBE_URL`; `transcribeFile` falls back to local default. */
  voice?: VoiceConfig
  /** `[groups.<id>]`, in file order. Absent when none is declared. */
  groups?: readonly GroupDef[]
  /** The channels the daemon admits, by `placeKey`: an exact key, never a wildcard. Absent when none. Not `places`: a channel that only has access is not named for the connectors. */
  channels?: Record<string, ChannelGate>
  /** Per-place options, keyed by `placeKey`: read through `optionsOf` / `optionsAt`, which put a specific entry before a wildcard one. */
  places: Record<string, PlaceOptions>
  schedules: Record<string, Schedule>
  rules: Rule[]
  /** The servers specialists may list in `mcp_servers`. Absent when none is declared. */
  mcpServers?: Record<string, McpServer>
  /** Folders (`~` expanded) no `restricted = true` specialist's workdir may be, hold or sit inside, beyond the built-in ones. Absent: none. */
  offLimits?: string[]
  /** `[operator_rules] files`: the operator's own rules files (absolute), the only files besides hydra.toml a `hydra config propose --file` may change, on the operator's tap. Absent: none. */
  operatorRules?: string[]
  /** `[operator_rules] ask_only` and `confirm`: for a listed file, the highest kind of decision its rules may back. `ask`: only an ask
   *  (hard lines); `confirm`: an ask or a confirm-first. A listed file not here may back any kind, act-and-report included. Absent: none. */
  operatorRuleCeilings?: Record<string, 'ask' | 'confirm'>
  /** `[restricted] allow_unproven_macos = true`: restricted specialists that list servers may launch on a macOS version the sandbox is not proven on. Absent: they are refused there. */
  allowUnprovenMacos?: boolean
  /** `[threads] allow_destroy = true`: `hydra kill <name or thread id> --destroy` and main's `kill_session` may delete a thread whose session record is gone (a killed session, or none ever). Absent: they refuse and name the key. */
  allowThreadDestroy?: boolean
  /** `[threads] session_notes`: what a thread shows of the sends between sessions. Absent is "lines" (`DEFAULT_SESSION_NOTES`). */
  sessionNotes?: SessionNotes
  /** `[decisions] enabled = true`: sessions may put a choice to the operator as a card (`decision`), and everything that serves one is on. Absent: off, and hydra is as it was without decisions. */
  decisions?: { enabled: boolean }
  /** `[experiments]`: opt-in experimental switches, each off by default. `legibilityGate`: runs the hydra mod's two-layer legibility gate on outgoing chat messages. */
  experiments?: { legibilityGate: true }
  /** `[threads] latest_status`: stored only when true; absent is off. */
  latestStatus?: true
  /** `[home.<surface>]`: the layout a surface draws Home in, by surface (`discord`, `slack`). Absent: each surface draws its default (shared/home-layout.ts). */
  home?: Record<string, HomeSetting>
  /** `[home] link_icons`: the icon a kind of link draws with on the board and in every feed (shared/link-icons.ts). Absent: each kind its default. */
  linkIcons?: LinkIcons
  /** `[tickets]`: where a ticket key on the board opens (`url`) and what a key looks like (`key`). Absent: no key is linked. */
  tickets?: TicketLinks
  /** `[agy] link_claude = true`: each agy launch links the operator's Claude skills and CLAUDE.md where agy reads them, in `~/.gemini`, and copies their Claude MCP servers into agy's `mcp_config.json`. Absent: it links and copies nothing. */
  agyLinkClaude?: boolean
  /** `[feeds.<id>]`: where changes of sessions' state are posted, and whose, by id (no prototype). Absent when none is declared: nothing is posted. */
  feeds?: Record<string, Feed>
  /** `[host_server]`: WSS hub settings for remote hosts. Required when `[hosts.*]` declares any remote host. */
  hostServer?: HostServerConfig
  /** `[hosts.<name>]`, by name (no prototype). Absent when none is declared: every session runs on `local`. */
  hosts?: Record<HostName, HostConfig>
  guard?: Guard
  /** Absent: `VITALS_DEFAULTS`. */
  vitals?: Vitals
  /** `[events] keep_days`: days of event stream (`events/`) and progress log (`progress/`) kept. Absent: `EVENTS_KEEP_DAYS_DEFAULT`. */
  events?: { keepDays: number }
}

/** One finding, located by its path in the file (`rules[1].target`). */
export type ConfigIssue = { path: string; message: string }

export type LoadResult =
  | { ok: true; config: HydraConfig; warnings: ConfigIssue[] }
  | { ok: false; errors: ConfigIssue[]; warnings: ConfigIssue[] }

/** What a load needs from the machine, passed in so a test can stand in for it. */
export type LoadEnv = {
  /** Expands a leading `~`. */
  home: string
  isDir(path: string): boolean
  /** A path to an executable file, or a name found on PATH. */
  isCommand(command: string): boolean
  /** The session names no specialist may take (RESERVED_SESSION_NAMES in shared/session-catalog.ts). */
  sessionNames: readonly string[]
  // What a restricted check needs. All required: a load on a machine that cannot answer is not one that skips the question,
  // so `hydra config check` and `hydra config add` pass the same real probes the daemon does (systemEnv).
  /** The state dir: hydra.toml, `.env` and the daemon's records live there. */
  stateDir: string
  /** Claude's config folder (CLAUDE_CONFIG_DIR): its account state and transcripts. */
  claudeConfigDir: string
  /** The path with symlinks resolved, or the path itself when it does not exist. */
  realpath(path: string): string
  exists(path: string): boolean
  /** The MCP server names a Claude Code MCP config file declares (`mcpServers`). [] only when the file does not exist; a file that cannot be read or parsed throws, naming it. */
  mcpNamesIn(path: string): string[]
  /** Whether the state dir's `.env` sets this variable (to something non-blank). */
  envFileHas(name: string): boolean
  /** Whether the path is, or sits inside, a git work tree. */
  isGitWorkTree(path: string): boolean
  /** What lies under the folder that a restricted session must not be able to reach. */
  scanWorkdir(dir: string): WorkdirScan
  /** `sw_vers -productVersion` on macOS (`15.7.9`); undefined when this is not macOS. */
  macosVersion: string | undefined
  /** The chat platform this daemon runs. On `slack` the gateway holds `SLACK_GATEWAY_TOKEN_ENVS`, so no connector app may name them. */
  platform: ChatPlatform
}

/** What looking through a folder found. `truncated`: it stopped at its entry cap, so the rest is unseen. */
export type WorkdirScan = {
  /** Symlinks that resolve outside the folder (the first few); a dangling one counts. */
  escapingSymlinks: string[]
  /** `.git` entries in folders below the top one (the first few). */
  nestedGit: string[]
  truncated: boolean
}
