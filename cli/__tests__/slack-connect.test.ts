import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { loadHydraConfig } from '../../config/load.js'
import { systemEnv } from '../../infra/load-env.js'
import { dayFile } from '../../shared/events.js'
import { RESERVED_SESSION_NAMES } from '../../shared/session-catalog.js'
import type { FetchLike } from '../init-http.js'
import type { OAuthListener } from '../init-slack.js'
import {
  CONNECTOR_APP_VAR,
  CONNECTOR_BOT_VAR,
  addOperatorSlackAddress,
  slackConnect,
  upsertEnvVars,
  type SlackConnectIO,
} from '../slack-connect.js'

const dirs: string[] = []
afterEach(() => { while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true }) })

function makeStateDir(toml: string, env?: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'hydra-slack-connect-'))
  dirs.push(dir)
  writeFileSync(join(dir, 'hydra.toml'), toml, { mode: 0o600 })
  if (env !== undefined) writeFileSync(join(dir, '.env'), env, { mode: 0o600 })
  return dir
}

const WEB_TOML = [
  'operator = "operator"',
  '',
  '[people.operator]',
  'addresses = ["web:sam"]',
  '',
].join('\n')

const CONFIG_TOKEN = 'xoxe.xoxp-secret-config-token-999'
const APP_TOKEN = 'xapp-1-A0CONN-secret-app-token-888'
const BOT_TOKEN = 'xoxb-secret-bot-token-777'
const CLIENT_SECRET = 'cs-secret-client-666'

function makeIO(
  stateDir: string,
  answers: string[],
  fetchFn: FetchLike,
  overrides: Partial<SlackConnectIO> = {},
) {
  const logs: string[] = []
  const errors: string[] = []
  const opened: string[] = []
  let restarted = 0
  let closed = false
  let i = 0
  const listener: OAuthListener = {
    redirectUrl: 'http://localhost:9999/callback',
    state: 'st-1',
    waitForCode: async () => 'oauth-code-123',
    close: () => {},
  }
  const io: SlackConnectIO = {
    ask: async () => answers[i++] ?? '',
    close: () => { closed = true },
    log: line => logs.push(line),
    error: line => errors.push(line),
    fetch: fetchFn,
    oauthListener: () => listener,
    openUrl: url => opened.push(url),
    stateDir,
    platform: 'web',
    configDir: '/tmp/claude-cfg',
    sockPath: join(stateDir, 'daemon.sock'),
    daemonLog: join(stateDir, 'daemon.log'),
    daemonRunning: () => true,
    workingSessions: async () => 0,
    restartRefused: async () => undefined,
    restart: async () => { restarted++ },
    defaultAppUp: async () => true,
    installWaitMs: 50,
    tagWaitMs: 100,
    replyWaitMs: 100,
    pollMs: 5,
    daemonUpWaitMs: 50,
    sleep: async () => {},
    ...overrides,
  }
  const allText = () => [...logs, ...errors].join('\n')
  return { io, logs, errors, opened, allText, getRestarted: () => restarted, isClosed: () => closed }
}

function slackFetch(opts: {
  create?: (body: URLSearchParams) => Response
  exchange?: () => Response
  authTest?: (auth: string) => Response
  connectionsOpen?: () => Response
  channelInfo?: () => Response
  replies?: () => Response
} = {}): FetchLike {
  return async (url, init) => {
    const auth = String((init?.headers as Record<string, string> | undefined)?.Authorization ?? '')
    if (url === 'https://slack.com/api/apps.manifest.create') {
      if (opts.create) return opts.create(init!.body as URLSearchParams)
      return new Response(JSON.stringify({
        ok: true,
        app_id: 'A0CONN',
        app_token: APP_TOKEN,
        oauth_authorize_url: 'https://slack.com/oauth/v2/authorize?client_id=1',
        credentials: { client_id: '1', client_secret: CLIENT_SECRET },
      }))
    }
    if (url === 'https://slack.com/api/oauth.v2.access') {
      if (opts.exchange) return opts.exchange()
      return new Response(JSON.stringify({ ok: true, access_token: BOT_TOKEN }))
    }
    if (url === 'https://slack.com/api/auth.test') {
      if (opts.authTest) return opts.authTest(auth)
      if (auth === `Bearer ${CONFIG_TOKEN}`) return new Response(JSON.stringify({ ok: true, user_id: 'U0123ABCDEF' }))
      return new Response(JSON.stringify({ ok: true, user: 'hydra', user_id: 'U0BOT0001', team: 'Acme' }))
    }
    if (url === 'https://slack.com/api/apps.connections.open') {
      if (opts.connectionsOpen) return opts.connectionsOpen()
      return new Response(JSON.stringify({ ok: true, url: 'wss://slack.example/socket' }))
    }
    if (url.startsWith('https://slack.com/api/conversations.info')) {
      if (opts.channelInfo) return opts.channelInfo()
      return new Response(JSON.stringify({ ok: true, channel: { name: 'general' } }))
    }
    if (url.startsWith('https://slack.com/api/conversations.replies')) {
      if (opts.replies) return opts.replies()
      return new Response(JSON.stringify({ ok: true, messages: [{ ts: '1700000002.000000', user: 'U0BOT0001', text: 'hi!' }] }))
    }
    throw new Error(`unexpected fetch: ${url}`)
  }
}

describe('hydra slack connect helpers', () => {
  test('upsertEnvVars updates existing lines (including export), keeps comments, and appends missing keys', () => {
    const input = '# comment\nSPAWN_CWD=\'/work\'\nexport CONNECTOR_SLACK_BOT_TOKEN=old\n'
    const out = upsertEnvVars(input, { [CONNECTOR_BOT_VAR]: 'new-bot', [CONNECTOR_APP_VAR]: 'new-app' })
    expect(out).toBe(`# comment\nSPAWN_CWD='/work'\nexport ${CONNECTOR_BOT_VAR}=new-bot\n${CONNECTOR_APP_VAR}=new-app\n`)
  })

  test('addOperatorSlackAddress handles single-line, trailing-comma, and multi-line arrays', () => {
    const single = addOperatorSlackAddress(WEB_TOML, 'operator', 'slack:U0123ABCDEF')
    expect(single).toContain('addresses = ["web:sam", "slack:U0123ABCDEF"]')

    const trailing = addOperatorSlackAddress('operator = "op"\n[people.op]\naddresses = ["web:sam",]\n', 'op', 'slack:U0123ABCDEF')
    expect(trailing).toContain('addresses = ["web:sam", "slack:U0123ABCDEF"]')

    const multi = addOperatorSlackAddress('operator = "op"\n[people.op]\naddresses = [\n  "web:sam",\n]\n', 'op', 'slack:U0123ABCDEF')
    expect(typeof multi).toBe('string')
    expect(multi as string).toContain('"slack:U0123ABCDEF"')
    const loaded = loadHydraConfig(multi as string, systemEnv(RESERVED_SESSION_NAMES, '/s', 'web', '/c'))
    expect(loaded.ok).toBe(true)
  })
})

describe('hydra slack connect', () => {
  test('full flow: creates app from connector manifest, backs up and writes .env (0600) and hydra.toml before Connected, restarts, waits for tag and reply, and never leaks any secret', async () => {
    const dir = makeStateDir(WEB_TOML, "SPAWN_CWD='/work'\n")
    let sentManifest: any
    let nowVal = 1_700_000_000_000
    let wroteTagEvent = false
    const h = makeIO(
      dir,
      ['', CONFIG_TOKEN, ''], // default app name, config token, Enter = restart now
      slackFetch({
        create: body => {
          sentManifest = JSON.parse(body.get('manifest')!)
          expect(body.get('generate_app_token')).toBe('true')
          return new Response(JSON.stringify({
            ok: true,
            app_id: 'A0CONN',
            app_token: APP_TOKEN,
            oauth_authorize_url: 'https://slack.com/oauth/v2/authorize?client_id=1',
            credentials: { client_id: '1', client_secret: CLIENT_SECRET },
          }))
        },
        replies: () => new Response(JSON.stringify({ ok: true, messages: [{ ts: '1700000002.000000', user: 'U0BOT0001', text: 'hello' }] })),
      }),
      {
        now: () => nowVal,
        tagWaitMs: 5_000,
        replyWaitMs: 120_000,
        sleep: async () => {
          if (!wroteTagEvent) {
            wroteTagEvent = true
            nowVal += 500
            const evFile = dayFile(dir, nowVal)
            mkdirSync(join(dir, 'events'), { recursive: true })
            writeFileSync(evFile, JSON.stringify({
              ts: new Date(nowVal).toISOString(),
              kind: 'route',
              app: 'default',
              conversation: 'slack:C0GEN:1700000000.000000',
              tagged: true,
              via: 'router',
              to: 'main',
            }) + '\n')
          } else {
            nowVal += 50
          }
        },
      },
    )

    const code = await slackConnect({ daemonName: 'web' }, h.io)
    expect(code).toBe(0)
    expect(h.getRestarted()).toBe(1)
    expect(h.opened[0]).toBe('https://api.slack.com/apps')
    expect(h.opened[1]).toContain('https://slack.com/oauth/v2/authorize')

    // Connector manifest (no gateway-only app_home home_tab_enabled/interactivity).
    expect(sentManifest.features.app_home.home_tab_enabled).toBeUndefined()
    expect(sentManifest.features.app_home.messages_tab_read_only_enabled).toBe(false)
    expect(sentManifest.display_information.name).toBe('hydra')
    expect(sentManifest.oauth_config.redirect_urls).toEqual(['http://localhost:9999/callback'])

    // `.env` mode 0600, backup kept, config token never persisted anywhere.
    const envPath = join(dir, '.env')
    expect(statSync(envPath).mode & 0o777).toBe(0o600)
    const envText = readFileSync(envPath, 'utf8')
    expect(envText).toContain(`${CONNECTOR_BOT_VAR}=${BOT_TOKEN}`)
    expect(envText).toContain(`${CONNECTOR_APP_VAR}=${APP_TOKEN}`)
    expect(envText).not.toContain(CONFIG_TOKEN)
    expect(readFileSync(join(dir, '.env.bak'), 'utf8')).toBe("SPAWN_CWD='/work'\n")
    expect(statSync(join(dir, '.env.bak')).mode & 0o777).toBe(0o600)

    // `hydra.toml` backup kept, operator has slack address, [slack.apps.default] has router = "main".
    const tomlText = readFileSync(join(dir, 'hydra.toml'), 'utf8')
    expect(tomlText).toContain('"slack:U0123ABCDEF"')
    expect(tomlText).toContain('router = "main"')
    expect(tomlText).toContain('display_name = "hydra"')
    expect(readFileSync(join(dir, 'hydra.toml.bak'), 'utf8')).toBe(WEB_TOML)

    // Step 9 messages arrived in order and no secret ever appeared on screen or error.
    const out = h.allText()
    expect(out).toContain('Backed up and wrote')
    expect(out).toContain('✓ Connected to Acme as @hydra (you are slack:U0123ABCDEF).')
    expect(out.indexOf('Backed up and wrote')).toBeLessThan(out.indexOf('✓ Connected to Acme'))
    expect(out).toContain('✓ Heard your tag in #general.')
    expect(out).toContain('✓ main answered in the thread.')
    for (const secret of [CONFIG_TOKEN, APP_TOKEN, BOT_TOKEN, CLIENT_SECRET]) {
      expect(out).not.toContain(secret)
    }
  })

  test('saves xapp- immediately even if OAuth fails/times out, leaves hydra.toml untouched, and resumes on next run without creating a second app', async () => {
    const dir = makeStateDir(WEB_TOML, '')
    const h1 = makeIO(
      dir,
      ['mybot', CONFIG_TOKEN, ''], // Enter = stop when no bot token came back
      slackFetch(),
      {
        oauthListener: () => ({
          redirectUrl: 'http://localhost:9999/callback',
          state: 'st-1',
          waitForCode: async () => null,
          close: () => {},
        }),
      },
    )
    expect(await slackConnect({ daemonName: 'web' }, h1.io)).toBe(1)
    expect(readFileSync(join(dir, '.env'), 'utf8')).toContain(`${CONNECTOR_APP_VAR}=${APP_TOKEN}`)
    expect(readFileSync(join(dir, 'hydra.toml'), 'utf8')).toBe(WEB_TOML)
    expect(h1.allText()).toContain('A0CONN')
    expect(h1.allText()).not.toContain(APP_TOKEN)

    // Second run resumes using saved xapp- without calling apps.manifest.create.
    let createCalls = 0
    const h2 = makeIO(
      dir,
      [BOT_TOKEN, 'U0123ABCDEF', 'n'],
      slackFetch({
        create: () => { createCalls++; return new Response('', { status: 500 }) },
      }),
    )
    expect(await slackConnect({ daemonName: 'web' }, h2.io)).toBe(0)
    expect(createCalls).toBe(0)
    expect(readFileSync(join(dir, '.env'), 'utf8')).toContain(`${CONNECTOR_BOT_VAR}=${BOT_TOKEN}`)
    expect(readFileSync(join(dir, 'hydra.toml'), 'utf8')).toContain('router = "main"')
    expect(h2.allText()).not.toContain(BOT_TOKEN)
    expect(h2.allText()).not.toContain(APP_TOKEN)
  })

  test('refuses when [slack.apps.default] is already declared with another setup and changes nothing', async () => {
    const toml = `${WEB_TOML}\n[slack.apps.default]\nbot_token_env = "OTHER_BOT"\nsocket_token_env = "OTHER_APP"\n`
    const dir = makeStateDir(toml, "SPAWN_CWD='/work'\n")
    const h = makeIO(dir, [], slackFetch())
    expect(await slackConnect({ daemonName: 'web' }, h.io)).toBe(1)
    expect(h.allText()).toContain('already declared')
    expect(readFileSync(join(dir, 'hydra.toml'), 'utf8')).toBe(toml)
    expect(existsSync(join(dir, '.env.bak'))).toBe(false)
    expect(existsSync(join(dir, 'hydra.toml.bak'))).toBe(false)
  })

  test('admin approval refusal during app creation says so plainly and changes nothing', async () => {
    const dir = makeStateDir(WEB_TOML, "SPAWN_CWD='/work'\n")
    const h = makeIO(
      dir,
      ['', CONFIG_TOKEN],
      slackFetch({
        create: () => new Response(JSON.stringify({ ok: false, error: 'restricted_action' })),
      }),
    )
    expect(await slackConnect({ daemonName: 'web' }, h.io)).toBe(1)
    expect(h.allText()).toContain('workspace admin')
    expect(readFileSync(join(dir, '.env'), 'utf8')).toBe("SPAWN_CWD='/work'\n")
    expect(readFileSync(join(dir, 'hydra.toml'), 'utf8')).toBe(WEB_TOML)
    expect(h.allText()).not.toContain(CONFIG_TOKEN)
  })

  test('running twice when fully configured checks both keys and reports already connected', async () => {
    const toml = `${WEB_TOML.replace('["web:sam"]', '["web:sam", "slack:U0123ABCDEF"]')}\n[slack.apps.default]\nbot_token_env = "${CONNECTOR_BOT_VAR}"\nsocket_token_env = "${CONNECTOR_APP_VAR}"\ndisplay_name = "hydra"\nrouter = "main"\n`
    const env = `${CONNECTOR_BOT_VAR}=${BOT_TOKEN}\n${CONNECTOR_APP_VAR}=${APP_TOKEN}\n`
    const dir = makeStateDir(toml, env)
    const h = makeIO(dir, [], slackFetch())
    expect(await slackConnect({ daemonName: 'web' }, h.io)).toBe(0)
    expect(h.allText()).toContain('✓ Already connected to Acme as @hydra')
    expect(h.getRestarted()).toBe(0)
    expect(h.allText()).not.toContain(BOT_TOKEN)
    expect(h.allText()).not.toContain(APP_TOKEN)
  })

  test('restart refusal (running review) passes refusal words through and does not restart; working session count is named in prompt', async () => {
    const dir = makeStateDir(WEB_TOML, '')
    let seenPrompt = ''
    const h = makeIO(
      dir,
      ['', CONFIG_TOKEN, ''],
      slackFetch(),
      {
        workingSessions: async () => 2,
        ask: async prompt => {
          if (prompt.includes('Restart hydra now')) { seenPrompt = prompt; return '' }
          if (prompt.includes('App name')) return ''
          if (prompt.includes('configuration token')) return CONFIG_TOKEN
          return ''
        },
        restartRefused: async () => 'refusing to restart: a review run is in progress.',
      },
    )
    expect(await slackConnect({ daemonName: 'web' }, h.io)).toBe(1)
    expect(seenPrompt).toContain('2 working sessions keep running')
    expect(h.allText()).toContain('refusing to restart: a review run is in progress.')
    expect(h.getRestarted()).toBe(0)
  })

  test('no answer in 2 minutes prints where to look and exits 1', async () => {
    const dir = makeStateDir(WEB_TOML, '')
    let nowVal = 1_700_000_000_000
    let wroteTagEvent = false
    const h = makeIO(
      dir,
      ['', CONFIG_TOKEN, ''],
      slackFetch({
        replies: () => new Response(JSON.stringify({ ok: true, messages: [] })),
      }),
      {
        now: () => nowVal,
        tagWaitMs: 5_000,
        replyWaitMs: 120_000,
        sleep: async () => {
          if (!wroteTagEvent) {
            wroteTagEvent = true
            nowVal += 500
            mkdirSync(join(dir, 'events'), { recursive: true })
            writeFileSync(dayFile(dir, nowVal), JSON.stringify({
              ts: new Date(nowVal).toISOString(),
              kind: 'route',
              app: 'default',
              conversation: 'slack:C0GEN:1700000000.000000',
              tagged: true,
              via: 'router',
              to: 'main',
            }) + '\n')
          } else {
            nowVal += 60_000
          }
        },
      },
    )
    expect(await slackConnect({ daemonName: 'web' }, h.io)).toBe(1)
    expect(h.allText()).toContain('✓ Heard your tag in #general.')
    expect(h.allText()).toContain('No answer arrived in 2 minutes.')
    expect(h.allText()).toContain('hydra --daemon web health')
  })

  test('redacts tokens even when Slack echoes a secret in an error message', async () => {
    const dir = makeStateDir(WEB_TOML, '')
    const h = makeIO(
      dir,
      ['', CONFIG_TOKEN],
      slackFetch({
        create: () => new Response(JSON.stringify({ ok: false, error: `bad ${CONFIG_TOKEN} and xoxb-leaked-999` })),
      }),
    )
    expect(await slackConnect({ daemonName: 'web' }, h.io)).toBe(1)
    expect(h.allText()).not.toContain(CONFIG_TOKEN)
    expect(h.allText()).not.toContain('xoxb-leaked-999')
    expect(h.allText()).toContain('[redacted]')
  })

  test('manual fallback (Enter at config token prompt) uses connector manifest link and hidden prompts', async () => {
    const dir = makeStateDir(WEB_TOML, '')
    const h = makeIO(
      dir,
      ['', '', APP_TOKEN, BOT_TOKEN, 'U0123ABCDEF', 'n'],
      slackFetch(),
    )
    expect(await slackConnect({ daemonName: 'web' }, h.io)).toBe(0)
    expect(h.allText()).toContain('https://api.slack.com/apps?new_app=1&manifest_yaml=')
    expect(readFileSync(join(dir, '.env'), 'utf8')).toContain(`${CONNECTOR_BOT_VAR}=${BOT_TOKEN}`)
    expect(readFileSync(join(dir, 'hydra.toml'), 'utf8')).toContain('router = "main"')
    expect(h.allText()).not.toContain(BOT_TOKEN)
    expect(h.allText()).not.toContain(APP_TOKEN)
  })
})
