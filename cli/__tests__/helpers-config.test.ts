import { test, expect, describe, beforeAll, beforeEach, afterEach } from 'bun:test'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readdirSync, existsSync, realpathSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpdir, homedir } from 'node:os'
import { resolveConfig, defaultPlatform, pickSocket, sourceStateDirEnv, buildDaemonEnvs, printResponse, byteModel } from '../helpers.js'
import type { CLIResponseView } from '../../shared/cli-protocol.js'
import { SCRUBBED_SPAWN_VARS } from '../../shared/spawn-env.js'
import { watchdogCovers } from '../migrate.js'
import { platformStateDir } from '../../shared/constants.js'
import type { HydraConfig } from '../helpers.js'

let savedEnv: NodeJS.ProcessEnv
/** A checkout with no .env, so only the state dir's is read. */
const NO_CHECKOUT = '/nonexistent-hydra-checkout'
const PINNED = { path: '/pinned/bin/bun' }
let stateDir: string

function writeEnv(body: string): void {
  writeFileSync(join(stateDir, '.env'), body)
}

function baseCfg(): HydraConfig {
  return {
    platform: 'slack', stateDir, hydraDir: '/hydra',
    daemonTmux: 'slack-daemon', byteTmux: 'slack-byte', transcribeTmux: 'hydra-transcribe',
    daemonLog: '/tmp/d.log', byteLog: '/tmp/b.log', watchdogLog: '/tmp/w.log',
    sockPath: join(stateDir, 'daemon.sock'),
    byteAuth: 'auto', byteChannel: '', socketTimeout: 15_000,
    configDir: '/cfg', spawnCwd: '/cwd', spawnCwdBlank: false, byteCwd: '/cwd',
  }
}

function cfg(over: Partial<HydraConfig> = {}): HydraConfig {
  return { ...baseCfg(), ...over }
}

beforeEach(() => {
  savedEnv = { ...process.env }
  for (const k of ['CLAUDE_CONFIG_DIR', 'SPAWN_CWD', 'HYDRA_MODEL', 'BYTE_CWD', ...SCRUBBED_SPAWN_VARS]) delete process.env[k]
  stateDir = mkdtempSync(join(tmpdir(), 'hydra-sd-'))
})

afterEach(() => {
  rmSync(stateDir, { recursive: true, force: true })
  for (const k of Object.keys(process.env)) if (!(k in savedEnv)) delete process.env[k]
  for (const [k, v] of Object.entries(savedEnv)) if (process.env[k] !== v) process.env[k] = v as string
})

// Regression: the CLI forwards BYTE_CHANNEL, CLAUDE_CONFIG_DIR, SPAWN_CWD and the like to the daemon it starts; the checkout's .env is
// shared by every platform, so a value there must not outrank the platform's state .env (a Discord main would greet a Slack channel).
test("the checkout's .env gives the CLI only the fallback token: the state .env's BYTE_CHANNEL stands", () => {
  const checkout = join(stateDir, 'hydra')
  mkdirSync(checkout)
  writeFileSync(join(checkout, '.env'), 'BYTE_CHANNEL=C0SLACK\n')
  writeEnv('BYTE_CHANNEL=123456789\n')
  sourceStateDirEnv(stateDir, checkout)
  expect(process.env.BYTE_CHANNEL).toBe('123456789')
})

test('configDir comes from the state-dir .env, not the ambient default', () => {
  writeEnv('CLAUDE_CONFIG_DIR=/tmp/byte-config\n')
  expect(sourceStateDirEnv(stateDir, NO_CHECKOUT).configDir).toBe('/tmp/byte-config')
})

test('real env beats the state-dir .env', () => {
  process.env.CLAUDE_CONFIG_DIR = '/tmp/from-real-env'
  writeEnv('CLAUDE_CONFIG_DIR=/tmp/from-dotenv\n')
  expect(sourceStateDirEnv(stateDir, NO_CHECKOUT).configDir).toBe('/tmp/from-real-env')
})

test('a set-but-empty CLAUDE_CONFIG_DIR falls back instead of yielding an empty path', () => {
  process.env.CLAUDE_CONFIG_DIR = ''
  expect(sourceStateDirEnv(stateDir, NO_CHECKOUT).configDir).toBe(join(homedir(), '.claude'))
})

test('a missing .env leaves the defaults intact', () => {
  const r = sourceStateDirEnv(stateDir, NO_CHECKOUT)
  expect(r.configDir).toBe(join(homedir(), '.claude'))
  expect(r.spawnCwdBlank).toBe(false)
})

test('inline comments are stripped from .env values', () => {
  writeEnv('CLAUDE_CONFIG_DIR=/tmp/byte-config  # bot config\n')
  expect(sourceStateDirEnv(stateDir, NO_CHECKOUT).configDir).toBe('/tmp/byte-config')
})

test('indented and CRLF .env lines are still honoured', () => {
  writeEnv("  CLAUDE_CONFIG_DIR=/tmp/byte-config\r\n\tSPAWN_CWD=/tmp/projects\r\n")
  const r = sourceStateDirEnv(stateDir, NO_CHECKOUT)
  expect(r.configDir).toBe('/tmp/byte-config')
  expect(r.spawnCwd).toBe('/tmp/projects')
})

test('a set-but-empty SPAWN_CWD is flagged rather than silently becoming homedir', () => {
  writeEnv('SPAWN_CWD=\n')
  const r = sourceStateDirEnv(stateDir, NO_CHECKOUT)
  expect(r.spawnCwdBlank).toBe(true)
  expect(r.spawnCwd).toBe(homedir())
})

test('an unset SPAWN_CWD is not flagged', () => {
  writeEnv('CHAT_PLATFORM=slack\n')
  expect(sourceStateDirEnv(stateDir, NO_CHECKOUT).spawnCwdBlank).toBe(false)
})

test('buildDaemonEnvs forwards HYDRA_MODEL so spawns do not fall back to the compiled default', () => {
  process.env.HYDRA_MODEL = 'claude-opus-5[1m]'
  expect(buildDaemonEnvs(cfg(), PINNED)).toContain(`HYDRA_MODEL='claude-opus-5[1m]'`)
})

test('buildDaemonEnvs omits HYDRA_MODEL when unset or blank', () => {
  expect(buildDaemonEnvs(cfg(), PINNED)).not.toContain('HYDRA_MODEL=')
  process.env.HYDRA_MODEL = '   '
  expect(buildDaemonEnvs(cfg(), PINNED)).not.toContain('HYDRA_MODEL=')
})

test('buildDaemonEnvs carries the resolved config dir', () => {
  expect(buildDaemonEnvs(cfg({ configDir: '/tmp/byte-config' }), PINNED)).toContain(`CLAUDE_CONFIG_DIR='/tmp/byte-config'`)
})

test('a blank SPAWN_CWD self-heals from the state-dir .env', () => {
  process.env.SPAWN_CWD = ''
  writeEnv('SPAWN_CWD=/tmp/projects\n')
  const r = sourceStateDirEnv(stateDir, NO_CHECKOUT)
  expect(r.spawnCwd).toBe('/tmp/projects')
  expect(r.spawnCwdBlank).toBe(false)
  expect(buildDaemonEnvs(cfg(r), PINNED)).toContain(`SPAWN_CWD='/tmp/projects'`)
})

test('a blank SPAWN_CWD with nothing in .env stays flagged and is emitted explicitly', () => {
  process.env.SPAWN_CWD = ''
  writeEnv('CHAT_PLATFORM=slack\n')
  const r = sourceStateDirEnv(stateDir, NO_CHECKOUT)
  expect(r.spawnCwdBlank).toBe(true)
  expect(buildDaemonEnvs(cfg(r), PINNED)).toContain("SPAWN_CWD=''")
})

test('buildDaemonEnvs still carries HYDRA_LOG added by the log-capping change', () => {
  expect(buildDaemonEnvs(cfg(), PINNED)).toContain(`HYDRA_LOG='/tmp/d.log'`)
})

// --- wiring: these drive resolveConfig itself, so they fail if the ordering
// regresses even though sourceStateDirEnv stays correct by construction.
// An explicit platform derives stateDir from ~/.claude/channels/<platform>
// (#344), so the temp state dir has to live there under a test-only name.

const TEST_PLATFORM = `hydratest-${process.pid}`
const channelsRoot = join(homedir(), '.claude', 'channels')

// A killed run (Ctrl-C, SIGKILL, OOM) skips the per-test finally. A leftover
// hydratest-* dir makes the bare `hydra` CLI refuse to auto-detect a platform,
// so sweep any stragglers before this file runs.
beforeAll(() => {
  if (!existsSync(channelsRoot)) return
  for (const d of readdirSync(channelsRoot).filter(d => d.startsWith('hydratest-'))) {
    rmSync(join(channelsRoot, d), { recursive: true, force: true })
  }
})
const testChannelDir = join(homedir(), '.claude', 'channels', TEST_PLATFORM)

function writePlatformEnv(body: string): void {
  mkdirSync(testChannelDir, { recursive: true })
  writeFileSync(join(testChannelDir, '.env'), body)
}

test('resolveConfig takes configDir from the state-dir .env, not the pre-source env', () => {
  try {
    writePlatformEnv('CLAUDE_CONFIG_DIR=/tmp/byte-config\n')
    expect(resolveConfig(TEST_PLATFORM).configDir).toBe('/tmp/byte-config')
  } finally {
    rmSync(testChannelDir, { recursive: true, force: true })
  }
})

test('resolveConfig takes byteCwd from the state-dir SPAWN_CWD', () => {
  try {
    writePlatformEnv('SPAWN_CWD=/tmp/projects\n')
    const cfg = resolveConfig(TEST_PLATFORM)
    expect(cfg.spawnCwd).toBe('/tmp/projects')
    expect(cfg.byteCwd).toBe('/tmp/projects')
  } finally {
    rmSync(testChannelDir, { recursive: true, force: true })
  }
})

test('resolveConfig: a set-but-empty BYTE_CWD falls back rather than producing `cd ""`', () => {
  try {
    writePlatformEnv('SPAWN_CWD=/tmp/projects\nBYTE_CWD=\n')
    expect(resolveConfig(TEST_PLATFORM).byteCwd).toBe('/tmp/projects')
  } finally {
    rmSync(testChannelDir, { recursive: true, force: true })
  }
})

test('without [main] model, the byte model comes from the state-dir HYDRA_MODEL', () => {
  try {
    writePlatformEnv("HYDRA_MODEL='claude-opus-5[1m]'\n")
    expect(byteModel(resolveConfig(TEST_PLATFORM)).model).toBe('claude-opus-5[1m]')
  } finally {
    rmSync(testChannelDir, { recursive: true, force: true })
  }
})

test('resolveConfig: state-dir HYDRA_MODEL wins over a stale ambient value (tmux env freeze)', () => {
  try {
    process.env.HYDRA_MODEL = 'claude-sonnet-5[1m]' // simulates a frozen tmux-server env
    writePlatformEnv("HYDRA_MODEL='claude-sonnet-5-5[1m]'\n")
    expect(byteModel(resolveConfig(TEST_PLATFORM)).model).toBe('claude-sonnet-5-5[1m]')
  } finally {
    rmSync(testChannelDir, { recursive: true, force: true })
  }
})

test('sourceStateDirEnv: state-dir .env wins over stale session/tmux daemon knobs, while caller-wins vars stay', () => {
  process.env.AUTO_CONVERGE_PCT = '50'
  process.env.SPAWN_CWD = '/stale/cwd'
  process.env.CLAUDE_CONFIG_DIR = '/caller/cfg'
  writeEnv('AUTO_CONVERGE_PCT=30\nSPAWN_CWD=/fresh/cwd\nCLAUDE_CONFIG_DIR=/file/cfg\n')
  const r = sourceStateDirEnv(stateDir, NO_CHECKOUT)
  expect(process.env.AUTO_CONVERGE_PCT).toBe('30')
  expect(r.spawnCwd).toBe('/fresh/cwd')
  expect(r.configDir).toBe('/caller/cfg')
})

test('a whitespace-only SPAWN_CWD never reaches byteCwd as whitespace', () => {
  process.env.SPAWN_CWD = '   '
  const r = sourceStateDirEnv(stateDir, NO_CHECKOUT)
  expect(r.spawnCwdBlank).toBe(true)
  expect(r.spawnCwd).toBe(homedir())
  expect(buildDaemonEnvs(cfg({ ...r, byteCwd: r.spawnCwd }), PINNED)).toContain("SPAWN_CWD=''")
})

function capturedHealth(data: Record<string, unknown>): string {
  const lines: string[] = []
  const real = console.log
  console.log = (...args: unknown[]) => { lines.push(args.join(' ')) }
  try { printResponse({ ok: true, command: 'health', data }, false) } finally { console.log = real }
  return lines.join('\n')
}

const HEALTH = {
  sessions: { total: 1, connected: 1, disconnected: 0 },
  tmux: 'ok',
  idempotency: { active: 0 },
}

test('hydra health names a refused restricted launch, with what to do; none reported, no line (#669)', () => {
  const out = capturedHealth({ ...HEALTH, refusedLaunches: [{ specialist: 'ops', why: 'it loaded an unlisted server', ageMin: 4 }] })
  expect(out).toContain('restricted specialist ops: launch REFUSED 4 min ago (it loaded an unlisted server) · fix: send it another message')
  expect(capturedHealth(HEALTH)).not.toContain('REFUSED')
  // an engine that cannot check what it loaded is refused too: the fix does not blame Claude Code's setup
  const other = capturedHealth({ ...HEALTH, refusedLaunches: [{ specialist: 'ops', why: 'the codex engine cannot check what it loaded', ageMin: 1 }] })
  expect(other).toContain("the engine's launch record (Claude Code: its debug file)")
  expect(other).not.toContain("check Claude Code's setup")
})

test('hydra health says a restricted specialist is refused on a macOS version the sandbox is not proven on, or runs there by opt-in; none reported, no line', () => {
  const refused = capturedHealth({ ...HEALTH, macosGate: { version: '13.4', allowed: false, specialists: ['ops', 'desk'] } })
  expect(refused).toMatch(/REFUSED: restricted specialists ops, desk: .*macOS 13\.4.*allow_unproven_macos = true/)
  const allowed = capturedHealth({ ...HEALTH, macosGate: { version: '13.4', allowed: true, specialists: ['ops'] } })
  expect(allowed).toMatch(/WARNING: restricted specialist ops: .*macOS 13\.4.*lets it run anyway/)
  expect(capturedHealth(HEALTH)).not.toContain('macOS')
})

test('sourceStateDirEnv loads the .env but keeps no scrubbed token in this process', () => {
  writeEnv(`${SCRUBBED_SPAWN_VARS.map(v => `${v}=seeded`).join('\n')}\nSPAWN_CWD=/tmp/x\n`)
  sourceStateDirEnv(stateDir, NO_CHECKOUT)
  expect(process.env.SPAWN_CWD).toBe('/tmp/x')
  for (const v of SCRUBBED_SPAWN_VARS) expect(process.env[v]).toBeUndefined()
})


test('resolveConfig: byteTmux honours BYTE_SESSION_NAME, and a blank one falls through', () => {
  process.env.BYTE_SESSION_NAME = 'custom-byte'
  expect(resolveConfig(TEST_PLATFORM).byteTmux).toBe('custom-byte')
  process.env.BYTE_SESSION_NAME = ''
  expect(resolveConfig(TEST_PLATFORM).byteTmux).toBe(`${TEST_PLATFORM}-byte`)
})

test('buildDaemonEnvs leads PATH with the pinned bun, so the daemon and every bun it starts run the pin', () => {
  process.env.PATH = '/caller/bun/bin:/usr/bin'
  expect(buildDaemonEnvs(cfg(), PINNED)).toStartWith(`PATH='/pinned/bin:/caller/bun/bin:/usr/bin' `)
})

test('buildDaemonEnvs leaves PATH alone when no bun path resolved', () => {
  process.env.PATH = '/usr/bin'
  expect(buildDaemonEnvs(cfg({ daemonLog: join(stateDir, 'd.log') }), { path: 'bun', fallback: 'x' })).toStartWith(`PATH='/usr/bin' `)
})

describe('a refused deliver, in text mode', () => {
  const refused = (response: CLIResponseView): { stderr: string[]; exit: number | undefined } => {
    const stderr: string[] = []
    let exit: number | undefined
    const err = console.error, ex = process.exit
    console.error = (...a: unknown[]) => { stderr.push(a.join(' ')) }
    process.exit = ((c?: number) => { exit = c; throw new Error('exit') }) as never
    try { printResponse(response, false) } catch (e) { if ((e as Error).message !== 'exit') throw e } finally { console.error = err; process.exit = ex }
    return { stderr, exit }
  }

  test('a deferred error line ends with [deferred], and the exit code is the daemon\'s, unchanged', () => {
    expect(refused({ ok: false, command: 'deliver', error: 'x is still booting', exitCode: 5, result: 'deferred' })).toEqual({ stderr: ['error: x is still booting [deferred]'], exit: 5 })
  })

  test('failed and done carry no suffix', () => {
    expect(refused({ ok: false, command: 'deliver', error: 'stuck: unknown_dialog', exitCode: 5, result: 'failed' })).toEqual({ stderr: ['error: stuck: unknown_dialog'], exit: 5 })
    expect(refused({ ok: false, command: 'deliver', error: 'already delivered', exitCode: 2, result: 'done' })).toEqual({ stderr: ['error: already delivered'], exit: 2 })
  })

  test('an error with no result word (any other command) prints as it always did', () => {
    expect(refused({ ok: false, command: 'kill', error: 'no such session' })).toEqual({ stderr: ['error: no such session'], exit: 1 })
  })
})

describe('defaultPlatform: which platform a command without one targets', () => {
  let channels: string
  beforeEach(() => {
    channels = mkdtempSync(join(tmpdir(), 'hydra-channels-'))
    for (const d of ['discord', 'slack']) mkdirSync(join(channels, d))
  })
  afterEach(() => rmSync(channels, { recursive: true, force: true }))

  test('CHAT_PLATFORM names the platform when two platform state dirs exist (#747)', () => {
    expect(defaultPlatform('discord', channels)).toBe('discord')
    expect(defaultPlatform(' slack ', channels)).toBe('slack')
  })

  test('two state dirs and no CHAT_PLATFORM (unset or blank) is refused, saying how to choose', () => {
    for (const v of [undefined, '  ']) expect(() => defaultPlatform(v, channels)).toThrow(/CHAT_PLATFORM not set and 2 platform state dirs exist\nset CHAT_PLATFORM .*--state-dir/)
  })

  test('a CHAT_PLATFORM that is not discord or slack is refused, not turned into a state dir', () => {
    for (const v of ['github', 'foo', '../x']) expect(() => defaultPlatform(v, channels)).toThrow(`CHAT_PLATFORM must be one of discord, slack, web, not "${v}"`)
  })

  test('a directory that is not a platform is no state dir', () => {
    rmSync(join(channels, 'slack'), { recursive: true })
    mkdirSync(join(channels, 'github'))
    expect(defaultPlatform(undefined, channels)).toBe('discord')
    mkdirSync(join(channels, 'slack'))
    expect(() => defaultPlatform(undefined, channels)).toThrow('2 platform state dirs')
  })

  test('one state dir is the platform; none is discord', () => {
    rmSync(join(channels, 'slack'), { recursive: true })
    expect(defaultPlatform(undefined, channels)).toBe('discord')
    rmSync(join(channels, 'discord'), { recursive: true })
    mkdirSync(join(channels, 'slack'))
    expect(defaultPlatform(undefined, channels)).toBe('slack')
    expect(defaultPlatform(undefined, join(channels, 'absent'))).toBe('discord')
  })
})

describe('pickSocket: which daemon a command talks to', () => {
  const both = { discord: '/d.sock', slack: '/s.sock' }

  test('CHAT_PLATFORM names the daemon when two are registered (#785)', () => {
    expect(pickSocket(both, undefined, 'discord')).toBe('/d.sock')
    expect(pickSocket(both, undefined, ' slack ')).toBe('/s.sock')
  })

  test('--daemon beats CHAT_PLATFORM; the only daemon is chosen without either', () => {
    expect(pickSocket(both, 'slack', 'discord')).toBe('/s.sock')
    expect(pickSocket({ slack: '/s.sock' }, undefined, undefined)).toBe('/s.sock')
    // Unlike defaultPlatform: with one daemon, that daemon is the only one a command can reach, whatever the variable says.
    expect(pickSocket({ slack: '/s.sock' }, undefined, 'discord')).toBe('/s.sock')
  })

  test('two daemons and no CHAT_PLATFORM (unset or blank) is refused, saying how to choose', () => {
    for (const v of [undefined, ' ']) expect(() => pickSocket(both, undefined, v)).toThrow(/multiple daemons found: discord, slack\nset CHAT_PLATFORM, or use --daemon/)
  })

  // Guards: a scheduled `hydra deliver` losing its message because a web hydra was started beside the one it always reached.
  test('a web daemon beside another is meant only by its name', () => {
    const beside = { discord: '/d.sock', web: '/w.sock' }
    expect(pickSocket(beside, undefined, undefined)).toBe('/d.sock')
    expect(pickSocket(beside, undefined, 'web')).toBe('/w.sock')
    expect(pickSocket(beside, 'web', undefined)).toBe('/w.sock')
    expect(pickSocket({ web: '/w.sock' }, undefined, undefined)).toBe('/w.sock')
    expect(() => pickSocket({ ...both, web: '/w.sock' }, undefined, undefined)).toThrow('multiple daemons found')
  })

  // Guards: a scheduled `hydra deliver` or a `hydra kill` reaching the web hydra while the one it is meant for restarts.
  test('a web daemon does not stand in for another that is down', () => {
    const web = { web: '/w.sock' }
    for (const v of [undefined, 'discord']) expect(() => pickSocket(web, undefined, v, ['discord', 'web'])).toThrow('no discord daemon is running, only web')
    expect(pickSocket(web, 'web', undefined, ['discord', 'web'])).toBe('/w.sock')
    expect(pickSocket(web, undefined, 'web', ['discord', 'web'])).toBe('/w.sock')
    expect(pickSocket(web, undefined, undefined, ['web'])).toBe('/w.sock')
    expect(pickSocket({ slack: '/s.sock' }, undefined, undefined, ['discord', 'slack'])).toBe('/s.sock')
  })

  // Guards: the command's side only, looking for the other daemon's trace under another name or in another folder.
  test('`hydra list` finds the trace a daemon leaves', () => {
    const home = mkdtempSync('/tmp/hydra-h-')   // short: a socket's path has a limit
    const at = (platform: string) => platformStateDir(platform).replace(homedir(), home)
    try {
      for (const p of ['discord', 'web']) mkdirSync(at(p), { recursive: true })
      Bun.spawnSync(['python3', '-c', 'import socket; socket.socket(socket.AF_UNIX).bind("daemon.sock")'], { cwd: at('web') })
      const list = () => Bun.spawnSync([process.execPath, join(import.meta.dir, '..', 'hydra.ts'), 'list'], { cwd: home, env: { HOME: home, PATH: process.env.PATH! } }).stderr.toString()
      expect(list()).toContain('ECONNREFUSED')   // only the folder: it tries web's
      writeFileSync(join(at('discord'), 'daemon.alive'), '1')
      expect(list()).toContain('no discord daemon is running, only web')
    } finally { rmSync(home, { recursive: true, force: true }) }
  })

  test('CHAT_PLATFORM naming no running daemon, or not a platform, is refused', () => {
    expect(() => pickSocket({ ...both, extra: '/e.sock' }, undefined, 'discord')).not.toThrow()
    expect(() => pickSocket({ slack: '/s.sock', other: '/o.sock' }, undefined, 'discord')).toThrow('daemon "discord" not found\ndiscovered: slack, other')
    expect(() => pickSocket(both, undefined, 'github')).toThrow('CHAT_PLATFORM must be one of discord, slack, web, not "github"')
  })
})

describe('resolveConfig: an explicit state dir', () => {
  test('beats the platform default, for either platform, and is what the socket and .env come from', () => {
    writeEnv('CLAUDE_CONFIG_DIR=/tmp/from-the-dir\n')
    for (const platform of ['discord', 'slack']) {
      const c = resolveConfig(platform, stateDir)
      expect(c.stateDir).toBe(stateDir)
      expect(c.sockPath).toBe(join(stateDir, 'daemon.sock'))
      expect(c.configDir).toBe('/tmp/from-the-dir')
      expect(c.platform).toBe(platform)
    }
  })

  test('beats HYDRA_STATE_DIR and DISCORD_STATE_DIR, with or without a platform', () => {
    process.env.HYDRA_STATE_DIR = '/tmp/other-daemon'
    process.env.DISCORD_STATE_DIR = '/tmp/another'
    expect(resolveConfig('discord', stateDir).stateDir).toBe(stateDir)
    expect(resolveConfig(undefined, stateDir).stateDir).toBe(stateDir)
  })

  test('without one, an explicit platform still beats an inherited HYDRA_STATE_DIR (another platform\'s daemon)', () => {
    process.env.HYDRA_STATE_DIR = stateDir
    expect(resolveConfig('discord').stateDir).toBe(join(homedir(), '.claude', 'channels', 'discord'))
    expect(resolveConfig(undefined, undefined).stateDir).toBe(stateDir)
  })
})

describe('hydra --state-dir with a platform, as the CLI runs it', () => {
  const run = (...argsAndEnv: (string | Record<string, string>)[]) => {
    const env = typeof argsAndEnv.at(-1) === 'object' ? argsAndEnv.pop() as Record<string, string> : {}
    const args = argsAndEnv as string[]
    const p = Bun.spawnSync(['bun', join(import.meta.dir, '..', 'hydra.ts'), '--state-dir', stateDir, ...args], { cwd: join(import.meta.dir, '..', '..'), env: { ...process.env, ...env } })
    return { code: p.exitCode, out: p.stdout.toString() + p.stderr.toString() }
  }

  test('up, down, restart, watchdog, install and uninstall refuse: they act on the platform\'s tmux sessions and watchdog, not the dir', () => {
    // Use a platform name no live tmux session or watchdog carries.
    for (const command of ['up', 'down', 'restart', 'watchdog', 'install', 'uninstall']) {
      const r = run(command, TEST_PLATFORM)
      expect(r.code).toBe(1)
      expect(r.out).toContain(`error: ${command} acts on the ${TEST_PLATFORM} daemon's tmux sessions and watchdog`)
      expect(r.out).toContain('--state-dir cannot apply')
    }
  })

  test('a relative --state-dir is made absolute once, so config check names the same dir everywhere', () => {
    writeFileSync(join(stateDir, 'hydra.toml'), 'operator = "ghost"\n')
    const p = Bun.spawnSync(['bun', join(import.meta.dir, '..', 'hydra.ts'), '--state-dir', '.', 'config', 'check', 'discord'], { cwd: stateDir, env: process.env })
    expect(p.stdout.toString()).toContain(`${realpathSync(stateDir)}/hydra.toml: doesn't load`)
  })

  test('preflight reports the flag\'s dir, not the platform\'s', () => {
    const r = run('preflight', 'discord')
    expect(r.out).toContain(`state dir : ${stateDir}`)
    expect(r.out).toContain(`.env missing at ${join(stateDir, '.env')}`)
    expect(r.out).not.toContain(join(homedir(), '.claude', 'channels', 'discord'))
  }, 60_000)

  test('config check reads the flag\'s hydra.toml', () => {
    writeFileSync(join(stateDir, 'hydra.toml'), 'operator = "ghost"\n')
    const r = run('config', 'check', 'discord')
    expect(r.code).toBe(1)
    expect(r.out).toContain(`${join(stateDir, 'hydra.toml')}: doesn't load`)
  })
})

describe('migrate with --state-dir: a platform watchdog guards only that platform\'s own dir', () => {
  test('no flag, or the platform\'s own dir: guarded; any other dir: not', () => {
    expect(watchdogCovers(undefined, 'discord')).toBe(true)
    expect(watchdogCovers(platformStateDir('discord'), 'discord')).toBe(true)
    expect(watchdogCovers(stateDir, 'discord')).toBe(false)
    expect(watchdogCovers(platformStateDir('slack'), 'discord')).toBe(false)
  })
})

test('`hydra conversations` without --json prints the lines and health as before: the entries are for --json', () => {
  const view = { conversations: ['slack:C1:1.000001 (slack:C1) → food · idle 2h'], health: { conversations: 1 } }
  const entries = [{ conversation: 'slack:C1:1.000001', place: 'slack:C1', target: 'specialist:food', session: null, idle_s: 7200, owed: 0, bound_by: null, read_as_operator: false }]
  const print = (json: boolean): string => {
    const lines: string[] = []
    const real = console.log
    console.log = (...args: unknown[]) => { lines.push(args.join(' ')) }
    try { printResponse({ ok: true, command: 'conversations', data: { ...view, entries } }, json) } finally { console.log = real }
    return lines.join('\n')
  }
  expect(print(false)).toBe(JSON.stringify(view, null, 2))
  expect(JSON.parse(print(true)).data.entries).toEqual(entries)
})

// Guards: a hydra without the web platform, beside a web one, finds two daemons in channels and refuses every plain command.
test('the web state dir is outside the folder other checkouts search for daemons', () => {
  expect(platformStateDir('web').startsWith(dirname(platformStateDir('discord')))).toBe(false)
})
