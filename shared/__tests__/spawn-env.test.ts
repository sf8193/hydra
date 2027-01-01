import { describe, test, expect } from 'bun:test'
import { copyFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'fs'
import { homedir, tmpdir } from 'os'
import { fileURLToPath } from 'url'
import { dirname, join } from 'path'
import { _resetSourcedEnvNamesForTesting, parseEnvLine } from '../env-parse.js'
import { sourceEnvFiles } from '../../infra/env-files.js'
import { scrubTokenVarsNamedIn } from '../../config/token-vars.js'
import { HOST_TOKEN_PREFIX, STATE_ENV_KEEP, STATE_ENV_KEEP_PREFIXES, SCRUBBED_SPAWN_VARS, TMUX_PANE_FD_LIMIT, NEVER_SCRUBBED, NEVER_SCRUBBED_PREFIXES, _resetScrubbedForTesting, capturedSpawnVars, defaultHostTokenEnv, isReservedTokenVar, stateEnvUnsets, captureSpawnVars, codexSpawnEnv, registerSpawnVars, scrubbedSpawnEnv, scrubbedSpawnVars, tokenVarRefusal, withRaisedFdLimit } from '../spawn-env.js'
import { NEW_SESSION_TIMEOUT_MS, TmuxEnvSweepError, tmuxNewSession } from '../../infra/tmux-session.js'

function withEnv(vars: Record<string, string | undefined>, fn: () => void): void {
  const saved = Object.fromEntries(Object.keys(vars).map(k => [k, process.env[k]]))
  for (const [k, v] of Object.entries(vars)) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
  try { fn() } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  }
}

const ROOT = fileURLToPath(new URL('../../', import.meta.url))
const read = (p: string) => readFileSync(join(ROOT, p), 'utf8')
// Line-anchored: an unanchored // also eats a URL inside a string literal,
// which would hide a real tmux call on the same line.
const strip = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')

test('scrubbedSpawnEnv drops every scrubbed var, keeps the rest, and does not mutate its input', () => {
  const base = { PATH: '/bin', UNRELATED: 'keep' } as NodeJS.ProcessEnv
  for (const v of SCRUBBED_SPAWN_VARS) base[v] = 'seeded'
  const out = scrubbedSpawnEnv(base)
  for (const v of SCRUBBED_SPAWN_VARS) expect(out[v]).toBeUndefined()
  expect(out.PATH).toBe('/bin')
  expect(out.UNRELATED).toBe('keep')
  expect(base.SLOPBOT_SLACK_BOT_TOKEN).toBe('seeded')
})

test('called with no argument it scrubs the live environment, not an empty one', () => {
  withEnv({ SLOPBOT_SLACK_BOT_TOKEN: 'rk_seeded' }, () => {
    const out = scrubbedSpawnEnv()
    expect(out.SLOPBOT_SLACK_BOT_TOKEN).toBeUndefined()
    expect(out.PATH).toBe(process.env.PATH)
  })
})

test('captureSpawnVars returns the values and removes them from the environment', () => {
  const env: NodeJS.ProcessEnv = { PATH: '/bin', SLOPBOT_SLACK_BOT_TOKEN: 'rk_x', SLOPBOT_SLACK_APP_TOKEN: 'live' }
  const captured = captureSpawnVars(env)
  expect(captured.SLOPBOT_SLACK_BOT_TOKEN).toBe('rk_x')
  expect(captured.SLOPBOT_SLACK_APP_TOKEN).toBe('live')
  for (const v of SCRUBBED_SPAWN_VARS) expect(env[v]).toBeUndefined()
  expect(env.PATH).toBe('/bin')
  // Nothing may hand the values back to process.env later.
  expect(Object.isFrozen(captured)).toBe(true)
  expect(captureSpawnVars(env)).toEqual({})
})

test('a captured key is absent from a real forked child', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rd-cap-'))
  const script = join(dir, 'cap.ts')
  writeFileSync(script, [
    'import { captureSpawnVars } from ' + JSON.stringify(join(ROOT, 'shared/spawn-env.ts')),
    "process.env.SLOPBOT_SLACK_BOT_TOKEN = 'rk_forked'",
    'const captured = captureSpawnVars()',
    "const out = Bun.spawnSync(['sh', '-c', " + JSON.stringify("echo ${SLOPBOT_SLACK_BOT_TOKEN:-absent}") + '], { env: { ...process.env } })',
    'console.log(captured.SLOPBOT_SLACK_BOT_TOKEN, out.stdout.toString().trim())',
  ].join('\n'))
  const proc = Bun.spawnSync([process.execPath, script])
  expect(new TextDecoder().decode(proc.stdout).trim()).toBe('rk_forked absent')
})

test('the fd-limit prefix runs before the command and tolerates a shell that rejects it', () => {
  expect(withRaisedFdLimit('exec claude')).toBe(`ulimit -n ${TMUX_PANE_FD_LIMIT} 2>/dev/null; exec claude`)
  expect(TMUX_PANE_FD_LIMIT).toBeGreaterThan(256)
})

test('the scrubbed set is exactly these nine: the Slack connector\'s defaults, the chat gateway\'s own tokens and the fallback Claude token', () => {
  expect([...SCRUBBED_SPAWN_VARS]).toEqual(
    ['SLOPBOT_SLACK_APP_TOKEN', 'SLOPBOT_SLACK_BOT_TOKEN', 'HYDRA_SLACK_APP_TOKEN', 'HYDRA_SLACK_BOT_TOKEN', 'HYDRA_SLACK_USER_TOKEN',
     'DISCORD_BOT_TOKEN', 'SLACK_BOT_TOKEN', 'SLACK_APP_TOKEN', 'HYDRA_FALLBACK_OAUTH_TOKEN'],
  )
})

function capture() {
  const calls: Array<{ argv: string[]; opts: any }> = []
  const exec = ((_bin: string, argv: string[], opts: any) => { calls.push({ argv, opts }); return '' }) as any
  return { calls, exec }
}

test('tmuxNewSession sweeps every var in one call, before it creates the session', () => {
  const { calls, exec } = capture()
  tmuxNewSession(['-d', '-s', 'probe'], {}, exec, 'darwin')
  expect(calls).toHaveLength(2)
  expect(calls[0].argv).toEqual([
    'set-environment', '-gr', 'SLOPBOT_SLACK_APP_TOKEN',
    ';', 'set-environment', '-gr', 'SLOPBOT_SLACK_BOT_TOKEN',
    ';', 'set-environment', '-gr', 'HYDRA_SLACK_APP_TOKEN',
    ';', 'set-environment', '-gr', 'HYDRA_SLACK_BOT_TOKEN',
    ';', 'set-environment', '-gr', 'HYDRA_SLACK_USER_TOKEN',
    ';', 'set-environment', '-gr', 'DISCORD_BOT_TOKEN',
    ';', 'set-environment', '-gr', 'SLACK_BOT_TOKEN',
    ';', 'set-environment', '-gr', 'SLACK_APP_TOKEN',
    ';', 'set-environment', '-gr', 'HYDRA_FALLBACK_OAUTH_TOKEN',
  ])
  expect(calls[1].argv).toEqual(['new-session', '-d', '-s', 'probe'])
})

test('Linux passes the caller’s PATH to just the new session, leaving the server PATH alone', () => {
  const { calls, exec } = capture()
  tmuxNewSession(['-d', '-s', 'probe'], { env: { PATH: '/my tools:/bin' } }, exec, 'linux')
  expect(calls).toHaveLength(2)
  expect(calls[0].argv).not.toContain('PATH')
  expect(calls[1].argv).toEqual(['new-session', '-e', 'PATH=/my tools:/bin', '-d', '-s', 'probe'])
})

test('the sweep matches the caller timeout bound', () => {
  const { calls, exec } = capture()
  tmuxNewSession(['-d', '-s', 'probe'], { encoding: 'utf8', timeout: 2000 }, exec)
  const [sweep, spawn] = calls
  expect(sweep.opts.timeout).toBe(2000)
  expect(sweep.opts.encoding).toBe('utf8')
  expect(spawn.opts.timeout).toBe(2000)
})

test('new-session and its sweep are killed at NEW_SESSION_TIMEOUT_MS when the caller names no bound', () => {
  const { calls, exec } = capture()
  tmuxNewSession(['-d', '-s', 'probe'], {}, exec)
  expect(calls[0].opts).toMatchObject({ timeout: NEW_SESSION_TIMEOUT_MS, killSignal: 'SIGKILL' })
  expect(calls[1].opts).toMatchObject({ timeout: NEW_SESSION_TIMEOUT_MS, killSignal: 'SIGKILL' })
})

test('timeout 0 bounds the sweep rather than making it a no-timeout call', () => {
  const { calls, exec } = capture()
  tmuxNewSession(['-d', '-s', 'probe'], { timeout: 0 }, exec)
  expect(calls[0].opts.timeout).toBe(NEW_SESSION_TIMEOUT_MS)
  expect(calls[1].opts.timeout).toBe(0)
})

test('tmuxNewSession hands tmux an environment with no scrubbed var in it', () => {
  const { calls, exec } = capture()
  const seeded = Object.fromEntries(SCRUBBED_SPAWN_VARS.map(v => [v, 'seeded'])) as NodeJS.ProcessEnv
  tmuxNewSession(['-d', '-s', 'probe'], { env: { ...seeded, PATH: '/bin' } }, exec)
  for (const c of calls) {
    for (const v of SCRUBBED_SPAWN_VARS) expect(c.opts.env[v]).toBeUndefined()
  }
  expect(calls[calls.length - 1].opts.env.PATH).toBe('/bin')
})


function sweepFailing(err: Error & { status?: number | null; stderr?: string | Buffer; code?: string; signal?: string | null }): { warned: string[]; spawned: boolean; thrown: unknown } {
  const warned: string[] = []
  let spawned = false
  let thrown: unknown
  const exec = ((_b: string, argv: string[]) => {
    if (argv[0] === 'new-session') { spawned = true; return '' }
    throw err
  }) as any
  const real = process.stderr.write
  process.stderr.write = ((c: string) => { warned.push(String(c)); return true }) as typeof process.stderr.write
  try { tmuxNewSession(['-d', '-s', 'probe'], {}, exec) } catch (e) { thrown = e } finally { process.stderr.write = real }
  return { warned, spawned, thrown }
}

test.each([
  ['no server running on /private/tmp/tmux-501/default', 'no server running on /private/tmp/tmux-501/default'],
  ['error connecting to /private/tmp/tmux-501/default (No such file or directory)', 'error connecting to /private/tmp/tmux-501/default (No such file or directory)'],
  ['Buffer no server running', Buffer.from('no server running on /private/tmp/tmux-501/default\n')],
])('no tmux server yet is a cold start, not a failure to report: %s', (_label, stderr) => {
  const { warned, spawned, thrown } = sweepFailing(Object.assign(new Error('Command failed'), { status: 1, stderr }))
  expect(thrown).toBeUndefined()
  expect(warned.join('')).toBe('')
  expect(spawned).toBe(true)
})

// Regression (#1016): a sweep that cannot clear secrets from a running server must fail closed instead of launching a pane.
test.each([
  ['non-NO_SERVER exit 1', Object.assign(new Error('Command failed'), { status: 1, stderr: 'unknown command: set-environment' }), 'unknown command: set-environment'],
  ['exit 2 with NO_SERVER text', Object.assign(new Error('Command failed'), { status: 2, stderr: 'error connecting to /tmp/sock' }), 'exit 2'],
  ['ETIMEDOUT', Object.assign(new Error('spawnSync tmux ETIMEDOUT'), { status: null, code: 'ETIMEDOUT', signal: 'SIGKILL', stderr: '' }), 'ETIMEDOUT'],
  ['ENOENT', Object.assign(new Error('spawnSync tmux ENOENT'), { code: 'ENOENT' }), 'ENOENT'],
  ['ETIMEDOUT with NO_SERVER text', Object.assign(new Error('spawnSync tmux ETIMEDOUT'), { status: null, code: 'ETIMEDOUT', stderr: 'error connecting to /tmp/sock' }), 'ETIMEDOUT'],
  ['external SIGTERM', Object.assign(new Error('Command failed'), { status: null, signal: 'SIGTERM' }), 'SIGTERM'],
])('a sweep failure other than cold start refuses to create the session: %s', (_label, err, expected) => {
  const { warned, spawned, thrown } = sweepFailing(err)
  expect(spawned).toBe(false)
  expect(thrown).toBeInstanceOf(TmuxEnvSweepError)
  expect((thrown as Error).name).toBe('TmuxEnvSweepError')
  expect((thrown as Error).cause).toBe(err)
  const msg = (thrown as Error).message
  expect(msg).toContain(expected)
  expect(msg).toContain('may inherit')
  expect(msg).not.toContain('exit null')
  expect(warned.join('')).toContain(msg)
  for (const v of SCRUBBED_SPAWN_VARS) expect(msg).toContain(v)
})

test('tmuxNewSession defaults to the live environment, scrubbed', () => {
  withEnv({ SLOPBOT_SLACK_BOT_TOKEN: 'rk_seeded' }, () => {
    const { calls, exec } = capture()
    tmuxNewSession(['-d', '-s', 'probe'], {}, exec)
    expect(calls[0].opts.env.SLOPBOT_SLACK_BOT_TOKEN).toBeUndefined()
    expect(calls[0].opts.env.PATH).toBe(process.env.PATH)
  })
})

test('codexSpawnEnv scrubs, keeps the rest, and cannot be overridden by its caller', () => {
  const seeded = Object.fromEntries(SCRUBBED_SPAWN_VARS.map(v => [v, 'seeded'])) as NodeJS.ProcessEnv
  const out = codexSpawnEnv({ ...seeded, CODEX_HOME: '/tmp/ch' })
  for (const v of SCRUBBED_SPAWN_VARS) expect(out[v]).toBeUndefined()
  expect(out.CODEX_HOME).toBe('/tmp/ch')
  expect(out.PATH).toBe(process.env.PATH)
})

test('codexSpawnEnv with no argument still scrubs the live environment', () => {
  withEnv({ SLOPBOT_SLACK_BOT_TOKEN: 'rk_seeded' }, () => {
    expect(codexSpawnEnv().SLOPBOT_SLACK_BOT_TOKEN).toBeUndefined()
    expect(codexSpawnEnv().PATH).toBe(process.env.PATH)
  })
})

test('codexSpawnEnv drops an inherited session identity: codex launches with none of its own', () => {
  withEnv({ HYDRA_SESSION_ID: 's', HYDRA_SESSION_NAME: 'n', HYDRA_THREAD_ID: 't', HYDRA_SESSION_TYPE: 'thread_owner' }, () => {
    const out = codexSpawnEnv()
    for (const v of ['HYDRA_SESSION_ID', 'HYDRA_SESSION_NAME', 'HYDRA_THREAD_ID', 'HYDRA_SESSION_TYPE']) expect(out[v]).toBeUndefined()
  })
})

// zsh is absent on ubuntu-latest, and Bun.spawnSync throws on a missing binary.
const SHELLS = ['bash', 'sh', ...(Bun.which('zsh') ? ['zsh'] : [])]

function runScrub(sh: string, withTmuxShim: boolean): { out: string; code: number | null; swept: string } {
  const dir = mkdtempSync(join(tmpdir(), 'rd-scrub-'))
  copyFileSync(join(ROOT, 'scrub-secrets.sh'), join(dir, 'scrub.sh'))
  const log = join(dir, 'tmux.log')
  let path = '/usr/bin:/bin'
  if (withTmuxShim) {
    writeFileSync(join(dir, 'tmux'), `#!/bin/sh\necho "$@" >> '${log}'\n[ "$1" = show-environment ] && printf 'HYDRA_HOST_TOKEN_FROZEN=old\\nHYDRA_HOST_TOKEN_mini_2=old\\n'\n`, { mode: 0o755 })
    path = `${dir}:${path}`
  }
  const seeded = Object.fromEntries(SCRUBBED_SPAWN_VARS.map(v => [v, 'seeded']))
  const proc = Bun.spawnSync([sh, '-c', "AA_NON_UTF8=$(printf '\\377'); export AA_NON_UTF8; HYDRA_HOST_TOKEN_AFTER_BAD=secret; export HYDRA_HOST_TOKEN_AFTER_BAD; . ./scrub.sh; env"], { cwd: dir, env: { PATH: path, ...(process.env.LANG ? { LANG: process.env.LANG } : {}), ...seeded } })
  let swept = ''
  try { swept = readFileSync(log, 'utf8') } catch {}
  return { out: new TextDecoder().decode(proc.stdout), code: proc.exitCode, swept }
}

test.each(SHELLS)('scrub-secrets.sh unsets under %s, with tmux absent', (sh) => {
  const { out, code } = runScrub(sh, false)
  expect(code, `${sh} exit`).toBe(0)
  expect(out, `${sh} produced no env`).toContain('PATH=')
  for (const v of [...SCRUBBED_SPAWN_VARS, 'HYDRA_HOST_TOKEN_AFTER_BAD']) expect(out, `${sh}/${v}`).not.toContain(`${v}=`)
})

test.each(SHELLS)('scrub-secrets.sh sweeps an already-running server under %s', (sh) => {
  const { swept } = runScrub(sh, true)
  const lines = swept.trim().split('\n').filter(Boolean).sort()
  expect(lines).toEqual([
    ...SCRUBBED_SPAWN_VARS.map(v => `set-environment -gr ${v}`),
    'set-environment -gr HYDRA_HOST_TOKEN_AFTER_BAD',
    'set-environment -gr HYDRA_HOST_TOKEN_FROZEN',
    'set-environment -gr HYDRA_HOST_TOKEN_mini_2',
    'show-environment -g',
  ].sort())
})

// A token variable hydra.toml names under any name is unset by the shell entrypoints too: the script asks the CLI which names the file declares.
function runScrubWith(sh: string, toml: string | null, extraEnv: Record<string, string>, opts: { shimBun?: string } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'rd-scrub-toml-'))
  try {
    copyFileSync(join(ROOT, 'scrub-secrets.sh'), join(dir, 'scrub.sh'))
    if (toml !== null) writeFileSync(join(dir, 'hydra.toml'), toml)
    // A tmux that fails noisily (like no server running): the script's sweep must never reach a real server or leak stderr.
    writeFileSync(join(dir, 'tmux'), '#!/bin/sh\necho "no server running" >&2\nexit 1\n', { mode: 0o755 })
    if (opts.shimBun !== undefined) writeFileSync(join(dir, 'bun'), opts.shimBun, { mode: 0o755 })
    const path = opts.shimBun !== undefined ? `${dir}:/usr/bin:/bin` : `${dir}:${dirname(process.execPath)}:/usr/bin:/bin`
    const proc = Bun.spawnSync([sh, '-c', '. ./scrub.sh; env'], { cwd: dir, env: { PATH: path, STATE_DIR: dir, SCRIPT_DIR: ROOT, ...extraEnv } })
    return { out: new TextDecoder().decode(proc.stdout), err: new TextDecoder().decode(proc.stderr), code: proc.exitCode }
  } finally { rmSync(dir, { recursive: true, force: true }) }
}

test.each(SHELLS)('scrub-secrets.sh unsets a custom token variable hydra.toml names, under %s', (sh) => {
  const r = runScrubWith(sh, '[slack.apps.sales]\nbot_token_env = "ACME_SALES_BOT"\nsocket_token_env = "ACME_SALES_APP"\n', { ACME_SALES_BOT: 'xoxb-secret', ACME_SALES_APP: 'xapp-secret', UNRELATED: 'kept' })
  expect(r.code, `${sh} exit`).toBe(0)
  expect(r.out).not.toContain('ACME_SALES_BOT=')
  expect(r.out).not.toContain('ACME_SALES_APP=')
  expect(r.out).toContain('UNRELATED=kept')
  expect(r.err).toBe('')
})

test.each(SHELLS)('a hydra.toml that names PATH, HOME, TMUX or HYDRA_* as token variables never gets them unset, under %s', (sh) => {
  const toml = '[slack.apps.a]\nbot_token_env = "PATH"\nsocket_token_env = "HOME"\noperator_token_env = "TMUX"\n[slack.apps.b]\nbot_token_env = "HYDRA_STATE_DIR"\nsocket_token_env = "CLAUDE_CONFIG_DIR"\n[slack.apps.c]\nbot_token_env = "ACME_BOT"\n'
  const r = runScrubWith(sh, toml, { HOME: '/home/op', TMUX: '/tmp/t,1,0', HYDRA_STATE_DIR: '/s', CLAUDE_CONFIG_DIR: '/c', ACME_BOT: 'xoxb-secret' })
  expect(r.code).toBe(0)
  for (const v of ['HOME=/home/op', 'TMUX=/tmp/t,1,0', 'HYDRA_STATE_DIR=/s', 'CLAUDE_CONFIG_DIR=/c', 'PATH=']) expect(r.out, `${sh}: ${v}`).toContain(v)
  expect(r.out).not.toContain('ACME_BOT=')
})

test.each(SHELLS)('even if the lookup printed a variable sessions need, the shell refuses to unset it, under %s', (sh) => {
  const bun = '#!/bin/sh\nprintf "PATH\\nHOME\\nHYDRA_X\\nACME_BOT\\nHYDRA_SLACK_FOO\\nHYDRA_HOST_TOKEN_FOO\\nlower\\n"\n'
  const r = runScrubWith(sh, '', { HOME: '/home/op', HYDRA_X: 'x', ACME_BOT: 'b', HYDRA_SLACK_FOO: 'f', HYDRA_HOST_TOKEN_FOO: 'h', lower: 'l' }, { shimBun: bun })
  expect(r.out).toContain('HOME=/home/op')
  expect(r.out).toContain('HYDRA_X=x')
  expect(r.out).toContain('PATH=')
  expect(r.out).toContain('lower=l')
  expect(r.out).not.toContain('ACME_BOT=')
  expect(r.out).not.toContain('HYDRA_SLACK_FOO=')
  expect(r.out).not.toContain('HYDRA_HOST_TOKEN_FOO=')
})

test.each(SHELLS)('when the lookup cannot run, one line on stderr says custom variables were not scrubbed, and the fixed names still go, under %s', (sh) => {
  const failing = runScrubWith(sh, '', { ACME_BOT: 'b', SLOPBOT_SLACK_BOT_TOKEN: 'k', HYDRA_HOST_TOKEN_UNLISTED: 'h' }, { shimBun: '#!/bin/sh\nexit 1\n' })
  expect(failing.code).toBe(0)
  expect(failing.err.trim().split('\n')).toHaveLength(1)
  expect(failing.err).toContain('were not scrubbed')
  expect(failing.out).toContain('ACME_BOT=')
  expect(failing.out).not.toContain('SLOPBOT_SLACK_BOT_TOKEN=')
  expect(failing.out).not.toContain('HYDRA_HOST_TOKEN_UNLISTED=')
  // No state dir at all: the same one line, and the same exit.
  const bare = runScrubWith(sh, null, { STATE_DIR: '', SLOPBOT_SLACK_BOT_TOKEN: 'k' })
  expect(bare.code).toBe(0)
  expect(bare.err.trim().split('\n')).toHaveLength(1)
  expect(bare.out).not.toContain('SLOPBOT_SLACK_BOT_TOKEN=')
})

test('the shell’s never-scrub list is the loader’s: NEVER_SCRUBBED and its prefixes', () => {
  const m = /^\s+PATH\|([^)]+)\) continue ;;$/m.exec(read('scrub-secrets.sh'))
  expect(m, 'shell denylist not found').toBeTruthy()
  const items = ('PATH|' + m![1]).split('|')
  const prefixes = items.filter(i => i.endsWith('_*')).map(i => i.slice(0, -1))
  const names = items.filter(i => !i.endsWith('_*'))
  expect(names.sort()).toEqual([...NEVER_SCRUBBED].sort())
  expect(prefixes.sort()).toEqual([...NEVER_SCRUBBED_PREFIXES].sort())
})

function walk(dir: string, keep: (f: string) => boolean, acc: string[] = []): string[] {
  for (const e of readdirSync(join(ROOT, dir))) {
    if (e === 'node_modules' || e.startsWith('.')) continue
    const rel = dir === '.' ? e : join(dir, e)
    if (statSync(join(ROOT, rel)).isDirectory()) walk(rel, keep, acc)
    else if (keep(e)) acc.push(rel)
  }
  return acc
}

const flat = (f: string) => strip(read(f)).replace(/\s+/g, ' ')
const CREATES_SESSION = /[`'"]new-session[`'"]|\btmux\b[^;|&]{0,80}?\bnew\b(?!-window)/

const TS_SOURCES = () => walk('.', f => /\.(m|c)?tsx?$/.test(f) && !/\.test\.[mc]?tsx?$/.test(f))

test('only infra/tmux-session.ts creates a tmux session', () => {
  const offenders = TS_SOURCES()
    .filter(f => f !== 'infra/tmux-session.ts')
    .filter(f => CREATES_SESSION.test(flat(f)))
  expect(offenders).toEqual([])
})

// `spawn\w*\(` also matches a declaration whose params mention the 'codex' literal.
const CALL_OPENER = /\b(?:Bun\.)?(?:execFileSync|execFile|execSync|exec|spawnSync|spawn)\(/g
const MENTIONS_CODEX = /['"`]codex['"`]|\bcodex (?:mcp|resume|exec)\b/

function codexCalls(src: string): { call: string; opaque: boolean; codex: boolean }[] {
  const calls: { call: string; opaque: boolean; codex: boolean }[] = []
  for (const m of src.matchAll(CALL_OPENER)) {
    const open = m.index + m[0].length - 1
    let depth = 0
    let end = -1
    let quote = ''
    for (let i = open; i < src.length; i++) {
      const c = src[i]
      if (quote) {
        if (c === '\\') i++
        else if (c === quote) quote = ''
        continue
      }
      if (c === '"' || c === "'" || c === '`') { quote = c; continue }
      if (c === '(') depth++
      else if (c === ')' && --depth === 0) { end = i; break }
    }
    if (end < 0) continue
    const call = src.slice(m.index, end + 1)
    // A binary passed as a variable hides which program is being run.
    const opaque = /^[\w.]+\(\s*[A-Za-z_$][\w$]*\s*[,)]/.test(call)
    calls.push({ call, opaque, codex: MENTIONS_CODEX.test(call) })
  }
  return calls
}

test('every call that spawns codex builds its env through codexSpawnEnv', () => {
  const byFile = new Map(TS_SOURCES().map(f => [f, codexCalls(flat(f))]))
  const matched = [...byFile].filter(([, c]) => c.some(x => x.codex)).map(([f]) => f)
  expect(matched.sort(), 'an exact set, not a floor — a fourth site needs a human').toEqual([
    'cli/init.ts', 'engines/codex-engine-adapter.ts', 'engines/codex-process.ts',
  ])
  const codexOnly = matched.flatMap(f => byFile.get(f)!.filter(x => x.codex))
  expect(codexOnly, 'a mis-parsed paren balance would merge or drop calls').toHaveLength(4)
  for (const { call } of codexOnly) {
    expect(call).toContain('codexSpawnEnv(')
    expect(call).not.toMatch(/process\.env/)
    expect(call).not.toMatch(/execEnv\(\)/)
  }
  // Inside these files a hoisted binary would make the scan above blind.
  for (const f of matched) {
    const hidden = byFile.get(f)!.filter(x => x.opaque).map(x => x.call.slice(0, 60))
    expect(hidden, `${f} spawns a variable binary this scan cannot resolve`).toEqual([])
  }
})

const shellSpawners = () => walk('.', f => /\.(sh|bash|zsh)$/.test(f)).filter(f => CREATES_SESSION.test(flat(f)))

test('every shell entrypoint that creates a tmux server scrubs both halves first', () => {
  expect(shellSpawners().sort()).toEqual(['start-transcribe.sh'])
  for (const f of shellSpawners()) {
    // Every offset below must index this one string, or the window goes empty.
    const src = read(f).replace(/\\\n\s*/g, ' ')
    const at = src.search(/^\s*(source|\.)\s+\S*(scrub-secrets|env-setup)\.sh/m)
    expect(at, `${f} sources neither scrub-secrets.sh nor env-setup.sh`).toBeGreaterThanOrEqual(0)
    const creates = src.search(/\bnew-session\b|\btmux\s+new\b/)
    expect(creates, `${f} no longer creates a session`).toBeGreaterThanOrEqual(0)
    expect(at, `${f} scrubs after it creates the session`).toBeLessThan(creates)
    const last = Math.max(src.lastIndexOf('scrub-secrets'), src.lastIndexOf('env-setup'))
    const between = src.slice(last, creates)
    expect(between.length, `${f} scrub/spawn window is empty — offsets disagree`).toBeGreaterThan(0)
    expect(between, `${f} re-reads a .env after scrubbing`).not.toMatch(/\.env\b/)
    expect(between, `${f} re-exports a token var after scrubbing`)
      .not.toMatch(/\b(DISCORD_BOT_TOKEN|SLACK_\w*TOKEN|(SLOPBOT|HYDRA)_SLACK_\w*)=|export\s+(DISCORD_BOT_TOKEN|SLACK_\w*TOKEN|(SLOPBOT|HYDRA)_SLACK_)/)
  }
})

test('the shared scrub covers exactly the scrubbed set', () => {
  const loop = /^for _ss_v in ([^;]+); do/m.exec(read('scrub-secrets.sh'))
  expect(loop, 'scrub loop not found').toBeTruthy()
  expect(loop![1].trim().split(/\s+/).sort()).toEqual([...SCRUBBED_SPAWN_VARS].sort())
})

// Vacuous where no .env exists (CI); the point is the machine that holds the
// secret, which is also the machine the pre-push gate runs on.
test('no real credential from a state-dir .env appears anywhere in the repo', () => {
  const homes = ['slack', 'discord']
    .map(p => join(homedir(), '.claude', 'channels', p, '.env'))
    .filter(p => existsSync(p))
  const secrets: Array<{ name: string; value: string }> = []
  for (const envPath of homes) {
    for (const line of readFileSync(envPath, 'utf8').split('\n')) {
      const parsed = parseEnvLine(line)
      if (!parsed || !/(?:KEY|TOKEN|SECRET)$/.test(parsed[0])) continue
      if (parsed[1].length >= 12) secrets.push({ name: parsed[0], value: parsed[1] })
    }
  }
  const tracked = Bun.spawnSync(['git', 'ls-files'], { cwd: ROOT, stdout: 'pipe', env: { ...process.env } })
    .stdout.toString().split('\n').filter(Boolean)
  expect(tracked, 'the secret scan must be looking at THIS repo').toContain('shared/__tests__/spawn-env.test.ts')
  const offenders: string[] = []
  for (const f of tracked) {
    // As bytes: decoding the brand's images as text took longer than the test may.
    let body: Buffer
    try { body = readFileSync(join(ROOT, f)) } catch { continue }
    for (const { name, value } of secrets) {
      if (body.includes(value)) offenders.push(`${f} contains the live value of ${name}`)
    }
  }
  expect(offenders).toEqual([])
})

function runGuard(dir: string, env: Record<string, string>): { out: string; code: number | null } {
  const frag = /if \[ -f "\$SCRIPT_DIR\/scrub-secrets\.sh" \][\s\S]*?\nfi\n/.exec(read('env-setup.sh'))
  if (!frag) throw new Error('guard block not found in env-setup.sh')
  const script = join(dir, 'guard.sh')
  writeFileSync(script, `set -euo pipefail\nSCRIPT_DIR=${dir}\n${frag[0]}echo REACHED_SPAWN\n`)
  const proc = Bun.spawnSync(['bash', script], { env: { PATH: '/usr/bin:/bin', ...env } })
  return {
    out: new TextDecoder().decode(proc.stdout) + new TextDecoder().decode(proc.stderr),
    code: proc.exitCode,
  }
}

// Refusing to boot is right only when there is a key to protect: env-setup.sh
// is also watchdog.sh's preamble, and its exit leaves the fleet unsupervised.
test.each([
  ['a bot token is set', { SLOPBOT_SLACK_BOT_TOKEN: 'rk_x' }, 1, false],
  ['only an app token is set', { SLOPBOT_SLACK_APP_TOKEN: 'live' }, 1, false],
  ['the Discord token is set', { DISCORD_BOT_TOKEN: 'x' }, 1, false],
  ['a Slack bot token is set', { SLACK_BOT_TOKEN: 'x' }, 1, false],
  ['a HYDRA_SLACK_ var is set', { HYDRA_SLACK_USER_TOKEN: 'x' }, 1, false],
  ['a HYDRA_HOST_TOKEN_ var is set', { HYDRA_HOST_TOKEN_MINI: 'x' }, 1, false],
  ['no token var is set', {}, 0, true],
])('a missing scrub with %s exits %p', (_label, env, code, reachesSpawn) => {
  const dir = mkdtempSync(join(tmpdir(), 'rd-guard-'))
  const r = runGuard(dir, env as Record<string, string>)
  expect(r.code, r.out).toBe(code)
  expect(r.out.includes('REACHED_SPAWN'), r.out).toBe(reachesSpawn)
})

test('start-transcribe.sh carries the same guard block as env-setup.sh', () => {
  const block = (f: string) => /if \[ -f "\$SCRIPT_DIR\/scrub-secrets\.sh" \][\s\S]*?\nfi\n/.exec(read(f))?.[0]
  expect(block('start-transcribe.sh')).toBeTruthy()
  expect(block('start-transcribe.sh')).toBe(block('env-setup.sh'))
})

test('a present scrub runs and the spawn proceeds', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rd-guard-ok-'))
  writeFileSync(join(dir, 'scrub-secrets.sh'), ': \n')
  const r = runGuard(dir, { SLOPBOT_SLACK_BOT_TOKEN: 'rk_x' })
  expect(r.code, r.out).toBe(0)
  expect(r.out).toContain('REACHED_SPAWN')
})

test('env-setup.sh sources the scrub after the .env, not before', () => {
  const src = read('env-setup.sh')
  // lastIndexOf: a .env re-sourced after the scrub would restore every var.
  expect(src.search(/scrub-secrets\.sh/)).toBeGreaterThan(src.lastIndexOf('"$STATE_DIR/.env"'))
})


test('names a config declares are scrubbed too: a SLOPBOT_ one and a custom one, from the env, the sweep and every spawn', () => {
  _resetScrubbedForTesting()
  try {
    const env: NodeJS.ProcessEnv = { SLOPBOT_SLACK_SALES_TOKEN: 'xoxb-s', ACME_PRIVATE_BOT: 'xoxb-a', PATH: '/bin', KEEP: 'k' }
    const { added, refused } = registerSpawnVars(['SLOPBOT_SLACK_SALES_TOKEN', 'ACME_PRIVATE_BOT', 'PATH', 'not-an-env-name', 'HYDRA_SLACK_BOT_TOKEN'], env)
    // PATH and a malformed name are refused, with why; a fixed name is already scrubbed, so not added again.
    expect(added).toEqual(['SLOPBOT_SLACK_SALES_TOKEN', 'ACME_PRIVATE_BOT'])
    expect(refused).toEqual([{ name: 'PATH', reason: 'is a variable sessions need' }, { name: 'not-an-env-name', reason: 'is not an environment variable name' }])
    expect(env).toEqual({ PATH: '/bin', KEEP: 'k' })
    expect(capturedSpawnVars()).toMatchObject({ SLOPBOT_SLACK_SALES_TOKEN: 'xoxb-s', ACME_PRIVATE_BOT: 'xoxb-a' })
    expect(scrubbedSpawnVars()).toEqual([...SCRUBBED_SPAWN_VARS, 'SLOPBOT_SLACK_SALES_TOKEN', 'ACME_PRIVATE_BOT'])
    expect(scrubbedSpawnEnv({ SLOPBOT_SLACK_SALES_TOKEN: 'x', ACME_PRIVATE_BOT: 'y', PATH: '/bin' })).toEqual({ PATH: '/bin' })
    expect(codexSpawnEnv({ ACME_PRIVATE_BOT: 'y' }).ACME_PRIVATE_BOT).toBeUndefined()
    // A name registered after boot is taken by a later captureSpawnVars too.
    expect(captureSpawnVars({ ACME_PRIVATE_BOT: 'again' })).toEqual({ ACME_PRIVATE_BOT: 'again' })
    const { calls, exec } = capture()
    tmuxNewSession(['-d', '-s', 'probe'], {}, exec)
    const fixed = SCRUBBED_SPAWN_VARS.flatMap((v, i) => (i === 0 ? [] : [';']).concat('set-environment', '-gr', v))
    expect(calls[0].argv).toEqual([...fixed, ';', 'set-environment', '-gr', 'SLOPBOT_SLACK_SALES_TOKEN', ';', 'set-environment', '-gr', 'ACME_PRIVATE_BOT'])
  } finally { _resetScrubbedForTesting() }
})

// The done-when: with fake values, a new session holds no gateway token and no token_env value, and the daemon still has them for their consumers.
test('a new session\'s environment has no gateway token and no [mcp_servers.*] token_env value; the daemon keeps every one for its consumer', () => {
  _resetScrubbedForTesting()
  const named = { DD_API_KEY: 'fake-dd', GH_PAT: 'fake-gh', DISC_CUSTOM: 'fake-disc' }
  const gateway = { DISCORD_BOT_TOKEN: 'fake-bot', SLACK_BOT_TOKEN: 'fake-sbot', SLACK_APP_TOKEN: 'fake-sapp' }
  const saved = Object.fromEntries([...Object.keys(named), ...Object.keys(gateway), 'KEEP_ME'].map(k => [k, process.env[k]]))
  try {
    Object.assign(process.env, named, gateway, { KEEP_ME: 'k' })
    const refused = scrubTokenVarsNamedIn(`
[gateways.discord]
bot_token_env = "DISC_CUSTOM"
[mcp_servers.datadog]
command = "/bin/dd"
token_env = ["DD_API_KEY"]
[mcp_servers.github]
command = "/bin/gh"
token_env = ["GH_PAT", "GH_TOKEN"]
`)
    captureSpawnVars()
    expect(refused).toEqual([{ name: 'GH_TOKEN', reason: 'is a variable sessions need' }])   // a variable sessions need stays: the loader warns
    const { calls, exec } = capture()
    tmuxNewSession(['-d', '-s', 'probe'], {}, exec)
    const env = calls.at(-1)!.opts.env as NodeJS.ProcessEnv
    for (const v of [...Object.keys(named), ...Object.keys(gateway)]) expect(env[v], v).toBeUndefined()
    expect(env.KEEP_ME).toBe('k')
    expect(calls[0].argv).toEqual(expect.arrayContaining(['DISCORD_BOT_TOKEN', 'SLACK_BOT_TOKEN', 'SLACK_APP_TOKEN', 'DD_API_KEY', 'GH_PAT', 'DISC_CUSTOM']))
    for (const v of Object.keys(named)) expect(codexSpawnEnv()[v], v).toBeUndefined()
    expect(capturedSpawnVars()).toMatchObject({ ...named, ...gateway })
  } finally {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v }
    _resetScrubbedForTesting()
  }
})

describe('what a restricted or write-confined session keeps of the state .env', () => {
  test('hydra\'s own control settings, Claude\'s, and the engine\'s key stay; every other name is unset', () => {
    const names = ['DD_API_KEY', 'GITHUB_TOKEN', 'SPAWN_CWD', 'DEFAULT_SESSION_CHANNEL', 'npm_token', 'HYDRA_MODEL', 'HYDRA_IDLE_REAP_DAYS', 'CHAT_PLATFORM', 'DISCORD_STATE_DIR', 'CLAUDE_CONFIG_DIR', 'CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY', '9BAD', 'DD_API_KEY']
    expect(stateEnvUnsets(names)).toEqual(['DEFAULT_SESSION_CHANNEL', 'DD_API_KEY', 'GITHUB_TOKEN', 'SPAWN_CWD', 'npm_token'].sort())
  })
  test('what a shell, tmux and Claude need is never unset (a .env that sets PATH must not stop the session starting); the two credentials among them are', () => {
    expect(stateEnvUnsets(['PATH', 'HOME', 'USER', 'TMPDIR', 'TERM', 'SHELL', 'LANG', 'LC_ALL', 'XDG_CONFIG_HOME', 'TMUX', 'PWD', 'LOGNAME'])).toEqual([])
    expect(stateEnvUnsets(['GH_TOKEN', 'SSH_AUTH_SOCK'])).toEqual(['GH_TOKEN', 'SSH_AUTH_SOCK'])
    // A name a shell will not let a script unset would abort the launch's && chain.
    expect(stateEnvUnsets(['PPID', 'UID', 'EUID'])).toEqual([])
    expect(stateEnvUnsets([])).toEqual([])
  })
  test('a name added to the .env tomorrow is out until it is on the allowlist', () => {
    expect(stateEnvUnsets(['TOMORROWS_KEY'])).toEqual(['TOMORROWS_KEY'])
    expect([...STATE_ENV_KEEP].sort()).toEqual([...NEVER_SCRUBBED].filter(n => n !== 'GH_TOKEN' && n !== 'SSH_AUTH_SOCK').concat('CHAT_PLATFORM', 'DISCORD_STATE_DIR').sort())
    expect(STATE_ENV_KEEP_PREFIXES).toEqual(NEVER_SCRUBBED_PREFIXES)
  })
  test('the names come from the .env files the daemon sources', () => {
    const dir = mkdtempSync(join(tmpdir(), 'state-env-'))
    const file = join(dir, '.env')
    writeFileSync(file, '# c\nFAKE_SERVER_KEY=x\nexport HYDRA_MODEL=m\nFAKE_BLANK=\n')
    const saved = { FAKE_SERVER_KEY: process.env.FAKE_SERVER_KEY, FAKE_BLANK: process.env.FAKE_BLANK, HYDRA_MODEL: process.env.HYDRA_MODEL }
    try {
      sourceEnvFiles([file])
      expect(stateEnvUnsets()).toEqual(['FAKE_BLANK', 'FAKE_SERVER_KEY'])
    } finally {
      for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v }
      _resetSourcedEnvNamesForTesting()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

test('a variable sessions need is never a token variable; the names hydra has always scrubbed still are', () => {
  for (const v of [...NEVER_SCRUBBED, 'HYDRA_SESSION_ID', 'CLAUDE_CONFIG_DIR', 'LC_ALL', 'XDG_CONFIG_HOME']) expect(tokenVarRefusal(v), v).toBe('is a variable sessions need')
  for (const v of ['ANTHROPIC_API_KEY', 'GH_TOKEN', 'SSH_AUTH_SOCK', 'LOGNAME', 'PATH']) expect(NEVER_SCRUBBED.has(v)).toBe(true)
  expect(NEVER_SCRUBBED_PREFIXES).toEqual(['HYDRA_', 'CLAUDE_', 'LC_', 'XDG_'])
  for (const v of [...SCRUBBED_SPAWN_VARS, 'HYDRA_SLACK_SALES_BOT', `${HOST_TOKEN_PREFIX}MINI_2`, 'SLACK_BOT_TOKEN', 'ACME_X']) expect(tokenVarRefusal(v), v).toBeUndefined()
})

test('HYDRA_HOST_TOKEN_* is reserved, captured into the sweep, stripped from spawns, and unset from restricted state .env', () => {
  _resetScrubbedForTesting()
  try {
    expect(defaultHostTokenEnv('mini-2')).toBe('HYDRA_HOST_TOKEN_MINI_2')
    expect(isReservedTokenVar('HYDRA_HOST_TOKEN_MINI_2')).toBe(true)

    const env: NodeJS.ProcessEnv = { HYDRA_HOST_TOKEN_MINI_2: 'secret-mini', HYDRA_HOST_TOKEN_lower: 'secret-lower', HYDRA_HOST_TOKEN_UNDEF: undefined, PATH: '/bin' }
    expect(captureSpawnVars(env)).toEqual({ HYDRA_HOST_TOKEN_MINI_2: 'secret-mini', HYDRA_HOST_TOKEN_lower: 'secret-lower' })
    expect(env).toEqual({ HYDRA_HOST_TOKEN_UNDEF: undefined, PATH: '/bin' })
    expect(capturedSpawnVars()).toMatchObject({ HYDRA_HOST_TOKEN_MINI_2: 'secret-mini', HYDRA_HOST_TOKEN_lower: 'secret-lower' })
    expect(scrubbedSpawnVars()).toContain('HYDRA_HOST_TOKEN_MINI_2')
    expect(scrubbedSpawnVars()).not.toContain('HYDRA_HOST_TOKEN_lower')
    expect(scrubbedSpawnVars()).not.toContain('HYDRA_HOST_TOKEN_UNDEF')

    const base: NodeJS.ProcessEnv = { HYDRA_HOST_TOKEN_UNREGISTERED: 'secret-other', HYDRA_MODEL: 'm' }
    expect(scrubbedSpawnEnv(base)).toEqual({ HYDRA_MODEL: 'm' })
    expect(base.HYDRA_HOST_TOKEN_UNREGISTERED).toBe('secret-other')
    expect(codexSpawnEnv({ HYDRA_HOST_TOKEN_CODEX: 'secret-codex' }).HYDRA_HOST_TOKEN_CODEX).toBeUndefined()

    expect(stateEnvUnsets(['HYDRA_HOST_TOKEN_MINI_2', 'HYDRA_SLACK_BOT_TOKEN', 'HYDRA_MODEL'])).toEqual(['HYDRA_HOST_TOKEN_MINI_2', 'HYDRA_SLACK_BOT_TOKEN'])
  } finally {
    _resetScrubbedForTesting()
  }
})
