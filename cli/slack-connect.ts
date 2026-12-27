// `hydra slack connect`: set up the Slack connector's `default` app (`router = "main"`) like `hydra init slack`.
// Reuses `acquireSlackTokens` (`cli/init-slack.ts`) with `slackManifest`, backs up and writes `.env` (0600) and `hydra.toml`,
// restarts safely, and waits on the daemon's event stream (`route` then `reply`) so the user sees the whole path work.

import { randomUUID } from 'crypto'
import { existsSync, mkdirSync, readFileSync, statSync } from 'fs'
import { homedir } from 'os'
import { join } from 'path'
import { formatIssues, loadHydraConfig, normalizeAddress } from '../config/load.js'
import { appendText, HYDRA_TOML, toToml } from '../config/toml-doc.js'
import { DEFAULT_SLACK_APP, SLACK_APP_DEFAULTS, defaultSlackApp, type LoadEnv } from '../config/types.js'
import { slackManifest } from '../connectors/slack/app.js'
import { withHydraTomlLock, writeIfUnchanged } from '../infra/append.js'
import { atomicWriteFileSync } from '../infra/atomic-write.js'
import { systemEnv } from '../infra/load-env.js'
import { nowMs } from '../shared/clock.js'
import { parseEnvLine } from '../shared/env-parse.js'
import type { RecordedEvent } from '../shared/events.js'
import { RESERVED_SESSION_NAMES } from '../shared/session-catalog.js'
import { parseConversation } from '../shared/slack-conversation.js'
import { readEvents } from './events.js'
import { resolveConfig, sendRequest, statePlatform } from './helpers.js'
import type { FetchLike } from './init-http.js'
import { acquireSlackTokens, redactSlackSecrets, verifySlackTokens, type OAuthListener } from './init-slack.js'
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
  liveSessions: () => Promise<number>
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

/** Count live non-main sessions from `hydra list`'s response (`app/cli-handler.ts` returns a bare array). */
export function countLiveSessions(data: unknown): number {
  if (!Array.isArray(data)) return 0
  return data.filter((s: { name?: string; dead_at?: number; deadAt?: number }) => s.name !== 'main' && !s.dead_at && !s.deadAt).length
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
    liveSessions: async () => {
      try {
        const res = await sendRequest(sockPath, { type: 'cli', command: 'list', id: randomUUID(), params: {} })
        return res.ok ? countLiveSessions(res.data) : 0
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

/** Update all matching keys (including `export` and duplicates) in `.env` text; `undefined` deletes the key. */
export function upsertEnvVars(envText: string, updates: Readonly<Record<string, string | undefined>>): string {
  const seen = new Set<string>()
  const lines = envText ? envText.split('\n') : []
  if (lines.length && lines.at(-1) === '') lines.pop()
  const out: string[] = []
  for (const line of lines) {
    const kv = parseEnvLine(line)
    if (!kv || !Object.hasOwn(updates, kv[0])) { out.push(line); continue }
    const val = updates[kv[0]]
    seen.add(kv[0])
    if (val !== undefined) out.push(`${/^\s*export\s+/.test(line) ? 'export ' : ''}${kv[0]}=${val}`)
  }
  for (const [k, v] of Object.entries(updates)) if (!seen.has(k) && v !== undefined) out.push(`${k}=${v}`)
  return out.join('\n') + '\n'
}

const envForLoad = (stateDir: string, platform: string, configDir: string): LoadEnv =>
  systemEnv(RESERVED_SESSION_NAMES, stateDir, statePlatform(stateDir, platform), configDir)

/** Add `address` to a single-line `addresses = [...]` inside `[people.<operatorId>]` (the form `hydra init` writes). */
export function addOperatorSlackAddress(tomlText: string, operatorId: string, address: string): string | { error: string } {
  const lines = tomlText.split('\n')
  const start = lines.findIndex(l => new RegExp(`^\\s*\\[people\\.(?:"${operatorId}"|${operatorId})\\]\\s*(?:#.*)?\\r?$`).test(l))
  if (start >= 0) {
    for (let i = start + 1; i < lines.length && !/^\s*\[/.test(lines[i]); i++) {
      const m = /^(\s*addresses\s*=\s*\[)([^\[\]]*)\]([^\r\n]*\r?)$/.exec(lines[i])
      if (!m) continue
      const inner = m[2].trim()
      lines[i] = `${m[1]}${inner}${!inner ? '' : inner.endsWith(',') ? ' ' : ', '}${JSON.stringify(address)}]${m[3]}`
      return lines.join('\n')
    }
  }
  return { error: `could not update [people.${operatorId}].addresses automatically; add ${JSON.stringify(address)} to it in hydra.toml` }
}

/** Read the last value for `key` from a `.env` file (matching `sourceEnvText`'s last-line-wins rule). */
function readLastEnvValue(path: string, key: string): string | undefined {
  if (!existsSync(path)) return undefined
  let found: string | undefined
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    const kv = parseEnvLine(line)
    if (kv?.[0] === key) found = kv[1]
  }
  return found?.trim() || undefined
}

/** Write `content` atomically with `mode`, backing up once per run unless `keepExistingBak` preserves a prior backup; returns true iff this run wrote `.bak`. */
function writeBackup(path: string, content: string, mode: number, backedUp: Set<string>, keepExistingBak = false): boolean {
  const bak = `${path}.bak`
  let wroteBak = false
  if (existsSync(path) && !backedUp.has(path) && !(keepExistingBak && existsSync(bak))) {
    atomicWriteFileSync(bak, readFileSync(path, 'utf8'), path.endsWith('.env') ? 0o600 : (statSync(path).mode & 0o777))
    wroteBak = true
  }
  backedUp.add(path)
  atomicWriteFileSync(path, content, mode)
  return wroteBak
}

async function slackChannelName(botToken: string, channel: string, fetchFn: FetchLike, signal?: AbortSignal): Promise<string> {
  try {
    const r = await fetchFn(`https://slack.com/api/conversations.info?channel=${encodeURIComponent(channel)}`, { headers: { Authorization: `Bearer ${botToken}` }, signal })
    const d = await r.json() as { ok?: boolean; channel?: { name?: string } }
    return d.ok && d.channel?.name ? d.channel.name : channel
  } catch { return channel }
}

function saveSlackConnectToml(
  stateDir: string, tomlPath: string, envForCheck: LoadEnv,
  opId: string, addr: string, appName: string,
  addAddr: boolean, addApp: boolean, backedUp: Set<string>,
): { ok: true; wrote: boolean } | { ok: false; error: string } {
  if (!addAddr && !addApp) return { ok: true, wrote: false }
  let wrote = false
  const err = withHydraTomlLock(stateDir, (): string | undefined => {
    const from = readFileSync(tomlPath, 'utf8')
    let next = from
    if (addAddr) {
      const added = addOperatorSlackAddress(next, opId, addr)
      if (typeof added !== 'string') return added.error
      next = added
    }
    if (addApp) next = appendText(next, toToml({ slack: { apps: { [DEFAULT_SLACK_APP]: { bot_token_env: CONNECTOR_BOT_VAR, socket_token_env: CONNECTOR_APP_VAR, display_name: appName, router: 'main' } } } }, false))
    const checked = loadHydraConfig(next, envForCheck)
    if (!checked.ok) return `${tomlPath} wouldn't load:\n${formatIssues(checked.errors)}`
    if (next !== from) {
      const mode = statSync(tomlPath).mode & 0o777
      if (!backedUp.has(tomlPath)) { atomicWriteFileSync(`${tomlPath}.bak`, from, mode); backedUp.add(tomlPath) }
      const changed = writeIfUnchanged(stateDir, from, next)
      if (changed) return changed
      wrote = true
    }
    return undefined
  }, e => e)
  return err ? { ok: false, error: err } : { ok: true, wrote }
}

async function restartAndWaitUp(io: SlackConnectIO, checkCmd: string, warn: (s: string) => void, say: (s: string) => void, fail: (s: string) => number): Promise<true | number> {
  const sleep = io.sleep ?? (ms => Bun.sleep(ms))
  const now = io.now ?? nowMs
  const pollMs = io.pollMs ?? 1_500
  const live = await io.liveSessions()
  const note = live > 0 ? ` (${live} session${live === 1 ? '' : 's'} keep running.)` : ''
  if (/^n/i.test((await io.ask(`Restart hydra now to load the keys?${note} [Y/n]: `)).trim())) {
    io.close()
    say(`Skipped restart. Run hydra restart ${io.platform} when you're ready, then run ${checkCmd} slack connect again.`)
    return 0
  }
  const refusal = await io.restartRefused()
  if (refusal) { io.close(); warn(refusal); warn(`Run hydra restart ${io.platform} once it finishes, then run ${checkCmd} slack connect again.`); return 1 }
  await io.restart()
  const upBy = now() + (io.daemonUpWaitMs ?? 30_000)
  let up = false
  while (!io.signal?.aborted) {
    up = await io.defaultAppUp()
    if (up || now() >= upBy) break
    await sleep(Math.min(pollMs, 500))
  }
  if (io.signal?.aborted) return fail('input closed before setup finished')
  if (!up) { io.close(); warn(`Restarted, but Slack app default is not connected yet. Check ${checkCmd} health and ${io.daemonLog}.`); return 1 }
  return true
}

async function waitForTagAndReply(io: SlackConnectIO, botName: string, botToken: string, checkCmd: string, say: (s: string) => void, fail: (s: string) => number): Promise<number> {
  const sleep = io.sleep ?? (ms => Bun.sleep(ms))
  const now = io.now ?? nowMs
  const pollMs = io.pollMs ?? 1_500
  const replyWaitMs = io.replyWaitMs ?? REPLY_WAIT_MS
  const replyMins = Math.round(replyWaitMs / 60_000)
  const sinceMs = now()
  say(`Invite @${botName} to a channel with /invite @${botName}, then send "@${botName} hi". Waiting for the first tag...`)
  let tag: Extract<RecordedEvent, { kind: 'route' }> | undefined
  const tagBy = now() + (io.tagWaitMs ?? TAG_WAIT_MS)
  while (!io.signal?.aborted) {
    tag = readEvents(io.stateDir, { kind: 'route', sinceMs }).find((e): e is Extract<RecordedEvent, { kind: 'route' }> => e.kind === 'route' && e.app === DEFAULT_SLACK_APP && e.tagged && e.to !== undefined)
    if (tag || now() >= tagBy) break
    await sleep(pollMs)
  }
  if (io.signal?.aborted) return fail('input closed before setup finished')
  if (!tag) { io.close(); say(`No tag arrived yet. Once you invite @${botName} and tag it, check ${checkCmd} health and ${io.daemonLog}.`); return 0 }
  const parsed = parseConversation(tag.conversation)
  say(`✓ Heard your tag in #${parsed ? await slackChannelName(botToken, parsed.channel, io.fetch, io.signal) : tag.conversation}.`)

  let reply: Extract<RecordedEvent, { kind: 'reply' }> | undefined
  const replyBy = now() + replyWaitMs
  while (!io.signal?.aborted) {
    reply = readEvents(io.stateDir, { kind: 'reply', conversation: tag.conversation, sinceMs: Date.parse(tag.ts) }).find((e): e is Extract<RecordedEvent, { kind: 'reply' }> => e.kind === 'reply')
    if (reply || now() >= replyBy) break
    await sleep(pollMs)
  }
  if (io.signal?.aborted) return fail('input closed before setup finished')
  io.close()
  if (!reply) { say(`No answer arrived in ${replyMins} minute${replyMins === 1 ? '' : 's'}. Check: ${checkCmd} health, ${checkCmd} list, and ${io.daemonLog}.`); return 1 }
  say(`✓ ${reply.by} answered in the thread.`)
  return 0
}

export async function slackConnect(opts: SlackConnectOptions = {}, io: SlackConnectIO = makeDefaultIO(opts)): Promise<number> {
  const envPath = join(io.stateDir, '.env')
  const tomlPath = join(io.stateDir, HYDRA_TOML)
  const secrets: string[] = []
  const backedUp = new Set<string>()
  const say = (line: string) => io.log(redactSlackSecrets(line, secrets))
  const warn = (line: string) => io.error(redactSlackSecrets(line, secrets))
  const checkCmd = opts.stateDirOpt ? `hydra --state-dir ${opts.stateDirOpt}` : opts.daemonName ? `hydra --daemon ${opts.daemonName}` : 'hydra'
  let createdApp: { appId: string; appUrl: string } | undefined

  let wroteEnv = false
  let wroteEnvBak = false
  const fail = (msg: string): number => {
    io.close()
    warn(`error: ${msg}`)
    if (createdApp) {
      warn(wroteEnv
        ? `Your Slack app ${createdApp.appId} is at ${createdApp.appUrl}. Run ${checkCmd} slack connect again; it resumes from the saved tokens (if it asks, install the app and paste its xoxb-).`
        : `Your Slack app ${createdApp.appId} is at ${createdApp.appUrl}. To reuse it, run ${checkCmd} slack connect again, press Enter at the configuration token prompt, skip the creation link, and paste its xapp- and xoxb- tokens.`)
    }
    return 1
  }

  if (!existsSync(tomlPath)) return fail(`no ${tomlPath} found; run hydra init or hydra migrate first`)
  const originalToml = readFileSync(tomlPath, 'utf8')
  const baseLoad = loadHydraConfig(originalToml, envForLoad(io.stateDir, io.platform, io.configDir))
  if (!baseLoad.ok) return fail(`${tomlPath} doesn't load; nothing changed\n${formatIssues(baseLoad.errors)}`)

  const existingDefault = defaultSlackApp(baseLoad.config)
  const isOurDefault = Boolean(existingDefault && existingDefault.botTokenEnv === CONNECTOR_BOT_VAR && existingDefault.socketTokenEnv === CONNECTOR_APP_VAR && existingDefault.router === 'main')
  if (existingDefault && !isOurDefault) return fail(`[slack.apps.default] is already declared in ${tomlPath} (not this connector setup); nothing changed`)
  const collidingApp = Object.values(baseLoad.config.slackApps).find(a => a.id !== DEFAULT_SLACK_APP && [a.botTokenEnv, a.socketTokenEnv].some(v => v === CONNECTOR_BOT_VAR || v === CONNECTOR_APP_VAR))
  if (collidingApp) return fail(`[slack.apps.${collidingApp.id}] already uses ${CONNECTOR_BOT_VAR} or ${CONNECTOR_APP_VAR}; nothing changed`)

  const opId = baseLoad.config.operator
  if (!opId || !Object.hasOwn(baseLoad.config.people, opId)) return fail(`${tomlPath} has no operator in [people]; nothing changed`)
  const existingOpSlack = baseLoad.config.people[opId].addresses.find(a => a.startsWith('slack:'))?.slice('slack:'.length)
  if (!existingOpSlack) {
    const dryAddr = addOperatorSlackAddress(originalToml, opId, 'slack:U00000000')
    if (typeof dryAddr !== 'string') return fail(`${dryAddr.error}; nothing changed`)
  }

  const existingBot = readLastEnvValue(envPath, CONNECTOR_BOT_VAR)
  const existingApp = readLastEnvValue(envPath, CONNECTOR_APP_VAR)
  if (existingBot) secrets.push(existingBot)
  if (existingApp) secrets.push(existingApp)
  const resumingEnv = Boolean(existingBot || existingApp)
  const saveEnv = (updates: Record<string, string | undefined>) => {
    mkdirSync(io.stateDir, { recursive: true, mode: 0o700 })
    if (writeBackup(envPath, upsertEnvVars(existsSync(envPath) ? readFileSync(envPath, 'utf8') : '', updates), 0o600, backedUp, resumingEnv)) wroteEnvBak = true
  }

  let appToken = existingApp
  let botToken = existingBot
  let userId = existingOpSlack ?? ''
  let appName = existingDefault?.displayName || opts.name || SLACK_APP_DEFAULTS.name
  let promptedName = false
  let verified: { ok: true; botName: string; teamName: string } | undefined
  const nameTaken = (name: string) => Object.values(baseLoad.config.slackApps).find(a => a.id !== DEFAULT_SLACK_APP && a.displayName.toLowerCase() === name.toLowerCase())
  if (opts.name) {
    const taken = nameTaken(opts.name)
    if (taken) return fail(`display_name "${opts.name}" is already used by [slack.apps.${taken.id}]; nothing changed`)
  }

  try {
    // If both saved keys exist, verify them first; clear ONLY when Slack rejected them (never on a network/5xx blip).
    if (appToken && botToken) {
      const check = await verifySlackTokens(botToken, appToken, io.fetch, io.signal)
      if (io.signal?.aborted) return fail('input closed before setup finished')
      if (check.ok) verified = check
      else if (!check.rejected) return fail(`${check.error}; kept existing tokens and config untouched`)
      else { warn(`Saved Slack tokens were rejected (${redactSlackSecrets(check.error, secrets)}); enter new ones.`); appToken = undefined; botToken = undefined }
    }

    // Half-saved pair: ask for the missing token (Enter drops the pair and starts over).
    if ((appToken && !botToken) || (!appToken && botToken)) {
      if (!appToken) {
        const entered = await io.ask('App-level token (xapp-…, or Enter to start over): ', { secret: true })
        if (entered) { appToken = entered; secrets.push(entered) } else { appToken = undefined; botToken = undefined }
      } else {
        const entered = await io.ask('Bot token (xoxb-…, or Enter to start over): ', { secret: true })
        if (entered) { botToken = entered; secrets.push(entered) } else { appToken = undefined; botToken = undefined }
      }
      if (appToken && botToken) {
        const check = await verifySlackTokens(botToken, appToken, io.fetch, io.signal)
        if (io.signal?.aborted) return fail('input closed before setup finished')
        if (check.ok) {
          verified = check
          saveEnv({ [CONNECTOR_APP_VAR]: appToken, [CONNECTOR_BOT_VAR]: botToken })
          wroteEnv = true
        } else if (!check.rejected) return fail(`${check.error}; kept existing tokens untouched`)
        else return fail(`${check.error}; kept existing tokens untouched (press Enter at the token prompt on the next run to start over)`)
      }
    }

    if (!appToken || !botToken) {
      const chosen = opts.name || await io.ask(`App name (unique in your Slack workspace) [${appName}]: `) || appName
      if ([...chosen].length > 35) return fail(`app name is ${[...chosen].length} characters; Slack allows at most 35; nothing changed`)
      const taken = nameTaken(chosen)
      if (taken) return fail(`display_name "${chosen}" is already used by [slack.apps.${taken.id}]; nothing changed`)
      appName = chosen
      promptedName = true
      const manifestYaml = slackManifest({ id: DEFAULT_SLACK_APP, botTokenEnv: CONNECTOR_BOT_VAR, socketTokenEnv: CONNECTOR_APP_VAR, displayName: appName, description: SLACK_APP_DEFAULTS.description }, { several: Object.keys(baseLoad.config.slackApps).length > 0 })
      const acquired = await acquireSlackTokens(manifestYaml, {
        installWaitMs: io.installWaitMs,
        ...(userId && { operatorId: userId }),
        configTokenPageUrl: CONFIG_TOKEN_PAGE_URL,
        configTokenPrompt: 'App configuration token (Enter to create the app by hand): ',
        stopOnAdminError: true,
        stopOnMissingBot: true,
        onAppCreated: created => {
          createdApp = { appId: created.appId, appUrl: created.appUrl }
          secrets.push(created.appToken, created.clientSecret)
          // Clear any stale bot token from an earlier app so the next run never pairs mixed apps.
          saveEnv({ [CONNECTOR_APP_VAR]: created.appToken, [CONNECTOR_BOT_VAR]: undefined })
          wroteEnv = true
        },
        onBotToken: tok => { secrets.push(tok); saveEnv({ [CONNECTOR_BOT_VAR]: tok }); wroteEnv = true },
      }, { ask: io.ask, log: say, fetch: io.fetch, oauthListener: io.oauthListener, openUrl: io.openUrl, signal: io.signal })
      if (!acquired.ok) {
        if (acquired.createdApp) createdApp = acquired.createdApp
        if (acquired.adminBlocked) {
          io.close()
          warn(`${acquired.error} ${tomlPath} was not changed.`)
          if (createdApp) warn(`Once approved, run ${checkCmd} slack connect again (your app is at ${createdApp.appUrl}).`)
          return 1
        }
        return fail(acquired.error)
      }
      if (acquired.createdApp) createdApp = acquired.createdApp
      appToken = acquired.appToken
      botToken = acquired.botToken
      if (acquired.userId) userId ||= acquired.userId
      secrets.push(appToken, botToken)
      if (!appToken || !botToken || !appToken.startsWith('xapp-') || !botToken.startsWith('xoxb-') || /[\s'"]/.test(appToken) || /[\s'"]/.test(botToken)) {
        return fail('need single-line xapp- and xoxb- tokens without whitespace or quotes')
      }
      const check = await verifySlackTokens(botToken, appToken, io.fetch, io.signal)
      if (io.signal?.aborted) return fail('input closed before setup finished')
      if (!check.ok) return fail(check.error)
      verified = check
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

    if (!isOurDefault && !opts.name && !promptedName && verified!.botName && verified!.botName !== 'your bot') {
      appName = verified!.botName
    }
    if (!isOurDefault && nameTaken(appName)) {
      const chosen = await io.ask(`App name "${appName}" is already used by another Slack app; choose a unique display name: `)
      if (!chosen || [...chosen].length > 35 || nameTaken(chosen)) return fail(`need a unique app name of at most 35 characters; ${tomlPath} was not changed`)
      appName = chosen
    }
    const hadTomlBak = backedUp.has(tomlPath)
    const savedToml = saveSlackConnectToml(io.stateDir, tomlPath, envForLoad(io.stateDir, io.platform, io.configDir), opId, addr, appName, !existingOpSlack, !isOurDefault, backedUp)
    if (!savedToml.ok) return fail(savedToml.error)
    const wroteTomlBak = !hadTomlBak && backedUp.has(tomlPath)

    const parts = [
      wroteEnv && `.env (${CONNECTOR_BOT_VAR}, ${CONNECTOR_APP_VAR}, mode 0600${wroteEnvBak ? `; undo: mv ${envPath}.bak ${envPath}` : ''})`,
      savedToml.wrote && `${HYDRA_TOML} (${addr} on ${opId}, [slack.apps.default] with display_name = ${JSON.stringify(appName)} and router = "main"${wroteTomlBak ? `; undo: mv ${tomlPath}.bak ${tomlPath}` : ''})`,
    ].filter(Boolean)
    if (parts.length) say(`${wroteEnvBak || wroteTomlBak ? 'Backed up and wrote' : 'Wrote'} ${parts.join(' and ')}.`)

    const alreadyUp = !wroteEnv && !savedToml.wrote && isOurDefault && Boolean(existingOpSlack) && !opts.stateDirOpt && io.daemonRunning() && (await io.defaultAppUp())
    if (alreadyUp) { io.close(); say(`✓ Already connected to ${verified!.teamName} as @${verified!.botName} (you are ${addr}).`); return 0 }
    say(`✓ Connected to ${verified!.teamName} as @${verified!.botName} (you are ${addr}).`)

    if (opts.stateDirOpt) { io.close(); say(`Restart the hydra daemon for ${io.stateDir} to load the keys, then tag @${verified!.botName} in a channel.`); return 0 }
    if (!io.daemonRunning()) { io.close(); say(`Daemon is not running yet. Start it with hydra up ${io.platform} so it loads the keys.`); return 0 }

    const restarted = await restartAndWaitUp(io, checkCmd, warn, say, fail)
    if (restarted !== true) return restarted
    return await waitForTagAndReply(io, verified!.botName, botToken, checkCmd, say, fail)
  } catch (err) {
    if (err instanceof InputClosedError) return fail(err.message)
    throw err
  }
}
