// A remote machine's Claude sign-in: it uses its own API key, fallback token or login first, and the daemon's fallback token crosses
// the link only when it has none of those. Its login lapses and comes back on its own, apart from the daemon machine's.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { connectHost } from '../../cli/host-connect.js'
import { ClaudeEngine } from '../../engines/claude-engine.js'
import { _resetSignInForTesting, claudeSignIn, loginStatusIO } from '../../infra/claude-signin.js'
import { CLAUDE_CONFIG } from '../../infra/config.js'
import { LocalHost } from '../../infra/host/local-host.js'
import { hosts, type DeclaredHost } from '../../infra/host/pool.js'
import { WsHost, WsHostHub } from '../../infra/host/ws-host.js'
import type { AuthCapabilities, ClaudeLaunchSpec, HostName, HostTask, HostTaskAnswer } from '../../shared/host-protocol.js'
import { API_KEY_VAR, FALLBACK_TOKEN_VAR, type ClaudeLoginStatus } from '../../shared/claude-signin.js'
import { _resetScrubbedForTesting, captureSpawnVars, capturedSpawnVars } from '../../shared/spawn-env.js'

process.stderr.write = (() => true) as any

const MINI = 'mini2' as HostName
const DAEMON_TOKEN = 'sk-ant-oat01-' + 'd'.repeat(40)
const FAR_TOKEN = 'sk-ant-oat01-' + 'f'.repeat(40)
const LOGIN_OK: ClaudeLoginStatus = { loggedIn: true, authMethod: 'claude.ai', loginExpiresAt: '2099-01-01T00:00:00.000Z' }
const LOGGED_OUT: ClaudeLoginStatus = { loggedIn: false, authMethod: 'none', loginExpiresAt: null }
const confined = { restricted: false, canOnlyWriteTo: { workdir: '/w', paths: [], servers: [] } }

const realRead = loginStatusIO.read
const savedEnv = { ...process.env }
beforeEach(() => { delete process.env[API_KEY_VAR]; _resetScrubbedForTesting(); _resetSignInForTesting() })
afterEach(() => {
  loginStatusIO.read = realRead
  hosts.configure([])
  for (const k of Object.keys(process.env)) if (!(k in savedEnv)) delete process.env[k]
  Object.assign(process.env, savedEnv)
  _resetScrubbedForTesting(); _resetSignInForTesting()
})

/** mini2 as the daemon sees it: what it said at connect, and what it answers to claude_auth. */
function mini2(caps: AuthCapabilities, answer: HostTaskAnswer['claude_auth']) {
  const tasks: HostTask[] = [], launches: ClaudeLaunchSpec[] = []
  hosts.configure([{
    name: MINI, bridgeEndpoint: '/far/bridge.sock', authCapabilities: () => caps,
    runTask: async (t: HostTask) => { tasks.push(t); return answer },
    launch: async (spec: ClaudeLaunchSpec) => { launches.push(spec); return { ok: true, liveness: 'alive', launchCwd: '/far', exitFilePath: 'e', stderrLogPath: 's', debugLogPath: 'd' } },
  } as unknown as DeclaredHost])
  const launch = async () => {
    await new ClaudeEngine({} as never).launch({ sessionId: '11111111-1111-4111-8111-111111111111', tmuxName: 'far-t', host: MINI, cwd: '/far', originalCwd: '/far', model: 'claude-opus-4-1', prompt: 'p' })
    return launches.at(-1)!
  }
  return { tasks, launch }
}

describe('the daemon\'s fallback token on a remote launch', () => {
  // Guards: the token sent to a machine that did not need it, or a probe (up to 5 s) in front of every launch there.
  test('a machine with its own API key or fallback token is neither asked nor sent the token', async () => {
    captureSpawnVars({ [FALLBACK_TOKEN_VAR]: DAEMON_TOKEN })
    for (const caps of [{ hasOwnAuth: true, hasOwnFallback: false }, { hasOwnAuth: true, hasOwnFallback: true }]) {
      const { tasks, launch } = mini2(caps, { status: 'needs-fallback', hasOwnFallback: false })
      expect('fallbackOAuthToken' in await launch()).toBe(false)
      expect(tasks).toEqual([])
    }
  })

  const NONE = { hasOwnAuth: false, hasOwnFallback: false }
  for (const [status, hasOwnFallback, sent] of [['login', false, undefined], ['api-key', false, undefined], ['needs-fallback', true, undefined], ['needs-fallback', false, DAEMON_TOKEN]] as const) {
    test(`it answers ${status}${hasOwnFallback ? ', with a fallback of its own' : ''}: ${sent ? 'sent' : 'not sent'}`, async () => {
      captureSpawnVars({ [FALLBACK_TOKEN_VAR]: DAEMON_TOKEN })
      const { tasks, launch } = mini2(NONE, { status, hasOwnFallback })
      const spec = await launch()
      expect([spec.fallbackOAuthToken, spec.loginHolds]).toEqual([sent, status === 'login' ? true : undefined])
      expect(tasks).toEqual([{ kind: 'claude_auth', action: 'status' }])
    })
  }

  test('with no token here there is nothing to ask about', async () => {
    const { tasks, launch } = mini2(NONE, { status: 'needs-fallback', hasOwnFallback: false })
    expect((await launch()).fallbackOAuthToken).toBeUndefined()
    expect(tasks).toEqual([])
  })
})

describe('claude_auth, on the machine itself', () => {
  const ask = (action: 'status' | 'mark_lapsed') => new LocalHost({ stateDir: '/far-state', claudeConfigDir: () => '/far-claude' }).runTask({ kind: 'claude_auth', action })

  test('a login that holds, one that does not, an API key ahead of both, and its own fallback', async () => {
    const readFor: string[] = []
    loginStatusIO.read = async dir => { readFor.push(dir); return LOGIN_OK }
    expect(await ask('status')).toEqual({ status: 'login', hasOwnFallback: false })
    expect(readFor).toEqual(['/far-claude'])
    _resetSignInForTesting(); loginStatusIO.read = async () => LOGGED_OUT
    expect(await ask('status')).toEqual({ status: 'needs-fallback', hasOwnFallback: false })
    captureSpawnVars({ [FALLBACK_TOKEN_VAR]: FAR_TOKEN })
    expect(await ask('status')).toEqual({ status: 'needs-fallback', hasOwnFallback: true })
    process.env[API_KEY_VAR] = 'sk-key'
    expect(await ask('status')).toEqual({ status: 'api-key', hasOwnFallback: true })
  })

  // Guards: a revoked login, which its status still calls good, taken again by the relaunch that follows the lapse.
  test('mark_lapsed: the login that stopped a session is not taken until the status shows a new one', async () => {
    loginStatusIO.read = async () => LOGIN_OK
    expect((await ask('status')).status).toBe('login')
    expect((await ask('mark_lapsed')).status).toBe('needs-fallback')
    expect((await ask('status')).status).toBe('needs-fallback')
  })
})

describe('a remote session\'s fallback move', () => {
  const on = (policy?: unknown) => new ClaudeEngine({} as never).loginFallback({ host: MINI, tmuxName: 'far-t', policy } as never)

  test('offered when either side has a fallback token, never to a confined session', () => {
    mini2({ hasOwnAuth: false, hasOwnFallback: false }, { status: 'login', hasOwnFallback: false })
    expect(on()).toBeNull()
    captureSpawnVars({ [FALLBACK_TOKEN_VAR]: DAEMON_TOKEN })
    expect(on()).not.toBeNull()
    expect(on(confined)).toBeNull()
    _resetScrubbedForTesting()
    mini2({ hasOwnAuth: true, hasOwnFallback: true }, { status: 'login', hasOwnFallback: true })
    expect(on()).not.toBeNull()
  })

  // Guards: mini2's lapse recorded against the daemon machine's login, which would put every local launch on the fallback.
  test('its lapse and its return are that machine\'s: the login here is not read or marked', async () => {
    captureSpawnVars({ [FALLBACK_TOKEN_VAR]: DAEMON_TOKEN })
    loginStatusIO.read = async () => LOGIN_OK
    const far = mini2({ hasOwnAuth: false, hasOwnFallback: false }, { status: 'login', hasOwnFallback: false })
    await on()!.loginLapsed()
    expect(await on()!.loginBack()).toBe(true)
    expect(far.tasks).toEqual([{ kind: 'claude_auth', action: 'mark_lapsed' }, { kind: 'claude_auth', action: 'status' }])
    expect((await claudeSignIn(CLAUDE_CONFIG))?.via).toBe('login')
    mini2({ hasOwnAuth: false, hasOwnFallback: false }, { status: 'needs-fallback', hasOwnFallback: false })
    expect(await on()!.loginBack()).toBe(false)
  })
})

// Guards: a token kept in the far .env left in the environment its sessions inherit, or read too late to be used or reported.
test('hydra host connect takes its tokens from <state dir>/.env, out of the environment, and says at connect what it has', async () => {
  const far = mkdtempSync(join(tmpdir(), 'host-env-')), here = mkdtempSync(join(tmpdir(), 'host-env-d-'))
  const TOKEN_ENV = 'HYDRA_HOST_TOKEN_MINI2'
  const host = new WsHost({ config: { name: MINI, tokenEnv: TOKEN_ENV }, daemonId: 'env-daemon' })
  const connected = Promise.withResolvers<void>()
  const hub = new WsHostHub({
    server: { port: 0, hostname: '127.0.0.1' }, hosts: [host], stateDir: here, daemonId: 'env-daemon',
    resolveToken: () => 'bearer', onBridgeOpen: () => {}, onHostConnected: () => connected.resolve(), log: () => {},
  })
  process.env.SPAWN_TEST_SET = 'from the shell'
  writeFileSync(join(far, '.env'), `${TOKEN_ENV}=bearer\n${FALLBACK_TOKEN_VAR}=${FAR_TOKEN}\nSPAWN_TEST_SET=from the file\n`)
  expect(host.authCapabilities()).toEqual({ hasOwnAuth: false, hasOwnFallback: false })
  const worker = connectHost({ url: `ws://127.0.0.1:${hub.port}/ws`, host: MINI, stateDir: far, claudeConfigDir: far, tokenEnv: TOKEN_ENV, log: () => {} })
  try {
    expect(process.env[TOKEN_ENV]).toBeUndefined()
    expect(process.env[FALLBACK_TOKEN_VAR]).toBeUndefined()
    expect(capturedSpawnVars()[FALLBACK_TOKEN_VAR]).toBe(FAR_TOKEN)
    expect(process.env.SPAWN_TEST_SET).toBe('from the shell')
    await connected.promise
    expect(host.authCapabilities()).toEqual({ hasOwnAuth: true, hasOwnFallback: true })
  } finally {
    worker.stop(); hub.stop()
    for (const d of [far, here]) rmSync(d, { recursive: true, force: true })
  }
})
