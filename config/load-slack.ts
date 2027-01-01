import { DISCORD_GATEWAY_TOKEN_ENV, HOME_NAME, isHydraName, SLACK_GATEWAY_TOKEN_ENVS } from '../shared/constants.js'
import { ENV_NAME_RE, HOST_TOKEN_PREFIX, tokenVarRefusal } from '../shared/spawn-env.js'
import { lineEmojiProblem } from '../shared/slack-lines.js'
import { DEFAULT_SLACK_APP, SLACK_APP_DEFAULTS, SLACK_APP_ID_RE, parsePlace, type Connectors, type GateSettings, type Gateways, type HydraConfig, type LoadEnv, type SlackApp } from './types.js'
import { join2, MAX_DAY_MS, type Table, type Readers } from './readers.js'

// Reads [gateways], [connectors] and [slack]: how hydra connects to each platform, and each Slack app's tokens.
/** The variables the chat gateway holds by default, whichever platform this daemon runs. */
export const GATEWAY_DEFAULT_ENVS: readonly string[] = [DISCORD_GATEWAY_TOKEN_ENV, ...Object.values(SLACK_GATEWAY_TOKEN_ENVS)]
const SLACK_APP_KEYS = ['bot_token_env', 'socket_token_env', 'operator_token_env', 'display_name', 'description', 'router']

export function readSlack(doc: Table, r: Readers, env: LoadEnv) {
  const { error, unknownKeys, table, str, strList, bool, duration } = r
  // --- gateways, connectors and Slack apps -------------------------------------------------------------------------------------

  const connectors: Connectors = {}
  // Which key holds each token variable: a variable on two keys (two apps, or a Slack app and Discord) is a bug.
  // The Slack gateway holds its own app's two tokens, so on its daemon it owns them: one Slack app belongs to one system.
  const GATEWAY = 'the Slack gateway (CHAT_PLATFORM=slack)'
  const GATEWAY_HINT = '; give the connector its own Slack app, with its own variables like CONNECTOR_SLACK_BOT_TOKEN'
  const envOwner = new Map<string, string>(env.platform === 'slack' ? Object.values(SLACK_GATEWAY_TOKEN_ENVS).map(v => [v, GATEWAY] as const) : [])
  const claimEnv = (v: string, path: string): boolean => {
    const other = envOwner.get(v)
    if (other) { error(path, `"${v}" is already the token variable of ${other}: each token needs its own variable${other === GATEWAY ? GATEWAY_HINT : ''}`); return false }
    envOwner.set(v, path)
    return true
  }
  const gateways: Gateways = {}
  let tailscaleLogin: string | undefined
  let tailscaleDevices: string[] | undefined
  let hydras: Record<string, string> | undefined
  let pages: string[] | undefined
  const WEB_KEYS = ['tailscale_login', 'tailscale_devices', 'hydras', 'pages'] as const
  /** An address of another hydra, as a browser writes an origin; hydra lets it in or sends the page there, so only a machine of a Tailscale network. */
  const tailnetOrigin = (v: string, path: string): string[] => {
    const url = URL.parse(v)
    if (url?.protocol === 'https:' && url.hostname.endsWith('.ts.net') && url.href === `${url.origin}/`) return [url.origin]
    error(path, `"${v}" must be the https address of a machine on your Tailscale network, like https://mac.tail1234.ts.net`)
    return []
  }
  const GATE_KEYS = ['ack_reaction', 'off', 'listen', 'mention_patterns'] as const
  const gateSettings: NonNullable<HydraConfig['gateSettings']> = {}
  const gateSettingsOf = (t: Table, path: string): GateSettings | undefined => {
    if (!GATE_KEYS.some(k => Object.hasOwn(t, k))) return undefined
    const ackReaction = str(t, 'ack_reaction', path)
    const listen = bool(t, 'listen', path)
    const mentionPatterns = strList(t, 'mention_patterns', path)
    return { off: bool(t, 'off', path) ?? false, ...(ackReaction !== undefined && { ackReaction }), ...(listen !== undefined && { listen }), ...(mentionPatterns !== undefined && { mentionPatterns }) }
  }
  const discordGateway = (t: Table, path: string) => {
    unknownKeys(t, ['bot_token_env', ...GATE_KEYS], path)
    const settings = gateSettingsOf(t, path)
    if (settings) gateSettings.discord = settings
    // A table of only gate settings leaves Discord unconnected; an empty table is still a missing token.
    if (settings && t.bot_token_env === undefined) return
    const v = str(t, 'bot_token_env', path)
    if (v === undefined) { if (t.bot_token_env === undefined) error(join2(path, 'bot_token_env'), 'is required'); return }
    if (!ENV_NAME_RE.test(v)) { error(join2(path, 'bot_token_env'), `"${v}" must name an environment variable, like DISCORD_BOT_TOKEN`); return }
    if (v.startsWith(HOST_TOKEN_PREFIX)) { error(join2(path, 'bot_token_env'), `"${v}" is reserved for remote host tokens (${HOST_TOKEN_PREFIX}*) and cannot be used for Discord`); return }
    if (claimEnv(v, join2(path, 'bot_token_env'))) gateways.discord = { botTokenEnv: v }
  }
  const gw = table(doc.gateways, 'gateways') ?? {}
  unknownKeys(gw, ['discord', 'slack', 'web'], 'gateways')
  const gwDiscord = table(gw.discord, 'gateways.discord')
  if (gwDiscord) discordGateway(gwDiscord, 'gateways.discord')
  // Neither names a token here: Slack's stay in .env, and web has none.
  for (const platform of ['slack', 'web'] as const) {
    const path = `gateways.${platform}`
    const t = table(gw[platform], path)
    if (!t) continue
    unknownKeys(t, platform === 'web' ? [...GATE_KEYS, ...WEB_KEYS] : GATE_KEYS, path)
    const settings = gateSettingsOf(t, path)
    if (platform === 'web') {
      tailscaleLogin = str(t, 'tailscale_login', path)
      tailscaleDevices = strList(t, 'tailscale_devices', path)
      pages = strList(t, 'pages', path)?.flatMap((v, i) => tailnetOrigin(v, `${path}.pages[${i}]`))
      const others = table(t.hydras, `${path}.hydras`)
      if (others) {
        hydras = {}
        for (const name of Object.keys(others)) {
          const at = `${path}.hydras.${name}`
          // Drawn in the switch and in an alert's title, and part of an address.
          if (!isHydraName(name)) { error(at, `a name is 1 to 20 letters, digits, spaces or dashes, and "${HOME_NAME}" is this hydra's own`); continue }
          const [origin] = tailnetOrigin(str(others, name, `${path}.hydras`) ?? '', at)
          if (origin && Object.values(hydras).includes(origin)) error(at, `${origin} is listed twice`)
          else if (origin) hydras[name] = origin
        }
      }
    }
    if (settings) gateSettings[platform] = settings
    else if (platform !== 'web' || !WEB_KEYS.some(k => t[k] !== undefined)) error(path, `sets nothing: it takes ${GATE_KEYS.join(', ')}${platform === 'slack' ? " (Slack's tokens stay in .env)" : ''}`)
  }

  const conns = table(doc.connectors, 'connectors') ?? {}
  unknownKeys(conns, ['github'], 'connectors')
  const githubTable = table(conns.github, 'connectors.github')
  if (githubTable) {
    const path = 'connectors.github'
    const t = githubTable
    unknownKeys(t, ['repos', 'poll'], path)
    const repos = strList(t, 'repos', path)
    if (repos === undefined && t.repos === undefined) error(`${path}.repos`, 'is required: the repos to watch, as "owner/repo"')
    const good = (repos ?? []).flatMap((r, i) => {
      const repo = parsePlace(`github:${r}`)
      if (repo.ok) return [repo.place.ref]
      error(`${path}.repos[${i}]`, `"${r}" must be owner/repo`)
      return []
    })
    const pollMs = duration(t, 'poll', path, MAX_DAY_MS) ?? 3 * 60_000
    if (repos) connectors.github = { repos: good, pollMs }
  }

  // Slack: any number of apps, `[slack.apps.<id>]`.
  // No prototype: an id like `constructor` is a valid name.
  const slackApps: Record<string, SlackApp> = Object.create(null)
  /** Each app's `router` as written, resolved once the specialists are read. */
  const routerAt = new Map<string, { raw: string; path: string }>()
  /** One Slack app from its table. */
  const slackApp = (id: string, t: Table, path: string): SlackApp | undefined => {
    unknownKeys(t, SLACK_APP_KEYS, path)
    const envName = (k: string, required: boolean): string | undefined => {
      const v = str(t, k, path)
      if (v === undefined) { if (required) error(join2(path, k), 'is required'); return undefined }
      if (!ENV_NAME_RE.test(v)) { error(join2(path, k), `"${v}" must name an environment variable, like CONNECTOR_SLACK_BOT_TOKEN`); return undefined }
      if (v.startsWith(HOST_TOKEN_PREFIX)) { error(join2(path, k), `"${v}" is reserved for remote host tokens (${HOST_TOKEN_PREFIX}*) and cannot be used for Slack`); return undefined }
      const why = tokenVarRefusal(v)
      if (why) { error(join2(path, k), `"${v}" ${why}, so it cannot hold a token; name one only the daemon needs, like CONNECTOR_SLACK_BOT_TOKEN`); return undefined }
      return claimEnv(v, join2(path, k)) ? v : undefined
    }
    const botTokenEnv = envName('bot_token_env', true)
    const socketTokenEnv = envName('socket_token_env', false)
    const operatorTokenEnv = envName('operator_token_env', false)
    // Slack's own limits for an app's name and description: past them, creating the app from the manifest fails.
    const capped = (k: string, max: number): string | undefined => {
      const v = str(t, k, path)
      const n = v === undefined ? 0 : [...v].length   // characters, not UTF-16 units: an emoji is one
      if (v === undefined || n <= max) return v
      error(join2(path, k), `is ${n} characters; Slack allows at most ${max}`)
      return undefined
    }
    const routerRaw = str(t, 'router', path)
    if (routerRaw !== undefined) routerAt.set(id, { raw: routerRaw, path: join2(path, 'router') })
    const displayName = capped('display_name', 35) ?? (id === DEFAULT_SLACK_APP ? SLACK_APP_DEFAULTS.name : id)
    const description = capped('description', 140) ?? SLACK_APP_DEFAULTS.description + (operatorTokenEnv ? SLACK_APP_DEFAULTS.operatorTokenNote : '')
    if (!botTokenEnv) return undefined
    return { id, botTokenEnv, ...(socketTokenEnv && { socketTokenEnv }), ...(operatorTokenEnv && { operatorTokenEnv }), displayName, description }
  }
  const slackTable = table(doc.slack, 'slack') ?? {}
  unknownKeys(slackTable, ['apps', 'line_emoji', 'deliver_edits'], 'slack')
  const lineEmojiRaw = str(slackTable, 'line_emoji', 'slack')
  const lineEmojiIssue = lineEmojiRaw === undefined ? undefined : lineEmojiProblem(lineEmojiRaw)
  if (lineEmojiIssue) error('slack.line_emoji', lineEmojiIssue)
  const slackLineEmoji = lineEmojiIssue ? undefined : lineEmojiRaw
  const slackDeliverEdits = bool(slackTable, 'deliver_edits', 'slack')
  for (const [id, raw] of Object.entries(table(slackTable.apps, 'slack.apps') ?? {})) {
    const path = `slack.apps.${id}`
    if (!SLACK_APP_ID_RE.test(id)) { error(path, `"${id}" is not a valid app name: lowercase letters, digits, "-" and "_", starting with a letter, at most 35 characters`); continue }
    const t = table(raw, path)
    if (!t) continue
    const app = slackApp(id, t, path)
    if (app) slackApps[id] = app
  }
  // Messages name an app by its display_name alone, so two apps with one name would read as one.
  const nameOwner = new Map<string, string>()
  for (const app of Object.values(slackApps)) {
    const first = nameOwner.get(app.displayName.toLowerCase())
    if (first) error(`slack.apps.${app.id}.display_name`, `"${app.displayName}" is already the name of [slack.apps.${first}]: alerts and \`hydra health\` name an app by it, so each app needs its own`)
    else nameOwner.set(app.displayName.toLowerCase(), app.id)
  }
  return { tailscaleLogin, tailscaleDevices, hydras, pages, connectors, gateways, gateSettings, slackApps, slackLineEmoji, slackDeliverEdits, envOwner, routerAt }
}
