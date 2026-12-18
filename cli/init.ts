// `hydra init <discord|slack> [--name <bot>] [--cwd <dir>] [--config-dir <dir>] [--operator <id>]`
// Guided first-time setup: validates tokens live, builds the Slack manifest URL or Discord invite link,
// finds the operator (Slack: the config token's owner or a pasted member ID; Discord: pasted ID or a 6-digit DM code), writes .env + hydra.toml,
// and runs `hydra install` (bridge plugin + watchdog + CLI link + preflight).

import { randomInt } from 'crypto'
import { existsSync, lstatSync, mkdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'fs'
import { homedir } from 'os'
import { dirname, join, resolve } from 'path'
import { createInterface } from 'readline'
import { Writable } from 'stream'
import { formatIssues, loadHydraConfig } from '../config/load.js'
import { claudeLoggedIn, statusEnv } from '../infra/claude-signin.js'
import { BYPASS_ACCEPTED_SETTING } from '../infra/claude-trust.js'
import { systemEnv } from '../infra/load-env.js'
import { approveRules } from '../infra/rules-approval.js'
import { randomBotName } from '../shared/bot-names.js'
import { codexRoot } from '../shared/constants.js'
import { codexSpawnEnv } from '../shared/spawn-env.js'
import { SESSION_NAMES } from '../shared/session-catalog.js'
import { WELCOME_PENDING_FILE } from '../shared/welcome.js'
import { resolveConfig, tmuxExists } from './helpers.js'
import { seedByteConfig } from './init-claude.js'
import { ensureEnginesSignedIn, type EngineState } from './init-engines.js'
import { pairDiscordOperator, verifyDiscordToken, discordInviteUrl, type SocketFactory, type PairingSocket } from './init-discord.js'
import type { FetchLike } from './init-http.js'
import { INSTALL_WAIT_MS, configTokenOwner, createSlackGatewayApp, exchangeSlackCode, slackAppUrl, slackGatewayManifest, slackManifestUrl, startOAuthListener, verifySlackTokens, type OAuthListener } from './init-slack.js'
import { MANAGED_SETTINGS_PATH, channelsEnabled } from './managed-settings.js'
import { lifecycleInstall, plistPath, type InstallOpts } from './lifecycle.js'

export type InitPlatform = 'discord' | 'slack'

/**
 * Claude's channels feature is blocked on Team/Enterprise plans unless managed settings opt in, and blocked inbound is dropped without
 * an error, so the bot looks dead. Set it for the user, after asking, keeping whatever else the file holds.
 */
export async function ensureChannelsEnabled(io: InitIO): Promise<void> {
  const path = io.managedSettingsPath
  if (!path) return
  let current: Record<string, unknown> = {}
  if (existsSync(path)) {
    try {
      const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'))
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new SyntaxError('not an object')
      current = parsed as Record<string, unknown>
    } catch (err) {
      io.log(`  ! could not ${err instanceof SyntaxError ? 'parse' : 'read'} ${path}: add "channelsEnabled": true to it yourself`)
      return
    }
  }
  if (channelsEnabled(current)) return
  const answer = await io.ask(`Turn on Claude channels in ${path}? Team/Enterprise plans silently ignore the bot without it. Uses sudo. [Y/n]: `)
  if (/^n/i.test(answer.trim())) {
    io.log(`  skipped: on a Team or Enterprise plan Claude drops the bot's messages without it. Add "channelsEnabled": true to ${path} (needs sudo) if yours is one`)
    return
  }
  io.log(io.sudoWrite(path, JSON.stringify({ ...current, channelsEnabled: true }, null, 2) + '\n')
    ? '  ✓ channelsEnabled is on'
    : `  ! could not write ${path}: add "channelsEnabled": true to it yourself`)
}

/** The command that signs in hydra's config dir (not the operator's own Claude). */
const signInCommand = (configDir: string): string => `CLAUDE_CONFIG_DIR='${configDir}' claude auth login`

/** Claude signs in per config dir, so a fresh install is signed out even when the operator is signed in elsewhere. */
export async function ensureClaudeSignedIn(io: InitIO, configDir: string): Promise<void> {
  if (io.claudeSignedIn(configDir)) { io.log('  ✓ Claude is signed in'); return }
  const command = signInCommand(configDir)
  const answer = await io.ask(`Claude is not signed in for hydra's sessions (${configDir}). Sign in now? Opens your browser. [Y/n]: `)
  if (/^n/i.test(answer.trim())) { io.log(`  skipped: main will stop at "Not logged in" until you run ${command} (or set a fallback token)`); return }
  io.log(io.claudeLogin(configDir) ? '  ✓ Claude is signed in' : `  ! sign-in did not finish: run ${command}`)
}

/** Piped input ending at a question asked after the files are written declines it, so setup goes on; a Ctrl-C (the signal is aborted) still stops init. */
function declineWhenPiped(io: InitIO): InitIO {
  return { ...io, ask: async (prompt, opts) => {
    try { return await io.ask(prompt, opts) } catch (err) {
      if (err instanceof InputClosedError && !io.signal?.aborted) return 'n'
      throw err
    }
  } }
}

export function expandHome(dir: string, home: string = homedir()): string {
  const trimmed = dir.trim()
  if (trimmed === '~') return home
  if (trimmed.startsWith('~/')) return join(home, trimmed.slice(2))
  return resolve(trimmed)
}

export function envFile(platform: InitPlatform, tokens: { bot: string; app?: string }, spawnCwd: string, configDir?: string): string {
  const vars = platform === 'slack'
    ? [`SLACK_BOT_TOKEN=${tokens.bot}`, `SLACK_APP_TOKEN=${tokens.app ?? ''}`]
    : [`DISCORD_BOT_TOKEN=${tokens.bot}`]
  const lines = [`CHAT_PLATFORM=${platform}`, ...vars, `SPAWN_CWD='${spawnCwd}'`]
  if (configDir) lines.push(`CLAUDE_CONFIG_DIR='${configDir}'`)
  return [...lines, ''].join('\n')
}

/** Minimal valid hydra.toml for a single operator on `platform`. Tokens stay in `.env`. */
export function hydraToml(platform: InitPlatform, userId: string, rulesFile?: string): string {
  return [
    'operator = "operator"',
    '',
    '[people.operator]',
    `addresses = [${JSON.stringify(`${platform}:${userId}`)}]`,
    '',
    ...(rulesFile ? ['[operator_rules]', `files = [${JSON.stringify(rulesFile)}]`, ''] : []),
  ].join('\n')
}

/** A new operator's rules file, when they have none yet: sessions guess their pick on a decision from it and propose edits to it; only the operator's tap writes one. */
export const STARTER_RULES = `# My rules

What I care about when I decide. Sessions read this to guess what I'd pick, and propose edits when they guess wrong.
Each rule is a list item that starts with its name in bold.

- **Example.** Replace this line with a rule of yours, or let hydra propose the first ones.
`

export function generatePairingCode(): string {
  return String(randomInt(100_000, 1_000_000))
}

export type InitOptions = {
  name?: string
  cwd?: string
  configDir?: string
  operator?: string
}

export class InputClosedError extends Error {
  constructor() { super('input closed before setup finished') }
}

export type InitIO = {
  ask: (prompt: string, opts?: { secret?: boolean }) => Promise<string>
  close: () => void
  log: (line: string) => void
  error: (line: string) => void
  fetch: FetchLike
  createSocket: SocketFactory
  generateCode: () => string
  /** The default bot name offered at the prompt. */
  defaultBotName: () => string
  /** A one-shot local web server for Slack's install redirect; `redirectUrl` is where Slack sends the browser. */
  oauthListener: () => OAuthListener
  openUrl: (url: string) => void
  installWatchdog: (platform: InitPlatform, opts: InstallOpts) => Promise<void>
  stateDir: string
  configDir: string
  home: string
  plistPath: string
  daemonRunning: () => boolean
  /** Claude's managed-settings file, where `channelsEnabled` lives (macOS only; absent elsewhere). */
  managedSettingsPath?: string
  sudoWrite: (path: string, content: string) => boolean
  /** Whether `claude` is signed in under this config dir, and a sign-in on the terminal (`claude auth login`: opens the browser). */
  claudeSignedIn: (configDir: string) => boolean
  claudeLogin: (configDir: string) => boolean
  /** Codex: `codex login status` says signed in (exit 0), signed out, or the binary is missing. */
  codexState: () => EngineState
  codexLogin: () => boolean
  ghState: () => EngineState
  ghLogin: () => boolean
  agyInstalled: () => boolean
  signal?: AbortSignal
}

/** Codex reads ~/.codex on its own, and errors if CODEX_HOME names a folder that is not there yet; only a moved root needs naming. */
const codexHome = (): NodeJS.ProcessEnv => process.env.HYDRA_CODEX_ROOT ? { CODEX_HOME: codexRoot() } : {}

function defaultIO(platform: InitPlatform): InitIO {
  const cfg = resolveConfig(platform)
  const isTTY = Boolean(process.stdin.isTTY)
  let muted = false
  const out = new Writable({
    write(chunk, enc, cb) {
      if (!muted) process.stdout.write(chunk, enc)
      cb()
    },
  })
  const rl = createInterface({ input: process.stdin, output: out, terminal: isTTY })
  // A child that reads the terminal itself (sudo's password, the browser sign-in) needs readline out of raw mode; Ctrl-C stops the child, not init.
  const onTerminal = <T>(run: () => T): T => {
    rl.pause()
    if (isTTY) process.stdin.setRawMode?.(false)
    const ignoreInt = () => {}
    process.on('SIGINT', ignoreInt)
    try { return run() } finally {
      process.off('SIGINT', ignoreInt)
      if (isTTY) process.stdin.setRawMode?.(true)
      rl.resume()
    }
  }
  // Queue lines as they arrive so piped multi-line input is not dropped between async prompts (e.g. token verification).
  const queued: string[] = []
  let waiter: { resolve: (line: string) => void; reject: (err: Error) => void } | null = null
  let closed = false
  let expectedClose = false
  const ac = new AbortController()
  rl.on('line', line => {
    if (waiter) {
      const w = waiter
      waiter = null
      w.resolve(line)
    } else {
      queued.push(line)
    }
  })
  rl.on('close', () => {
    closed = true
    // Only abort in-flight network/pairing steps on an interactive TTY close (Ctrl-C / Ctrl-D);
    // piped stdin naturally hits EOF right after buffering its lines, before token verification runs.
    if (isTTY && !expectedClose) ac.abort(new InputClosedError())
    if (waiter) {
      const w = waiter
      waiter = null
      w.reject(new InputClosedError())
    }
  })
  return {
    ask: async (q, opts) => {
      if (queued.length > 0) {
        process.stdout.write(q)
        return queued.shift()!.trim()
      }
      if (closed) {
        process.stdout.write(`${q}\n`)
        throw new InputClosedError()
      }
      const hide = Boolean(opts?.secret && isTTY)
      if (hide) {
        rl.setPrompt('')
        process.stdout.write(q)
        muted = true
      } else if (isTTY) {
        // Let readline own the prompt on a TTY so Backspace/line redraw preserves the question instead of drawing `> `.
        rl.setPrompt(q)
        rl.prompt()
      } else {
        process.stdout.write(q)
      }
      try {
        const line = await new Promise<string>((resolveLine, rejectLine) => {
          waiter = { resolve: resolveLine, reject: rejectLine }
        })
        return line.trim()
      } catch (err) {
        if (!muted) process.stdout.write('\n')
        throw err
      } finally {
        if (muted) { muted = false; process.stdout.write('\n') }
        else if (isTTY) rl.setPrompt('')
      }
    },
    close: () => { expectedClose = true; rl.close() },
    log: line => console.log(line),
    error: line => console.error(line),
    fetch,
    createSocket: url => new WebSocket(url) as unknown as PairingSocket,
    generateCode: generatePairingCode,
    defaultBotName: randomBotName,
    oauthListener: startOAuthListener,
    openUrl: url => {
      try { Bun.spawn([process.platform === 'darwin' ? 'open' : 'xdg-open', url], { stdout: 'ignore', stderr: 'ignore' }) } catch {}
    },
    installWatchdog: (p, opts) => lifecycleInstall(p, opts),
    stateDir: cfg.stateDir,
    configDir: cfg.configDir,
    home: homedir(),
    plistPath: plistPath(platform),
    daemonRunning: () => tmuxExists(cfg.daemonTmux),
    ...(process.platform === 'darwin' ? { managedSettingsPath: MANAGED_SETTINGS_PATH } : {}),
    sudoWrite: (path, content) => onTerminal(() => {
      const sudo = (args: string[], input?: string) => Bun.spawnSync(['sudo', ...args], { stdin: input === undefined ? 'inherit' : new TextEncoder().encode(input), stdout: 'ignore', stderr: 'inherit' }).exitCode === 0
      return sudo(['mkdir', '-p', dirname(path)]) && sudo(['tee', path], content)
    }),
    claudeSignedIn: claudeLoggedIn,
    claudeLogin: dir => onTerminal(() => {
      try { return Bun.spawnSync(['claude', 'auth', 'login'], { stdin: 'inherit', stdout: 'inherit', stderr: 'inherit', env: statusEnv(dir) }).exitCode === 0 } catch { return false } // `claude` not on PATH
    }),
    codexState: () => {
      try { return Bun.spawnSync(['codex', 'login', 'status'], { stdout: 'ignore', stderr: 'ignore', env: codexSpawnEnv(codexHome()) }).exitCode === 0 ? 'signed-in' : 'signed-out' } catch { return 'missing' }
    },
    codexLogin: () => onTerminal(() => {
      try { return Bun.spawnSync(['codex', 'login'], { stdin: 'inherit', stdout: 'inherit', stderr: 'inherit', env: codexSpawnEnv(codexHome()) }).exitCode === 0 } catch { return false }
    }),
    ghState: () => {
      try { return Bun.spawnSync(['gh', 'auth', 'status'], { stdout: 'ignore', stderr: 'ignore' }).exitCode === 0 ? 'signed-in' : 'signed-out' } catch { return 'missing' }
    },
    ghLogin: () => onTerminal(() => {
      try { return Bun.spawnSync(['gh', 'auth', 'login'], { stdin: 'inherit', stdout: 'inherit', stderr: 'inherit' }).exitCode === 0 } catch { return false }
    }),
    agyInstalled: () => Bun.which('agy') !== null,
    signal: ac.signal,
  }
}

export async function initPlatform(
  platform: InitPlatform,
  opts: InitOptions = {},
  io: InitIO = defaultIO(platform),
): Promise<number> {
  const stateDir = io.stateDir
  const configDir = opts.configDir ? expandHome(opts.configDir, io.home) : io.configDir
  let createdApp: { appId: string; appUrl: string } | undefined
  const appNote = () => {
    if (createdApp) io.error(`The Slack app ${createdApp.appId} was created and is still in your workspace (${createdApp.appUrl}): delete it there, or a re-run will make a second one.`)
  }
  const fail = (msg: string): number => {
    io.close()
    io.error(`error: ${msg}; nothing written to ${stateDir}`)
    appNote()
    return 1
  }

  if (opts.configDir && /[\r\n']/.test(configDir)) {
    return fail('config directory must be a single-line path without single quotes')
  }

  for (const file of ['.env', 'hydra.toml']) {
    const p = join(stateDir, file)
    let present = false
    try { lstatSync(p); present = true } catch {}
    if (present) {
      return fail(`${p} already exists — edit it or move it aside to start over`)
    }
  }
  {
    let plistPresent = false
    try { lstatSync(io.plistPath); plistPresent = true } catch {}
    if (plistPresent) {
      return fail(`${io.plistPath} already exists — run \`hydra uninstall ${platform}\` first to start over`)
    }
  }
  if (io.daemonRunning()) {
    return fail(`${platform}-daemon is already running — stop it with \`hydra down ${platform}\` first`)
  }

  let tokens: { bot: string; app?: string }
  let botLabel: string
  let userId = opts.operator?.trim() || ''
  let cwd: string
  let rulesFile: string | undefined

  try {
    if (platform === 'slack') {
      const suggested = io.defaultBotName()
      const botName = opts.name || await io.ask(`Bot name (unique in your Slack workspace) [${suggested}]: `) || suggested
      const configToken = await io.ask('App configuration token (api.slack.com/apps → "Your App Configuration Tokens"; Enter to create the app by hand): ', { secret: true })
      let appToken: string
      let botToken: string | undefined
      if (configToken) {
        const listener = io.oauthListener()
        try {
          const created = await createSlackGatewayApp(configToken, botName, listener.redirectUrl, io.fetch, io.signal)
          if (io.signal?.aborted) return fail('input closed before setup finished')
          if (!created.ok) {
            if (created.appId) createdApp = { appId: created.appId, appUrl: slackAppUrl(created.appId) }
            return fail(created.error)
          }
          appToken = created.appToken
          createdApp = created
          userId ||= await configTokenOwner(configToken, io.fetch, io.signal) ?? ''
          io.log(`\n  ✓ Created the Slack app ${created.appId}${userId ? `. You are slack:${userId} (the owner of that token)` : ''}.`)
          const install = new URL(created.installUrl)
          install.searchParams.set('state', listener.state)
          io.log(`  Opening Slack's install page. If your browser doesn't open, go to:\n  ${install}`)
          io.log('  Click Allow. Waiting up to 3 minutes...')
          io.openUrl(install.toString())
          const code = await listener.waitForCode(INSTALL_WAIT_MS, io.signal)
          if (io.signal?.aborted) return fail('input closed before setup finished')
          const exchanged = code ? await exchangeSlackCode(created, code, listener.redirectUrl, io.fetch, io.signal) : undefined
          if (exchanged?.ok) {
            botToken = exchanged.botToken
            io.log('  ✓ Installed.\n')
          } else {
            io.log(`  ${exchanged ? exchanged.error : 'Not installed yet (if Slack says "Request to Workspace Install Submitted", a workspace admin must approve the app)'}. Copy the Bot User OAuth Token (xoxb-) from OAuth & Permissions at ${created.appUrl}.\n`)
          }
        } finally {
          listener.close()
        }
      } else {
        const manifest = slackGatewayManifest(botName)
        io.log('\n1. Open this link to create your Slack app with all scopes pre-filled:\n')
        io.log(`   ${slackManifestUrl(manifest)}\n`)
        io.log('   (Or paste the manifest manually at api.slack.com/apps → Create New App → From a manifest:)\n')
        io.log(manifest)
        io.log('2. Basic Information → App-Level Tokens → Generate (scope: connections:write) → copy xapp- token.')
        io.log('3. Install App → Install to Workspace, then copy the Bot User OAuth Token (xoxb-) from OAuth & Permissions.\n')
        appToken = await io.ask('App-level token (xapp-…): ', { secret: true })
      }
      botToken ??= await io.ask('Bot token (xoxb-…): ', { secret: true })
      if (/[\r\n]/.test(appToken) || /[\r\n]/.test(botToken)) return fail('tokens must be single-line values')
      io.log('Verifying Slack tokens...')
      const v = await verifySlackTokens(botToken, appToken, io.fetch, io.signal)
      if (io.signal?.aborted) return fail('input closed before setup finished')
      if (!v.ok) return fail(v.error)
      io.log(`  ✓ Connected to ${v.teamName} as @${v.botName}\n`)
      tokens = { bot: botToken, app: appToken }
      botLabel = `@${v.botName}`
    } else {
      io.log('\n1. Go to https://discord.com/developers/applications → New Application.')
      io.log('2. Bot → enable Message Content Intent → Reset Token → copy the bot token.\n')
      const botToken = await io.ask('Discord bot token: ', { secret: true })
      if (!botToken || /[\r\n]/.test(botToken)) return fail('need a single-line Discord bot token')
      io.log('Verifying Discord token...')
      const v = await verifyDiscordToken(botToken, io.fetch, io.signal)
      if (io.signal?.aborted) return fail('input closed before setup finished')
      if (!v.ok) return fail(v.error)
      io.log(`  ✓ Verified bot @${v.botUsername} (app ${v.applicationId})\n`)
      io.log('3. Open this link to add the bot to a server (needed so you can DM it):\n')
      io.log(`   ${discordInviteUrl(v.applicationId)}\n`)
      await io.ask('Press Enter once the bot is in your server: ')
      tokens = { bot: botToken }
      botLabel = `@${v.botUsername}`
    }

    if (!userId && platform === 'slack') {
      io.log('Your Slack member ID: click your name in Slack → ⋯ (More) → Copy member ID. It looks like U0123ABCDEF.')
      userId = await io.ask('Your Slack member ID: ')
    }
    if (!userId) {
      userId = await io.ask('Your Discord user ID (or press Enter to pair by DMing ' + botLabel + '): ')
      if (!userId) {
        const code = io.generateCode()
        io.log(`\nDM ${botLabel} this 6-digit code: ${code}`)
        io.log('Waiting up to 2 minutes...')
        const paired = await pairDiscordOperator(tokens.bot, code, { createSocket: io.createSocket, signal: io.signal })
        if (io.signal?.aborted) return fail('input closed before setup finished')
        if (!paired.ok) return fail(paired.error)
        userId = paired.userId
        io.log(`  ✓ Paired operator ${platform}:${userId}${paired.username ? ` (${paired.username})` : ''}\n`)
      }
    }

    const tomlCheck = loadHydraConfig(hydraToml(platform, userId), systemEnv(SESSION_NAMES, stateDir, platform, configDir))
    if (!tomlCheck.ok) return fail(`hydra.toml would not load:\n${formatIssues(tomlCheck.errors)}`)

    const rawCwd = opts.cwd || await io.ask(`Work directory for spawned sessions [${io.home}]: `) || io.home
    if (io.signal?.aborted) return fail('input closed before setup finished')
    if (/[\r\n']/.test(rawCwd)) return fail('work directory must be a single-line path without single quotes')
    cwd = expandHome(rawCwd, io.home)
    if (/[\r\n']/.test(cwd)) return fail('work directory must be a single-line path without single quotes')
    if (!existsSync(cwd) || !statSync(cwd).isDirectory()) {
      return fail(`work directory does not exist or is not a folder: ${cwd}`)
    }
    const rawRules = await io.ask(`Your rules file, what you care about when you decide (Enter to start ${join(cwd, 'RULES.md')} from a template): `)
    if (io.signal?.aborted) return fail('input closed before setup finished')
    if (rawRules) {
      rulesFile = expandHome(rawRules, io.home)
      if (!existsSync(rulesFile) || !statSync(rulesFile).isFile()) return fail(`rules file does not exist: ${rulesFile}`)
    }
    const withRules = loadHydraConfig(hydraToml(platform, userId, rulesFile ?? join(cwd, 'RULES.md')), systemEnv(SESSION_NAMES, stateDir, platform, configDir))
    if (!withRules.ok) return fail(`hydra.toml would not load with that rules file:\n${formatIssues(withRules.errors)}`)
  } catch (err) {
    if (err instanceof InputClosedError) return fail(err.message)
    throw err
  }

  // In the work folder, where sessions run and can read it; not the state dir, which holds the tokens.
  rulesFile ??= join(cwd, 'RULES.md')
  const toml = hydraToml(platform, userId, rulesFile)
  const envPath = join(stateDir, '.env')
  const tomlPath = join(stateDir, 'hydra.toml')
  try {
    mkdirSync(stateDir, { recursive: true, mode: 0o700 })
    writeFileSync(envPath, envFile(platform, tokens, cwd, opts.configDir ? configDir : undefined), { mode: 0o600, flag: 'wx' })
  } catch (err) {
    io.close()
    io.error(`error: could not write ${envPath}: ${err instanceof Error ? err.message : String(err)}; nothing written`)
    appNote()
    return 1
  }
  try {
    writeFileSync(tomlPath, toml, { mode: 0o600, flag: 'wx' })
  } catch (err) {
    try { unlinkSync(envPath) } catch {}
    io.close()
    io.error(`error: could not write ${tomlPath}: ${err instanceof Error ? err.message : String(err)}; rolled back ${envPath}`)
    appNote()
    return 1
  }
  // Only Slack can open the operator's DM (gateway.openDMChannel); Discord has no such method yet, so a file there would never be used.
  if (platform === 'slack') writeFileSync(join(stateDir, WELCOME_PENDING_FILE), '')
  io.log(`wrote ${envPath} and ${tomlPath}`)
  // `wx`: an existing RULES.md, or a link where one would go, is kept as it is.
  try { writeFileSync(rulesFile, STARTER_RULES, { mode: 0o600, flag: 'wx' }); io.log(`wrote ${rulesFile}`) } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') io.error(`warning: could not write ${rulesFile}: ${(e as Error).message}`)
  }
  // The operator chose this file at init, so what it holds now is approved: its rules back confirm-first and act (infra/rules-approval.ts).
  try { approveRules(stateDir, rulesFile, readFileSync(rulesFile, 'utf8')) } catch (e) { io.error(`warning: could not record approval of ${rulesFile}: ${(e as Error).message}; its rules back no confirm-first or act until you approve it by a config proposal`) }
  io.log(`Claude sessions read your rules once ${join(cwd, 'CLAUDE.md')} links them; add this line there: @${rulesFile}`)

  // After the files, so a failed write above never leaves a system file changed.
  const seeded = seedByteConfig(configDir, cwd)
  const claudeJson = join(configDir, '.claude.json')
  if (seeded.settings) io.log(`  Set "${BYPASS_ACCEPTED_SETTING}": true in ${join(configDir, 'settings.json')}: hydra's sessions run with permissions bypassed, so Claude's warning screen for that is skipped for every Claude that uses this config dir.`)
  else io.log(`  ! could not update ${join(configDir, 'settings.json')} (not valid JSON, not writable, or a broken link): add "${BYPASS_ACCEPTED_SETTING}": true to it, or every session stops at Claude's bypass-permissions screen`)
  if (!seeded.wrote) io.log(`  ! could not update ${claudeJson}: a fresh main may stop at a first-run screen`)
  else if (!seeded.trusted) io.log(`  Marked Claude's first run done in ${claudeJson}. Main will ask once to trust ${cwd} (a home folder is never pre-trusted): pick a narrower work directory to avoid it.`)
  else io.log(`  Marked Claude's first run done and ${cwd} trusted in ${claudeJson}.`)
  const asked = declineWhenPiped(io)
  try { await ensureChannelsEnabled(asked); await ensureClaudeSignedIn(asked, configDir); await ensureEnginesSignedIn(asked) } catch (err) {
    if (!(err instanceof InputClosedError)) throw err
    io.close()
    io.error(`stopped at a setup question; ${envPath} and ${tomlPath} are written. Run \`hydra install ${platform}\` to finish (it installs the bridge plugin).`)
    return 1
  }
  io.close()

  // Print before installWatchdog, because lifecyclePreflight exits non-zero on a fresh machine (e.g. Claude login/onboarding not done yet).
  io.log(`\nRunning install + preflight next. A failed preflight is normal on a fresh machine (e.g. Claude login/onboarding).`)
  io.log(`The watchdog starts hydra on its own within a couple of minutes: then DM ${botLabel}. If preflight shows ✗, fix those and run \`hydra up ${platform}\`.\n`)
  await io.installWatchdog(platform, { cwd, ...(opts.configDir ? { configDir } : {}) })
  return 0
}
