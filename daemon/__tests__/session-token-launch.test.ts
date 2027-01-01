// Each session kind is launched with its token (cli-caller.ts) where its shell's hydra CLI reads it, and never on a command line:
// Claude (operator and restricted) and omp by a launch file their pane exports and removes, Codex in its app-server's environment.
// The CLI says who calls from that environment (shared/caller.ts), and nothing that drops an identity keeps the token.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { execFileSync } from 'child_process'
import { existsSync, mkdtempSync, readFileSync, statSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { ClaudeEngine } from '../../engines/claude-engine.js'
import { askForkEnv } from '../../infra/claude-fork.js'
import { OmpEngine } from '../../engines/omp-engine.js'
import { CodexEngineAdapter } from '../../engines/codex-engine-adapter.js'
import { removeLaunchFiles, sessionTokenDir, writeClaudeOAuthToken, writeSessionToken } from '../../infra/launch-files.js'
import { type RestrictedPolicy } from '../../shared/launch-policy.js'
import { policyIdFor } from '../../app/restricted.js'
import { _setLoadEnvForTesting } from '../../infra/hydra-config.js'
import { callerClaim, SESSION_TOKEN_VAR } from '../../shared/caller.js'
import { _resetScrubbedForTesting, captureSpawnVars, codexSpawnEnv, scrubbedSpawnEnv, scrubbedSpawnVars, SESSION_IDENTITY_VARS } from '../../shared/spawn-env.js'
import { API_KEY_VAR, FALLBACK_TOKEN_VAR } from '../../shared/claude-signin.js'
import { _resetSignInForTesting, loginStatusIO } from '../../infra/claude-signin.js'
import { CLAUDE_OAUTH_TOKEN_VAR } from '../../shared/constants.js'
import { macLike } from './sandbox-host.js'
import { withFakeTmux, type FakeTmux } from './fake-tmux.js'
import { codexAdapter } from './codex-adapter.js'
import { LOCAL_HOST } from '../../shared/host-protocol.js'
import { claudeBuiltins } from '../../engines/write-confinement.js'

process.stderr.write = (() => true) as any

const TOKEN = 'a'.repeat(64)
const SID = '22222222-2222-4222-8222-222222222222'
const restricted: RestrictedPolicy = { specialist: 'ops', restricted: true, workdir: '/work/ops', tools: ['Read'], servers: [], id: policyIdFor('/work/ops', ['Read'], []) }
const base = { sessionId: SID, tmuxName: 'tok-t', cwd: '/tmp', originalCwd: '/tmp', model: 'claude-opus-4-1', prompt: 'p', sessionType: 'thread_owner' as const, sessionToken: TOKEN }
const tokenFile = join(sessionTokenDir(), `tok-t-${SID}.token`)

let fake: FakeTmux
// A restricted launch reads Claude Code's built-in list: fixed here, so the real `claude plugin list` is never run.
const realList = claudeBuiltins.list
beforeEach(() => { fake = withFakeTmux(); _setLoadEnvForTesting(macLike()); claudeBuiltins.list = () => [] })
afterEach(() => { fake.restore(); _setLoadEnvForTesting(undefined); claudeBuiltins.list = realList; removeLaunchFiles({ tmuxName: 'tok-t', sessionId: SID }) })

async function claudeCommand(extra: Record<string, unknown> = {}): Promise<string> {
  await new ClaudeEngine({} as any).launch({ ...base, ...extra } as any)
  return fake.calls().findLast(c => c.startsWith('new-session'))!
}

describe('Claude: by launch file, exported then removed by the pane', () => {
  for (const [kind, extra] of [['an operator session', {}], ['a restricted specialist', { policy: restricted }], ['a resume', { continuation: { kind: 'resume-claude', claudeSessionId: 'C-old' } }]] as const) {
    test(kind, async () => {
      const cmd = await claudeCommand(extra)
      expect(cmd).not.toContain(TOKEN)
      expect(cmd).toContain(`${SESSION_TOKEN_VAR}=$(cat '${tokenFile}') && export ${SESSION_TOKEN_VAR} && rm -f '${tokenFile}'`)
      expect(readFileSync(tokenFile, 'utf8')).toBe(TOKEN)
      expect(statSync(tokenFile).mode & 0o777).toBe(0o600)
      expect(statSync(sessionTokenDir()).mode & 0o777).toBe(0o700)
      // After a restricted launch's unset of the state .env, so nothing unsets it; before claude starts.
      expect(cmd.indexOf(SESSION_TOKEN_VAR)).toBeLessThan(cmd.indexOf('claude --'))
    })
  }
  test('no token, no step (a launch input from before tokens)', async () => {
    expect(await claudeCommand({ sessionToken: undefined })).not.toContain(SESSION_TOKEN_VAR)
  })
})

// The fallback Claude sign-in (docs/claude-token.md): with a fallback token set, each launch takes the claude.ai login while it
// holds and the fallback, by launch file, when it does not. None set: the launch line is what it always was.
describe('Claude: the fallback sign-in, chosen at each launch', () => {
  const FALLBACK = 'sk-ant-oat01-' + 'b'.repeat(40)
  const oauthFile = join(sessionTokenDir(), `tok-t-${SID}.claude-oauth`)
  const realRead = loginStatusIO.read
  const LOGIN_OK = { loggedIn: true, authMethod: 'claude.ai', loginExpiresAt: '2099-01-01T00:00:00.000Z' }
  const LOGIN_ENDED = { loggedIn: true, authMethod: 'claude.ai', loginExpiresAt: '2000-01-01T00:00:00.000Z' }
  const LOGGED_OUT = { loggedIn: false, authMethod: 'none', loginExpiresAt: null }
  let status: unknown = LOGIN_OK
  beforeEach(() => { _resetSignInForTesting(); loginStatusIO.read = async () => status as any })
  afterEach(() => { loginStatusIO.read = realRead; _resetScrubbedForTesting(); _resetSignInForTesting() })
  const setFallback = () => captureSpawnVars({ [FALLBACK_TOKEN_VAR]: FALLBACK })

  test('no fallback set: the line is unchanged, and the login status is never read', async () => {
    let reads = 0
    loginStatusIO.read = async () => { reads++; return LOGIN_OK }
    const cmd = await claudeCommand()
    expect(cmd).not.toContain(CLAUDE_OAUTH_TOKEN_VAR)
    expect(reads).toBe(0)
  })

  for (const [kind, extra] of [['an operator session', {}], ['a resume', { continuation: { kind: 'resume-claude', claudeSessionId: 'C-old' } }]] as const) {
    for (const [held, st] of [['holds', LOGIN_OK], ['status cannot be read', null]] as const) {
      test(`login ${held}: ${kind} unsets any inherited token, and gets no fallback`, async () => {
        setFallback(); status = st
        const cmd = await claudeCommand(extra)
        expect(cmd).toContain(`unset ${CLAUDE_OAUTH_TOKEN_VAR}`)
        expect(cmd).not.toContain(FALLBACK)
        expect(cmd).not.toContain('.claude-oauth')
        expect(cmd.indexOf(`unset ${CLAUDE_OAUTH_TOKEN_VAR}`)).toBeLessThan(cmd.indexOf('claude --'))
      })
    }
    for (const [lapse, st] of [['ended', LOGIN_ENDED], ['logged out', LOGGED_OUT]] as const) {
      test(`login ${lapse}: ${kind} exports the fallback from a file, before claude starts`, async () => {
        setFallback(); status = st
        const cmd = await claudeCommand(extra)
        expect(cmd).not.toContain(FALLBACK)
        expect(cmd).toContain(`${CLAUDE_OAUTH_TOKEN_VAR}=$(cat '${oauthFile}') && export ${CLAUDE_OAUTH_TOKEN_VAR} && rm -f '${oauthFile}'`)
        expect(readFileSync(oauthFile, 'utf8')).toBe(FALLBACK)
        expect(statSync(oauthFile).mode & 0o777).toBe(0o600)
        expect(cmd.indexOf(`${CLAUDE_OAUTH_TOKEN_VAR}=`)).toBeLessThan(cmd.indexOf('claude --'))
      })
    }
  }

  test('a restricted specialist never gets the fallback: its line is unchanged and no token file is written, the login gone or not', async () => {
    setFallback()
    let reads = 0
    loginStatusIO.read = async () => { reads++; return LOGIN_ENDED as any }
    const cmd = await claudeCommand({ policy: restricted })
    expect(cmd).not.toContain(CLAUDE_OAUTH_TOKEN_VAR)
    expect(existsSync(oauthFile)).toBe(false)
    expect(reads).toBe(0)
  })

  test('the launch reports the sign-in it took, for the session record: none with no fallback set or for a confined launch', async () => {
    const launch = (extra: Record<string, unknown> = {}) => new ClaudeEngine({} as any).launch({ ...base, ...extra } as any)
    expect((await launch()).signInVia).toBeUndefined()
    setFallback(); status = LOGIN_OK
    expect((await launch()).signInVia).toBe('login')
    _resetSignInForTesting(); status = LOGIN_ENDED
    expect((await launch()).signInVia).toBe('fallback')
    expect((await launch({ policy: restricted })).signInVia).toBeUndefined()
  })

  // Guards: a key set after the tmux server started, which the pane would not inherit, and a launch recorded as on the login while on the key.
  for (const [kind, extra] of [['an operator session', {}], ['a restricted specialist', { policy: restricted }]] as const) {
    test(`an API key: ${kind} exports it from a 0600 file that ends with the session, and is recorded as on it`, async () => {
      setFallback(); status = LOGIN_ENDED
      const keyFile = join(sessionTokenDir(), `tok-t-${SID}.anthropic-key`)
      process.env[API_KEY_VAR] = 'sk-local-key'
      try {
        const launched = await new ClaudeEngine({} as any).launch({ ...base, ...extra } as any)
        const cmd = fake.calls().findLast(c => c.startsWith('new-session'))!
        expect(launched.signInVia).toBe('api-key')
        expect(cmd).toContain(`unset ${CLAUDE_OAUTH_TOKEN_VAR} && ${API_KEY_VAR}=$(cat '${keyFile}') && export ${API_KEY_VAR} && rm -f '${keyFile}'`)
        expect(cmd).not.toContain('sk-local-key')
        expect(readFileSync(keyFile, 'utf8')).toBe('sk-local-key')
        expect(statSync(keyFile).mode & 0o777).toBe(0o600)
        expect(existsSync(oauthFile)).toBe(false)
        writeClaudeOAuthToken('tok-t', SID, FALLBACK)
        removeLaunchFiles({ tmuxName: 'tok-t', sessionId: SID })
        for (const f of [keyFile, oauthFile, tokenFile]) expect(existsSync(f)).toBe(false)
      } finally { delete process.env[API_KEY_VAR] }
    })
  }

  test('the engine offers the fallback move only to an unconfined session, and only with a token set', () => {
    const engine = new ClaudeEngine({} as any)
    expect(engine.loginFallback({ policy: undefined } as any)).toBeNull()
    setFallback()
    expect(engine.loginFallback({ policy: undefined } as any)?.goesWithout).toBe('claude.ai connectors and Remote Control')
    expect(engine.loginFallback({ policy: restricted } as any)).toBeNull()
    expect(engine.loginFallback({ policy: { restricted: false, canOnlyWriteTo: { workdir: '/w', paths: [], servers: [] } } } as any)).toBeNull()
  })

  test('the fallback token is scrubbed: no session inherits it, whatever its sign-in', () => {
    expect(scrubbedSpawnVars()).toContain(FALLBACK_TOKEN_VAR)
    expect(scrubbedSpawnEnv({ PATH: '/bin', [FALLBACK_TOKEN_VAR]: FALLBACK })[FALLBACK_TOKEN_VAR]).toBeUndefined()
  })

  test('the pane\'s step, run by a shell: exports it and removes the file', () => {
    const { load, path } = writeClaudeOAuthToken('tok-t', SID, FALLBACK)
    const out = execFileSync('sh', ['-c', `${load} && sh -c 'printf %s "$${CLAUDE_OAUTH_TOKEN_VAR}"'`], { encoding: 'utf8' })
    expect(out).toBe(FALLBACK)
    expect(existsSync(path)).toBe(false)
  })

  test('a failed launch or a session\'s end leaves no copy (removeLaunchFiles)', () => {
    const { path } = writeClaudeOAuthToken('tok-t', SID, FALLBACK)
    removeLaunchFiles({ tmuxName: 'tok-t', sessionId: SID })
    expect(existsSync(path)).toBe(false)
  })
})

test('omp: by launch file, the same step', async () => {
  await new OmpEngine({} as any).launch({ ...base, model: 'claude-sonnet-5-5' } as any)
  const cmd = fake.calls().findLast(c => c.startsWith('new-session'))!
  expect(cmd).not.toContain(TOKEN)
  expect(cmd).toContain(`${SESSION_TOKEN_VAR}=$(cat '${tokenFile}') && export ${SESSION_TOKEN_VAR} && rm -f '${tokenFile}'`)
})

describe('Codex: by launch file, exported then removed by the pane', () => {
  test('the launch hands its token via launch file and forwards HYDRA_SESSION_TOKEN to MCP', async () => {
    const adapter = codexAdapter(undefined, { install: () => {} })
    await adapter.launch({ ...base, host: LOCAL_HOST, model: 'm' })
    const cmd = fake.calls().findLast(c => c.startsWith('new-session'))!
    expect(cmd).not.toContain(TOKEN)
    expect(cmd).toContain(`${SESSION_TOKEN_VAR}=$(cat '${tokenFile}') && export ${SESSION_TOKEN_VAR} && rm -f '${tokenFile}'`)
    expect(cmd).toContain(`mcp_servers.hydra.env_vars=["${SESSION_TOKEN_VAR}"]`)
    expect(readFileSync(tokenFile, 'utf8')).toBe(TOKEN)
  })
  test('its own token, not one it inherited', () => {
    const saved = process.env[SESSION_TOKEN_VAR]
    process.env[SESSION_TOKEN_VAR] = 'inherited-from-another-session'
    try {
      expect(codexSpawnEnv({ CODEX_HOME: '/tmp/h' }, { [SESSION_TOKEN_VAR]: TOKEN })[SESSION_TOKEN_VAR]).toBe(TOKEN)
      expect(codexSpawnEnv({ CODEX_HOME: '/tmp/h', [SESSION_TOKEN_VAR]: 'smuggled' })[SESSION_TOKEN_VAR]).toBeUndefined()
      expect(codexSpawnEnv()[SESSION_TOKEN_VAR]).toBeUndefined()

    } finally { if (saved === undefined) delete process.env[SESSION_TOKEN_VAR]; else process.env[SESSION_TOKEN_VAR] = saved }
  })
})

test('the pane\'s step, run by a shell: exports the token and removes the file; an unreadable file stops the chain', () => {
  const { load, path } = writeSessionToken('tok-t', SID, TOKEN)
  const out = execFileSync('sh', ['-c', `${load} && sh -c 'printf %s "$${SESSION_TOKEN_VAR}"'`], { encoding: 'utf8' })
  expect(out).toBe(TOKEN)   // exported: a child process (the hydra CLI) sees it
  expect(existsSync(path)).toBe(false)
  expect(() => execFileSync('sh', ['-c', `${load} && echo reached`], { encoding: 'utf8', stdio: 'pipe' })).toThrow()
})

test('a failed launch leaves no token file (removeLaunchFiles)', () => {
  const { path } = writeSessionToken('tok-t', SID, TOKEN)
  removeLaunchFiles({ tmuxName: 'tok-t', sessionId: SID })
  expect(existsSync(path)).toBe(false)
})

test('a fork asked a question is no session: it carries no token', () => {
  expect(askForkEnv({ PATH: '/bin', [SESSION_TOKEN_VAR]: TOKEN })[SESSION_TOKEN_VAR]).toBeUndefined()
})

describe('what the CLI says of its caller', () => {
  test('a token: presented', () => expect(callerClaim({ [SESSION_TOKEN_VAR]: TOKEN, HYDRA_SESSION_ID: 'x' })).toEqual({ token: TOKEN }))
  for (const v of ['HYDRA_SESSION_ID', 'HYDRA_SESSION_NAME', 'HYDRA_THREAD_ID', 'HYDRA_SESSION_TYPE', 'HYDRA_RESTRICTED', 'HYDRA_WRITE_CONFINED']) {
    test(`${v} alone: a session's environment without a token, never the operator`, () => expect(callerClaim({ [v]: '1' })).toEqual({ inSession: true }))
  }
  test('no hydra variable at all: the operator\'s shell', () => {
    expect(callerClaim({ PATH: '/bin', DAEMON_SOCK: '/s' })).toBeUndefined()
  })
  test('main\'s HYDRA_ROLE is not a session variable, but it says main: the operator\'s shell that waits like a session on a destroy; a token or session variable outranks it', () => {
    expect(callerClaim({ PATH: '/bin', HYDRA_ROLE: 'main', DAEMON_SOCK: '/s' })).toEqual({ main: true })
    expect(callerClaim({ HYDRA_ROLE: 'main', HYDRA_SESSION_ID: 'x' })).toEqual({ inSession: true })
    expect(callerClaim({ HYDRA_ROLE: 'main', [SESSION_TOKEN_VAR]: TOKEN })).toEqual({ token: TOKEN })
  })
})

test('every CLI request carries the claim (sendRequest, the CLI\'s one way to the daemon)', async () => {
  const { sendRequest } = await import('../../cli/helpers.js')
  const { createServer } = await import('net')
  const sock = join(mkdtempSync(join(tmpdir(), 'hydra-cli-claim-')), 's.sock')
  const got: Array<Record<string, unknown>> = []
  const server = createServer(c => c.on('data', d => { got.push(JSON.parse(String(d).trim())); c.end('{"ok":true}\n') }))
  await new Promise<void>(r => server.listen(sock, r))
  // Whatever session this test runs in, its identity is set aside: each call's environment is the case under test.
  const saved = Object.fromEntries(SESSION_IDENTITY_VARS.map(v => [v, process.env[v]]))
  try {
    for (const v of SESSION_IDENTITY_VARS) delete process.env[v]
    process.env[SESSION_TOKEN_VAR] = TOKEN
    await sendRequest(sock, { type: 'cli', command: 'list', id: '1', params: {} })
    delete process.env[SESSION_TOKEN_VAR]; process.env.HYDRA_SESSION_ID = 'x'
    await sendRequest(sock, { type: 'cli', command: 'list', id: '2', params: {} })
    delete process.env.HYDRA_SESSION_ID
    await sendRequest(sock, { type: 'cli', command: 'list', id: '3', params: {} })
  } finally {
    for (const [v, val] of Object.entries(saved)) { if (val === undefined) delete process.env[v]; else process.env[v] = val }
    server.close()
  }
  expect(got.map(r => r.caller)).toEqual([{ token: TOKEN }, { inSession: true }, undefined])
})
