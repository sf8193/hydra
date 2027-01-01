// End-to-end localhost WSS integration test for Step 3:
// 1. Remote worktree create + trust pre-approval under farStateDir + farSpawnCwd.
// 2. Structured Host.launch over WSS exports DAEMON_SOCK, HYDRA_SESSION_TOKEN, CLAUDE_CODE_OAUTH_TOKEN
//    and unlinks .token/.claude-oauth BEFORE claude executes (never in argv).
// 3. Far-auth-first: far ANTHROPIC_API_KEY and unlocked far claude.ai login skip daemon fallback OAuth.
// 4. Host.stop(tmuxName, sessionId) + worktree destroy clean tmux session, prompt/token files, and worktree.
// 5. ClaudeEngine.launch refuses remote confined specialists and disconnected hosts; connectHost redacts secrets.

import { afterAll, afterEach, describe, expect, test } from 'bun:test'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { serveBridgeConnection } from '../../app/bridge-server.js'
import { connectHost, type HostConnectHandle } from '../../cli/host-connect.js'
import { killSession } from '../../app/lifecycle/kill.js'
import { ClaudeEngine } from '../../engines/claude-engine.js'
import { _resetSignInForTesting } from '../../infra/claude-signin.js'
import { launchClaudeOnHost } from '../../infra/host/local-launch.js'
import { hosts } from '../../infra/host/pool.js'
import { WsHost, WsHostHub } from '../../infra/host/ws-host.js'
import { sessionTokenDir, spawnPromptDir } from '../../infra/launch-files.js'
import { tmuxSync } from '../../infra/tmux.js'
import { registry, threadRegistry, type SessionInfo } from '../../sessions/registry.js'
import type { HostName } from '../../shared/host-protocol.js'
import { PolicyRefusal } from '../../shared/launch-policy.js'
import { gitCommit, gitInit } from './git-fixture.js'
import './arm-gate.js'

const origStderrWrite = process.stderr.write
process.stderr.write = (() => true) as typeof process.stderr.write
afterAll(() => { process.stderr.write = origStderrWrite })

const MINI = 'mini-step3' as HostName
const TOKEN = 'step3-secret-host-token'
const TOKEN_ENV = 'HYDRA_HOST_TOKEN_MINI_STEP3'
const DAEMON_ID = 'step3-daemon-1'

const dirs: string[] = []
const hubs: WsHostHub[] = []
const workers: HostConnectHandle[] = []
const tmuxNames: string[] = []
let activeHost: WsHost | undefined

const savedPath = process.env.PATH
const savedClaudeConfig = process.env.CLAUDE_CONFIG_DIR
const savedApiKey = process.env.ANTHROPIC_API_KEY
const savedFakeLoggedIn = process.env.FAKE_CLAUDE_LOGGED_IN
const savedFakeRecord = process.env.FAKE_CLAUDE_RECORD

function tmpDir(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(d)
  return d
}

function deferred<T = void>() {
  let resolve!: (v: T) => void
  const promise = new Promise<T>(res => { resolve = res })
  return { promise, resolve }
}

async function waitForFile(path: string, timeoutMs = 4_000): Promise<string> {
  const deadline = performance.now() + timeoutMs
  while (performance.now() < deadline) {
    if (existsSync(path)) {
      const content = readFileSync(path, 'utf8')
      if (content.trim().endsWith('}')) return content
    }
    await Bun.sleep(20)
  }
  throw new Error(`timed out waiting for ${path}`)
}

function installFakeClaude(binDir: string, farStateDir: string): void {
  const script = join(binDir, 'claude')
  writeFileSync(join(binDir, 'far-state-dir'), farStateDir)
  writeFileSync(script, `#!/usr/bin/env bun
import { existsSync, readFileSync, writeFileSync } from 'fs'
import { dirname, join } from 'path'
const args = process.argv.slice(2)
if (args[0] === 'auth' && args[1] === 'status' && args[2] === '--json') {
  if (process.env.FAKE_CLAUDE_LOGGED_IN === '1') {
    console.log(JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', loginExpiresAt: '2099-01-01T00:00:00.000Z' }))
  } else {
    console.log(JSON.stringify({ loggedIn: false, authMethod: null, loginExpiresAt: null }))
  }
  process.exit(0)
}
const recPath = process.env.FAKE_CLAUDE_RECORD
if (recPath) {
  const stateDir = readFileSync(join(dirname(process.argv[1]!), 'far-state-dir'), 'utf8').trim()
  const tmux = process.env.HYDRA_SESSION_NAME ?? ''
  const sid = process.env.HYDRA_SESSION_ID ?? ''
  const promptPath = stateDir + '/spawn-prompts/' + tmux + '-' + sid + '.prompt'
  const tokenPath = stateDir + '/session-tokens/' + tmux + '-' + sid + '.token'
  const oauthPath = stateDir + '/session-tokens/' + tmux + '-' + sid + '.claude-oauth'
  const apiKeyPath = stateDir + '/session-tokens/' + tmux + '-' + sid + '.anthropic-key'
  writeFileSync(recPath, JSON.stringify({
    cwd: process.cwd(),
    args,
    DAEMON_SOCK: process.env.DAEMON_SOCK ?? '',
    HYDRA_SESSION_TOKEN: process.env.HYDRA_SESSION_TOKEN ?? '',
    CLAUDE_CODE_OAUTH_TOKEN: process.env.CLAUDE_CODE_OAUTH_TOKEN ?? '',
    ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY ?? '',
    CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR ?? '',
    CHAT_PLATFORM: process.env.CHAT_PLATFORM ?? '',
    promptFileExists: existsSync(promptPath),
    tokenFileExists: existsSync(tokenPath),
    oauthFileExists: existsSync(oauthPath),
    anthropicKeyFileExists: existsSync(apiKeyPath),
  }))
}
await Bun.sleep(30_000)
`)
  chmodSync(script, 0o755)
}

async function setupRemote() {
  const daemonState = tmpDir('s3-daemon-')
  const farState = tmpDir('s3-far-')
  const farSpawnCwd = tmpDir('s3-cwd-')
  const farClaudeConfig = tmpDir('s3-claude-')
  const binDir = tmpDir('s3-bin-')
  const repoDir = join(farSpawnCwd, 'repo')

  gitInit(repoDir, '-b', 'main')
  gitCommit(repoDir, 'init', '--allow-empty')
  writeFileSync(join(farClaudeConfig, '.claude.json'), JSON.stringify({ projects: {} }))
  installFakeClaude(binDir, farState)

  process.env.PATH = `${binDir}:${savedPath ?? ''}`
  process.env.CLAUDE_CONFIG_DIR = farClaudeConfig
  delete process.env.ANTHROPIC_API_KEY
  delete process.env.FAKE_CLAUDE_LOGGED_IN
  _resetSignInForTesting()

  const host = new WsHost({ config: { name: MINI, tokenEnv: TOKEN_ENV }, daemonId: DAEMON_ID })
  activeHost = host
  const hubConnected = deferred()
  const hub = new WsHostHub({
    server: { port: 0, hostname: '127.0.0.1' },
    hosts: [host],
    stateDir: daemonState,
    daemonId: DAEMON_ID,
    resolveToken: env => (env === TOKEN_ENV ? TOKEN : undefined),
    onBridgeOpen: (h, sock) => serveBridgeConnection(sock, h),
    onHostConnected: () => hubConnected.resolve(),
    log: () => {},
  })
  hubs.push(hub)
  const workerReady = deferred()
  const worker = connectHost({
    url: `ws://127.0.0.1:${hub.port}/ws`,
    host: MINI,
    stateDir: farState,
    spawnCwd: farSpawnCwd,
    tokenEnv: TOKEN_ENV,
    env: { ...process.env, [TOKEN_ENV]: TOKEN },
    onStateChange: s => { if (s === 'connected') workerReady.resolve() },
  })
  workers.push(worker)
  await Promise.all([hubConnected.promise, workerReady.promise])
  hosts.configure([host])

  return { host, farState, farSpawnCwd, farClaudeConfig, repoDir }
}

function restoreEnv() {
  if (savedPath === undefined) delete process.env.PATH; else process.env.PATH = savedPath
  if (savedClaudeConfig === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = savedClaudeConfig
  if (savedApiKey === undefined) delete process.env.ANTHROPIC_API_KEY; else process.env.ANTHROPIC_API_KEY = savedApiKey
  if (savedFakeLoggedIn === undefined) delete process.env.FAKE_CLAUDE_LOGGED_IN; else process.env.FAKE_CLAUDE_LOGGED_IN = savedFakeLoggedIn
  if (savedFakeRecord === undefined) delete process.env.FAKE_CLAUDE_RECORD; else process.env.FAKE_CLAUDE_RECORD = savedFakeRecord
  _resetSignInForTesting()
}

afterEach(async () => {
  for (const name of tmuxNames.splice(0)) {
    if (activeHost?.connected) await activeHost.stop(name).catch(() => {})
  }
  activeHost = undefined
  hosts.configure([])
  for (const w of workers.splice(0)) w.stop()
  for (const h of hubs.splice(0)) h.stop()
  restoreEnv()
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

describe('Step 3 remote worktree, Host.launch, far-auth-first, and cleanup', () => {
  // Regression: remote create, launch with fallback OAuth, immediate token/oauth unlink before claude execs, and full stop+destroy cleanup.
  test('creates worktree, launches real tmux session via WsHost, unlinks tokens before claude runs, and cleans up', async () => {
    const { host, farState, farSpawnCwd, farClaudeConfig } = await setupRemote()
    const recordPath = join(farState, 'fake-claude.json')
    process.env.FAKE_CLAUDE_RECORD = recordPath

    const wtRes = await host.worktree({
      kind: 'create',
      repoName: 'repo',
      branchName: 'wt/s3-e2e',
      dirSuffix: 'repo-s3-e2e',
    })
    if (!wtRes.ok) throw new Error(wtRes.reason)
    expect(wtRes.worktree.path.startsWith(join(farSpawnCwd, '.worktrees'))).toBe(true)
    expect(existsSync(wtRes.worktree.path)).toBe(true)
    // Both the worktree and its main repository must be pre-approved on the owning host's Claude config dir.
    const createTrust = JSON.parse(readFileSync(join(farClaudeConfig, '.claude.json'), 'utf8'))
    expect(createTrust.projects[wtRes.worktree.path]?.hasTrustDialogAccepted).toBe(true)
    expect(createTrust.projects[wtRes.worktree.repo]?.hasTrustDialogAccepted).toBe(true)

    const tmuxName = 's3-e2e-sess'
    const sessionId = '11111111-1111-4111-8111-111111111111'
    const sessionToken = 'tok-secret-value-xyz'
    const oauthToken = 'oauth-fallback-secret-abc'
    tmuxNames.push(tmuxName)

    const launched = await host.launch({
      tmuxName,
      sessionId,
      model: 'claude-opus-4-1',
      platform: 'discord',
      mode: { kind: 'fresh', prompt: 'secret-prompt-body' },
      cwd: wtRes.worktree.path,
      worktreePath: wtRes.worktree.path,
      sessionToken,
      fallbackOAuthToken: oauthToken,
    })
    if (!launched.ok) throw new Error(launched.reason)
    expect(launched.liveness).toBe('alive')
    expect(launched.signInVia).toBe('fallback')
    expect(launched.claudeSessionId).toBeTruthy()
    expect(launched.exitFilePath.startsWith(join(farState, 'spawn-logs'))).toBe(true)

    const rec = JSON.parse(await waitForFile(recordPath)) as {
      cwd: string; args: string[]; DAEMON_SOCK: string; HYDRA_SESSION_TOKEN: string; CLAUDE_CODE_OAUTH_TOKEN: string
      CLAUDE_CONFIG_DIR: string; promptFileExists: boolean; tokenFileExists: boolean; oauthFileExists: boolean
    }
    expect(rec.DAEMON_SOCK).toBe(join(farState, `bridge-${DAEMON_ID}.sock`))
    expect(rec.HYDRA_SESSION_TOKEN).toBe(sessionToken)
    expect(rec.CLAUDE_CODE_OAUTH_TOKEN).toBe(oauthToken)
    expect(rec.CLAUDE_CONFIG_DIR).toBe(farClaudeConfig)
    expect(rec.tokenFileExists).toBe(false)
    expect(rec.oauthFileExists).toBe(false)
    expect(rec.promptFileExists).toBe(true)
    expect(rec.args.join(' ')).not.toContain(sessionToken)
    expect(rec.args.join(' ')).not.toContain(oauthToken)
    expect(rec.args).toContain('secret-prompt-body')

    // Full cleanup via killSession: stops remote tmux, removes remote prompt/token files, and destroys remote worktree.
    const threadId = `th-${sessionId}`
    const info = {
      sessionId, tmuxName, threadId, topic: 'e2e', engine: 'claude', adapter: new ClaudeEngine({} as never),
      sessionType: 'thread_owner', createdAt: Date.now(), lastActive: Date.now(), listening: false,
      host: MINI, worktree: wtRes.worktree, forceWorktreeCleanup: true,
    } as unknown as SessionInfo
    registry.set(sessionId, info)
    registry.setThread(threadId, sessionId)
    threadRegistry.threads.set(threadId, { threadId, topic: 'e2e', respawnCount: 0, createdAt: 1, lastActive: 1, totalMessages: 0, sessionHistory: [] })
    const promptPath = join(spawnPromptDir(farState), `${tmuxName}-${sessionId}.prompt`)
    try {
      await killSession(info, 'step3 e2e kill', { threadGone: true, silent: true })
      const deadline = performance.now() + 4_000
      while (performance.now() < deadline && (existsSync(wtRes.worktree.path) || existsSync(promptPath))) await Bun.sleep(20)
    } finally {
      registry.delete(sessionId)
      registry.deleteThread(threadId)
      threadRegistry.threads.delete(threadId)
    }
    expect(host.view().liveness(tmuxName)).toBe('dead')
    expect(existsSync(promptPath)).toBe(false)
    expect(existsSync(join(sessionTokenDir(farState), `${tmuxName}-${sessionId}.token`))).toBe(false)
    expect(existsSync(join(sessionTokenDir(farState), `${tmuxName}-${sessionId}.claude-oauth`))).toBe(false)
    expect(existsSync(wtRes.worktree.path)).toBe(false)
  })

  // Regression: far ANTHROPIC_API_KEY and far claude.ai login must win over daemon-supplied fallbackOAuthToken.
  test('far-auth-first skips fallbackOAuthToken for far API key and unlocked far login', async () => {
    const { host, farState, farSpawnCwd } = await setupRemote()

    // Case 1: far ANTHROPIC_API_KEY wins over a stale CLAUDE_CODE_OAUTH_TOKEN on a running tmux server without ANTHROPIC_API_KEY.
    const recApi = join(farState, 'rec-api.json')
    process.env.FAKE_CLAUDE_RECORD = recApi
    tmuxNames.push('s3-seed')
    expect(await host.start({ tmuxName: 's3-seed', command: 'sleep 30' })).toBe('alive')
    tmuxSync(['set-environment', '-gu', 'ANTHROPIC_API_KEY'])
    tmuxSync(['set-environment', '-g', 'FAKE_CLAUDE_RECORD', recApi])
    tmuxSync(['set-environment', '-g', 'CLAUDE_CODE_OAUTH_TOKEN', 'stale-tmux-oauth'])
    process.env.ANTHROPIC_API_KEY = 'sk-far-test-key'
    tmuxNames.push('s3-api')
    try {
      const rApi = await host.launch({
        tmuxName: 's3-api',
        sessionId: '22222222-2222-4222-8222-222222222222',
        model: 'claude-opus-4-1',
        platform: 'discord',
        mode: { kind: 'fresh', prompt: 'hi' },
        cwd: farSpawnCwd,
        fallbackOAuthToken: 'oauth-must-not-stage',
      })
      if (!rApi.ok) throw new Error(rApi.reason)
      expect(rApi.signInVia).toBe('api-key')
      const apiData = JSON.parse(await waitForFile(recApi)) as {
        args: string[]; CLAUDE_CODE_OAUTH_TOKEN: string; ANTHROPIC_API_KEY: string; oauthFileExists: boolean; anthropicKeyFileExists: boolean
      }
      expect(apiData.ANTHROPIC_API_KEY).toBe('sk-far-test-key')
      expect(apiData.anthropicKeyFileExists).toBe(false)
      expect(apiData.args.join(' ')).not.toContain('sk-far-test-key')
      expect(apiData.CLAUDE_CODE_OAUTH_TOKEN).toBe('')
      expect(apiData.oauthFileExists).toBe(false)
      expect(await host.stop('s3-api')).toBe('stopped')
      await host.cleanLaunchFiles({ tmuxName: 's3-api', sessionId: '22222222-2222-4222-8222-222222222222' })
    } finally {
      try { tmuxSync(['set-environment', '-gu', 'CLAUDE_CODE_OAUTH_TOKEN']) } catch {}
      try { tmuxSync(['set-environment', '-gu', 'FAKE_CLAUDE_RECORD']) } catch {}
      await host.stop('s3-seed').catch(() => {})
    }

    // Case 2: unlocked far claude.ai login.
    delete process.env.ANTHROPIC_API_KEY
    process.env.FAKE_CLAUDE_LOGGED_IN = '1'
    _resetSignInForTesting()
    const recLogin = join(farState, 'rec-login.json')
    process.env.FAKE_CLAUDE_RECORD = recLogin
    // The daemon keeps its token back from a login that holds; a token the tmux server started with must still not outrank that login.
    tmuxNames.push('s3-seed2')
    expect(await host.start({ tmuxName: 's3-seed2', command: 'sleep 30' })).toBe('alive')
    tmuxSync(['set-environment', '-g', 'FAKE_CLAUDE_RECORD', recLogin])
    tmuxSync(['set-environment', '-g', 'CLAUDE_CODE_OAUTH_TOKEN', 'stale-tmux-oauth'])
    tmuxNames.push('s3-login')
    try {
      const rLogin = await host.launch({
        tmuxName: 's3-login',
        sessionId: '33333333-3333-4333-8333-333333333333',
        model: 'claude-opus-4-1',
        platform: 'discord',
        mode: { kind: 'fresh', prompt: 'hi' },
        cwd: farSpawnCwd,
        loginHolds: true,
      })
      if (!rLogin.ok) throw new Error(rLogin.reason)
      expect(rLogin.signInVia).toBe('login')
      const loginData = JSON.parse(await waitForFile(recLogin)) as { CLAUDE_CODE_OAUTH_TOKEN: string; oauthFileExists: boolean }
      expect(loginData.CLAUDE_CODE_OAUTH_TOKEN).toBe('')
      expect(loginData.oauthFileExists).toBe(false)
      expect(await host.stop('s3-login')).toBe('stopped')
      await host.cleanLaunchFiles({ tmuxName: 's3-login', sessionId: '33333333-3333-4333-8333-333333333333' })
    } finally {
      for (const v of ['CLAUDE_CODE_OAUTH_TOKEN', 'FAKE_CLAUDE_RECORD']) { try { tmuxSync(['set-environment', '-gu', v]) } catch {} }
    }
  })

  // Regression: ClaudeEngine.launch refuses remote confined specialists and hosts without bridgeEndpoint; connectHost redacts launch secrets.
  test('ClaudeEngine guards remote confined/disconnected launches and connectHost redacts tokens in errors', async () => {
    const engine = new ClaudeEngine({} as never)
    const disconnected = new WsHost({ config: { name: MINI, tokenEnv: TOKEN_ENV }, daemonId: DAEMON_ID })
    hosts.configure([disconnected])

    await expect(engine.launch({
      sessionId: '44444444-4444-4444-8444-444444444444',
      tmuxName: 's3-disc',
      host: MINI,
      cwd: '/tmp',
      originalCwd: '/tmp',
      model: 'claude-opus-4-1',
      prompt: 'hi',
    })).rejects.toThrow('no known bridge socket')

    await expect(engine.launch({
      sessionId: '55555555-5555-4555-8555-555555555555',
      tmuxName: 's3-conf',
      host: MINI,
      cwd: '/tmp',
      originalCwd: '/tmp',
      model: 'claude-opus-4-1',
      prompt: 'hi',
      policy: { specialist: 'sec', id: 'sec-1', restricted: true, workdir: '/tmp', tools: ['Read'], servers: [] },
    })).rejects.toBeInstanceOf(PolicyRefusal)

    // Real redaction path: launchClaudeOnHost returns { ok: false, reason } containing secrets (no monkey-patch).
    const { host, farState, farSpawnCwd, farClaudeConfig } = await setupRemote()
    const refused = await host.launch({
      tmuxName: 's3-err',
      sessionId: '66666666-6666-4666-8666-666666666666',
      model: 'claude-opus-4-1',
      platform: 'discord',
      mode: { kind: 'fresh', prompt: 'secret-prompt-body-leak' },
      cwd: '/nonexistent/tok-leak/oauth-leak/secret-prompt-body-leak',
      sessionToken: 'tok-leak',
      fallbackOAuthToken: 'oauth-leak',
    })
    expect(refused.ok).toBe(false)
    if (!refused.ok) {
      expect(refused.reason).toContain('<redacted>')
      expect(refused.reason).not.toContain('tok-leak')
      expect(refused.reason).not.toContain('oauth-leak')
      expect(refused.reason).not.toContain('secret-prompt-body-leak')
    }
    // Short common prompts must not mangle error strings like "does not exist".
    const shortPrompt = await host.launch({
      tmuxName: 's3-short',
      sessionId: '77777777-7777-4777-8777-777777777777',
      model: 'claude-opus-4-1',
      platform: 'discord',
      mode: { kind: 'fresh', prompt: 'no' },
      cwd: '/nonexistent/path-check',
    })
    expect(shortPrompt.ok).toBe(false)
    if (!shortPrompt.ok) expect(shortPrompt.reason).toContain('does not exist')

    // Catch cleanup: if ctx.start throws after files are staged, launchClaudeOnHost removes prompt/token/key files.
    process.env.ANTHROPIC_API_KEY = 'sk-cleanup-test'
    const pFile = join(spawnPromptDir(farState), 's3-cleanup-88888888-8888-4888-8888-888888888888.prompt')
    const tFile = join(sessionTokenDir(farState), 's3-cleanup-88888888-8888-4888-8888-888888888888.token')
    const kFile = join(sessionTokenDir(farState), 's3-cleanup-88888888-8888-4888-8888-888888888888.anthropic-key')
    let stagedBeforeThrow = { prompt: false, token: false, key: false }
    const cleanFail = await launchClaudeOnHost(
      {
        tmuxName: 's3-cleanup',
        sessionId: '88888888-8888-4888-8888-888888888888',
        model: 'claude-opus-4-1',
        platform: 'discord',
        mode: { kind: 'fresh', prompt: 'cleanup-prompt' },
        cwd: farSpawnCwd,
        sessionToken: 'tok-cleanup',
      },
      {
        stateDir: farState,
        configDir: farClaudeConfig,
        spawnCwd: farSpawnCwd,
        bridgeEndpoint: join(farState, 'b.sock'),
        start: async () => {
          stagedBeforeThrow = { prompt: existsSync(pFile), token: existsSync(tFile), key: existsSync(kFile) }
          throw new Error('tmux boom')
        },
      },
    )
    expect(stagedBeforeThrow).toEqual({ prompt: true, token: true, key: true })
    expect(cleanFail).toEqual({ ok: false, reason: 'tmux boom' })
    expect(existsSync(pFile)).toBe(false)
    expect(existsSync(tFile)).toBe(false)
    expect(existsSync(kFile)).toBe(false)
  })
})
