// The fallback Claude sign-in (docs/claude-token.md): which sign-in a launch takes, how the login is read, and main's step and
// preflight's lines, which take the same choice every session's launch does.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { API_KEY_VAR, decideSignIn, FALLBACK_TOKEN_VAR, LOGIN_MARGIN_MS, parseLoginStatus } from '../claude-signin.js'
import { CLAUDE_OAUTH_TOKEN_VAR } from '../constants.js'
import { _resetScrubbedForTesting, captureSpawnVars } from '../spawn-env.js'
import { _resetSignInForTesting, claudeSignIn, claudeSignInSync, describeSignIn, hasOwnClaudeAuth, loginStatusIO, noteLoginLapsed, signInEnv, signInSteps, STATUS_TTL_MS, statusEnv } from '../../infra/claude-signin.js'
import { byteAuthExport, mainSignInVerdict, signInReport } from '../../cli/main-signin.js'
import { sourceStateDirEnv } from '../../cli/helpers.js'

const NOW = Date.parse('2026-12-12T12:00:00Z')
const FALLBACK = 'sk-ant-oat01-' + 'e'.repeat(40)
const T = '/cfg'
const login = (loginExpiresAt: string | null, loggedIn = true, authMethod = 'claude.ai') => ({ loggedIn, authMethod, loginExpiresAt })

describe('decideSignIn', () => {
  test('a claude.ai login that ends later: the login', () => {
    expect(decideSignIn(login('2027-01-02T07:25:26.914Z'), NOW)).toEqual({ via: 'login', until: '2027-01-02T07:25:26.914Z' })
  })
  test('ended, about to end, logged out, a token sign-in, or no end given: the fallback', () => {
    expect(decideSignIn(login('2026-12-12T11:00:00Z'), NOW)).toEqual({ via: 'fallback', why: 'the login ended 2026-12-12T11:00:00Z' })
    expect(decideSignIn(login(new Date(NOW + LOGIN_MARGIN_MS - 1).toISOString()), NOW).via).toBe('fallback')
    expect(decideSignIn(login(null, false, 'none'), NOW)).toEqual({ via: 'fallback', why: 'no claude.ai login' })
    expect(decideSignIn(login(null, true, 'oauth_token'), NOW).via).toBe('fallback')
    expect(decideSignIn(login(null), NOW)).toEqual({ via: 'fallback', why: 'the login does not say when it ends' })
  })
  test('an unreadable status takes the login (a wrong guess costs one relaunch), unless a lapse has been seen', () => {
    expect(decideSignIn(null, NOW)).toEqual({ via: 'login', until: null })
    expect(decideSignIn(null, NOW, '2027-01-02T07:25:26.914Z')).toEqual({ via: 'fallback', why: 'the login stopped a session and its status cannot be read' })
    expect(decideSignIn(null, NOW, null).via).toBe('fallback')
  })
  test('a login seen stopping a session: the fallback while the status still shows that login, the login once it is a new one', () => {
    const until = '2027-01-02T07:25:26.914Z'
    expect(decideSignIn(login(until), NOW, until)).toEqual({ via: 'fallback', why: 'the login stopped a session; it has not been renewed since' })
    expect(decideSignIn(login('2027-02-01T00:00:00Z'), NOW, until).via).toBe('login')
  })
})

test('parseLoginStatus reads the fields it needs and nothing else; anything else is null', () => {
  // The shape `claude auth status --json` prints (2.1.346), fields other than these three left out of the result.
  const out = JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', loginExpiresAt: '2027-01-02T07:25:26.914Z', email: 'x@example.com', orgId: 'o' })
  expect(parseLoginStatus(out)).toEqual({ loggedIn: true, authMethod: 'claude.ai', loginExpiresAt: '2027-01-02T07:25:26.914Z' })
  expect(parseLoginStatus('not json')).toBeNull()
  expect(parseLoginStatus('{"authMethod":"none"}')).toBeNull()
})

describe('reading the login', () => {
  const KEY_ENV = { [API_KEY_VAR]: 'sk-key' }
  const realRead = loginStatusIO.read
  const realSync = loginStatusIO.readSync
  let reads = 0
  beforeEach(() => { reads = 0; _resetSignInForTesting(); loginStatusIO.read = async () => { reads++; return login('2027-01-02T00:00:00Z') } })
  afterEach(() => { loginStatusIO.read = realRead; loginStatusIO.readSync = realSync; _resetScrubbedForTesting(); _resetSignInForTesting() })

  test('the probe never sees a token: not the one Claude reads, not the fallback', () => {
    captureSpawnVars({ [FALLBACK_TOKEN_VAR]: FALLBACK })
    const env = statusEnv('/cfg', { PATH: '/bin', [CLAUDE_OAUTH_TOKEN_VAR]: 'inherited', [FALLBACK_TOKEN_VAR]: FALLBACK })
    expect(env[CLAUDE_OAUTH_TOKEN_VAR]).toBeUndefined()
    expect(env[FALLBACK_TOKEN_VAR]).toBeUndefined()
    expect(env.CLAUDE_CONFIG_DIR).toBe('/cfg')
  })

  test('no fallback set: no choice and no read', async () => {
    expect([hasOwnClaudeAuth({}), hasOwnClaudeAuth(KEY_ENV)]).toEqual([false, true])
    expect(await claudeSignIn(T, NOW)).toBeNull()
    expect(reads).toBe(0)
  })

  test('launches within the TTL share one read; the TTL passing reads again; a read that failed is not kept', async () => {
    captureSpawnVars({ [FALLBACK_TOKEN_VAR]: FALLBACK })
    await claudeSignIn(T, NOW)
    await claudeSignIn(T, NOW + 1_000)
    expect(reads).toBe(1)
    await claudeSignIn(T, NOW + 1_000 + STATUS_TTL_MS)
    expect(reads).toBe(2)
    _resetSignInForTesting()
    loginStatusIO.read = async () => { reads++; return null }
    expect(await claudeSignIn(T, NOW)).toEqual({ via: 'login', until: null })
    await claudeSignIn(T, NOW + 1)
    expect(reads).toBe(4)
  })

  test('a lapse is read once, then: launches take the fallback while the status still shows that login, though it calls it good', async () => {
    captureSpawnVars({ [FALLBACK_TOKEN_VAR]: FALLBACK })
    expect((await claudeSignIn(T, NOW))?.via).toBe('login')
    await noteLoginLapsed(T, NOW + 1)
    expect(reads).toBe(2)
    expect(await claudeSignIn(T, NOW + 2)).toEqual({ via: 'fallback', token: FALLBACK, why: 'the login stopped a session; it has not been renewed since' })
    expect(reads).toBe(2)   // the lapse's own read serves the relaunch that follows it
    expect((await claudeSignIn(T, NOW + 2 + STATUS_TTL_MS))?.via).toBe('fallback')
    loginStatusIO.read = async () => { reads++; return login('2027-03-01T00:00:00Z') }
    expect((await claudeSignIn(T, NOW + 3 + 2 * STATUS_TTL_MS))?.via).toBe('login')   // renewed
  })

  test('a lapse whose read fails: the fallback while the status cannot be read, the login once it reads one', async () => {
    captureSpawnVars({ [FALLBACK_TOKEN_VAR]: FALLBACK })
    loginStatusIO.read = async () => { reads++; return null }
    await noteLoginLapsed(T, NOW)
    expect((await claudeSignIn(T, NOW + 1))?.via).toBe('fallback')
    loginStatusIO.read = async () => { reads++; return login('2027-01-02T00:00:00Z') }
    expect((await claudeSignIn(T, NOW + 2))?.via).toBe('login')
  })

  test('the steps: the login unsets an inherited token; the fallback is staged, never written into the step', () => {
    captureSpawnVars({ [FALLBACK_TOKEN_VAR]: FALLBACK })
    const staged: string[] = []
    const stage = { oauth: (t: string) => { staged.push(`oauth ${t}`); return 'S' }, apiKey: (k: string) => { staged.push(`key ${k}`); return 'K' } }
    expect(signInSteps({ via: 'login', until: 'x' }, stage)).toEqual([`unset ${CLAUDE_OAUTH_TOKEN_VAR}`])
    expect(signInSteps({ via: 'fallback', why: 'y', token: FALLBACK }, stage)).toEqual(['S'])
    expect(signInSteps({ via: 'api-key', key: 'sk-key' }, stage)).toEqual([`unset ${CLAUDE_OAUTH_TOKEN_VAR}`, 'K'])
    expect(staged).toEqual([`oauth ${FALLBACK}`, 'key sk-key'])
  })

  // Guards: a launch that says it is on the login or the fallback while Claude signs in with the key; a confined launch given the fallback.
  test('an API key comes first, with no read of the login, and is the one sign-in a confined launch may be handed', async () => {
    captureSpawnVars({ [FALLBACK_TOKEN_VAR]: FALLBACK })
    try {
      process.env[API_KEY_VAR] = ' sk-key '
      for (const allowFallback of [true, false]) expect(await claudeSignIn(T, NOW, { externalFallback: 'external', allowFallback })).toEqual({ via: 'api-key', key: 'sk-key' })
      loginStatusIO.readSync = () => { throw new Error('read') }
      expect(claudeSignInSync(T, NOW)).toEqual({ via: 'api-key', key: 'sk-key' })
      process.env[API_KEY_VAR] = '  '   // blank is unset
      expect(await claudeSignIn(T, NOW, { externalFallback: 'external', allowFallback: false })).toBeNull()
      expect(reads).toBe(0)
      expect((await claudeSignIn(T, NOW))?.via).toBe('login')
    } finally { delete process.env[API_KEY_VAR] }
  })

  test('the daemon said the login holds and kept its token: that login, not read again', async () => {
    loginStatusIO.read = async () => login(null, false, 'none')   // gone since: the session stops on it and is moved
    expect(await claudeSignIn(T, NOW, { loginHolds: true })).toEqual({ via: 'login', until: null })
  })

  test('a forked process: the key and the login drop an inherited token, the fallback sets it; the log line never holds a secret', () => {
    const env = { ...KEY_ENV, [CLAUDE_OAUTH_TOKEN_VAR]: 'inherited' }
    expect(signInEnv({ via: 'api-key', key: 'sk-key' }, env)).toEqual(KEY_ENV)
    expect(signInEnv({ via: 'login', until: null }, env)).toEqual(KEY_ENV)
    expect(signInEnv({ via: 'fallback', why: 'y', token: FALLBACK }, {})).toEqual({ [CLAUDE_OAUTH_TOKEN_VAR]: FALLBACK })
    expect(describeSignIn({ via: 'api-key' })).toBe(API_KEY_VAR)
  })

  describe('main, started by the CLI, takes the same choice', () => {
    let stateDir: string
    let saved: string | undefined
    beforeEach(() => { stateDir = mkdtempSync(join(tmpdir(), 'hydra-signin-')); saved = process.env[CLAUDE_OAUTH_TOKEN_VAR]; delete process.env[CLAUDE_OAUTH_TOKEN_VAR] })
    afterEach(() => { rmSync(stateDir, { recursive: true, force: true }); if (saved === undefined) delete process.env[CLAUDE_OAUTH_TOKEN_VAR]; else process.env[CLAUDE_OAUTH_TOKEN_VAR] = saved })
    const cfg = () => ({ stateDir, configDir: join(stateDir, 'claude'), platform: 'discord' }) as any

    test('no fallback: as before (CLAUDE_CODE_OAUTH_TOKEN when the CLI has it, else nothing)', () => {
      expect(byteAuthExport(cfg())).toEqual({ step: '', signIn: null })
      process.env[CLAUDE_OAUTH_TOKEN_VAR] = FALLBACK
      expect(byteAuthExport(cfg()).step).toBe(`${CLAUDE_OAUTH_TOKEN_VAR}=$(cat '${join(stateDir, '.byte-token')}') && export ${CLAUDE_OAUTH_TOKEN_VAR} && rm -f '${join(stateDir, '.byte-token')}'`)
    })
    test('fallback set, login holds: main unsets the variable', () => {
      captureSpawnVars({ [FALLBACK_TOKEN_VAR]: FALLBACK })
      loginStatusIO.readSync = () => login('2099-01-01T00:00:00Z')
      writeFileSync(join(stateDir, '.byte-token'), 'from an earlier launch')
      expect(byteAuthExport(cfg()).step).toBe(`unset ${CLAUDE_OAUTH_TOKEN_VAR}`)
      expect(existsSync(join(stateDir, '.byte-token'))).toBe(false)
    })
    test('fallback set, login gone: main exports the fallback from a 0600 file', () => {
      captureSpawnVars({ [FALLBACK_TOKEN_VAR]: FALLBACK })
      loginStatusIO.readSync = () => login(null, false, 'none')
      const { step } = byteAuthExport(cfg())
      expect(step).not.toContain(FALLBACK)
      expect(step).toBe(`${CLAUDE_OAUTH_TOKEN_VAR}=$(cat '${join(stateDir, '.byte-token')}') && export ${CLAUDE_OAUTH_TOKEN_VAR} && rm -f '${join(stateDir, '.byte-token')}'`)
      expect(readFileSync(join(stateDir, '.byte-token'), 'utf8')).toBe(FALLBACK)
      expect(statSync(join(stateDir, '.byte-token')).mode & 0o777).toBe(0o600)
    })
    test('an API key: main unsets the token and exports the key from the 0600 file', () => {
      process.env[API_KEY_VAR] = 'sk-key'
      try {
        const file = join(stateDir, '.byte-token')
        expect(byteAuthExport(cfg())).toMatchObject({ step: `unset ${CLAUDE_OAUTH_TOKEN_VAR} && ${API_KEY_VAR}=$(cat '${file}') && export ${API_KEY_VAR} && rm -f '${file}'`, signIn: { via: 'api-key' } })
        expect(readFileSync(file, 'utf8')).toBe('sk-key')
        expect(statSync(file).mode & 0o777).toBe(0o600)
      } finally { delete process.env[API_KEY_VAR] }
    })
    // Regression: the persona swarm kept the token in the checkout's .env, which the daemon reads and the CLI did not, so a
    // never-signed-in main came up "Not logged in" while every session the daemon spawned signed in with the token.
    test("a never-signed-in config takes the fallback token from the checkout's .env, as the daemon's sessions do", () => {
      const checkout = join(stateDir, 'hydra')
      mkdirSync(checkout)
      writeFileSync(join(checkout, '.env'), `${FALLBACK_TOKEN_VAR}=${FALLBACK}\n`)
      sourceStateDirEnv(stateDir, checkout)
      loginStatusIO.readSync = () => login(null, false, 'none')
      expect(byteAuthExport(cfg()).signIn).toMatchObject({ via: 'fallback', why: 'no claude.ai login' })
      expect(readFileSync(join(stateDir, '.byte-token'), 'utf8')).toBe(FALLBACK)
    })
  })
})

describe('preflight', () => {
  // Guards: preflight says what main's launch will do; a ✗ where main would sign in (or a ✓ where it stops at "Not logged in") misleads setup.
  test("main's sign-in verdict: a token or a holding login signs it in; no login, not; an unreadable status is unknown", () => {
    const saved = process.env[CLAUDE_OAUTH_TOKEN_VAR]
    delete process.env[CLAUDE_OAUTH_TOKEN_VAR]
    try {
      const cfg = { platform: 'discord', configDir: '/cfg', byteAuth: 'auto' } as const
      const never = () => { throw new Error('status read again') }
      // Fallback set: the choice already read the status.
      expect(mainSignInVerdict(cfg, { via: 'login', until: '2027-01-02T00:00:00Z' }, never)).toBe('signed-in')
      expect(mainSignInVerdict(cfg, { via: 'fallback', why: 'the login ended' }, never)).toBe('signed-in')
      expect(mainSignInVerdict(cfg, { via: 'login', until: null }, never)).toBe('unknown')
      expect(mainSignInVerdict(cfg, { via: 'api-key' }, never)).toBe('signed-in')
      // No fallback: the login alone decides.
      expect(mainSignInVerdict(cfg, null, () => login('2027-01-02T00:00:00Z'))).toBe('signed-in')
      expect(mainSignInVerdict(cfg, null, () => login(null, false, 'none'))).toBe('not-signed-in')
      expect(mainSignInVerdict(cfg, null, () => null)).toBe('unknown')
      process.env[CLAUDE_OAUTH_TOKEN_VAR] = FALLBACK
      expect(mainSignInVerdict(cfg, null, never)).toBe('signed-in')
    } finally { if (saved === undefined) delete process.env[CLAUDE_OAUTH_TOKEN_VAR]; else process.env[CLAUDE_OAUTH_TOKEN_VAR] = saved }
  })
  test('on an API key: one line, no warning', () => expect(signInReport({ via: 'api-key' }, NOW, false, '/cfg')).toEqual([['ok', expect.stringContaining(API_KEY_VAR)]]))
  test('no fallback: no lines', () => expect(signInReport(null, NOW, false, '/cfg')).toEqual([]))
  test('the login with a status that could not be read: a warning that says what launches do', () => {
    expect(signInReport({ via: 'login', until: null }, NOW, false, '/cfg')).toEqual([['wrn', expect.stringContaining('its status could not be read')]])
  })
  test('on the login: which, until when; under 3 days left, a warning that sessions will lose connectors', () => {
    expect(signInReport({ via: 'login', until: '2027-01-02T00:00:00Z' }, NOW, false, '/cfg')).toEqual([['ok', expect.stringContaining('the claude.ai login, until 2027-01-02T00:00:00Z')]])
    const soon = signInReport({ via: 'login', until: '2026-12-14T00:00:00Z' }, NOW, false, '/cfg')
    expect(soon[1]).toEqual(['wrn', expect.stringContaining('no claude.ai connectors or Remote Control')])
  })
  test('on the fallback: a warning naming what is lost and how to sign in again; an explicit CLAUDE_CODE_OAUTH_TOKEN is called out', () => {
    const lines = signInReport({ via: 'fallback', why: 'no claude.ai login' }, NOW, true, '/cfg')
    expect(lines[0]).toEqual(['wrn', expect.stringContaining("the fallback token (no claude.ai login). Sessions have no claude.ai connectors or Remote Control until you sign in again (CLAUDE_CONFIG_DIR='/cfg' claude, then /login)")])
    expect(lines[1]).toEqual(['wrn', expect.stringContaining(`${CLAUDE_OAUTH_TOKEN_VAR} is set as well`)])
  })
})
