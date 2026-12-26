// `hydra slack connect`: set up the Slack connector's `default` app (with `router = "main"`) the way `hydra init slack` sets up the gateway.
// Reuses `cli/init-slack.ts` with `slackManifest` from `connectors/slack/app.ts`, backs up and updates `.env` and `hydra.toml`, restarts hydra safely,
// and waits until a real tag arrives and gets answered in the thread.

import { randomUUID } from 'crypto'
import { existsSync, mkdirSync, readFileSync, statSync } from 'fs'
import { homedir } from 'os'
import { join } from 'path'
import { formatIssues, loadHydraConfig, normalizeAddress } from '../config/load.js'
import { appendText, HYDRA_TOML, toToml } from '../config/toml-doc.js'
import { DEFAULT_SLACK_APP, SLACK_APP_DEFAULTS, type LoadEnv } from '../config/types.js'
import { slackManifest } from '../connectors/slack/app.js'
import { withHydraTomlLock, writeIfUnchanged } from '../infra/append.js'
import { atomicWriteFileSync } from '../infra/atomic-write.js'
import { systemEnv } from '../infra/load-env.js'
import { nowMs } from '../shared/clock.js'
import { parseEnvLine } from '../shared/env-parse.js'
import { dayFile, parseEvent, type RecordedEvent } from '../shared/events.js'
import { RESERVED_SESSION_NAMES } from '../shared/session-catalog.js'
import { resolveConfig, sendRequest, statePlatform } from './helpers.js'
import type { FetchLike } from './init-http.js'
import {
  INSTALL_WAIT_MS,
  configTokenOwner,
  createSlackAppFromManifest,
  exchangeSlackCode,
  redactSlackSecrets,
  slackAppUrl,
  slackManifestUrl,
  verifySlackTokens,
  type OAuthListener,
} from './init-slack.js'
import { InputClosedError, defaultIO } from './init.js'
import { lifecycleRestart } from './lifecycle.js'
import { restartRefusedBy } from './restart-guard.js'

export const CONNECTOR_BOT_VAR = 'CONNECTOR_SLACK_BOT_TOKEN'
export const CONNECTOR_APP_VAR = 'CONNECTOR_SLACK_APP_TOKEN'
export const CONFIG_TOKEN_PAGE_URL = 'https://api.slack.com/apps'
export const REPLY_WAIT_MS = 120_000
export const TAG_WAIT_MS = 300_000
const POLL_MS = 1_500
const DAEMON_UP_WAIT_MS = 30_000
const DAY_MS = 86_400_000

export type SlackConnectOptions = {
  name?: string
  daemonName?: string
  stateDirOpt?: string
}

export type SlackConnectIO = {
  ask: (prompt: string, opts?: { secret?: boolean }) => Promise<string>
  close: () => void
  log: (line: string) => void
  error: (line: string) => void
  fetch: FetchLike
  oauthListener: () => OAuthListener
  openUrl: (url: string) => void
  stateDir: string
  platform: string
  configDir: string
  sockPath: string
  daemonLog: string
  daemonRunning: () => boolean
  /** Count of live non-main sessions (for mentioning in the restart question). */
  workingSessions: () => Promise<number>
  /** `hydra restart`'s own refusal check (running review/run). */
  restartRefused: () => Promise<string | undefined>
  restart: () => Promise<void>
  /** Whether the restarted daemon reports `[slack.apps.default]` connected (`state === 'up'`). */
  defaultAppUp: () => Promise<boolean>
  installWaitMs?: number
  tagWaitMs?: number
  replyWaitMs?: number
  pollMs?: number
  daemonUpWaitMs?: number
  sleep?: (ms: number) => Promise<void>
  now?: () => number
  signal?: AbortSignal
}

function makeDefaultIO(opts: SlackConnectOptions): SlackConnectIO {
  const cfg = opts.stateDirOpt ? undefined : resolveConfig(opts.daemonName)
  const stateDir = opts.stateDirOpt ?? cfg!.stateDir
  const platform = opts.daemonName ?? cfg?.platform ?? statePlatform(stateDir)
  const sockPath = cfg?.sockPath ?? join(stateDir, 'daemon.sock')
  const daemonLog = cfg?.daemonLog ?? join(homedir(), `hydra-${platform}-daemon.log`)
  const cli = defaultIO(platform, opts.stateDirOpt)
  return {
    ask: cli.ask,
    close: cli.close,
    log: cli.log,
    error: cli.error,
    fetch: cli.fetch,
    oauthListener: cli.oauthListener,
    openUrl: cli.openUrl,
    stateDir,
    platform,
    configDir: cfg?.configDir ?? cli.configDir,
    sockPath,
    daemonLog,
    daemonRunning: cli.daemonRunning,
    workingSessions: async () => {
      try {
        const res = await sendRequest(sockPath, { type: 'cli', command: 'list', id: randomUUID(), params: {} })
        if (!res.ok) return 0
        const sessions = (res.data as { sessions?: Array<{ name?: string; deadAt?: number }> })?.sessions
        return Array.isArray(sessions) ? sessions.filter(s => s.name !== 'main' && !s.deadAt).length : 0
      } catch {
        return 0
      }
    },
    restartRefused: () => restartRefusedBy(platform, sockPath, stateDir),
    restart: () => lifecycleRestart(platform, { validate: true }),
    defaultAppUp: async () => {
      try {
        const res = await sendRequest(sockPath, { type: 'cli', command: 'health', id: randomUUID(), params: {} })
        if (!res.ok) return false
        const apps = (res.data as { slack?: { apps?: Record<string, { state?: string }> } })?.slack?.apps
        return apps?.default?.state === 'up'
      } catch {
        return false
      }
    },
    signal: cli.signal,
  }
}

/** Parse a `.env` file into key/value pairs without mutating `process.env`. */
export function readEnvMap(path: string): Record<string, string> {
  if (!existsSync(path)) return {}
  const out: Record<string, string> = {}
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    const kv = parseEnvLine(line)
    if (kv) out[kv[0]] = kv[1]
  }
  return out
}

/** Update or append key/value pairs in `.env` text while preserving all other lines and comments. */
export function upsertEnvVars(envText: string, updates: Readonly<Record<string, string>>): string {
  const remaining = new Map(Object.entries(updates))
  const lines = envText ? envText.split('\n') : []
  // Keep a single trailing newline instead of growing blank lines at the end.
  if (lines.length && lines[lines.length - 1] === '') lines.pop()
  const out = lines.map(line => {
    const kv = parseEnvLine(line)
    if (!kv || !remaining.has(kv[0])) return line
    const val = remaining.get(kv[0])!
    remaining.delete(kv[0])
    const prefix = /^\s*export\s+/.test(line) ? 'export ' : ''
    return `${prefix}${kv[0]}=${val}`
  })
  for (const [k, v] of remaining) out.push(`${k}=${v}`)
  return out.join('\n') + '\n'
}

/** Back up `path` to `${path}.bak` once per run and write `next` atomically with `mode`. */
function writeWithBackup(path: string, next: string, mode: number, backedUp: Set<string>): boolean {
  const hadFile = existsSync(path)
  if (hadFile && !backedUp.has(path)) {
    const bakMode = path.endsWith('.env') ? 0o600 : (statSync(path).mode & 0o777)
    atomicWriteFileSync(`${path}.bak`, readFileSync(path, 'utf8'), bakMode)
    backedUp.add(path)
  }
  atomicWriteFileSync(path, next, mode)
  return hadFile
}

/** Insert `address` into `[people.<operatorId>].addresses` without disturbing the rest of `hydra.toml`. */
export function addOperatorSlackAddress(tomlText: string, operatorId: string, address: string): string | { error: string } {
  const lines = tomlText.split('\n')
  const headerRe = /^\s*\[people\.(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_-]+))\]\s*(?:#.*)?$/
  let start = -1
  let end = lines.length
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(headerRe)
    if (m) {
      const id = m[1] ?? m[2] ?? m[3]
      if (start !== -1) { end = i; break }
      if (id === operatorId) start = i + 1
    } else if (start !== -1 && /^\s*\[/.test(lines[i])) {
      end = i
      break
    }
  }
  if (start === -1) return { error: `could not find [people.${operatorId}] in hydra.toml; add ${JSON.stringify(address)} to its addresses` }

  for (let i = start; i < end; i++) {
    const m = lines[i].match(/^(\s*addresses\s*=\s*\[)(.*)$/)
    if (!m) continue
    // Find the closing `]` of this array, respecting double/single quoted strings and comments.
    let closeLine = -1
    let closeCol = -1
    let inQuote: '"' | "'" | null = null
    let escaped = false
    for (let j = i; j < end && closeLine === -1; j++) {
      const colStart = j === i ? m[1].length : 0
      const line = lines[j]
      for (let c = colStart; c < line.length; c++) {
        const ch = line[c]
        if (escaped) { escaped = false; continue }
        if (inQuote === '"' && ch === '\\') { escaped = true; continue }
        if (inQuote) { if (ch === inQuote) inQuote = null; continue }
        if (ch === '#') break
        if (ch === '"' || ch === "'") inQuote = ch
        else if (ch === ']') { closeLine = j; closeCol = c; break }
      }
    }
    if (closeLine === -1) return { error: `could not update addresses in [people.${operatorId}]; add ${JSON.stringify(address)} by hand` }
    const inner = closeLine === i
      ? lines[i].slice(m[1].length, closeCol)
      : [...lines.slice(i, closeLine).map((l, idx) => idx === 0 ? l.slice(m[1].length) : l), lines[closeLine].slice(0, closeCol)].join('\n')
    const stripped = inner.replace(/#[^\n]*/g, '').trim()
    const sep = !stripped ? '' : stripped.endsWith(',') ? ' ' : ', '
    const lineBefore = lines[closeLine].slice(0, closeCol)
    const lineAfter = lines[closeLine].slice(closeCol)
    lines[closeLine] = closeLine === i
      ? `${lineBefore}${sep}${JSON.stringify(address)}${lineAfter}`
      : `${lineBefore.trimEnd()}${sep}${JSON.stringify(address)}${lineAfter}`
    return lines.join('\n')
  }
  return { error: `could not find addresses in [people.${operatorId}]; add ${JSON.stringify(address)} by hand` }
}

function slackAppTableToml(displayName: string): string {
  return toToml({
    slack: {
      apps: {
        [DEFAULT_SLACK_APP]: {
          bot_token_env: CONNECTOR_BOT_VAR,
          socket_token_env: CONNECTOR_APP_VAR,
          display_name: displayName,
          router: 'main',
        },
      },
    },
  }, false)
}

function envForLoad(stateDir: string, platform: string, configDir: string): LoadEnv {
  return systemEnv(RESERVED_SESSION_NAMES, stateDir, statePlatform(stateDir, platform), configDir)
}

function readEventsSince(stateDir: string, sinceMs: number, now: number): RecordedEvent[] {
  const out: RecordedEvent[] = []
  const seen = new Set<string>()
  for (let t = sinceMs - DAY_MS; t <= now + DAY_MS; t += DAY_MS) {
    const file = dayFile(stateDir, t)
    if (seen.has(file) || !existsSync(file)) continue
    seen.add(file)
    for (const line of readFileSync(file, 'utf8').split('\n')) {
      const ev = parseEvent(line)
      if (ev && Date.parse(ev.ts) >= sinceMs) out.push(ev)
    }
  }
  return out
}

function parseSlackConversation(conversation: string): { channel: string; threadTs?: string } | undefined {
  const m = /^slack:(?:[a-z][a-z0-9_-]{0,34}:)?([CGD][A-Z0-9]+)(?::(\d+\.\d+))?$/.exec(conversation)
  if (!m) return undefined
  return { channel: m[1], ...(m[2] && { threadTs: m[2] }) }
}

async function slackChannelName(botToken: string, channel: string, fetchFn: FetchLike, signal?: AbortSignal): Promise<string> {
  try {
    const resp = await fetchFn(`https://slack.com/api/conversations.info?channel=${encodeURIComponent(channel)}`, {
      headers: { Authorization: `Bearer ${botToken}` },
      signal,
    })
    const data = await resp.json() as { ok?: boolean; channel?: { name?: string } }
    return data.ok && data.channel?.name ? data.channel.name : channel
  } catch {
    return channel
  }
}

async function slackBotUserId(botToken: string, fetchFn: FetchLike, signal?: AbortSignal): Promise<string | undefined> {
  try {
    const resp = await fetchFn('https://slack.com/api/auth.test', {
      method: 'POST',
      headers: { Authorization: `Bearer ${botToken}` },
      signal,
    })
    const data = await resp.json() as { ok?: boolean; user_id?: string }
    return data.ok && data.user_id ? data.user_id : undefined
  } catch {
    return undefined
  }
}

async function slackThreadHasBotReply(
  botToken: string,
  channel: string,
  threadTs: string,
  botUserId: string | undefined,
  sinceTsMs: number,
  fetchFn: FetchLike,
  signal?: AbortSignal,
): Promise<boolean> {
  try {
    const url = `https://slack.com/api/conversations.replies?channel=${encodeURIComponent(channel)}&ts=${encodeURIComponent(threadTs)}&limit=20`
    const resp = await fetchFn(url, { headers: { Authorization: `Bearer ${botToken}` }, signal })
    const data = await resp.json() as { ok?: boolean; messages?: Array<{ ts?: string; user?: string; bot_id?: string }> }
    if (!data.ok || !Array.isArray(data.messages)) return false
    return data.messages.some(m => {
      const tsMs = m.ts ? Number(m.ts) * 1000 : 0
      if (tsMs < sinceTsMs - 2_000) return false
      return botUserId ? m.user === botUserId : Boolean(m.bot_id)
    })
  } catch {
    return false
  }
}

function isAdminApprovalError(msg: string): boolean {
  return /admin|approval|request_to_workspace_install|restricted_action|enterprise_is_restricted|not_allowed/i.test(msg)
}

function checkCmdFor(opts: SlackConnectOptions): string {
  if (opts.stateDirOpt) return `hydra --state-dir ${opts.stateDirOpt}`
  if (opts.daemonName) return `hydra --daemon ${opts.daemonName}`
  return 'hydra'
}

export async function slackConnect(
  opts: SlackConnectOptions = {},
  io: SlackConnectIO = makeDefaultIO(opts),
): Promise<number> {
  const sleep = io.sleep ?? (ms => Bun.sleep(ms))
  const now = io.now ?? nowMs
  const pollMs = io.pollMs ?? POLL_MS
  const tagWaitMs = io.tagWaitMs ?? TAG_WAIT_MS
  const replyWaitMs = io.replyWaitMs ?? REPLY_WAIT_MS
  const daemonUpWaitMs = io.daemonUpWaitMs ?? DAEMON_UP_WAIT_MS
  const installWaitMs = io.installWaitMs ?? INSTALL_WAIT_MS
  const stateDir = io.stateDir
  const envPath = join(stateDir, '.env')
  const tomlPath = join(stateDir, HYDRA_TOML)
  const secrets: string[] = []
  const backedUp = new Set<string>()
  const say = (line: string) => io.log(redactSlackSecrets(line, secrets))
  const warn = (line: string) => io.error(redactSlackSecrets(line, secrets))
  let createdApp: { appId: string; appUrl: string } | undefined

  const reuseNote = () => {
    if (createdApp) warn(`Your Slack app ${createdApp.appId} is at ${createdApp.appUrl}. To reuse it, run hydra slack connect again, press Enter at the configuration token prompt, skip the creation link, and paste its xapp- and xoxb- tokens.`)
  }
  const fail = (msg: string): number => {
    io.close()
    warn(`error: ${msg}`)
    reuseNote()
    return 1
  }

  // 1. Validate existing hydra.toml before changing anything.
  if (!existsSync(tomlPath)) {
    return fail(`no ${tomlPath} found; run hydra init or hydra migrate first`)
  }
  const originalToml = readFileSync(tomlPath, 'utf8')
  let parsedToml: Record<string, unknown>
  try {
    parsedToml = Bun.TOML.parse(originalToml) as Record<string, unknown>
  } catch (err) {
    return fail(`${tomlPath} isn't valid TOML (${err instanceof Error ? err.message : String(err)}); nothing changed`)
  }
  const baseLoad = loadHydraConfig(originalToml, envForLoad(stateDir, io.platform, io.configDir))
  if (!baseLoad.ok) {
    return fail(`${tomlPath} doesn't load; nothing changed\n${formatIssues(baseLoad.errors)}`)
  }

  const rawDefault = (parsedToml.slack as { apps?: Record<string, Record<string, unknown>> } | undefined)?.apps?.default
  const isOurDefault = Boolean(
    rawDefault
    && rawDefault.bot_token_env === CONNECTOR_BOT_VAR
    && rawDefault.socket_token_env === CONNECTOR_APP_VAR
    && rawDefault.router === 'main',
  )
  if (rawDefault && !isOurDefault) {
    return fail(`[slack.apps.default] is already declared in ${tomlPath} (not this connector setup); nothing changed`)
  }

  const opId = baseLoad.config.operator
  if (!opId || !Object.hasOwn(baseLoad.config.people, opId)) {
    return fail(`${tomlPath} has no operator in [people]; nothing changed`)
  }
  const opPerson = baseLoad.config.people[opId]
  const existingOpSlack = opPerson.addresses.find(a => a.startsWith('slack:'))?.slice('slack:'.length)

  // 2. Read any existing connector tokens straight from `.env` on disk.
  const existingEnv = readEnvMap(envPath)
  const existingBot = existingEnv[CONNECTOR_BOT_VAR]?.trim() || undefined
  const existingApp = existingEnv[CONNECTOR_APP_VAR]?.trim() || undefined
  if (existingBot) secrets.push(existingBot)
  if (existingApp) secrets.push(existingApp)

  // Helper: persist connector env var(s) to `.env` immediately with backup and 0600 mode.
  const saveEnv = (updates: Record<string, string>): boolean => {
    mkdirSync(stateDir, { recursive: true, mode: 0o700 })
    const prev = existsSync(envPath) ? readFileSync(envPath, 'utf8') : ''
    const next = upsertEnvVars(prev, updates)
    return writeWithBackup(envPath, next, 0o600, backedUp)
  }

  // 3. Fully configured already: verify both keys and stop.
  if (isOurDefault && existingOpSlack && existingBot && existingApp) {
    const v = await verifySlackTokens(existingBot, existingApp, io.fetch, io.signal)
    if (io.signal?.aborted) return fail('input closed before setup finished')
    if (!v.ok) return fail(`existing tokens did not verify: ${v.error}`)
    io.close()
    say(`✓ Already connected to ${v.teamName} as @${v.botName} (you are slack:${existingOpSlack}).`)
    return 0
  }

  let appToken = existingApp
  let botToken = existingBot
  let userId = existingOpSlack ?? ''
  let appName = (typeof rawDefault?.display_name === 'string' && rawDefault.display_name) || opts.name || SLACK_APP_DEFAULTS.name
  let wroteEnv = false
  let wroteToml = false

  try {
    // 4. Obtain whichever token(s) are missing.
    if (!appToken || !botToken) {
      if (appToken && !botToken) {
        say(`Found ${CONNECTOR_APP_VAR} in ${envPath}; continuing with the bot token.`)
        botToken = await io.ask('Bot token (xoxb-…): ', { secret: true })
        if (botToken) secrets.push(botToken)
      } else if (botToken && !appToken) {
        say(`Found ${CONNECTOR_BOT_VAR} in ${envPath}; continuing with the app-level token.`)
        appToken = await io.ask('App-level token (xapp-…): ', { secret: true })
        if (appToken) secrets.push(appToken)
      } else {
        const chosen = opts.name || await io.ask(`App name (unique in your Slack workspace) [${appName}]: `) || appName
        if ([...chosen].length > 35) return fail(`app name is ${[...chosen].length} characters; Slack allows at most 35; nothing changed`)
        appName = chosen
        const manifestYaml = slackManifest({
          id: DEFAULT_SLACK_APP,
          botTokenEnv: CONNECTOR_BOT_VAR,
          socketTokenEnv: CONNECTOR_APP_VAR,
          displayName: appName,
          description: SLACK_APP_DEFAULTS.description,
        })
        say(`Opening ${CONFIG_TOKEN_PAGE_URL} — under "Your App Configuration Tokens", click Generate Token.`)
        io.openUrl(CONFIG_TOKEN_PAGE_URL)
        const configToken = await io.ask('App configuration token (Enter to create the app by hand): ', { secret: true })
        if (configToken) secrets.push(configToken)
        if (configToken) {
          const listener = io.oauthListener()
          try {
            const created = await createSlackAppFromManifest(configToken, manifestYaml, listener.redirectUrl, io.fetch, io.signal)
            if (io.signal?.aborted) return fail('input closed before setup finished')
            if (!created.ok) {
              if (created.appId) createdApp = { appId: created.appId, appUrl: slackAppUrl(created.appId) }
              if (isAdminApprovalError(created.error)) return fail(`Slack requires a workspace admin to approve creating apps (${created.error}). Nothing was changed.`)
              return fail(created.error)
            }
            createdApp = { appId: created.appId, appUrl: created.appUrl }
            appToken = created.appToken
            secrets.push(created.appToken, created.clientSecret)
            // Persist xapp- immediately so a closed terminal never loses an app Slack already created.
            saveEnv({ [CONNECTOR_APP_VAR]: appToken })
            wroteEnv = true
            userId ||= await configTokenOwner(configToken, io.fetch, io.signal) ?? ''
            const install = new URL(created.installUrl)
            install.searchParams.set('state', listener.state)
            say(`✓ Created ${created.appId}. Opening Slack's install page — click Allow. Waiting up to 3 minutes...`)
            say(`  (If your browser doesn't open, go to: ${install})`)
            io.openUrl(install.toString())
            const code = await listener.waitForCode(installWaitMs, io.signal)
            if (io.signal?.aborted) return fail('input closed before setup finished')
            const exchanged = code ? await exchangeSlackCode(created, code, listener.redirectUrl, io.fetch, io.signal) : undefined
            if (exchanged?.ok) {
              botToken = exchanged.botToken
              secrets.push(botToken)
            } else {
              const reason = exchanged ? exchanged.error : 'no install returned yet'
              if (isAdminApprovalError(reason)) {
                warn(`Slack needs a workspace admin to approve this app (${reason}). ${tomlPath} was not changed.`)
                warn(`Once approved, run hydra slack connect again (your app is at ${created.appUrl}).`)
                io.close()
                return 1
              }
              say(`  ${reason}. If Slack says a workspace admin must approve, wait for approval and press Enter to stop.`)
              botToken = await io.ask(`Bot token (xoxb-…) from ${created.appUrl} (Enter to stop): `, { secret: true })
              if (botToken) secrets.push(botToken)
              if (!botToken) return fail(`stopped before installing the bot token; ${tomlPath} was not changed`)
            }
          } finally {
            listener.close()
          }
        } else {
          say('\n1. Open this link to create your Slack app with all scopes pre-filled:\n')
          say(`   ${slackManifestUrl(manifestYaml)}\n`)
          say('   (Or paste the manifest manually at api.slack.com/apps → Create New App → From a manifest:)\n')
          say(manifestYaml)
          say('2. Basic Information → App-Level Tokens → Generate (scope: connections:write) → copy xapp- token.')
          say('3. Install App → Install to Workspace, then copy the Bot User OAuth Token (xoxb-) from OAuth & Permissions.\n')
          appToken = await io.ask('App-level token (xapp-…): ', { secret: true })
          if (appToken) secrets.push(appToken)
          botToken = await io.ask('Bot token (xoxb-…): ', { secret: true })
          if (botToken) secrets.push(botToken)
        }
      }
    }

    if (!appToken || !botToken || /[\r\n]/.test(appToken) || /[\r\n]/.test(botToken)) {
      return fail('need single-line xapp- and xoxb- tokens')
    }

    // Save both tokens immediately before verification / connected message so they are never lost.
    if (existingEnv[CONNECTOR_APP_VAR] !== appToken || existingEnv[CONNECTOR_BOT_VAR] !== botToken) {
      saveEnv({ [CONNECTOR_APP_VAR]: appToken, [CONNECTOR_BOT_VAR]: botToken })
      wroteEnv = true
    }

    // 5. Verify both keys live.
    const verified = await verifySlackTokens(botToken, appToken, io.fetch, io.signal)
    if (io.signal?.aborted) return fail('input closed before setup finished')
    if (!verified.ok) return fail(verified.error)

    // 6. Operator Slack member ID.
    if (!userId) {
      say('Your Slack member ID: click your name in Slack → ⋯ (More) → Copy member ID. It looks like U0123ABCDEF.')
      userId = await io.ask('Your Slack member ID: ')
    }
    const addr = normalizeAddress(`slack:${userId}`)
    if (!addr) return fail(`"${userId}" is not a Slack member ID (expected e.g. U0123ABCDEF)`)
    const otherOwner = Object.entries(baseLoad.config.people).find(([id, p]) => id !== opId && p.addresses.includes(addr))
    if (otherOwner) return fail(`${addr} already belongs to people.${otherOwner[0]}; ${tomlPath} was not changed`)

    // 7. Write hydra.toml with backup, under lock, only if it still loads.
    if (!isOurDefault || !existingOpSlack) {
      const envForCheck = envForLoad(stateDir, io.platform, io.configDir)
      const lockErr = withHydraTomlLock(stateDir, (): string | undefined => {
        const from = readFileSync(tomlPath, 'utf8')
        let next = from
        if (!existingOpSlack) {
          const added = addOperatorSlackAddress(next, opId, addr)
          if (typeof added !== 'string') return added.error
          next = added
        }
        if (!isOurDefault) {
          next = appendText(next, slackAppTableToml(appName))
        }
        const checked = loadHydraConfig(next, envForCheck)
        if (!checked.ok) return `${tomlPath} wouldn't load:\n${formatIssues(checked.errors)}`
        if (next !== from) {
          if (!backedUp.has(tomlPath)) {
            atomicWriteFileSync(`${tomlPath}.bak`, from, statSync(tomlPath).mode & 0o777)
            backedUp.add(tomlPath)
          }
          const changed = writeIfUnchanged(stateDir, from, next)
          if (changed) return changed
          wroteToml = true
        }
        return undefined
      }, err => err)
      if (lockErr) return fail(lockErr)
    }

    // Print "connected" only after writing the files.
    const parts = [
      wroteEnv && `.env (${CONNECTOR_BOT_VAR}, ${CONNECTOR_APP_VAR}, mode 0600)`,
      wroteToml && `${HYDRA_TOML} (${addr} on ${opId}, [slack.apps.default] with display_name = ${JSON.stringify(appName)} and router = "main")`,
    ].filter(Boolean)
    if (parts.length) {
      say(`${backedUp.size ? 'Backed up and wrote' : 'Wrote'} ${parts.join(' and ')}.`)
    }
    say(`✓ Connected to ${verified.teamName} as @${verified.botName} (you are ${addr}).`)

    // 8. Restart hydra itself so the new `.env` vars load.
    const checkCmd = checkCmdFor(opts)
    if (opts.stateDirOpt) {
      say(`Restart the hydra daemon for ${stateDir} to load the keys, then tag @${verified.botName} in a channel.`)
      io.close()
      return 0
    }
    if (io.daemonRunning()) {
      const working = await io.workingSessions()
      const workingNote = working > 0 ? ` (${working} working session${working === 1 ? '' : 's'} keep running.)` : ''
      const answer = await io.ask(`Restart hydra now to load the keys?${workingNote} [Y/n]: `)
      if (/^n/i.test(answer.trim())) {
        io.close()
        say(`Skipped restart. Run hydra restart ${io.platform} when you're ready, then run ${checkCmd} slack connect again.`)
        return 0
      }
      const refusal = await io.restartRefused()
      if (refusal) {
        io.close()
        warn(refusal)
        warn(`Run hydra restart ${io.platform} once it finishes, then run ${checkCmd} slack connect again.`)
        return 1
      }
      await io.restart()
      const deadline = now() + daemonUpWaitMs
      while (now() < deadline && !io.signal?.aborted) {
        if (await io.defaultAppUp()) break
        await sleep(Math.min(pollMs, 500))
      }
    } else {
      say(`Daemon is not running yet. Start it with hydra up ${io.platform} so it loads the keys.`)
      io.close()
      return 0
    }

    // 9. Wait for the first tag AND the answer in the thread.
    const sinceMs = now()
    say(`Invite @${verified.botName} to a channel with /invite @${verified.botName}, then send "@${verified.botName} hi". Waiting for the first tag...`)
    let tagEvent: RecordedEvent | undefined
    const tagDeadline = now() + tagWaitMs
    while (!io.signal?.aborted) {
      const evs = readEventsSince(stateDir, sinceMs, now())
      tagEvent = evs.find(e => e.kind === 'route' && e.app === DEFAULT_SLACK_APP && e.tagged && e.to !== undefined)
      if (tagEvent || now() >= tagDeadline) break
      await sleep(pollMs)
    }
    if (!tagEvent || tagEvent.kind !== 'route') {
      io.close()
      say(`No tag arrived yet. Once you invite @${verified.botName} and tag it, check ${checkCmd} health and ${io.daemonLog}.`)
      return 0
    }
    const parsedConv = parseSlackConversation(tagEvent.conversation)
    const chName = parsedConv ? await slackChannelName(botToken, parsedConv.channel, io.fetch, io.signal) : tagEvent.conversation
    say(`✓ Heard your tag in #${chName}.`)

    const botUserId = await slackBotUserId(botToken, io.fetch, io.signal)
    const replyDeadline = now() + replyWaitMs
    const threadTs = parsedConv?.threadTs
    let replied = false
    while (!io.signal?.aborted) {
      if (parsedConv && threadTs) {
        replied = await slackThreadHasBotReply(botToken, parsedConv.channel, threadTs, botUserId, Date.parse(tagEvent.ts), io.fetch, io.signal)
        if (replied) break
      }
      if (now() >= replyDeadline) break
      await sleep(pollMs)
    }
    io.close()
    if (!replied) {
      say(`No answer arrived in 2 minutes. Check: ${checkCmd} health, ${checkCmd} list, and ${io.daemonLog}.`)
      return 1
    }
    const binds = readEventsSince(stateDir, Date.parse(tagEvent.ts), now())
      .filter((e): e is Extract<RecordedEvent, { kind: 'bind' }> => e.kind === 'bind' && e.conversation === tagEvent!.conversation)
    const answerer = binds.length ? binds[binds.length - 1].to : tagEvent.to ?? 'main'
    say(`✓ ${answerer} answered in the thread.`)
    return 0
  } catch (err) {
    if (err instanceof InputClosedError) return fail(err.message)
    throw err
  }
}
