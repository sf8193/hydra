import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { dayFile } from '../../shared/events.js'
import type { FetchLike } from '../init-http.js'
import type { OAuthListener } from '../init-slack.js'
import {
  CONNECTOR_APP_VAR,
  CONNECTOR_BOT_VAR,
  addOperatorSlackAddress,
  countLiveSessions,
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

const WEB_TOML = 'operator = "operator"\n\n[people.operator]\naddresses = ["web:sam"]\n'
const CONFIG_TOKEN = 'xoxe.xoxp-secret-config-token-999'
const APP_TOKEN = 'xapp-1-A0CONN-secret-app-token-888'
const BOT_TOKEN = 'xoxb-secret-bot-token-777'
const CLIENT_SECRET = 'cs-secret-client-666'

function makeIO(stateDir: string, answers: string[], fetchFn: FetchLike, overrides: Partial<SlackConnectIO> = {}) {
  const logs: string[] = []
  const errors: string[] = []
  const opened: string[] = []
  let restarted = 0
  let i = 0
  const listener: OAuthListener = {
    redirectUrl: 'http://localhost:9999/callback',
    state: 'st-1',
    waitForCode: async () => 'oauth-code-123',
    close: () => {},
  }
  const io: SlackConnectIO = {
    ask: async () => answers[i++] ?? '',
    close: () => {},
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
    liveSessions: async () => 0,
    restartRefused: async () => undefined,
    restart: async () => { restarted++ },
    defaultAppUp: async () => true,
    installWaitMs: 50,
    tagWaitMs: 5_000,
    replyWaitMs: 120_000,
    pollMs: 5,
    daemonUpWaitMs: 50,
    sleep: async () => {},
    ...overrides,
  }
  return { io, opened, allText: () => [...logs, ...errors].join('\n'), getRestarted: () => restarted }
}

function slackFetch(opts: { create?: (body: URLSearchParams) => Response; authTest?: (auth: string) => Response } = {}): FetchLike {
  return async (url, init) => {
    const auth = String((init?.headers as Record<string, string> | undefined)?.Authorization ?? '')
    if (url === 'https://slack.com/api/apps.manifest.create') {
      if (opts.create) return opts.create(init!.body as URLSearchParams)
      return new Response(JSON.stringify({
        ok: true, app_id: 'A0CONN', app_token: APP_TOKEN,
        oauth_authorize_url: 'https://slack.com/oauth/v2/authorize?client_id=1',
        credentials: { client_id: '1', client_secret: CLIENT_SECRET },
      }))
    }
    if (url === 'https://slack.com/api/oauth.v2.access') return new Response(JSON.stringify({ ok: true, access_token: BOT_TOKEN }))
    if (url === 'https://slack.com/api/auth.test') {
      if (opts.authTest) return opts.authTest(auth)
      return new Response(JSON.stringify(auth === `Bearer ${CONFIG_TOKEN}` ? { ok: true, user_id: 'U0123ABCDEF' } : { ok: true, user: 'hydra', team: 'Acme' }))
    }
    if (url === 'https://slack.com/api/apps.connections.open') return new Response(JSON.stringify({ ok: true, url: 'wss://slack.example/socket' }))
    if (url.startsWith('https://slack.com/api/conversations.info')) return new Response(JSON.stringify({ ok: true, channel: { name: 'general' } }))
    throw new Error(`unexpected fetch: ${url}`)
  }
}

describe('hydra slack connect helpers', () => {
  // Guards: stale duplicate keys winning in `.env` (last line wins in sourceEnvText).
  test('upsertEnvVars updates all duplicate keys (including export), keeps comments, and appends missing keys', () => {
    const out = upsertEnvVars("# comment\nSPAWN_CWD='/work'\nCONNECTOR_SLACK_BOT_TOKEN=old1\nexport CONNECTOR_SLACK_BOT_TOKEN=old2\n", { [CONNECTOR_BOT_VAR]: 'new-bot', [CONNECTOR_APP_VAR]: 'new-app' })
    expect(out).toBe(`# comment\nSPAWN_CWD='/work'\n${CONNECTOR_BOT_VAR}=new-bot\nexport ${CONNECTOR_BOT_VAR}=new-bot\n${CONNECTOR_APP_VAR}=new-app\n`)
  })

  // Guards: silently corrupting multi-line `[people.<op>].addresses` arrays or refusing CRLF `hydra.toml`.
  test('addOperatorSlackAddress edits single-line addresses arrays (including CRLF) and refuses multi-line forms', () => {
    expect(addOperatorSlackAddress(WEB_TOML, 'operator', 'slack:U0123ABCDEF')).toContain('addresses = ["web:sam", "slack:U0123ABCDEF"]')
    expect(addOperatorSlackAddress('operator = "op"\r\n[people.op]\r\naddresses = ["web:sam",]\r\n', 'op', 'slack:U0123ABCDEF')).toContain('addresses = ["web:sam", "slack:U0123ABCDEF"]\r\n')
    expect(addOperatorSlackAddress('operator = "op"\n[people.op]\naddresses = [\n  "web:sam",\n]\n', 'op', 'slack:U0123ABCDEF')).toMatchObject({ error: expect.stringContaining('add "slack:U0123ABCDEF"') })
  })

  // Guards: `hydra list` returns a bare array of HomeStatus rows (no `dead_at`/`deadAt` field).
  test('countLiveSessions counts non-main, non-disconnected rows from list response array', () => {
    expect(countLiveSessions([{ name: 'main', status: 'working' }, { name: 'maple', status: 'working' }, { name: 'cedar', status: 'disconnected' }, { name: 'oak', status: 'idle' }])).toBe(2)
    expect(countLiveSessions({ sessions: [{ name: 'maple', status: 'working' }] })).toBe(0)
  })
})

describe('hydra slack connect', () => {
  test('full flow: creates app from connector manifest, backs up and writes .env (0600) and hydra.toml before Connected, restarts, waits for route+reply events, and leaks no secret', async () => {
    const dir = makeStateDir(WEB_TOML, "SPAWN_CWD='/work'\n")
    let sentManifest: any
    let nowVal = 1_700_000_000_000
    let step = 0
    const h = makeIO(
      dir, ['', CONFIG_TOKEN, ''],
      slackFetch({
        create: body => {
          sentManifest = JSON.parse(body.get('manifest')!)
          expect(body.get('generate_app_token')).toBe('true')
          return new Response(JSON.stringify({ ok: true, app_id: 'A0CONN', app_token: APP_TOKEN, oauth_authorize_url: 'https://slack.com/oauth/v2/authorize?client_id=1', credentials: { client_id: '1', client_secret: CLIENT_SECRET } }))
        },
      }),
      {
        now: () => nowVal,
        sleep: async () => {
          step++
          mkdirSync(join(dir, 'events'), { recursive: true })
          nowVal += 500
          const file = dayFile(dir, nowVal)
          if (step === 1) {
            writeFileSync(file, JSON.stringify({ ts: new Date(nowVal).toISOString(), kind: 'route', app: 'default', conversation: 'slack:C0GEN:1700000000.000000', tagged: true, via: 'router', to: 'main' }) + '\n')
          } else if (step === 2) {
            writeFileSync(file, JSON.stringify({ ts: new Date(nowVal).toISOString(), kind: 'reply', app: 'default', conversation: 'slack:C0GEN:1700000000.000000', by: 'maple' }) + '\n', { flag: 'a' })
          }
        },
      },
    )

    expect(await slackConnect({ daemonName: 'web' }, h.io)).toBe(0)
    expect(h.getRestarted()).toBe(1)
    expect(h.opened[0]).toBe('https://api.slack.com/apps')
    expect(h.opened[1]).toContain('https://slack.com/oauth/v2/authorize')
    expect(sentManifest.features.app_home.home_tab_enabled).toBeUndefined()
    expect(sentManifest.display_information.name).toBe('hydra')
    expect(sentManifest.oauth_config.redirect_urls).toEqual(['http://localhost:9999/callback'])

    expect(statSync(join(dir, '.env')).mode & 0o777).toBe(0o600)
    expect(statSync(join(dir, '.env.bak')).mode & 0o777).toBe(0o600)
    const envText = readFileSync(join(dir, '.env'), 'utf8')
    expect(envText).toContain(`${CONNECTOR_BOT_VAR}=${BOT_TOKEN}`)
    expect(envText).toContain(`${CONNECTOR_APP_VAR}=${APP_TOKEN}`)
    expect(envText).not.toContain(CONFIG_TOKEN)
    expect(readFileSync(join(dir, '.env.bak'), 'utf8')).toBe("SPAWN_CWD='/work'\n")
    expect(readFileSync(join(dir, 'hydra.toml.bak'), 'utf8')).toBe(WEB_TOML)
    expect(readFileSync(join(dir, 'hydra.toml'), 'utf8')).toContain('router = "main"')

    const out = h.allText()
    expect(out).toContain('Backed up and wrote')
    expect(out).toContain('undo: mv ')
    expect(out.indexOf('Backed up and wrote')).toBeLessThan(out.indexOf('✓ Connected to Acme'))
    expect(out).toContain('✓ Heard your tag in #general.')
    expect(out).toContain('✓ maple answered in the thread.')
    for (const secret of [CONFIG_TOKEN, APP_TOKEN, BOT_TOKEN, CLIENT_SECRET]) expect(out).not.toContain(secret)
  })

  test('saves xapp- immediately if OAuth times out, preserves original .env.bak across resume, and resumes without creating a second app', async () => {
    const dir = makeStateDir(WEB_TOML, "SPAWN_CWD='/orig'\n")
    const asked: string[] = []
    const h1 = makeIO(dir, ['mybot', CONFIG_TOKEN, ''], slackFetch(), {
      ask: async p => { asked.push(p); return p.startsWith('App name') ? 'mybot' : p.startsWith('App configuration token') ? CONFIG_TOKEN : '' },
      oauthListener: () => ({ redirectUrl: 'http://localhost:9999/callback', state: 'st-1', waitForCode: async () => null, close: () => {} }),
    })
    expect(await slackConnect({ daemonName: 'web' }, h1.io)).toBe(1)
    expect(readFileSync(join(dir, '.env'), 'utf8')).toContain(`${CONNECTOR_APP_VAR}=${APP_TOKEN}`)
    expect(readFileSync(join(dir, '.env.bak'), 'utf8')).toBe("SPAWN_CWD='/orig'\n")
    expect(readFileSync(join(dir, 'hydra.toml'), 'utf8')).toBe(WEB_TOML)
    expect(h1.allText()).toContain('A0CONN')
    expect(asked.some(p => p.startsWith('Bot token (xoxb-…)'))).toBe(true)
    expect(h1.allText()).not.toContain('needs a workspace admin')
    expect(h1.allText()).not.toContain(APP_TOKEN)

    let createCalls = 0
    const h2 = makeIO(dir, [BOT_TOKEN, 'U0123ABCDEF', '', 'n'], slackFetch({
      create: () => { createCalls++; return new Response('', { status: 500 }) },
      authTest: () => new Response(JSON.stringify({ ok: true, user: 'mybot', team: 'Acme' })),
    }))
    expect(await slackConnect({ daemonName: 'web' }, h2.io)).toBe(0)
    expect(createCalls).toBe(0)
    expect(readFileSync(join(dir, '.env'), 'utf8')).toContain(`${CONNECTOR_BOT_VAR}=${BOT_TOKEN}`)
    expect(readFileSync(join(dir, '.env.bak'), 'utf8')).toBe("SPAWN_CWD='/orig'\n")
    expect(h2.allText()).not.toContain('undo: mv ' + join(dir, '.env.bak'))
    expect(readFileSync(join(dir, 'hydra.toml'), 'utf8')).toContain('display_name = "mybot"')
    expect(readFileSync(join(dir, 'hydra.toml'), 'utf8')).toContain('router = "main"')
    expect(h2.allText()).not.toContain(BOT_TOKEN)
  })

  // Guards: network/5xx blips clearing valid tokens (R1), mixed app tokens / stuck bad xapp- (R2), duplicate display_name failing post-create (C2).
  test('503 keeps saved tokens untouched; creating a new app clears stale bot token; half-saved Enter starts over; duplicate display_name fails before create', async () => {
    const toml = `${WEB_TOML.replace('["web:sam"]', '["web:sam", "slack:U0123ABCDEF"]')}\n[slack.apps.default]\nbot_token_env = "${CONNECTOR_BOT_VAR}"\nsocket_token_env = "${CONNECTOR_APP_VAR}"\ndisplay_name = "hydra"\nrouter = "main"\n`
    const env = `${CONNECTOR_BOT_VAR}=${BOT_TOKEN}\n${CONNECTOR_APP_VAR}=${APP_TOKEN}\n`
    const d1 = makeStateDir(toml, env)
    const h1 = makeIO(d1, [], slackFetch({ authTest: () => new Response('', { status: 503 }) }))
    expect(await slackConnect({ daemonName: 'web' }, h1.io)).toBe(1)
    expect(readFileSync(join(d1, '.env'), 'utf8')).toBe(env)
    expect(h1.allText()).toContain('kept existing tokens')

    const d1b = makeStateDir(toml, env)
    const h1b = makeIO(d1b, [], slackFetch({ authTest: () => new Response(JSON.stringify({ ok: false, error: 'internal_error' })) }))
    expect(await slackConnect({ daemonName: 'web' }, h1b.io)).toBe(1)
    expect(readFileSync(join(d1b, '.env'), 'utf8')).toBe(env)

    const d2 = makeStateDir(toml, `${CONNECTOR_BOT_VAR}=xoxb-old\n${CONNECTOR_APP_VAR}=xapp-old\n`)
    const h2 = makeIO(d2, ['', CONFIG_TOKEN, ''], slackFetch({
      authTest: auth => new Response(JSON.stringify(auth === 'Bearer xoxb-old' ? { ok: false, error: 'token_revoked' } : { ok: true, user_id: 'U0123ABCDEF', user: 'hydra', team: 'Acme' })),
    }), {
      oauthListener: () => ({ redirectUrl: 'http://localhost:9999/callback', state: 'st-1', waitForCode: async () => null, close: () => {} }),
    })
    expect(await slackConnect({ daemonName: 'web' }, h2.io)).toBe(1)
    const env2 = readFileSync(join(d2, '.env'), 'utf8')
    expect(env2).toContain(`${CONNECTOR_APP_VAR}=${APP_TOKEN}`)
    expect(env2).not.toContain('xoxb-old')

    const d3 = makeStateDir(WEB_TOML, `${CONNECTOR_APP_VAR}=xapp-stuck\n`)
    const h3 = makeIO(d3, ['', '', CONFIG_TOKEN, 'n'], slackFetch())
    expect(await slackConnect({ daemonName: 'web' }, h3.io)).toBe(0)
    expect(readFileSync(join(d3, '.env'), 'utf8')).toContain(`${CONNECTOR_BOT_VAR}=${BOT_TOKEN}`)

    const d3b = makeStateDir(WEB_TOML, `${CONNECTOR_APP_VAR}=${APP_TOKEN}\n`)
    let createdOnTypo = 0
    const h3b = makeIO(d3b, ['xoxb-typo'], slackFetch({
      create: () => { createdOnTypo++; return new Response('', { status: 500 }) },
      authTest: auth => new Response(JSON.stringify(auth === 'Bearer xoxb-typo' ? { ok: false, error: 'invalid_auth' } : { ok: true, user: 'hydra', team: 'Acme' })),
    }))
    expect(await slackConnect({ daemonName: 'web' }, h3b.io)).toBe(1)
    expect(createdOnTypo).toBe(0)
    expect(readFileSync(join(d3b, '.env'), 'utf8')).toBe(`${CONNECTOR_APP_VAR}=${APP_TOKEN}\n`)

    const d3c = makeStateDir(`${WEB_TOML.replace('["web:sam"]', '["web:sam", "slack:U0123ABCDEF"]')}\n[slack.apps.default]\nbot_token_env = "${CONNECTOR_BOT_VAR}"\nsocket_token_env = "${CONNECTOR_APP_VAR}"\ndisplay_name = "hydra"\nrouter = "main"\n`, `${CONNECTOR_BOT_VAR}=xoxb-stale\n${CONNECTOR_BOT_VAR}=${BOT_TOKEN}\n${CONNECTOR_APP_VAR}=${APP_TOKEN}\n`)
    const h3c = makeIO(d3c, [], slackFetch({
      authTest: auth => new Response(JSON.stringify(auth === 'Bearer xoxb-stale' ? { ok: false, error: 'token_revoked' } : { ok: true, user: 'hydra', team: 'Acme' })),
    }))
    expect(await slackConnect({ daemonName: 'web' }, h3c.io)).toBe(0)
    expect(h3c.allText()).toContain('✓ Already connected')

    const d4 = makeStateDir(`${WEB_TOML}\n[slack.apps.sales]\nbot_token_env = "SALES_BOT"\nsocket_token_env = "SALES_APP"\ndisplay_name = "Sales"\n`, '')
    let created = 0
    const h4 = makeIO(d4, [], slackFetch({ create: () => { created++; return new Response('', { status: 500 }) } }))
    expect(await slackConnect({ daemonName: 'web', name: 'sales' }, h4.io)).toBe(1)
    expect(created).toBe(0)
    expect(h4.allText()).toContain('already used by [slack.apps.sales]')
  })

  test('rejects bad manual tokens without writing .env, detects other-app token var collision, rejects multi-line addresses before creating an app, and does not mislabel not_allowed_token_type as admin approval', async () => {
    const d1 = makeStateDir(WEB_TOML, "SPAWN_CWD='/work'\n")
    const h1 = makeIO(d1, ['', '', 'bad-app', 'bad-bot'], slackFetch())
    expect(await slackConnect({ daemonName: 'web' }, h1.io)).toBe(1)
    expect(readFileSync(join(d1, '.env'), 'utf8')).toBe("SPAWN_CWD='/work'\n")

    const d2 = makeStateDir(`${WEB_TOML}\n[slack.apps.sales]\nbot_token_env = "${CONNECTOR_BOT_VAR}"\n`, '')
    const h2 = makeIO(d2, [], slackFetch())
    expect(await slackConnect({ daemonName: 'web' }, h2.io)).toBe(1)
    expect(h2.allText()).toContain('slack.apps.sales')

    const d3 = makeStateDir('operator = "op"\n[people.op]\naddresses = [\n  "web:sam",\n]\n', '')
    let created = 0
    const h3 = makeIO(d3, ['', CONFIG_TOKEN], slackFetch({ create: () => { created++; return new Response('', { status: 500 }) } }))
    expect(await slackConnect({ daemonName: 'web' }, h3.io)).toBe(1)
    expect(created).toBe(0)

    const d4 = makeStateDir(WEB_TOML, '')
    const h4 = makeIO(d4, ['', CONFIG_TOKEN], slackFetch({ create: () => new Response(JSON.stringify({ ok: false, error: 'not_allowed_token_type' })) }))
    expect(await slackConnect({ daemonName: 'web' }, h4.io)).toBe(1)
    expect(h4.allText()).toContain('not_allowed_token_type')
    expect(h4.allText()).not.toContain('workspace admin')
  })

  test('fails with health/log hint when restarted default app never comes up, and includes several-app membership events when another Slack app exists', async () => {
    const toml = `${WEB_TOML}\n[slack.apps.sales]\nbot_token_env = "SALES_BOT"\nsocket_token_env = "SALES_APP"\n`
    const dir = makeStateDir(toml, '')
    let sentEvents: string[] = []
    const h = makeIO(dir, ['', CONFIG_TOKEN, ''], slackFetch({
      create: body => {
        sentEvents = JSON.parse(body.get('manifest')!).settings.event_subscriptions.bot_events
        return new Response(JSON.stringify({ ok: true, app_id: 'A0CONN', app_token: APP_TOKEN, oauth_authorize_url: 'https://slack.com/oauth/v2/authorize?client_id=1', credentials: { client_id: '1', client_secret: CLIENT_SECRET } }))
      },
    }), { defaultAppUp: async () => false, daemonUpWaitMs: 0 })
    expect(await slackConnect({ daemonName: 'web' }, h.io)).toBe(1)
    expect(sentEvents).toContain('member_joined_channel')
    expect(sentEvents).toContain('member_left_channel')
    expect(h.allText()).toContain('not connected yet')
  })

  test('refuses non-matching [slack.apps.default] and admin approval refusal without changing files', async () => {
    const toml = `${WEB_TOML}\n[slack.apps.default]\nbot_token_env = "OTHER_BOT"\nsocket_token_env = "OTHER_APP"\n`
    const d1 = makeStateDir(toml, "SPAWN_CWD='/work'\n")
    const h1 = makeIO(d1, [], slackFetch())
    expect(await slackConnect({ daemonName: 'web' }, h1.io)).toBe(1)
    expect(h1.allText()).toContain('already declared')
    expect(existsSync(join(d1, '.env.bak'))).toBe(false)

    const d2 = makeStateDir(WEB_TOML, "SPAWN_CWD='/work'\n")
    const h2 = makeIO(d2, ['', CONFIG_TOKEN], slackFetch({ create: () => new Response(JSON.stringify({ ok: false, error: 'restricted_action' })) }))
    expect(await slackConnect({ daemonName: 'web' }, h2.io)).toBe(1)
    expect(h2.allText()).toContain('workspace admin')
    expect(readFileSync(join(d2, '.env'), 'utf8')).toBe("SPAWN_CWD='/work'\n")
    expect(h2.allText()).not.toContain(CONFIG_TOKEN)
  })

  test('running twice: prints already connected only when daemon is up; if daemon is not up, restarts and waits; revoked saved tokens prompt for new ones', async () => {
    const toml = `${WEB_TOML.replace('["web:sam"]', '["web:sam", "slack:U0123ABCDEF"]')}\n[slack.apps.default]\nbot_token_env = "${CONNECTOR_BOT_VAR}"\nsocket_token_env = "${CONNECTOR_APP_VAR}"\ndisplay_name = "hydra"\nrouter = "main"\n`
    const env = `${CONNECTOR_BOT_VAR}=${BOT_TOKEN}\n${CONNECTOR_APP_VAR}=${APP_TOKEN}\n`
    const d1 = makeStateDir(toml, env)
    const h1 = makeIO(d1, [], slackFetch())
    expect(await slackConnect({ daemonName: 'web' }, h1.io)).toBe(0)
    expect(h1.allText()).toContain('✓ Already connected to Acme as @hydra')
    expect(h1.getRestarted()).toBe(0)

    const d2 = makeStateDir(toml, env)
    let up = false
    const h2 = makeIO(d2, [''], slackFetch(), { defaultAppUp: async () => up, restart: async () => { up = true }, tagWaitMs: 0 })
    expect(await slackConnect({ daemonName: 'web' }, h2.io)).toBe(0)
    expect(h2.allText()).not.toContain('✓ Already connected')
    expect(h2.allText()).toContain('No tag arrived yet.')

    const d3 = makeStateDir(toml, `${CONNECTOR_BOT_VAR}=xoxb-revoked\n${CONNECTOR_APP_VAR}=xapp-revoked\n`)
    const h3 = makeIO(d3, ['', '', APP_TOKEN, BOT_TOKEN, 'n'], slackFetch({
      authTest: auth => new Response(JSON.stringify(auth === 'Bearer xoxb-revoked' ? { ok: false, error: 'token_revoked' } : { ok: true, user: 'hydra', team: 'Acme' })),
    }))
    expect(await slackConnect({ daemonName: 'web' }, h3.io)).toBe(0)
    expect(h3.allText()).toContain('token_revoked')
    expect(readFileSync(join(d3, '.env'), 'utf8')).toContain(`${CONNECTOR_BOT_VAR}=${BOT_TOKEN}`)
  })

  test('restart refusal passes refusal words through and names working sessions in prompt', async () => {
    const dir = makeStateDir(WEB_TOML, '')
    let seenPrompt = ''
    const h = makeIO(dir, ['', CONFIG_TOKEN, ''], slackFetch(), {
      liveSessions: async () => 2,
      ask: async p => {
        if (p.includes('Restart hydra now')) { seenPrompt = p; return '' }
        return p.includes('configuration token') ? CONFIG_TOKEN : ''
      },
      restartRefused: async () => 'refusing to restart: a review run is in progress.',
    })
    expect(await slackConnect({ daemonName: 'web' }, h.io)).toBe(1)
    expect(seenPrompt).toContain('2 sessions keep running')
    expect(h.allText()).toContain('refusing to restart: a review run is in progress.')
    expect(h.getRestarted()).toBe(0)
  })

  test('no answer in 2 minutes prints where to look and exits 1; echoed secrets are redacted', async () => {
    const d1 = makeStateDir(WEB_TOML, '')
    let nowVal = 1_700_000_000_000
    let wroteTag = false
    const h1 = makeIO(d1, ['', CONFIG_TOKEN, ''], slackFetch(), {
      now: () => nowVal,
      sleep: async () => {
        if (!wroteTag) {
          wroteTag = true
          nowVal += 500
          mkdirSync(join(d1, 'events'), { recursive: true })
          writeFileSync(dayFile(d1, nowVal), JSON.stringify({ ts: new Date(nowVal).toISOString(), kind: 'route', app: 'default', conversation: 'slack:C0GEN:1700000000.000000', tagged: true, via: 'router', to: 'main' }) + '\n')
        } else nowVal += 60_000
      },
    })
    expect(await slackConnect({ daemonName: 'web' }, h1.io)).toBe(1)
    expect(h1.allText()).toContain('✓ Heard your tag in #general.')
    expect(h1.allText()).toContain('No answer arrived in 2 minutes.')
    expect(h1.allText()).toContain('hydra --daemon web health')

    const d2 = makeStateDir(WEB_TOML, '')
    const h2 = makeIO(d2, ['', CONFIG_TOKEN], slackFetch({ create: () => new Response(JSON.stringify({ ok: false, error: `bad ${CONFIG_TOKEN} and xoxb-leaked-999` })) }))
    expect(await slackConnect({ daemonName: 'web' }, h2.io)).toBe(1)
    expect(h2.allText()).not.toContain(CONFIG_TOKEN)
    expect(h2.allText()).not.toContain('xoxb-leaked-999')
    expect(h2.allText()).toContain('[redacted]')
  })

  test('manual fallback uses connector manifest link and hidden prompts', async () => {
    const dir = makeStateDir(WEB_TOML, '')
    const h = makeIO(dir, ['', '', APP_TOKEN, BOT_TOKEN, 'U0123ABCDEF', 'n'], slackFetch())
    expect(await slackConnect({ daemonName: 'web' }, h.io)).toBe(0)
    expect(h.allText()).toContain('https://api.slack.com/apps?new_app=1&manifest_yaml=')
    expect(readFileSync(join(dir, '.env'), 'utf8')).toContain(`${CONNECTOR_BOT_VAR}=${BOT_TOKEN}`)
    expect(readFileSync(join(dir, 'hydra.toml'), 'utf8')).toContain('router = "main"')
    expect(h.allText()).not.toContain(BOT_TOKEN)
  })
})
