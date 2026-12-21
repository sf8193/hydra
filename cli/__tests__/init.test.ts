import { describe, expect, test } from 'bun:test'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'fs'
import { homedir, tmpdir } from 'os'
import { join } from 'path'
import { loadHydraConfig } from '../../config/load.js'
import { systemEnv } from '../../infra/load-env.js'
import { parseEnvLine } from '../../shared/env-parse.js'
import { BOT_NAMES } from '../../shared/bot-names.js'
import { SESSION_NAMES } from '../../shared/session-catalog.js'
import {
  envFile, expandHome, generatePairingCode, hydraToml,
  initPlatform, ensureChannelsEnabled, ensureClaudeSignedIn, InputClosedError,
  type InitIO,
} from '../init.js'
import { PermissionFlagsBits, PermissionsBitField } from 'discord.js'
import { DISCORD_USED_PERMISSIONS, permissionBit } from '../../shared/discord-permissions.js'
import { discordInviteUrl, pairDiscordOperator, verifyDiscordToken, type PairingSocket } from '../init-discord.js'
import type { FetchLike } from '../init-http.js'
import { ensureBridgePlugin, installBridgePlugin, seedByteConfig } from '../init-claude.js'
import { channelsEnabled } from '../managed-settings.js'
import {
  createSlackGatewayApp, exchangeSlackCode, slackGatewayManifest, slackGatewayManifestJson, slackManifestUrl,
  startOAuthListener, verifySlackTokens,
} from '../init-slack.js'

/** What Slack's apps.manifest.create returns. */
const CREATED = { ok: true, app_id: 'A0TEST', app_token: 'xapp-1', oauth_authorize_url: 'https://slack.com/oauth/v2/authorize?client_id=1', credentials: { client_id: '1', client_secret: 'cs-fixture-7f3e9' } }
const load = (text: string, platform: 'discord' | 'slack') =>
  loadHydraConfig(text, systemEnv(SESSION_NAMES, '/s', platform, '/c'))

/** In-memory fake WebSocket for driving Discord Gateway and Slack Socket Mode pairing tests. */
class FakeSocket implements PairingSocket {
  sent: string[] = []
  closed = false
  private listeners: Record<string, Array<(ev: any) => void>> = { message: [], close: [], error: [] }
  send(data: string) { this.sent.push(data) }
  close() { this.closed = true }
  addEventListener(type: string, fn: (ev: any) => void) { this.listeners[type].push(fn) }
  emit(type: 'message' | 'close' | 'error', ev: any) { for (const fn of this.listeners[type]) fn(ev) }
}

describe('hydra init pure generators', () => {
  test('envFile single-quotes paths, includes optional CLAUDE_CONFIG_DIR, and survives both parseEnvLine and bash sourcing with spaces and $', () => {
    expect(envFile('slack', { bot: 'xoxb-1', app: 'xapp-2' }, '/w')).toBe(
      "CHAT_PLATFORM=slack\nSLACK_BOT_TOKEN=xoxb-1\nSLACK_APP_TOKEN=xapp-2\nSPAWN_CWD='/w'\n",
    )
    expect(envFile('discord', { bot: 'tok' }, '/w', '/c')).toBe(
      "CHAT_PLATFORM=discord\nDISCORD_BOT_TOKEN=tok\nSPAWN_CWD='/w'\nCLAUDE_CONFIG_DIR='/c'\n",
    )
    const trickyCwd = '/tmp/My $Proj `dir`'
    const trickyCfg = '/tmp/cfg $dir'
    const body = envFile('discord', { bot: 'tok' }, trickyCwd, trickyCfg)
    const parsed = Object.fromEntries(body.split('\n').map(parseEnvLine).filter((x): x is [string, string] => x !== null))
    expect(parsed.SPAWN_CWD).toBe(trickyCwd)
    expect(parsed.CLAUDE_CONFIG_DIR).toBe(trickyCfg)
    const dir = mkdtempSync(join(tmpdir(), 'hydra-env-sh-'))
    try {
      const f = join(dir, '.env')
      writeFileSync(f, body)
      const sh = Bun.spawnSync(['bash', '-c', `set -e; set -a; . "$1"; set +a; printf '%s\\n%s' "$SPAWN_CWD" "$CLAUDE_CONFIG_DIR"`, '--', f])
      expect(sh.exitCode).toBe(0)
      expect(sh.stdout.toString()).toBe(`${trickyCwd}\n${trickyCfg}`)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('hydraToml produces current-schema config that loads cleanly on both platforms and rejects bad IDs', () => {
    const s = load(hydraToml('slack', 'U0123456789'), 'slack')
    expect(s.ok).toBe(true)
    if (s.ok) {
      expect(s.config.operator).toBe('operator')
      expect(s.config.people.operator.addresses).toEqual(['slack:U0123456789'])
      expect(s.warnings).toEqual([])
    }
    const d = load(hydraToml('discord', '123456789012345678'), 'discord')
    expect(d.ok).toBe(true)
    if (d.ok) {
      expect(d.config.operator).toBe('operator')
      expect(d.config.people.operator.addresses).toEqual(['discord:123456789012345678'])
      expect(d.warnings).toEqual([])
    }
    expect(load(hydraToml('slack', 'not-an-id'), 'slack').ok).toBe(false)
    expect(load(hydraToml('discord', 'not-a-snowflake'), 'discord').ok).toBe(false)
  })

  test('discordInviteUrl encodes the application ID and every permission hydra uses', () => {
    const url = new URL(discordInviteUrl('9988776655'))
    expect(url.searchParams.get('client_id')).toBe('9988776655')
    expect(url.searchParams.get('scope')).toBe('bot')
    const p = BigInt(url.searchParams.get('permissions')!)
    expect(p).toBe(DISCORD_USED_PERMISSIONS.map(permissionBit).reduce((a, b) => a | b))
  })

  test('the invite link asks for exactly the permissions the health check looks for', () => {
    const asked = BigInt(new URL(discordInviteUrl('1')).searchParams.get('permissions')!)
    const listed = DISCORD_USED_PERMISSIONS.map(permissionBit)
    for (const bit of listed) expect(asked & bit).toBe(bit)
    expect(asked).toBe(listed.reduce((a, b) => a | b))
    // The same integer discord.js builds from its own flag names: the list's bit positions are Discord's.
    expect(asked).toBe(new PermissionsBitField(DISCORD_USED_PERMISSIONS.map(p => (PermissionFlagsBits as Record<string, bigint>)[p.flag]!)).bitfield)
  })

  test('slackGatewayManifest parses as YAML, and encodes into a 1-click Slack URL', () => {
    const yaml = slackGatewayManifest('My "Bot"')
    const parsed = Bun.YAML.parse(yaml) as any
    expect(parsed.display_information.name).toBe('My "Bot"')
    expect(parsed.features.app_home.home_tab_enabled).toBe(true)
    expect(parsed.features.app_home.messages_tab_read_only_enabled).toBe(false)
    expect(parsed.features.agent_view.agent_description).toBeTruthy()
    expect(parsed.settings.socket_mode_enabled).toBe(true)
    expect(parsed.settings.interactivity.is_enabled).toBe(true)

    const u = new URL(slackManifestUrl(yaml))
    expect(u.origin + u.pathname).toBe('https://api.slack.com/apps')
    expect(u.searchParams.get('new_app')).toBe('1')
    expect(u.searchParams.get('manifest_yaml')).toBe(yaml)
  })

  test('expandHome resolves ~ and ~/subpath against the provided home directory', () => {
    expect(expandHome('~', '/Users/alice')).toBe('/Users/alice')
    expect(expandHome('~/work/repo', '/Users/alice')).toBe('/Users/alice/work/repo')
    expect(expandHome('/tmp/proj', '/Users/alice')).toBe('/tmp/proj')
  })

  test('generatePairingCode produces a 6-digit numeric string', () => {
    for (let i = 0; i < 20; i++) {
      expect(generatePairingCode()).toMatch(/^\d{6}$/)
    }
  })
})

describe('live token verification', () => {
  test('verifyDiscordToken extracts applicationId and bot username from oauth2/applications/@me and surfaces 401', async () => {
    const okFetch: FetchLike = async (url, init) => {
      expect(url).toBe('https://discord.com/api/v10/oauth2/applications/@me')
      expect((init?.headers as Record<string, string>).Authorization).toBe('Bot tok-123')
      return new Response(JSON.stringify({ id: '445566', name: 'AppName', bot: { username: 'HydraBot' } }), { status: 200 })
    }
    expect(await verifyDiscordToken('tok-123', okFetch)).toEqual({ ok: true, applicationId: '445566', botUsername: 'HydraBot' })

    const badFetch: FetchLike = async () => new Response('nope', { status: 401 })
    const bad = await verifyDiscordToken('bad-tok', badFetch)
    expect(bad.ok).toBe(false)
    if (!bad.ok) expect(bad.error).toContain('401')
  })

  test('verifySlackTokens checks token prefixes, calls auth.test and apps.connections.open, and rejects bad tokens', async () => {
    expect((await verifySlackTokens('bad', 'xapp-1')).ok).toBe(false)
    expect((await verifySlackTokens('xoxb-1', 'bad')).ok).toBe(false)

    const calls: string[] = []
    const okFetch: FetchLike = async url => {
      calls.push(url)
      if (url.endsWith('/auth.test')) return new Response(JSON.stringify({ ok: true, user: 'hydra', team: 'Acme' }))
      return new Response(JSON.stringify({ ok: true, url: 'wss://wss-primary.slack.com/link/?ticket=1' }))
    }
    const r = await verifySlackTokens('xoxb-good', 'xapp-good', okFetch)
    expect(r).toEqual({ ok: true, botName: 'hydra', teamName: 'Acme' })
    expect(calls).toEqual(['https://slack.com/api/auth.test', 'https://slack.com/api/apps.connections.open'])

    const badAppFetch: FetchLike = async url => {
      if (url.endsWith('/auth.test')) return new Response(JSON.stringify({ ok: true, user: 'hydra', team: 'Acme' }))
      return new Response(JSON.stringify({ ok: false, error: 'invalid_auth' }))
    }
    const badApp = await verifySlackTokens('xoxb-good', 'xapp-bad', badAppFetch)
    expect(badApp.ok).toBe(false)
    if (!badApp.ok) expect(badApp.error).toContain('invalid_auth')

    const noUrlFetch: FetchLike = async url => {
      if (url.endsWith('/auth.test')) return new Response(JSON.stringify({ ok: true, user: 'hydra', team: 'Acme' }))
      return new Response(JSON.stringify({ ok: true }))
    }
    const noUrl = await verifySlackTokens('xoxb-good', 'xapp-nourl', noUrlFetch)
    expect(noUrl.ok).toBe(false)
    if (!noUrl.ok) expect(noUrl.error).toContain('missing socket URL')
  })
})

describe('DM operator pairing', () => {
  test('pairDiscordOperator sends Identify with DM+MessageContent intents, ignores guild/bot/wrong-code messages, and captures DM sender', async () => {
    const sock = new FakeSocket()
    const promise = pairDiscordOperator('tok-1', '654321', { timeoutMs: 2_000, createSocket: () => sock })
    sock.emit('message', { data: JSON.stringify({ op: 10, d: { heartbeat_interval: 60_000 } }) })
    expect(sock.sent.length).toBe(1)
    const identify = JSON.parse(sock.sent[0])
    expect(identify.op).toBe(2)
    expect(identify.d.intents).toBe((1 << 12) | (1 << 15))

    // Ignored messages: guild channel, bot author, wrong code
    sock.emit('message', { data: JSON.stringify({ op: 0, t: 'MESSAGE_CREATE', d: { guild_id: 'g1', content: '654321', author: { id: '111' } } }) })
    sock.emit('message', { data: JSON.stringify({ op: 0, t: 'MESSAGE_CREATE', d: { content: '654321', author: { id: '222', bot: true } } }) })
    sock.emit('message', { data: JSON.stringify({ op: 0, t: 'MESSAGE_CREATE', d: { content: '000000', author: { id: '333' } } }) })
    // Matching DM
    sock.emit('message', { data: JSON.stringify({ op: 0, t: 'MESSAGE_CREATE', d: { content: ' 654321 ', author: { id: '790820896523681792', username: 'sam' } } }) })

    expect(await promise).toEqual({ ok: true, userId: '790820896523681792', username: 'sam' })
    expect(sock.closed).toBe(true)
  })

  test('pairDiscordOperator explains close code 4014 (Message Content Intent disabled) and times out cleanly', async () => {
    const sock4014 = new FakeSocket()
    const p1 = pairDiscordOperator('tok', '111111', { timeoutMs: 2_000, createSocket: () => sock4014 })
    sock4014.emit('close', { code: 4014 })
    const r1 = await p1
    expect(r1.ok).toBe(false)
    if (!r1.ok) expect(r1.error).toContain('Message Content Intent')

    const sockTimeout = new FakeSocket()
    const r2 = await pairDiscordOperator('tok', '111111', { timeoutMs: 30, createSocket: () => sockTimeout })
    expect(r2.ok).toBe(false)
    expect(sockTimeout.closed).toBe(true)
  })
})

describe('initPlatform end-to-end flow', () => {
  function withTempHome(fn: (home: string, workdir: string) => Promise<void>): Promise<void> {
    const home = mkdtempSync(join(tmpdir(), 'hydra-init-'))
    const workdir = join(home, 'work')
    mkdirSync(workdir, { recursive: true })
    return fn(home, workdir).finally(() => rmSync(home, { recursive: true, force: true }))
  }

  function makeIO(home: string, platform: 'discord' | 'slack', answers: string[], overrides: Partial<InitIO> = {}): {
    io: InitIO; logs: string[]; errors: string[]; installed: Array<{ platform: string; cwd?: string; configDir?: string }>; askCalls: Array<{ prompt: string; secret?: boolean }>
  } {
    let idx = 0
    const logs: string[] = []
    const errors: string[] = []
    const installed: Array<{ platform: string; cwd?: string; configDir?: string }> = []
    const askCalls: Array<{ prompt: string; secret?: boolean }> = []
    const io: InitIO = {
      isTTY: true,
      ask: async (prompt, opts) => {
        askCalls.push({ prompt, secret: opts?.secret })
        return answers[idx++] ?? ''
      },
      close: () => {},
      log: l => logs.push(l),
      error: l => errors.push(l),
      fetch: async () => new Response('{}', { status: 500 }),
      createSocket: () => new FakeSocket(),
      generateCode: () => '246810',
      defaultBotName: () => 'Nibble',
      oauthListener: () => ({ redirectUrl: 'http://localhost:9/callback', state: 'S', waitForCode: async () => null, close: () => {} }),
      openUrl: () => {},
      installWatchdog: async (p, opts) => { installed.push({ platform: p, cwd: opts.cwd, ...(opts.configDir ? { configDir: opts.configDir } : {}) }) },
      stateDir: join(home, '.claude', 'channels', platform),
      configDir: join(home, '.claude'),
      home,
      watchdogPaths: [join(home, 'Library', 'LaunchAgents', `com.hydra.watchdog.${platform}.plist`)],
      daemonRunning: () => false,
      sudoWrite: () => { throw new Error('unexpected sudo') },
      claudeSignedIn: () => true,
      claudeLogin: () => { throw new Error('unexpected sign-in') },
      codexState: () => 'missing',
      ghState: () => 'missing',
      ghLogin: () => { throw new Error('unexpected gh sign-in') },
      codexLogin: () => { throw new Error('unexpected codex sign-in') },
      agyInstalled: () => false,
      ...overrides,
    }
    return { io, logs, errors, installed, askCalls }
  }

  function saveSettings(home: string, platform: 'slack' | 'discord') {
    const dir = join(home, '.claude', 'channels', platform)
    mkdirSync(dir, { recursive: true })
    const env = envFile(platform, { bot: 'xoxb-saved', app: 'xapp-saved' }, join(home, 'work'))
    const toml = hydraToml(platform, platform === 'slack' ? 'U0123456789' : '123456789012345678')
    writeFileSync(join(dir, '.env'), env)
    writeFileSync(join(dir, 'hydra.toml'), toml)
    return { env, toml }
  }

  test('init offers to install from saved settings without repeating pairing or rewriting files', async () => {
    for (const platform of ['slack', 'discord'] as const) await withTempHome(async home => {
      const { env, toml } = saveSettings(home, platform)
      const running = platform === 'slack'
      const { io, logs, errors, installed, askCalls } = makeIO(home, platform, [running ? 'Yes' : 'y'], {
        daemonRunning: () => running,
        watchdogPaths: [join(home, 'watchdog')],
        fetch: async () => { throw new Error('unexpected network call') },
      })
      if (running) writeFileSync(io.watchdogPaths[0]!, 'already installed')

      expect(await initPlatform(platform, running ? { cwd: home, operator: 'other' } : {}, io)).toBe(0)
      expect(askCalls).toHaveLength(1)
      expect(askCalls[0]!.prompt).toContain(platform)
      expect(askCalls[0]!.prompt).toContain('[y/N]')
      expect(logs.join('\n').includes('flags will be ignored')).toBe(running)
      expect(installed).toEqual([{ platform, cwd: undefined }])
      expect(readFileSync(join(io.stateDir, '.env'), 'utf8')).toBe(env)
      expect(readFileSync(join(io.stateDir, 'hydra.toml'), 'utf8')).toBe(toml)
      expect(existsSync(join(io.stateDir, 'welcome-pending'))).toBe(false)
      expect(existsSync(join(io.configDir, 'settings.json'))).toBe(false)
      expect([...logs, ...errors, askCalls[0]!.prompt].join('\n')).not.toContain('-saved')
    })
  })

  test('only explicit consent installs saved settings; declining or closing the prompt leaves them alone', async () => {
    await withTempHome(async home => {
      const { env, toml } = saveSettings(home, 'slack')
      for (const answer of ['n', '', 'yesterday', null]) {
        const { io, installed } = makeIO(home, 'slack', [], {
          ask: async () => { if (answer === null) throw new InputClosedError(); return answer },
        })
        expect(await initPlatform('slack', {}, io)).toBe(1)
        expect(installed).toHaveLength(0)
        expect(readFileSync(join(io.stateDir, '.env'), 'utf8')).toBe(env)
        expect(readFileSync(join(io.stateDir, 'hydra.toml'), 'utf8')).toBe(toml)
      }
    })
  })

  test('refuses partial settings, symlinks, or an existing watchdog or daemon without settings before asking anything', async () => {
    for (const file of ['.env', 'hydra.toml']) {
      await withTempHome(async home => {
        const dir = join(home, '.claude', 'channels', 'discord')
        mkdirSync(dir, { recursive: true })
        writeFileSync(join(dir, file), 'keep-me\n')
        let asked = false
        const { io, errors } = makeIO(home, 'discord', [], { ask: async () => { asked = true; return '' } })
        expect(await initPlatform('discord', {}, io)).toBe(1)
        expect(asked).toBe(false)
        expect(errors.join('\n')).toContain(`${file} already exists`)
        expect(errors.join('\n')).toContain('init discord')
        expect(readFileSync(join(dir, file), 'utf8')).toBe('keep-me\n')
      })
    }
    await withTempHome(async home => {
      const dir = join(home, '.claude', 'channels', 'discord')
      mkdirSync(dir, { recursive: true })
      symlinkSync(join(home, 'no-such-target'), join(dir, '.env'))
      writeFileSync(join(dir, 'hydra.toml'), 'keep-me')
      const { io, errors, askCalls } = makeIO(home, 'discord', [])
      expect(await initPlatform('discord', {}, io)).toBe(1)
      expect(askCalls).toHaveLength(0)
      expect(errors.join('\n')).toContain('.env already exists')
    })
    await withTempHome(async home => {
      const plist = join(home, 'Library', 'LaunchAgents', 'com.hydra.watchdog.slack.plist')
      mkdirSync(join(home, 'Library', 'LaunchAgents'), { recursive: true })
      writeFileSync(plist, '<plist/>')
      let asked = false
      const { io, errors } = makeIO(home, 'slack', [], { ask: async () => { asked = true; return '' } })
      expect(await initPlatform('slack', {}, io)).toBe(1)
      expect(asked).toBe(false)
      expect(errors.join('\n')).toContain('already exists')
      expect(errors.join('\n')).toContain('hydra uninstall slack')
    })
    await withTempHome(async home => {
      const watchdogPaths = ['timer', 'service'].map(ext => join(home, `hydra-watchdog-slack.${ext}`))
      writeFileSync(watchdogPaths[1]!, '[Service]')
      const { io, errors, askCalls } = makeIO(home, 'slack', [], { watchdogPaths })
      expect(await initPlatform('slack', {}, io)).toBe(1)
      expect(askCalls).toHaveLength(0)
      expect(errors.join('\n')).toContain('hydra-watchdog-slack.service already exists')
    })
    await withTempHome(async home => {
      let asked = false
      const { io, errors } = makeIO(home, 'slack', [], {
        ask: async () => { asked = true; return '' },
        daemonRunning: () => true,
      })
      expect(await initPlatform('slack', {}, io)).toBe(1)
      expect(asked).toBe(false)
      expect(errors.join('\n')).toContain('slack-daemon is already running')
      expect(errors.join('\n')).toContain('hydra down slack')
    })
  })

  test('discord flow verifies token (muted), pairs via DM code, writes 0600 .env and valid hydra.toml, and passes config check', async () => {
    await withTempHome(async (home, workdir) => {
      const sock = new FakeSocket()
      const { io, logs, installed, askCalls } = makeIO(home, 'discord', ['discord-tok', '', '', workdir], {
        fetch: async () => new Response(JSON.stringify({ id: '555666777', bot: { username: 'Byte' } })),
        createSocket: () => {
          setTimeout(() => {
            sock.emit('message', { data: JSON.stringify({ op: 10, d: { heartbeat_interval: 60_000 } }) })
            sock.emit('message', { data: JSON.stringify({ op: 0, t: 'MESSAGE_CREATE', d: { content: '246810', author: { id: '123456789012345678', username: 'sam' } } }) })
          }, 10)
          return sock
        },
      })
      expect(await initPlatform('discord', {}, io)).toBe(0)
      const dir = join(home, '.claude', 'channels', 'discord')
      expect(readFileSync(join(dir, '.env'), 'utf8')).toBe(`CHAT_PLATFORM=discord\nDISCORD_BOT_TOKEN=discord-tok\nSPAWN_CWD='${workdir}'\n`)
      expect(statSync(join(dir, '.env')).mode & 0o777).toBe(0o600)
      expect(readFileSync(join(dir, 'hydra.toml'), 'utf8')).toBe('operator = "operator"\n\n[people.operator]\naddresses = ["discord:123456789012345678"]\n')
      expect(logs.join('\n')).toContain(discordInviteUrl('555666777'))
      expect(installed).toEqual([{ platform: 'discord', cwd: workdir }])
      expect(existsSync(join(dir, 'welcome-pending'))).toBe(false)
      expect(askCalls[0].secret).toBe(true)
      expect(askCalls.slice(1).every(c => !c.secret)).toBe(true)

      const cli = join(import.meta.dir, '..', 'hydra.ts')
      const check = Bun.spawnSync(['bun', cli, '--state-dir', dir, 'config', 'check', 'discord'], {
        env: { ...process.env, HOME: home },
        timeout: 10_000,
      })
      expect(check.exitCode).toBe(0)
    })
  })

  test('slack flow verifies tokens (muted), writes --config-dir into .env, accepts manual member ID, and passes config check', async () => {
    await withTempHome(async (home, workdir) => {
      const customCfg = join(home, 'custom claude')
      mkdirSync(customCfg, { recursive: true })
      const { io, logs, installed, askCalls } = makeIO(home, 'slack', ['MyBot', '', 'xapp-1', 'xoxb-1', 'U0123456789', workdir], {
        fetch: async url => url.endsWith('/auth.test')
          ? new Response(JSON.stringify({ ok: true, user: 'mybot', team: 'Acme' }))
          : new Response(JSON.stringify({ ok: true, url: 'wss://slack.test' })),
      })
      expect(await initPlatform('slack', { configDir: customCfg }, io)).toBe(0)
      const dir = join(home, '.claude', 'channels', 'slack')
      expect(readFileSync(join(dir, '.env'), 'utf8')).toBe(`CHAT_PLATFORM=slack\nSLACK_BOT_TOKEN=xoxb-1\nSLACK_APP_TOKEN=xapp-1\nSPAWN_CWD='${workdir}'\nCLAUDE_CONFIG_DIR='${customCfg}'\n`)
      expect(readFileSync(join(dir, 'hydra.toml'), 'utf8')).toBe('operator = "operator"\n\n[people.operator]\naddresses = ["slack:U0123456789"]\n')
      expect(logs.join('\n')).toContain('https://api.slack.com/apps?new_app=1&manifest_yaml=')
      expect(installed).toEqual([{ platform: 'slack', cwd: workdir, configDir: customCfg }])
      expect(askCalls.filter(c => c.secret).map(c => c.prompt).slice(1)).toEqual(['App-level token (xapp-…): ', 'Bot token (xoxb-…): '])

      const cli = join(import.meta.dir, '..', 'hydra.ts')
      const check = Bun.spawnSync(['bun', cli, '--state-dir', dir, 'config', 'check', 'slack'], {
        env: { ...process.env, HOME: home },
        timeout: 10_000,
      })
      expect(check.exitCode).toBe(0)
    })
  })

  test('the bot names are unique and none is a session name', () => {
    const lower = BOT_NAMES.map(n => n.toLowerCase())
    expect(new Set(lower).size).toBe(lower.length)
    expect(lower.filter(n => SESSION_NAMES.includes(n))).toEqual([])
  })

  test('slack flow offers a random bot name and uses it when Enter is pressed', async () => {
    await withTempHome(async (home, workdir) => {
      let manifest = ''
      const { io, askCalls } = makeIO(home, 'slack', ['', 'xoxe.xoxp-cfg', 'xoxb-1', 'U0123456789', workdir], {
        defaultBotName: () => 'Quark',
        fetch: async (url, init) => {
          if (url.endsWith('/apps.manifest.create')) { manifest = (init!.body as URLSearchParams).get('manifest')!; return new Response(JSON.stringify({ ...CREATED, app_id: 'A0T' })) }
          return url.endsWith('/auth.test') ? new Response(JSON.stringify({ ok: true, user: 'quark', team: 'Acme' })) : new Response(JSON.stringify({ ok: true, url: 'wss://slack.test' }))
        },
      })
      expect(await initPlatform('slack', {}, io)).toBe(0)
      expect(askCalls[0].prompt).toContain('[Quark]')
      expect(JSON.parse(manifest).display_information.name).toBe('Quark')
    })
  })

  test('the JSON manifest sent to apps.manifest.create is the same app as the 1-click YAML manifest', () => {
    expect(JSON.parse(slackGatewayManifestJson('My "Bot"'))).toEqual(Bun.YAML.parse(slackGatewayManifest('My "Bot"')) as any)
  })

  test('createSlackGatewayApp posts the manifest with generate_app_token and returns the xapp- token; Slack refusals and a missing token are errors', async () => {
    let sent: { url: string; auth: string; body: URLSearchParams } | undefined
    const ok: FetchLike = async (url, init) => {
      sent = { url, auth: String((init!.headers as Record<string, string>).Authorization), body: init!.body as URLSearchParams }
      return new Response(JSON.stringify({ ...CREATED, app_token: 'xapp-1-A0TEST-1-abc' }))
    }
    const r = await createSlackGatewayApp('xoxe.xoxp-cfg', 'MyBot', 'http://localhost:9/callback', ok)
    expect(r).toEqual({ ok: true, appId: 'A0TEST', appToken: 'xapp-1-A0TEST-1-abc', appUrl: 'https://api.slack.com/apps/A0TEST', clientId: '1', clientSecret: 'cs-fixture-7f3e9', installUrl: 'https://slack.com/oauth/v2/authorize?client_id=1&redirect_uri=http%3A%2F%2Flocalhost%3A9%2Fcallback' })
    expect(JSON.parse(sent!.body.get('manifest')!).oauth_config.redirect_urls).toEqual(['http://localhost:9/callback'])
    expect(sent!.url).toBe('https://slack.com/api/apps.manifest.create')
    expect(sent!.auth).toBe('Bearer xoxe.xoxp-cfg')
    expect(sent!.body.get('generate_app_token')).toBe('true')
    expect(JSON.parse(sent!.body.get('manifest')!).settings.socket_mode_enabled).toBe(true)

    const refused = await createSlackGatewayApp('bad', 'MyBot', 'http://localhost:9/callback', async () => new Response(JSON.stringify({ ok: false, error: 'invalid_auth' })))
    expect(refused).toEqual({ ok: false, error: 'Slack refused to create the app (invalid_auth)' })
    const noToken = await createSlackGatewayApp('xoxe.xoxp-cfg', 'MyBot', 'http://localhost:9/callback', async () => new Response(JSON.stringify({ ok: true, app_id: 'A0TEST' })))
    expect(noToken.ok).toBe(false)
    expect(await createSlackGatewayApp('t', 'MyBot', 'http://localhost:9/callback', async () => new Response('', { status: 503 })))
      .toEqual({ ok: false, error: 'Slack apps.manifest.create returned HTTP 503' })
    const down = await createSlackGatewayApp('t', 'MyBot', 'http://localhost:9/callback', async () => { throw new Error('boom') })
    expect(down).toEqual({ ok: false, error: 'could not reach Slack API (apps.manifest.create): boom' })
  })

  test('no output line carries a token or the client secret, and the DM guidance prints before the install runs', async () => {
    await withTempHome(async (home, workdir) => {
      let logsAtInstall: string[] = []
      const ref: { logs: string[] } = { logs: [] }
      const { io, logs, errors } = makeIO(home, 'slack', ['MyBot', 'xoxe.xoxp-cfg', 'xoxb-1', 'U0123456789', workdir], {
        fetch: async url => url.endsWith('/apps.manifest.create')
          ? new Response(JSON.stringify(CREATED))
          : url.endsWith('/auth.test')
            ? new Response(JSON.stringify({ ok: true, user: 'mybot', team: 'Acme' }))
            : new Response(JSON.stringify({ ok: true, url: 'wss://slack.test' })),
        installWatchdog: async () => { logsAtInstall = [...ref.logs] },
      })
      ref.logs = logs
      expect(await initPlatform('slack', {}, io)).toBe(0)
      expect(existsSync(join(home, '.claude', 'channels', 'slack', 'welcome-pending'))).toBe(true)
      const all = [...logs, ...errors].join('\n')
      for (const secret of ['xoxe.xoxp-cfg', 'xoxb-1', 'xapp-1', CREATED.credentials.client_secret]) expect(all).not.toContain(secret)
      expect(logsAtInstall.join('\n')).toContain('Once hydra starts, DM @mybot')
      expect(logsAtInstall.join('\n')).not.toContain('watchdog starts hydra on its own')
    })
  })

  test('slack flow with a configuration token creates the app and asks only for the bot token', async () => {
    await withTempHome(async (home, workdir) => {
      const { io, logs, askCalls } = makeIO(home, 'slack', ['MyBot', 'xoxe.xoxp-cfg', 'xoxb-1', 'U0123456789', workdir], {
        fetch: async url => url.endsWith('/apps.manifest.create')
          ? new Response(JSON.stringify(CREATED))
          : url.endsWith('/auth.test')
            ? new Response(JSON.stringify({ ok: true, user: 'mybot', team: 'Acme' }))
            : new Response(JSON.stringify({ ok: true, url: 'wss://slack.test' })),
      })
      expect(await initPlatform('slack', {}, io)).toBe(0)
      expect(readFileSync(join(home, '.claude', 'channels', 'slack', '.env'), 'utf8')).toContain('SLACK_APP_TOKEN=xapp-1\n')
      expect(logs.join('\n')).toContain('https://api.slack.com/apps/A0TEST')
      expect(askCalls.filter(c => c.secret).map(c => c.prompt).slice(1)).toEqual(['Bot token (xoxb-…): '])
    })
  })

  test('slack flow with a configuration token takes the operator from the token owner and skips pairing', async () => {
    await withTempHome(async (home, workdir) => {
      const { io, askCalls } = makeIO(home, 'slack', ['MyBot', 'xoxe.xoxp-cfg', 'xoxb-1', workdir], {
        fetch: async url => url.endsWith('/apps.manifest.create')
          ? new Response(JSON.stringify(CREATED))
          : url.endsWith('/auth.test')
            ? new Response(JSON.stringify({ ok: true, user: 'mybot', team: 'Acme', user_id: 'U0OWNER' }))
            : new Response(JSON.stringify({ ok: true, url: 'wss://slack.test' })),
      })
      expect(await initPlatform('slack', {}, io)).toBe(0)
      expect(readFileSync(join(home, '.claude', 'channels', 'slack', 'hydra.toml'), 'utf8')).toContain('slack:U0OWNER')
      expect(askCalls.some(c => c.prompt.startsWith('Your Slack member ID'))).toBe(false)
    })
  })

  test('slack flow with a configuration token installs through the local redirect and never asks for the bot token', async () => {
    await withTempHome(async (home, workdir) => {
      let exchanged: URLSearchParams | undefined
      const opened: string[] = []
      const { io, askCalls } = makeIO(home, 'slack', ['MyBot', 'xoxe.xoxp-cfg', workdir], {
        oauthListener: () => ({ redirectUrl: 'http://localhost:9/callback', state: 'S', waitForCode: async () => 'the-code', close: () => {} }),
        openUrl: u => { opened.push(u) },
        fetch: async (url, init) => {
          if (url.endsWith('/apps.manifest.create')) return new Response(JSON.stringify(CREATED))
          if (url.endsWith('/oauth.v2.access')) { exchanged = init!.body as URLSearchParams; return new Response(JSON.stringify({ ok: true, access_token: 'xoxb-from-oauth' })) }
          return url.endsWith('/auth.test')
            ? new Response(JSON.stringify({ ok: true, user: 'mybot', team: 'Acme', user_id: 'U0OWNER' }))
            : new Response(JSON.stringify({ ok: true, url: 'wss://slack.test' }))
        },
      })
      expect(await initPlatform('slack', {}, io)).toBe(0)
      expect(exchanged!.get('code')).toBe('the-code')
      expect(exchanged!.get('redirect_uri')).toBe('http://localhost:9/callback')
      expect(opened).toHaveLength(1)
      expect(new URL(opened[0]).searchParams.get('state')).toBe('S')
      expect(readFileSync(join(home, '.claude', 'channels', 'slack', '.env'), 'utf8')).toContain('SLACK_BOT_TOKEN=xoxb-from-oauth\n')
      expect(askCalls.some(c => c.prompt.startsWith('Bot token'))).toBe(false)
    })
  })

  test('--operator wins over the token owner, and a failed code exchange falls back to asking for the bot token', async () => {
    await withTempHome(async (home, workdir) => {
      const { io, askCalls, logs } = makeIO(home, 'slack', ['MyBot', 'xoxe.xoxp-cfg', 'xoxb-by-hand', workdir], {
        oauthListener: () => ({ redirectUrl: 'http://localhost:9/callback', state: 'S', waitForCode: async () => 'bad-code', close: () => {} }),
        fetch: async url => {
          if (url.endsWith('/apps.manifest.create')) return new Response(JSON.stringify(CREATED))
          if (url.endsWith('/oauth.v2.access')) return new Response(JSON.stringify({ ok: false, error: 'invalid_code' }))
          return url.endsWith('/auth.test')
            ? new Response(JSON.stringify({ ok: true, user: 'mybot', team: 'Acme', user_id: 'U0OWNER' }))
            : new Response(JSON.stringify({ ok: true, url: 'wss://slack.test' }))
        },
      })
      expect(await initPlatform('slack', { operator: 'U0FLAG' }, io)).toBe(0)
      expect(readFileSync(join(home, '.claude', 'channels', 'slack', 'hydra.toml'), 'utf8')).toContain('slack:U0FLAG')
      expect(askCalls.some(c => c.prompt.startsWith('Bot token'))).toBe(true)
      expect(logs.join('\n')).toContain('invalid_code')
    })
  })

  test('channelsEnabled is written only after .env and hydra.toml are', async () => {
    await withTempHome(async (home, workdir) => {
      const settings = join(home, 'managed-settings.json')
      let envPresentAtSudo: boolean | undefined
      const { io } = makeIO(home, 'slack', ['MyBot', '', 'xapp-1', 'xoxb-1', 'U0123456789', workdir, 'y'], {
        managedSettingsPath: settings,
        sudoWrite: () => { envPresentAtSudo = existsSync(join(home, '.claude', 'channels', 'slack', '.env')); return true },
        fetch: async url => url.endsWith('/auth.test')
          ? new Response(JSON.stringify({ ok: true, user: 'mybot', team: 'Acme' }))
          : new Response(JSON.stringify({ ok: true, url: 'wss://slack.test' })),
      })
      expect(await initPlatform('slack', {}, io)).toBe(0)
      expect(envPresentAtSudo).toBe(true)
    })
  })

  test('the install redirect listener answers only a request carrying its state, and reports a cancelled install as no code', async () => {
    const listener = startOAuthListener()
    try {
      expect((await fetch(`${listener.redirectUrl}?code=stray`)).status).toBe(404)
      expect((await fetch(`${listener.redirectUrl}?state=wrong&code=stray`)).status).toBe(404)
      const waiting = listener.waitForCode(5_000)
      expect((await fetch(`${listener.redirectUrl}?state=${listener.state}&code=real`)).status).toBe(200)
      expect(await waiting).toBe('real')
    } finally { listener.close() }
    const cancelled = startOAuthListener()
    try {
      const waiting = cancelled.waitForCode(5_000)
      await fetch(`${cancelled.redirectUrl}?state=${cancelled.state}&error=access_denied`)
      expect(await waiting).toBeNull()
    } finally { cancelled.close() }
  })

  test('a Slack HTTP error on the code exchange falls back to the bot-token prompt', async () => {
    const r = await exchangeSlackCode({ clientId: '1', clientSecret: 's' }, 'c', 'http://localhost:9/callback', async () => new Response('bad gateway', { status: 502 }))
    expect(r).toEqual({ ok: false, error: 'Slack oauth.v2.access returned HTTP 502' })
  })

  test('a failure after the app is created names the app so a re-run does not make a second one', async () => {
    await withTempHome(async home => {
      const { io, errors } = makeIO(home, 'slack', ['MyBot', 'xoxe.xoxp-cfg', 'xoxb-bad'], {
        fetch: async url => url.endsWith('/apps.manifest.create')
          ? new Response(JSON.stringify(CREATED))
          : new Response(JSON.stringify({ ok: false, error: 'invalid_auth' })),
      })
      expect(await initPlatform('slack', {}, io)).toBe(1)
      expect(errors.join('\n')).toContain('A0TEST')
      expect(errors.join('\n')).toContain('leave the app configuration token blank')
      expect(existsSync(join(home, '.claude', 'channels', 'slack', '.env'))).toBe(false)
    })
  })

  test('channelsEnabled is true only for an object whose channelsEnabled is true (preflight no longer passes on a stray "true")', () => {
    expect(channelsEnabled({ channelsEnabled: true })).toBe(true)
    expect(channelsEnabled({ channelsEnabled: false, other: true })).toBe(false)
    expect(channelsEnabled(null)).toBe(false)
  })

  test('init seeds the first-run state and says what it did, and says so when the work dir is a home folder', async () => {
    for (const [workFor, trusted] of [[(w: string) => w, true], [() => homedir(), false]] as const) {
      await withTempHome(async (home, workdir) => {
        const cfg = join(home, '.claude')
        mkdirSync(cfg, { recursive: true })
        const work = workFor(workdir)
        writeFileSync(join(cfg, '.claude.json'), JSON.stringify({ keep: 1, projects: { [workdir]: { other: true } } }))
        const { io, logs } = makeIO(home, 'slack', ['MyBot', 'xoxe.xoxp-cfg', work], {
          fetch: async url => url.endsWith('/apps.manifest.create') ? new Response(JSON.stringify(CREATED))
            : url.endsWith('/auth.test') ? new Response(JSON.stringify({ ok: true, user: 'mybot', team: 'Acme', user_id: 'U0OWNER' }))
            : url.endsWith('/oauth.v2.access') ? new Response(JSON.stringify({ ok: true, access_token: 'xoxb-1' }))
            : new Response(JSON.stringify({ ok: true, url: 'wss://slack.test' })),
          oauthListener: () => ({ redirectUrl: 'http://localhost:9/callback', state: 'S', waitForCode: async () => 'c', close: () => {} }),
        })
        expect(work === workdir || existsSync(work)).toBe(true)
        expect(await initPlatform('slack', {}, io)).toBe(0)
        const doc = JSON.parse(readFileSync(join(cfg, '.claude.json'), 'utf8'))
        expect(doc).toMatchObject({ keep: 1, hasCompletedOnboarding: true, bypassPermissionsModeAccepted: true })
        expect(JSON.parse(readFileSync(join(cfg, 'settings.json'), 'utf8')).skipDangerousModePermissionPrompt).toBe(true)
        if (trusted) expect(doc.projects[realpathSync(workdir)].hasTrustDialogAccepted).toBe(true)
        else expect(doc.projects[homedir()]).toBeUndefined()
        expect(logs.join('\n')).toContain(trusted ? 'and ' + work + ' trusted' : 'Main will ask once to trust')
      })
    }
  })

  test('seedByteConfig never trusts a home folder, and leaves a .claude.json that is not an object alone', () => {
    const dir = mkdtempSync(join(tmpdir(), 'hydra-seed-'))
    try {
      expect(seedByteConfig(dir, homedir())).toEqual({ wrote: true, trusted: false, settings: true })
      expect(JSON.parse(readFileSync(join(dir, '.claude.json'), 'utf8')).projects ?? {}).toEqual({})
      writeFileSync(join(dir, '.claude.json'), '[1]')
      expect(seedByteConfig(dir, '/tmp/work')).toEqual({ wrote: false, trusted: false, settings: true })
      expect(readFileSync(join(dir, '.claude.json'), 'utf8')).toBe('[1]')
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })

  // Guards: Claude reads the bypass-permissions acceptance only from settings.json, which also holds the operator's own settings
  // (marketplaces, hooks); losing a key, its mode, or a hand-edited file that does not parse would cost the operator more than the screen.
  test('seedByteConfig accepts the bypass screen in settings.json, keeping its other keys and mode, and leaves one that does not parse alone', () => {
    const dir = mkdtempSync(join(tmpdir(), 'hydra-seed-'))
    try {
      const settings = join(dir, 'settings.json')
      writeFileSync(settings, JSON.stringify({ hooks: { Stop: [] }, skipDangerousModePermissionPrompt: false }), { mode: 0o644 })
      expect(seedByteConfig(dir, '/tmp/work').settings).toBe(true)
      expect(JSON.parse(readFileSync(settings, 'utf8'))).toEqual({ hooks: { Stop: [] }, skipDangerousModePermissionPrompt: true })
      expect(statSync(settings).mode & 0o777).toBe(0o644)
      writeFileSync(settings, '')
      expect(seedByteConfig(dir, '/tmp/work').settings).toBe(true)
      writeFileSync(settings, '{ "hooks": ')
      expect(seedByteConfig(dir, '/tmp/work').settings).toBe(false)
      expect(readFileSync(settings, 'utf8')).toBe('{ "hooks": ')
      // A settings.json kept as a link (dotfiles) stays a link; its target takes the key.
      const target = join(dir, 'dotfile.json')
      writeFileSync(target, JSON.stringify({ theme: 'dark' }))
      rmSync(settings)
      symlinkSync(target, settings)
      expect(seedByteConfig(dir, '/tmp/work').settings).toBe(true)
      expect(lstatSync(settings).isSymbolicLink()).toBe(true)
      expect(JSON.parse(readFileSync(target, 'utf8'))).toEqual({ theme: 'dark', skipDangerousModePermissionPrompt: true })
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })

  // Guards: a fresh config dir knows only Claude's built-in plugin directory, so an install without the marketplace add first fails.
  test('installBridgePlugin adds the marketplace before it installs the plugin, into the given config dir', () => {
    const ran: string[] = []
    const ok = installBridgePlugin('/cfg', (argv, env) => { ran.push(`${env.CLAUDE_CONFIG_DIR} ${argv.join(' ')}`); return true })
    expect(ok).toBe(true)
    expect(ran).toEqual([
      '/cfg claude plugin marketplace add anthropics/claude-plugins-official',
      '/cfg claude plugin install discord@claude-plugins-official',
    ])
    // A failed add (offline, or the marketplace already there on a Claude whose repeat add exits non-zero) still installs; the install decides.
    ran.length = 0
    expect(installBridgePlugin('/cfg', (argv, env) => { ran.push(argv[2]); return argv[2] !== 'marketplace' })).toBe(true)
    expect(ran).toEqual(['marketplace', 'install'])
  })

  // Regression: both from-scratch personas stopped here (input ended at the sudo question), so the bridge plugin was never installed.
  test('a no, or input ending, at the sudo question says what that costs and still runs hydra install (which installs the bridge plugin)', async () => {
    for (const closed of [false, true]) await withTempHome(async (home, workdir) => {
      const managed = join(home, 'managed-settings.json')
      writeFileSync(managed, '{}')
      const answers = ['MyBot', 'xoxe.xoxp-cfg', workdir]
      let i = 0
      const { io, logs, installed } = makeIO(home, 'slack', [], {
        managedSettingsPath: managed,
        sudoWrite: () => { throw new Error('unexpected sudo') },
        ask: async prompt => {
          if (!prompt.includes('Turn on Claude channels')) return answers[i++] ?? ''
          if (closed) throw new InputClosedError()
          return 'n'
        },
        fetch: async url => url.endsWith('/apps.manifest.create') ? new Response(JSON.stringify(CREATED))
          : url.endsWith('/auth.test') ? new Response(JSON.stringify({ ok: true, user: 'mybot', team: 'Acme', user_id: 'U0OWNER' }))
          : url.endsWith('/oauth.v2.access') ? new Response(JSON.stringify({ ok: true, access_token: 'xoxb-1' }))
          : new Response(JSON.stringify({ ok: true, url: 'wss://slack.test' })),
        oauthListener: () => ({ redirectUrl: 'http://localhost:9/callback', state: 'S', waitForCode: async () => 'c', close: () => {} }),
      })
      expect(await initPlatform('slack', {}, io)).toBe(0)
      expect(logs.join('\n')).toContain('skipped: on a Team or Enterprise plan Claude drops the bot\'s messages without it')
      expect(installed).toHaveLength(1)
    })
  })

  // Regression: `hydra install` after an init that stopped early left the plugin missing; preflight only named it.
  test('ensureBridgePlugin installs the bridge plugin when no version of it is in the config dir, and leaves an installed one alone', () => {
    const dir = mkdtempSync(join(tmpdir(), 'hydra-plugin-'))
    try {
      const ran: string[] = []
      const run = (argv: readonly string[]) => { ran.push(argv.join(' ')); return true }
      ensureBridgePlugin(dir, () => {}, run)
      expect(ran.at(-1)).toBe('claude plugin install discord@claude-plugins-official')
      ran.length = 0
      mkdirSync(join(dir, 'plugins', 'cache', 'claude-plugins-official', 'discord', '0.0.6'), { recursive: true })
      ensureBridgePlugin(dir, () => {}, run)
      expect(ran).toEqual([])
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })

  test('piped input ending at the Codex question skips Codex and installs; a Ctrl-C there stops init', async () => {
   for (const ctrlC of [false, true]) await withTempHome(async (home, workdir) => {
      const answers = ['MyBot', 'xoxe.xoxp-cfg', workdir]
      let i = 0
      const { io, logs, installed } = makeIO(home, 'slack', [], {
        codexState: () => 'signed-out',
        ...(ctrlC ? { signal: AbortSignal.abort(new InputClosedError()) } : {}),
        ask: async prompt => { if (prompt.includes('Codex')) throw new InputClosedError(); return answers[i++] ?? '' },
        fetch: async url => url.endsWith('/apps.manifest.create') ? new Response(JSON.stringify(CREATED))
          : url.endsWith('/auth.test') ? new Response(JSON.stringify({ ok: true, user: 'mybot', team: 'Acme', user_id: 'U0OWNER' }))
          : url.endsWith('/oauth.v2.access') ? new Response(JSON.stringify({ ok: true, access_token: 'xoxb-1' }))
          : new Response(JSON.stringify({ ok: true, url: 'wss://slack.test' })),
        oauthListener: () => ({ redirectUrl: 'http://localhost:9/callback', state: 'S', waitForCode: async () => 'c', close: () => {} }),
      })
      expect(await initPlatform('slack', {}, io)).toBe(ctrlC ? 1 : 0)
      expect(logs.join('\n').includes('skipped: run `codex login`')).toBe(!ctrlC)
      expect(installed).toHaveLength(ctrlC ? 0 : 1)
    })
  })

  test('ensureClaudeSignedIn asks only when signed out, signs in on yes, and names the command on no or failure', async () => {
    await withTempHome(async home => {
      const dir = join(home, '.claude-slack')
      const logins: string[] = []
      const run = async (signedIn: boolean, answer: string, loginOk = true) => {
        const { io, logs, askCalls } = makeIO(home, 'slack', [answer], { claudeSignedIn: () => signedIn, claudeLogin: d => { logins.push(d); return loginOk } })
        await ensureClaudeSignedIn(io, dir)
        return { out: logs.join('\n'), asked: askCalls.length }
      }
      expect(await run(true, '')).toEqual({ out: '  ✓ Claude is signed in', asked: 0 })
      expect(logins).toEqual([])
      expect((await run(false, '')).out).toBe('  ✓ Claude is signed in')
      expect(logins).toEqual([dir])
      expect((await run(false, 'n')).out).toContain(`until you run CLAUDE_CONFIG_DIR='${dir}' claude auth login`)
      expect(logins).toHaveLength(1)
      expect((await run(false, 'y', false)).out).toContain('sign-in did not finish')
    })
  })

  test('ensureChannelsEnabled keeps other managed settings, skips when already on or declined, and does nothing off macOS', async () => {
    await withTempHome(async home => {
      const path = join(home, 'managed-settings.json')
      const writes: Array<[string, string]> = []
      const sudoWrite = (p: string, c: string) => { writes.push([p, c]); return true }

      writeFileSync(path, '{"other": 1}')
      const a = makeIO(home, 'slack', [''], { managedSettingsPath: path, sudoWrite })
      await ensureChannelsEnabled(a.io)
      expect(writes).toEqual([[path, '{\n  "other": 1,\n  "channelsEnabled": true\n}\n']])

      writes.length = 0
      writeFileSync(path, '{"channelsEnabled": true}')
      const on = makeIO(home, 'slack', [], { managedSettingsPath: path, sudoWrite })
      await ensureChannelsEnabled(on.io)
      expect(on.askCalls).toEqual([])

      writeFileSync(path, '{}')
      const no = makeIO(home, 'slack', ['n'], { managedSettingsPath: path, sudoWrite })
      await ensureChannelsEnabled(no.io)
      const bad = makeIO(home, 'slack', [], { managedSettingsPath: path + '.x', sudoWrite })
      writeFileSync(path + '.x', 'not json')
      await ensureChannelsEnabled(bad.io)
      await ensureChannelsEnabled(makeIO(home, 'slack', []).io)
      expect(writes).toEqual([])
    })
  })

  test('slack flow rejects nonexistent, newline, or single-quote workdir / configDir without writing .env or hydra.toml', async () => {
    const okSlack: FetchLike = async url => url.endsWith('/auth.test')
      ? new Response(JSON.stringify({ ok: true, user: 'mybot', team: 'Acme' }))
      : new Response(JSON.stringify({ ok: true, url: 'wss://slack.test' }))
    await withTempHome(async home => {
      const { io, errors, installed } = makeIO(home, 'slack', ['MyBot', '', 'xapp-1', 'xoxb-1', 'U0123456789', join(home, 'missing-dir')], { fetch: okSlack })
      expect(await initPlatform('slack', {}, io)).toBe(1)
      expect(errors.join('\n')).toContain('does not exist')
      expect(installed).toEqual([])
      expect(() => statSync(join(home, '.claude', 'channels', 'slack', '.env'))).toThrow()
    })
    await withTempHome(async home => {
      const { io, errors } = makeIO(home, 'slack', ['MyBot', '', 'xapp-1', 'xoxb-1', 'U0123456789', '/tmp/a\nSLACK_BOT_TOKEN=evil'], { fetch: okSlack })
      expect(await initPlatform('slack', {}, io)).toBe(1)
      expect(errors.join('\n')).toContain('single-line')
      expect(() => statSync(join(home, '.claude', 'channels', 'slack', '.env'))).toThrow()
    })
    await withTempHome(async home => {
      const { io, errors } = makeIO(home, 'slack', ['MyBot', '', 'xapp-1', 'xoxb-1', 'U0123456789', "/tmp/O'Reilly"], { fetch: okSlack })
      expect(await initPlatform('slack', {}, io)).toBe(1)
      expect(errors.join('\n')).toContain('without single quotes')
      expect(() => statSync(join(home, '.claude', 'channels', 'slack', '.env'))).toThrow()
    })
    await withTempHome(async home => {
      const { io, errors } = makeIO(home, 'slack', [], { fetch: okSlack })
      expect(await initPlatform('slack', { configDir: "/tmp/O'Reilly" }, io)).toBe(1)
      expect(errors.join('\n')).toContain('without single quotes')
    })
  })

  test('CLI wiring rejects invalid platform, --state-dir, duplicate flags, prototype keys, and flag-like option values', () => {
    const cli = join(import.meta.dir, '..', 'hydra.ts')
    const badPlat = Bun.spawnSync(['bun', cli, 'init', 'teams'], { timeout: 10_000 })
    expect(badPlat.exitCode).toBe(1)
    expect(badPlat.stderr.toString()).toContain('platform must be discord or slack')

    const badDir = Bun.spawnSync(['bun', cli, '--state-dir', '/tmp/s', 'init', 'discord'], { timeout: 10_000 })
    expect(badDir.exitCode).toBe(1)
    expect(badDir.stderr.toString()).toContain('--state-dir cannot apply')

    const badDaemon = Bun.spawnSync(['bun', cli, '--daemon', 'foo', 'init', 'discord'], { timeout: 10_000 })
    expect(badDaemon.exitCode).toBe(1)
    expect(badDaemon.stderr.toString()).toContain('--daemon cannot apply')

    const dup = Bun.spawnSync(['bun', cli, 'init', 'discord', '--operator', '111', '--operator', '222'], { timeout: 10_000 })
    expect(dup.exitCode).toBe(1)
    expect(dup.stderr.toString()).toContain('may only be given once')

    const protoKey = Bun.spawnSync(['bun', cli, 'init', 'discord', 'constructor', 'x'], { timeout: 10_000 })
    expect(protoKey.exitCode).toBe(1)
    expect(protoKey.stderr.toString()).toContain('unknown option "constructor"')

    const flagVal = Bun.spawnSync(['bun', cli, 'init', 'discord', '--cwd', '--operator'], { timeout: 10_000 })
    expect(flagVal.exitCode).toBe(1)
    expect(flagVal.stderr.toString()).toContain('--cwd requires a value')
  })

  test('init without a platform never consumes piped input as a platform', async () => {
    await withTempHome(async home => {
      for (const args of [[], ['--name', 'x']]) {
        const r = Bun.spawnSync([process.execPath, join(import.meta.dir, '..', 'hydra.ts'), 'init', ...args], {
          stdin: new TextEncoder().encode('slack\n'),
          env: { ...process.env, HOME: home, TMUX_TMPDIR: home },
          timeout: 10_000,
        })
        expect(r.exitCode).toBe(1)
        expect(r.stdout.toString()).not.toContain('Chat platform')
        expect(r.stderr.toString()).toContain('platform must be discord or slack')
      }
    })
  })

  // Drive readline on a real terminal. Stop at the first wizard question without supplying credentials.
  async function initOnTerminal(home: string, args: readonly string[], answer = '\x04'): Promise<string> {
    let output = ''
    let stopped = false
    const child = Bun.spawn([process.execPath, join(import.meta.dir, '..', 'hydra.ts'), 'init', ...args], {
      env: { ...process.env, HOME: home, TMUX_TMPDIR: home },
      timeout: 3000,
      terminal: {
        data(term, bytes) {
          output += Buffer.from(bytes).toString()
          if (answer && output.includes('Chat platform')) {
            term.write(answer)
            answer = ''
          }
          if (!stopped && (output.includes('App configuration token') || output.includes('Discord bot token') || output.includes('[y/N]'))) {
            term.write('\x04')
            stopped = true
          }
        },
      },
    })
    try {
      expect(await child.exited).toBe(1)
      return output
    } finally {
      child.terminal?.close()
    }
  }

  test('init prompts for a missing platform, preserves flags, and skips the prompt for an explicit platform', async () => {
    await withTempHome(async home => {
      expect(await initOnTerminal(home, [], '  DISCORD  \r')).toContain('Discord bot token')
      const slack = await initOnTerminal(home, ['--name', 'x'], 'slack\r')
      expect(slack).toContain('App configuration token')
      expect(slack).not.toContain('Bot name')
      const discord = await initOnTerminal(home, ['discord', '--name', 'x'])
      expect(discord).not.toContain('Chat platform')
      expect(discord).toContain('Discord bot token')
    })
  })

  test('init rejects Ctrl-D and an invalid platform answer', async () => {
    await withTempHome(async home => {
      for (const answer of ['\x04', 'teams\r']) {
        const output = await initOnTerminal(home, [], answer)
        expect(output).toContain('Chat platform')
        expect(output).toContain('platform must be discord or slack')
      }
    })
  })

  test('saved settings prompt follows platform selection and never treats piped input as consent', async () => {
    await withTempHome(async home => {
      saveSettings(home, 'slack')
      const output = await initOnTerminal(home, [], 'slack\r')
      expect(output).toContain('[y/N]')
      expect(output).not.toContain('Bot name')
      expect(output).not.toContain('xoxb-saved')

      const piped = Bun.spawnSync([process.execPath, join(import.meta.dir, '..', 'hydra.ts'), 'init', 'slack'], {
        stdin: new TextEncoder().encode('yes\n'),
        env: { ...process.env, HOME: home, TMUX_TMPDIR: home },
        timeout: 10_000,
      })
      expect(piped.exitCode).toBe(1)
      expect(piped.stdout.toString()).not.toContain('[y/N]')
      expect(piped.stderr.toString()).toContain('install slack')
    })
  })

  test('init rejects invalid arguments before asking for a platform', async () => {
    await withTempHome(async home => {
      for (const [args, message] of [
        [['--operator', 'U1', 'slack'], 'unknown option "slack"'],
        [['--name'], '--name requires a value'],
        [['--state-dir', home], '--state-dir cannot apply'],
        [['--daemon', 'foo'], '--daemon cannot apply'],
      ] as const) {
        const output = await initOnTerminal(home, args)
        expect(output).not.toContain('Chat platform')
        expect(output).toContain(message)
      }
    })
  })

  test('exits non-zero without writing anything when stdin hits EOF (no TTY) and queues piped multi-line answers', async () => {
    await withTempHome(async home => {
      const cli = join(import.meta.dir, '..', 'hydra.ts')
      const { HYDRA_STATE_DIR: _a, DISCORD_STATE_DIR: _b, ...baseEnv } = process.env
      const r = Bun.spawnSync(['bun', cli, 'init', 'discord'], {
        stdin: new Uint8Array(),
        env: { ...baseEnv, HOME: home, TMUX_TMPDIR: home },
        timeout: 10_000,
      })
      expect(r.exitCode).toBe(1)
      expect(r.stdout.toString()).toEndWith('\n')
      expect(r.stderr.toString()).toContain('input closed before setup finished')
      expect(() => statSync(join(home, '.claude', 'channels', 'discord', '.env'))).toThrow()

      // Piped multi-line answers must all be read in order AND reach the network step (piped EOF must not abort fetch).
      const piped = Bun.spawnSync(['bun', cli, 'init', 'slack'], {
        stdin: new TextEncoder().encode('Hydra\n\nxapp-1-AAA\nxoxb-111\n'),
        env: { ...baseEnv, HOME: home, TMUX_TMPDIR: home, HTTPS_PROXY: 'http://127.0.0.1:1', https_proxy: 'http://127.0.0.1:1' },
        timeout: 10_000,
      })
      expect(piped.exitCode).toBe(1)
      expect(piped.stdout.toString()).toContain('Verifying Slack tokens...')
      expect(piped.stderr.toString()).toContain('could not reach Slack API')
      expect(piped.stderr.toString()).not.toContain('input closed')
    })
  })

  test('refuses to overwrite a file created during the prompt window and rolls back .env if hydra.toml already exists', async () => {
    await withTempHome(async (home, workdir) => {
      const dir = join(home, '.claude', 'channels', 'discord')
      let step = 0
      const { io, errors } = makeIO(home, 'discord', [], {
        ask: async () => {
          step++
          if (step === 1) return 'tok-1'
          if (step === 2) return ''
          if (step === 3) return '123456789012345678'
          // Race: hydra.toml appears right before final write
          mkdirSync(dir, { recursive: true })
          writeFileSync(join(dir, 'hydra.toml'), 'raced\n')
          return workdir
        },
        fetch: async () => new Response(JSON.stringify({ id: '555666777', bot: { username: 'Byte' } })),
      })
      expect(await initPlatform('discord', {}, io)).toBe(1)
      expect(errors.join('\n')).toContain('rolled back')
      expect(readFileSync(join(dir, 'hydra.toml'), 'utf8')).toBe('raced\n')
      expect(() => statSync(join(dir, '.env'))).toThrow()
    })
  })

  test('slack flow without a configuration token needs a real member ID', async () => {
    await withTempHome(async (home, workdir) => {
      const { io, errors } = makeIO(home, 'slack', ['MyBot', '', 'xapp-1', 'xoxb-1', 'nope', workdir], {
        fetch: async url => url.endsWith('/auth.test')
          ? new Response(JSON.stringify({ ok: true, user: 'mybot', team: 'Acme' }))
          : new Response(JSON.stringify({ ok: true, url: 'wss://slack.test' })),
      })
      expect(await initPlatform('slack', {}, io)).toBe(1)
      expect(errors.join('\n')).toContain('hydra.toml would not load')
    })
  })

  test('aborting io.signal (Ctrl-C) cancels an in-flight network/pairing wait immediately and writes nothing even when --cwd is set', async () => {
    await withTempHome(async (home, workdir) => {
      const ac = new AbortController()
      const sock = new FakeSocket()
      const { io, errors } = makeIO(home, 'discord', ['tok-1', '', ''], {
        signal: ac.signal,
        fetch: async () => new Response(JSON.stringify({ id: '555666777', bot: { username: 'Byte' } })),
        createSocket: () => {
          setTimeout(() => ac.abort(), 10)
          return sock
        },
      })
      expect(await initPlatform('discord', { cwd: workdir }, io)).toBe(1)
      expect(sock.closed).toBe(true)
      expect(errors.join('\n')).toContain('input closed before setup finished')
      expect(() => statSync(join(home, '.claude', 'channels', 'discord', '.env'))).toThrow()
    })

    // Already-aborted AbortSignal passed directly to exported pairing functions must resolve cleanly (no TDZ error).
    const preAborted = AbortSignal.abort()
    expect(await pairDiscordOperator('tok', '123456', { signal: preAborted })).toEqual({ ok: false, error: 'input closed before setup finished' })
  })
})
