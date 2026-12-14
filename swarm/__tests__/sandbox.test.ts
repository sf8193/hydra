import { afterAll, describe, expect, test } from 'bun:test'
import { execFileSync } from 'child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { dirname, join } from 'path'
import { newSandboxRoot, SANDBOX_EXEC, sandboxed, sandboxEnv, sandboxPaths, sandboxProfile, sandboxRefusal, stopSandbox, tmuxSocket } from '../sandbox.js'

// What a runner started from inside a live hydra session inherits: its session identity, its chat and GitHub tokens, its tmux.
const OPERATOR_ENV = {
  PATH: '/usr/bin:/bin', HOME: '/Users/op', LANG: 'en_US.UTF-8',
  HYDRA_SESSION_ID: 's1', HYDRA_SESSION_TOKEN: 'sess-tok', HYDRA_STATE_DIR: '/Users/op/.claude/channels/discord', HYDRA_FALLBACK_OAUTH_TOKEN: 'fb',
  CLAUDECODE: '1', CLAUDE_PID: '42', CLAUDE_CONFIG_DIR: '/Users/op/.claude', CLAUDE_CODE_SESSION_ID: 'c1', CLAUDE_CODE_OAUTH_TOKEN: 'op-oauth',
  CLAUDE_CODE_PLUGIN_DIRS: '/Users/op/.claude/plugins', DISCORD_BOT_TOKEN: 'd', DISCORD_STATE_DIR: '/Users/op/.claude/channels/discord',
  SLACK_BOT_TOKEN: 's', SLACK_APP_TOKEN: 'sa', GH_TOKEN: 'gh', GITHUB_TOKEN: 'ghb', SSH_AUTH_SOCK: '/tmp/agent', TMUX: '/tmp/tmux-501/default,1,0', TMUX_PANE: '%1',
  ANTHROPIC_API_KEY: 'sk', SPAWN_CWD: '/Users/op/trading',
}

describe('sandboxEnv', () => {
  const p = sandboxPaths('/tmp/hydra-swarm-ana-x')

  // Regression: a sandboxed hydra or persona agent acting as the operator's session, posting with the operator's chat or GitHub
  // tokens, or driving the operator's tmux server.
  test('carries none of the operator session, chat, GitHub or tmux variables', () => {
    const env = sandboxEnv(OPERATOR_ENV, p, { ports: { chat: 9001, work: 9002 }, operatorHome: '/Users/op' })
    for (const k of ['HYDRA_SESSION_ID', 'HYDRA_SESSION_TOKEN', 'HYDRA_FALLBACK_OAUTH_TOKEN', 'CLAUDECODE', 'CLAUDE_PID', 'CLAUDE_CODE_SESSION_ID',
      'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CODE_PLUGIN_DIRS', 'DISCORD_BOT_TOKEN', 'DISCORD_STATE_DIR', 'SLACK_BOT_TOKEN', 'SLACK_APP_TOKEN',
      'GH_TOKEN', 'GITHUB_TOKEN', 'SSH_AUTH_SOCK', 'TMUX', 'TMUX_PANE', 'ANTHROPIC_API_KEY']) expect(env[k]).toBeUndefined()
    for (const v of Object.values(env)) expect(v).not.toContain('/Users/op/.claude')
    expect(env).toMatchObject({
      HOME: p.home, CLAUDE_CONFIG_DIR: p.config, HYDRA_STATE_DIR: p.state, SPAWN_CWD: p.work, TMUX_TMPDIR: p.tmux,
      GH_CONFIG_DIR: p.gh, LOCAL_CHAT_PORT: '9001', TMPDIR: p.tmp, CLAUDE_CODE_TMPDIR: p.tmp, BUN_INSTALL_CACHE_DIR: p.cache,
      GIT_SSH_COMMAND: 'ssh -F /dev/null -o IdentityAgent=none -o IdentitiesOnly=yes -i /dev/null', CHAT_PLATFORM: 'local', HYDRA_NO_LAUNCHD: '1', LANG: 'en_US.UTF-8',
    })
    expect(env.PATH.split(':').slice(0, 2)).toEqual([join(p.home, '.local', 'bin'), p.bin])
  })

  // Regression: PATH reaching into the operator's home (an installed hydra, a repo's node_modules/.bin) that the sandbox cannot read.
  test("keeps only the toolchain folders of the operator's home on PATH", () => {
    const env = sandboxEnv({ PATH: '/Users/op/.asdf/shims:/Users/op/trading/hydra/node_modules/.bin:/Users/op/.local/bin:/usr/bin' }, p, { ports: { chat: 1, work: 2 }, operatorHome: '/Users/op' })
    expect(env.PATH.split(':').slice(2)).toEqual(['/Users/op/.asdf/shims', '/usr/bin'])
  })

  test('only the persona agent gets the sign-in token', () => {
    expect(sandboxEnv(OPERATOR_ENV, p, { ports: { chat: 1, work: 2 }, operatorHome: '/Users/op', token: 'swarm-tok' }).CLAUDE_CODE_OAUTH_TOKEN).toBe('swarm-tok')
  })
})

describe('sandboxRefusal', () => {
  const op = mkdtempSync(join(tmpdir(), 'swarm-op-'))
  mkdirSync(join(op, '.claude'))
  const p = sandboxPaths(mkdtempSync(join(tmpdir(), 'swarm-box-')))
  const env = sandboxEnv({ PATH: '/usr/bin' }, p, { ports: { chat: 1, work: 2 }, operatorHome: op })

  test('a sandbox under a temp dir is fine', () => expect(sandboxRefusal(env, op)).toBeUndefined())

  // Regression: a daemon in the sandbox syncing hydra's bridge plugin into the operator's ~/.claude, hijacking live sessions.
  test("refuses a config dir that is, or links to, the operator's ~/.claude, and an unset HOME", () => {
    expect(sandboxRefusal(env, undefined)).toContain('HOME is unset')
    expect(sandboxRefusal({ ...env, CLAUDE_CONFIG_DIR: join(op, '.claude') }, op)).toContain('CLAUDE_CONFIG_DIR')
    const link = join(p.root, 'sneaky')
    symlinkSync(join(op, '.claude'), link)
    expect(sandboxRefusal({ ...env, CLAUDE_CONFIG_DIR: link }, op)).toContain('CLAUDE_CONFIG_DIR')
    expect(sandboxRefusal({ ...env, HYDRA_STATE_DIR: join(op, '.claude', 'channels', 'local') }, op)).toContain('HYDRA_STATE_DIR')
  })
})

// Regression: a persona (or the hydra it runs) reading the operator's files or tokens, writing outside its box, reaching the
// operator's local services, launching an app outside the sandbox, or signalling the operator's processes. Against the real
// sandbox-exec, so macOS only.
describe.skipIf(!existsSync(SANDBOX_EXEC))('the sandbox profile', () => {
  const op = mkdtempSync(join(tmpdir(), 'swarm-op-'))
  for (const d of ['.ssh', '.config/graphite', '.asdf']) mkdirSync(join(op, d), { recursive: true })
  writeFileSync(join(op, '.ssh', 'id_ed25519'), 'KEY')
  writeFileSync(join(op, '.config', 'graphite', 'user_config'), 'TOKEN')
  writeFileSync(join(op, '.asdf', 'tool'), 'ok')
  const elsewhere = mkdtempSync(join(tmpdir(), 'swarm-else-'))
  const tokenFile = join(elsewhere, 'token')
  writeFileSync(tokenFile, 'TOKEN')
  const own = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } })
  const other = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } })
  const p = sandboxPaths(newSandboxRoot('spec'))
  mkdirSync(p.box)
  writeFileSync(p.profile, sandboxProfile(p, { operatorHome: op, tokenFile, ports: { chat: own.port, work: 1 } }))
  const sh = (script: string) => {
    const [cmd, ...args] = sandboxed(p, ['sh', '-c', script])
    try { execFileSync(cmd, args, { stdio: 'pipe', cwd: p.box }); return true } catch { return false }
  }

  test('writes inside the box only, and reads nothing of the home but the toolchain', () => {
    expect(sh(`echo ok > '${p.box}/inside'`)).toBe(true)
    expect(sh(`echo x > '${p.root}/runner.pid'`)).toBe(false) // the runner's records sit outside the box
    expect(sh(`echo x > '${op}/escape'`)).toBe(false)
    expect(existsSync(join(op, 'escape'))).toBe(false)
    expect(sh(`cat '${op}/.asdf/tool'`)).toBe(true)
    expect(sh(`cat '${op}/.ssh/id_ed25519'`)).toBe(false)
    expect(sh(`cat '${op}/.config/graphite/user_config'`)).toBe(false)
    expect(sh(`cat '${tokenFile}'`)).toBe(false)
    expect(sh(`kill -0 ${process.pid}`)).toBe(false)
  })

  test("reaches its own localhost port, not another one", () => {
    expect(sh(`nc -z 127.0.0.1 ${own.port}`)).toBe(true)
    expect(sh(`nc -z 127.0.0.1 ${other.port}`)).toBe(false)
  })

  test('cannot launch an app, which would run outside the sandbox, nor run the scripting tools', () => {
    const app = join(elsewhere, 'marker.app')
    const marker = join(elsewhere, 'launched')
    execFileSync('osacompile', ['-o', app, '-e', `do shell script "touch ${marker}"`])
    expect(sh(`/usr/bin/open -g -j -n '${app}'`)).toBe(false)
    Bun.sleepSync(2000)
    expect(existsSync(marker)).toBe(false)
    expect(sh(`osascript -e 'return 1'`)).toBe(false)
  })

  afterAll(() => {
    own.stop(true)
    other.stop(true)
    for (const d of [p.root, op, elsewhere]) rmSync(d, { recursive: true, force: true })
  })
})

// Regression: a persona planting a link at its tmux socket so that teardown kills another tmux server (the operator's).
test.skipIf(!Bun.which('tmux'))("teardown kills no tmux server but the sandbox's own", () => {
  const p = sandboxPaths(newSandboxRoot('spec'))
  const victim = join(p.root, 'victim.sock')
  execFileSync('tmux', ['-S', victim, 'new-session', '-d', 'sleep 60'])
  mkdirSync(dirname(tmuxSocket(p)), { recursive: true })
  symlinkSync(victim, tmuxSocket(p))
  stopSandbox(p, [])
  const victimAlive = (() => { try { execFileSync('tmux', ['-S', victim, 'has-session'], { stdio: 'ignore' }); return true } catch { return false } })()
  try { execFileSync('tmux', ['-S', victim, 'kill-server'], { stdio: 'ignore' }) } catch {}
  rmSync(p.root, { recursive: true, force: true })
  expect(victimAlive).toBe(true)
})
