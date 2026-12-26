// `hydra slack connect`: set up the Slack connector's `default` app (`router = "main"`) like `hydra init slack`.
// Reuses `cli/init-slack.ts` with `slackManifest`, backs up and writes `.env` (0600) and `hydra.toml`, restarts safely,
// and waits on the daemon's event stream (`route` then `reply`) so the user sees the whole path work.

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
import type { RecordedEvent } from '../shared/events.js'
import { RESERVED_SESSION_NAMES } from '../shared/session-catalog.js'
import { readEvents } from './events.js'
import { readEnvFileValue, resolveConfig, sendRequest, statePlatform } from './helpers.js'
import type { FetchLike } from './init-http.js'
import {
  INSTALL_WAIT_MS, configTokenOwner, createSlackGatewayApp, exchangeSlackCode,
  redactSlackSecrets, slackAppUrl, slackManifestUrl, verifySlackTokens, type OAuthListener,
} from './init-slack.js'
import { InputClosedError, defaultIO } from './init.js'
import { lifecycleRestart } from './lifecycle.js'
import { restartRefusedBy } from './restart-guard.js'

export const CONNECTOR_BOT_VAR = 'CONNECTOR_SLACK_BOT_TOKEN'
export const CONNECTOR_APP_VAR = 'CONNECTOR_SLACK_APP_TOKEN'
export const CONFIG_TOKEN_PAGE_URL = 'https://api.slack.com/apps'
export const REPLY_WAIT_MS = 120_000
export const TAG_WAIT_MS = 300_000

export type SlackConnectOptions = { name?: string; daemonName?: string; stateDirOpt?: string }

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
  workingSessions: () => Promise<number>
  restartRefused: () => Promise<string | undefined>
  restart: () => Promise<void>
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
  const cli = defaultIO(platform, opts.stateDirOpt)
  return {
    ask: cli.ask, close: cli.close, log: cli.log, error: cli.error,
    fetch: cli.fetch, oauthListener: cli.oauthListener, openUrl: cli.openUrl,
    stateDir, platform, configDir: cfg?.configDir ?? cli.configDir, sockPath,
    daemonLog: cfg?.daemonLog ?? join(homedir(), `hydra-${platform}-daemon.log`),
    daemonRunning: cli.daemonRunning,
    workingSessions: async () => {
      try {
        const res = await sendRequest(sockPath, { type: 'cli', command: 'list', id: randomUUID(), params: {} })
        const sessions = res.ok ? (res.data as { sessions?: Array<{ name?: string; deadAt?: number }> })?.sessions : undefined
        return Array.isArray(sessions) ? sessions.filter(s => s.name !== 'main' && !s.deadAt).length : 0
      } catch { return 0 }
    },
    restartRefused: () => restartRefusedBy(platform, sockPath, stateDir),
    restart: () => lifecycleRestart(platform, { validate: true }),
    defaultAppUp: async () => {
      try {
        const res = await sendRequest(sockPath, { type: 'cli', command: 'health', id: randomUUID(), params: {} })
        return res.ok && (res.data as { slack?: { apps?: Record<string, { state?: string }> } })?.slack?.apps?.default?.state === 'up'
      } catch { return false }
    },
    signal: cli.signal,
  }
}

/** Update or append keys in `.env` text, preserving every other line and comment. */
export function upsertEnvVars(envText: string, updates: Readonly<Record<string, string>>): string {
  const seen = new Set<string>()
  const lines = envText ? envText.split('\n') : []
  if (lines.length && lines.at(-1) === '') lines.pop()
  const out = lines.map(line => {
    const kv = parseEnvLine(line)
    if (!kv || !Object.hasOwn(updates, kv[0])) return line
    seen.add(kv[0])
    return `${/^\s*export\s+/.test(line) ? 'export ' : ''}${kv[0]}=${updates[kv[0]]}`
  })
  for (const [k, v] of Object.entries(updates)) if (!seen.has(k)) out.push(`${k}=${v}`)
  return out.join('\n') + '\n'
}

/** Add `address` to a single-line `addresses = [...]` inside `[people.<operatorId>]` (the form `hydra init` writes). */
export function addOperatorSlackAddress(tomlText: string, operatorId: string, address: string): string | { error: string } {
  const lines = tomlText.split('\n')
  const start = lines.findIndex(l => new RegExp(`^\\s*\\[people\\.(?:"${operatorId}"|${operatorId})\\]\\s*(?:#.*)?$`).test(l))
  if (start >= 0) {
    for (let i = start + 1; i < lines.length && !/^\s*\[/.test(lines[i]); i++) {
      const m = /^(\s*addresses\s*=\s*\[)([^\[\]]*)\](.*)$/.exec(lines[i])
      if (!m) continue
      const inner = m[2].trim()
      const sep = !inner ? '' : inner.endsWith(',') ? ' ' : ', '
      lines[i] = `${m[1]}${inner}${sep}${JSON.stringify(address)}]${m[3]}`
      return lines.join('\n')
    }
  }
  return { error: `could not update [people.${operatorId}].addresses automatically; add ${JSON.stringify(address)} to it in hydra.toml` }
}

const envForLoad = (stateDir: string, platform: string, configDir: string): LoadEnv =>
  systemEnv(RESERVED_SESSION_NAMES, stateDir, statePlatform(stateDir, platform), configDir)

const isAdminError = (msg: string): boolean =>
  /admin|approval|request_to_workspace_install|restricted_action|enterprise_is_restricted|not_allowed_for_workspace/i.test(msg)

async function slackChannelName(botToken: string, channel: string, fetchFn: FetchLike, signal?: AbortSignal): Promise<string> {
  try {
    const r = await fetchFn(`https://slack.com/api/conversations.info?channel=${encodeURIComponent(channel)}`, { headers: { Authorization: `Bearer ${botToken}` }, signal })
    const d = await r.json() as { ok?: boolean; channel?: { name?: string } }
    return d.ok && d.channel?.name ? d.channel.name : channel
  } catch { return channel }
}

function writeBackup(path: string, content: string, mode: number, backedUp: Set<string>, keepExistingBak = false): void {
  const bak = `${path}.bak`
  if (existsSync(path) && !backedUp.has(path) && !(keepExistingBak && existsSync(bak))) {
    atomicWriteFileSync(bak, readFileSync(path, 'utf8'), path.endsWith('.env') ? 0o600 : (statSync(path).mode & 0o777))
  }
  backedUp.add(path)
  atomicWriteFileSync(path, content, mode)
}

export async function slackConnect(opts: SlackConnectOptions = {}, io: SlackConnectIO = makeDefaultIO(opts)): Promise<number> {
  const sleep = io.sleep ?? (ms => Bun.sleep(ms))
  const now = io.now ?? nowMs
  const pollMs = io.pollMs ?? 1_500
  const envPath = join(io.stateDir, '.env')
  const tomlPath = join(io.stateDir, HYDRA_TOML)
  const secrets: string[] = []
  const backedUp = new Set<string>()
  const say = (line: string) => io.log(redactSlackSecrets(line, secrets))
  const warn = (line: string) => io.error(redactSlackSecrets(line, secrets))
  const checkCmd = opts.stateDirOpt ? `hydra --state-dir ${opts.stateDirOpt}` : opts.daemonName ? `hydra --daemon ${opts.daemonName}` : 'hydra'
  let createdApp: { appId: string; appUrl: string } | undefined

  const fail = (msg: string): number => {
    io.close()
    warn(`error: ${msg}`)
    if (createdApp) warn(`Your Slack app ${createdApp.appId} is at ${createdApp.appUrl}. To reuse it, run ${checkCmd} slack connect again, press Enter at the configuration token prompt, skip the creation link, and paste its xapp- and xoxb- tokens.`)
    return 1
  }

  if (!existsSync(tomlPath)) return fail(`no ${tomlPath} found; run hydra init or hydra migrate first`)
  const originalToml = readFileSync(tomlPath, 'utf8')
  let parsedToml: Record<string, unknown>
  try { parsedToml = Bun.TOML.parse(originalToml) as Record<string, unknown> } catch (e) {
    return fail(`${tomlPath} isn't valid TOML (${e instanceof Error ? e.message : String(e)}); nothing changed`)
  }
  const baseLoad = loadHydraConfig(originalToml, envForLoad(io.stateDir, io.platform, io.configDir))
  if (!baseLoad.ok) return fail(`${tomlPath} doesn't load; nothing changed\n${formatIssues(baseLoad.errors)}`)

  const rawDefault = (parsedToml.slack as { apps?: Record<string, Record<string, unknown>> } | undefined)?.apps?.default
  const isOurDefault = Boolean(rawDefault && rawDefault.bot_token_env === CONNECTOR_BOT_VAR && rawDefault.socket_token_env === CONNECTOR_APP_VAR && rawDefault.router === 'main')
  if (rawDefault && !isOurDefault) return fail(`[slack.apps.default] is already declared in ${tomlPath} (not this connector setup); nothing changed`)
  const collidingApp = Object.values(baseLoad.config.slackApps).find(a => a.id !== DEFAULT_SLACK_APP && (a.botTokenEnv === CONNECTOR_BOT_VAR || a.botTokenEnv === CONNECTOR_APP_VAR || a.socketTokenEnv === CONNECTOR_BOT_VAR || a.socketTokenEnv === CONNECTOR_APP_VAR))
  if (collidingApp) return fail(`[slack.apps.${collidingApp.id}] already uses ${CONNECTOR_BOT_VAR} or ${CONNECTOR_APP_VAR}; nothing changed`)

  const opId = baseLoad.config.operator
  if (!opId || !Object.hasOwn(baseLoad.config.people, opId)) return fail(`${tomlPath} has no operator in [people]; nothing changed`)
  const existingOpSlack = baseLoad.config.people[opId].addresses.find(a => a.startsWith('slack:'))?.slice('slack:'.length)
  if (!existingOpSlack) {
    const dryAddr = addOperatorSlackAddress(originalToml, opId, 'slack:U00000000')
    if (typeof dryAddr !== 'string') return fail(`${dryAddr.error}; nothing changed`)
  }

  const existingBot = readEnvFileValue(envPath, CONNECTOR_BOT_VAR)?.trim() || undefined
  const existingApp = readEnvFileValue(envPath, CONNECTOR_APP_VAR)?.trim() || undefined
  if (existingBot) secrets.push(existingBot)
  if (existingApp) secrets.push(existingApp)
  const resumingEnv = Boolean(existingBot || existingApp)

  const saveEnv = (updates: Record<string, string>) => {
    mkdirSync(io.stateDir, { recursive: true, mode: 0o700 })
    writeBackup(envPath, upsertEnvVars(existsSync(envPath) ? readFileSync(envPath, 'utf8') : '', updates), 0o600, backedUp, resumingEnv)
  }

  // Already fully set up: verify both keys and stop.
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
    // Two cases: both keys exist (go on), or at least one is missing (create or paste what's missing).
    if (!appToken || !botToken) {
      if (!appToken && !botToken) {
        const chosen = opts.name || await io.ask(`App name (unique in your Slack workspace) [${appName}]: `) || appName
        if ([...chosen].length > 35) return fail(`app name is ${[...chosen].length} characters; Slack allows at most 35; nothing changed`)
        appName = chosen
        const manifestYaml = slackManifest({ id: DEFAULT_SLACK_APP, botTokenEnv: CONNECTOR_BOT_VAR, socketTokenEnv: CONNECTOR_APP_VAR, displayName: appName, description: SLACK_APP_DEFAULTS.description }, { several: Object.keys(baseLoad.config.slackApps).length > 0 })
        say(`Opening ${CONFIG_TOKEN_PAGE_URL} — under "Your App Configuration Tokens", click Generate Token.`)
        io.openUrl(CONFIG_TOKEN_PAGE_URL)
        const configToken = await io.ask('App configuration token (Enter to create the app by hand): ', { secret: true })
        if (configToken) {
          secrets.push(configToken)
          const listener = io.oauthListener()
          try {
            const created = await createSlackGatewayApp(configToken, manifestYaml, listener.redirectUrl, io.fetch, io.signal)
            if (io.signal?.aborted) return fail('input closed before setup finished')
            if (!created.ok) {
              if (created.appId) createdApp = { appId: created.appId, appUrl: slackAppUrl(created.appId) }
              return fail(isAdminError(created.error) ? `Slack requires a workspace admin to approve creating apps (${created.error}). Nothing was changed.` : created.error)
            }
            createdApp = { appId: created.appId, appUrl: created.appUrl }
            appToken = created.appToken
            secrets.push(created.appToken, created.clientSecret)
            saveEnv({ [CONNECTOR_APP_VAR]: appToken })
            wroteEnv = true
            userId ||= await configTokenOwner(configToken, io.fetch, io.signal) ?? ''
            const install = new URL(created.installUrl)
            install.searchParams.set('state', listener.state)
            say(`✓ Created ${created.appId}. Opening Slack's install page — click Allow. Waiting up to 3 minutes...`)
            say(`  (If your browser doesn't open, go to: ${install})`)
            io.openUrl(install.toString())
            const code = await listener.waitForCode(io.installWaitMs ?? INSTALL_WAIT_MS, io.signal)
            if (io.signal?.aborted) return fail('input closed before setup finished')
            const exchanged = code ? await exchangeSlackCode(created, code, listener.redirectUrl, io.fetch, io.signal) : undefined
            if (exchanged?.ok) {
              botToken = exchanged.botToken
              secrets.push(botToken)
            } else {
              const reason = exchanged ? exchanged.error : 'no install returned yet'
              if (isAdminError(reason)) {
                io.close()
                warn(`Slack needs a workspace admin to approve this app (${reason}). ${tomlPath} was not changed.`)
                warn(`Once approved, run ${checkCmd} slack connect again (your app is at ${created.appUrl}).`)
                return 1
              }
              say(`  ${reason}. Copy the Bot User OAuth Token (xoxb-) from ${created.appUrl}, or press Enter to stop.`)
            }
          } finally { listener.close() }
        } else {
          say(`\n1. Open this link to create your Slack app:\n\n   ${slackManifestUrl(manifestYaml)}\n`)
          say('   (Or paste the manifest manually at api.slack.com/apps → Create New App → From a manifest:)\n')
          say(manifestYaml)
          say('2. Basic Information → App-Level Tokens → Generate (scope: connections:write) → copy xapp- token.')
          say('3. Install App → Install to Workspace, then copy the Bot User OAuth Token (xoxb-) from OAuth & Permissions.\n')
        }
      }
      if (!appToken) { appToken = await io.ask('App-level token (xapp-…): ', { secret: true }); if (appToken) secrets.push(appToken) }
      if (!botToken) { botToken = await io.ask('Bot token (xoxb-…): ', { secret: true }); if (botToken) secrets.push(botToken) }
    }

    if (!appToken || !botToken || !appToken.startsWith('xapp-') || !botToken.startsWith('xoxb-') || /[\s'"]/.test(appToken) || /[\s'"]/.test(botToken)) {
      return fail('need single-line xapp- and xoxb- tokens without whitespace or quotes')
    }
    const verified = await verifySlackTokens(botToken, appToken, io.fetch, io.signal)
    if (io.signal?.aborted) return fail('input closed before setup finished')
    if (!verified.ok) return fail(verified.error)
    if (existingApp !== appToken || existingBot !== botToken) {
      saveEnv({ [CONNECTOR_APP_VAR]: appToken, [CONNECTOR_BOT_VAR]: botToken })
      wroteEnv = true
    }

    if (!userId) {
      say('Your Slack member ID: click your name in Slack → ⋯ (More) → Copy member ID. It looks like U0123ABCDEF.')
      userId = await io.ask('Your Slack member ID: ')
    }
    const addr = normalizeAddress(`slack:${userId}`)
    if (!addr) return fail(`"${userId}" is not a Slack member ID (expected e.g. U0123ABCDEF)`)
    const otherOwner = Object.entries(baseLoad.config.people).find(([id, p]) => id !== opId && p.addresses.includes(addr))
    if (otherOwner) return fail(`${addr} already belongs to people.${otherOwner[0]}; ${tomlPath} was not changed`)

    if (!isOurDefault || !existingOpSlack) {
      const envForCheck = envForLoad(io.stateDir, io.platform, io.configDir)
      const lockErr = withHydraTomlLock(io.stateDir, (): string | undefined => {
        const from = readFileSync(tomlPath, 'utf8')
        let next = from
        if (!existingOpSlack) {
          const added = addOperatorSlackAddress(next, opId, addr)
          if (typeof added !== 'string') return added.error
          next = added
        }
        if (!isOurDefault) next = appendText(next, toToml({ slack: { apps: { [DEFAULT_SLACK_APP]: { bot_token_env: CONNECTOR_BOT_VAR, socket_token_env: CONNECTOR_APP_VAR, display_name: appName, router: 'main' } } } }, false))
        const checked = loadHydraConfig(next, envForCheck)
        if (!checked.ok) return `${tomlPath} wouldn't load:\n${formatIssues(checked.errors)}`
        if (next !== from) {
          if (!backedUp.has(tomlPath)) { atomicWriteFileSync(`${tomlPath}.bak`, from, statSync(tomlPath).mode & 0o777); backedUp.add(tomlPath) }
          const changed = writeIfUnchanged(io.stateDir, from, next)
          if (changed) return changed
          wroteToml = true
        }
        return undefined
      }, err => err)
      if (lockErr) return fail(lockErr)
    }

    const parts = [
      wroteEnv && `.env (${CONNECTOR_BOT_VAR}, ${CONNECTOR_APP_VAR}, mode 0600)`,
      wroteToml && `${HYDRA_TOML} (${addr} on ${opId}, [slack.apps.default] with display_name = ${JSON.stringify(appName)} and router = "main")`,
    ].filter(Boolean)
    if (parts.length) say(`${backedUp.size ? 'Backed up and wrote' : 'Wrote'} ${parts.join(' and ')}.`)
    say(`✓ Connected to ${verified.teamName} as @${verified.botName} (you are ${addr}).`)

    if (opts.stateDirOpt) { io.close(); say(`Restart the hydra daemon for ${io.stateDir} to load the keys, then tag @${verified.botName} in a channel.`); return 0 }
    if (!io.daemonRunning()) { io.close(); say(`Daemon is not running yet. Start it with hydra up ${io.platform} so it loads the keys.`); return 0 }

    const working = await io.workingSessions()
    const note = working > 0 ? ` (${working} working session${working === 1 ? '' : 's'} keep running.)` : ''
    if (/^n/i.test((await io.ask(`Restart hydra now to load the keys?${note} [Y/n]: `)).trim())) {
      io.close()
      say(`Skipped restart. Run hydra restart ${io.platform} when you're ready, then run ${checkCmd} slack connect again.`)
      return 0
    }
    const refusal = await io.restartRefused()
    if (refusal) { io.close(); warn(refusal); warn(`Run hydra restart ${io.platform} once it finishes, then run ${checkCmd} slack connect again.`); return 1 }
    await io.restart()
    const upBy = now() + (io.daemonUpWaitMs ?? 30_000)
    let appIsUp = false
    while (!io.signal?.aborted) {
      appIsUp = await io.defaultAppUp()
      if (appIsUp || now() >= upBy) break
      await sleep(Math.min(pollMs, 500))
    }
    if (io.signal?.aborted) return fail('input closed before setup finished')
    if (!appIsUp) { io.close(); warn(`Restarted, but Slack app default is not connected yet. Check ${checkCmd} health and ${io.daemonLog}.`); return 1 }

    // Wait on the daemon's event stream for the first tag (`route`) and its answer (`reply`).
    const sinceMs = now()
    say(`Invite @${verified.botName} to a channel with /invite @${verified.botName}, then send "@${verified.botName} hi". Waiting for the first tag...`)
    let tag: Extract<RecordedEvent, { kind: 'route' }> | undefined
    const tagBy = now() + (io.tagWaitMs ?? TAG_WAIT_MS)
    while (!io.signal?.aborted) {
      tag = readEvents(io.stateDir, { kind: 'route', sinceMs }).find((e): e is Extract<RecordedEvent, { kind: 'route' }> => e.kind === 'route' && e.app === DEFAULT_SLACK_APP && e.tagged && e.to !== undefined)
      if (tag || now() >= tagBy) break
      await sleep(pollMs)
    }
    if (io.signal?.aborted) return fail('input closed before setup finished')
    if (!tag) { io.close(); say(`No tag arrived yet. Once you invite @${verified.botName} and tag it, check ${checkCmd} health and ${io.daemonLog}.`); return 0 }
    const ch = /^slack:(?:[a-z][a-z0-9_-]{0,34}:)?([CGD][A-Z0-9]+)/.exec(tag.conversation)?.[1]
    say(`✓ Heard your tag in #${ch ? await slackChannelName(botToken, ch, io.fetch, io.signal) : tag.conversation}.`)

    let reply: Extract<RecordedEvent, { kind: 'reply' }> | undefined
    const replyBy = now() + (io.replyWaitMs ?? REPLY_WAIT_MS)
    while (!io.signal?.aborted) {
      reply = readEvents(io.stateDir, { kind: 'reply', conversation: tag.conversation, sinceMs: Date.parse(tag.ts) }).find((e): e is Extract<RecordedEvent, { kind: 'reply' }> => e.kind === 'reply')
      if (reply || now() >= replyBy) break
      await sleep(pollMs)
    }
    if (io.signal?.aborted) return fail('input closed before setup finished')
    io.close()
    if (!reply) { say(`No answer arrived in 2 minutes. Check: ${checkCmd} health, ${checkCmd} list, and ${io.daemonLog}.`); return 1 }
    say(`✓ ${reply.by} answered in the thread.`)
    return 0
  } catch (err) {
    if (err instanceof InputClosedError) return fail(err.message)
    throw err
  }
}
