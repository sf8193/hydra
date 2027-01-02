// Bun test preload — isolates ALL daemon state (sessions.json, pr-watches.json, hydra.toml,
// inbox, …) to a throwaway temp dir so the suite never reads or clobbers the developer's live
// ~/.claude channel state. This closes a real hazard: tests that import the daemon modules
// (e.g. dedup/pr-watch tests) would otherwise persist to the live pr-watches.json and wipe
// running watches on every `bun test`.
//
// Must run BEFORE any module imports infra/config.ts, which resolves STATE_DIR from
// HYDRA_STATE_DIR at import time — a bun `[test] preload` guarantees that ordering.
//
// ALWAYS isolate — never respect an inherited HYDRA_STATE_DIR/DISCORD_STATE_DIR, even if one
// is set in the shell. Those are exactly the vars the REAL daemon uses for its own live state,
// and every hydra-spawned Claude Code session has HYDRA_STATE_DIR set in its own environment
// (it's how the session's bridge connects back to the daemon) — so respecting an "explicitly
// set" state dir here meant every `bun test` run FROM one of those sessions silently wrote test
// fixtures into the real, live ~/.claude/channels/discord state instead of a temp dir. Confirmed
// in production: message-queue.json, idempotency.json, and threads.json
// all had real test-fixture pollution dating back to at least 2026-09-09, cleaned up 2026-09-15.
// A developer who genuinely wants tests to target a specific directory for inspection can set
// HYDRA_TEST_STATE_DIR instead — a name that can never collide with the daemon's own vars.
//
// Naming the var differently isn't itself an enforced invariant — nothing stopped a developer
// (or an agent) from setting HYDRA_TEST_STATE_DIR to the real ~/.claude/channels path while
// debugging something, silently reproducing the exact bug this file exists to prevent. So this
// is a hard guard, not just a convention: refuse to isolate to anything under ~/.claude/channels
// (any platform, not just the current CHAT_PLATFORM), full stop, even if explicitly requested.
import { plugin } from 'bun'
import { execFileSync } from 'child_process'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'fs'
import { tmpdir, homedir } from 'os'
import { join, resolve } from 'path'
import { isUnder } from './infra/path-containment.js'

export const FORBIDDEN_STATE_DIR_PREFIX = resolve(join(homedir(), '.claude', 'channels'))

// Segment-aware, not a raw startsWith — resolve(path).startsWith(prefix) would
// false-positive on a sibling like ~/.claude/channels-backup/foo. Caveat: this
// compares the given path as written, not its realpath — a symlink that
// *resolves* into the forbidden dir isn't caught (resolve() doesn't follow
// symlinks, and realpath-ing here would throw on a not-yet-created target
// dir, which is a normal case for this var). Low severity: it requires
// deliberately constructing that symlink, not an accident.
export function isForbiddenStateDir(candidate: string): boolean {
  return isUnder(candidate, FORBIDDEN_STATE_DIR_PREFIX)
}

// The override disables both cleanups below and the fixture guard trusts it, so
// a value outside the temp dir leaves planted transcript trees behind for good.
export function testStateDirRefusal(candidate: string, tmp = tmpdir()): string | undefined {
  // Two spellings of one root: tmpdir() traverses a symlink on macOS. Only the
  // root can be realpathed — the candidate need not exist yet.
  let real = tmp
  try { real = realpathSync(tmp) } catch {}
  if (isUnder(candidate, tmp) || isUnder(candidate, real)) return undefined
  return `HYDRA_TEST_STATE_DIR (${candidate}) is outside ${tmp}. The suite plants transcript ` +
    `fixtures under it and nothing sweeps a dir it did not create. Point it under the temp dir.`
}

const explicit = process.env.HYDRA_TEST_STATE_DIR
const refusal = explicit && testStateDirRefusal(explicit)
if (refusal) throw new Error(refusal)
if (explicit && isForbiddenStateDir(explicit)) {
  throw new Error(
    `HYDRA_TEST_STATE_DIR (${explicit}) resolves under ${FORBIDDEN_STATE_DIR_PREFIX} — that's the real ` +
    `daemon's live state, not a test target. Point it somewhere else, or unset it to isolate ` +
    `to a throwaway temp dir instead.`,
  )
}

export const TEST_DIR_PREFIX = 'hydra-test-'

const HERMETIC_GIT_ENV: Record<string, string> = {
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_ATTR_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 'hydra-test',
  GIT_COMMITTER_NAME: 'hydra-test',
  GIT_AUTHOR_EMAIL: 'hydra-test@invalid',
  GIT_COMMITTER_EMAIL: 'hydra-test@invalid',
  GIT_CONFIG_COUNT: '2',
  GIT_CONFIG_KEY_0: 'core.excludesFile',
  GIT_CONFIG_VALUE_0: '/dev/null',
  GIT_CONFIG_KEY_1: 'core.attributesFile',
  GIT_CONFIG_VALUE_1: '/dev/null',
}

export function applyHermeticGit(env: Record<string, string | undefined>): void {
  for (const k of Object.keys(env)) if (k.startsWith('GIT_')) delete env[k]
  Object.assign(env, HERMETIC_GIT_ENV)
}

// A test that starts tmux sessions starts the run's private server; stop it before its
// socket dir goes, or it lives on unreachable. Only by exact socket (-S), and only if that
// socket exists: addressed by TMUX_TMPDIR, a missing dir silently falls back to the REAL
// default server — which is how this once killed every live session (Sep 28, 2026).
export function killPrivateTmux(stateDir: string, uid = process.getuid?.() ?? 0): void {
  const socket = join(stateDir, 'tmux', `tmux-${uid}`, 'default')
  if (!existsSync(socket)) return
  try { execFileSync('tmux', ['-S', socket, 'kill-server'], { stdio: 'ignore', timeout: 3000 }) } catch {}
}

/** The socket selection a child process sees, which is not what process.env says. */
export function childTmuxEnv() {
  const out = execFileSync('sh', ['-c', 'printf "%s\\n%s\\n%s" "$TMUX" "$TMUX_TMPDIR" "$TMUX_SOCKET"']).toString()
  const [TMUX = '', TMUX_TMPDIR = '', TMUX_SOCKET = ''] = out.split('\n')
  return { TMUX, TMUX_TMPDIR, TMUX_SOCKET }
}

export function tmuxIsolationRefusal(seen: { TMUX: string; TMUX_TMPDIR: string; TMUX_SOCKET?: string }, tmp = tmpdir()): string | undefined {
  let real = tmp
  try { real = realpathSync(tmp) } catch {}
  const isolated = !seen.TMUX && !seen.TMUX_SOCKET && !!seen.TMUX_TMPDIR &&
    (isUnder(seen.TMUX_TMPDIR, tmp) || isUnder(seen.TMUX_TMPDIR, real))
  if (isolated) return undefined
  return `tests would reach the live tmux server (TMUX=${seen.TMUX || '<unset>'}, ` +
    `TMUX_SOCKET=${seen.TMUX_SOCKET || '<unset>'}, TMUX_TMPDIR=${seen.TMUX_TMPDIR || '<unset>'}) and could kill live sessions. ` +
    `Run them with \`bun run test\` (scripts/test.sh), which starts bun on a private tmux server.`
}

// The only delete in this file: the prefix and the age bound are all that stand
// between a preload and rmSync over a concurrent run's state dir.
export function sweepStaleTestDirs(root: string, now: number, maxAgeMs: number): string[] {
  const removed: string[] = []
  let names: string[]
  try { names = readdirSync(root) } catch { return removed }
  for (const name of names) {
    if (!name.startsWith(TEST_DIR_PREFIX)) continue
    const stale = join(root, name)
    try {
      const info = lstatSync(stale)
      if (!info.isDirectory() && !info.isSymbolicLink()) continue
      if (now - info.mtimeMs <= maxAgeMs) continue
      killPrivateTmux(stale)
      rmSync(stale, { recursive: true, force: true })
      removed.push(stale)
    } catch {}
  }
  return removed
}

// Exported so fixtures compare against the dir in force, not against TMPDIR.
export const TEST_STATE_DIR = explicit || mkdtempSync(join(tmpdir(), TEST_DIR_PREFIX))
const dir = TEST_STATE_DIR
process.env.HYDRA_STATE_DIR = dir
mkdirSync(join(dir, 'mods'), { recursive: true }) // the daemon's boot sync (infra/mods.ts) made this before any spawn
process.env.HYDRA_TEST_PRELOADED = '1' // infra/config.ts refuses to load under bun test without it

// Claude's config dir too, or planted transcript fixtures land in the live ~/.claude/projects.
process.env.CLAUDE_CONFIG_DIR = join(dir, 'claude')
delete process.env.DISCORD_STATE_DIR

// The operator's automatic-handoff knobs (AUTO_CONVERGE_PCT, AUTO_HANDOFF_*) are inherited from
// the session environment when bun test runs inside a hydra session, so the run would test the
// operator's settings, not the defaults. Tests that need one set it.
for (const k of Object.keys(process.env)) if (k.startsWith('AUTO_')) delete process.env[k]

// Real processes too: a private tmux server and a throwaway Codex root (codex-engine-adapter.ts refuses real MCP adds).
// The tmux server can't be chosen here: bun's child processes inherit the environment bun
// started with, not edits to process.env, so a TMUX_TMPDIR set in this file reached only the
// call sites that pass env explicitly. Every other `tmux kill-session -t drift` went to the
// live server and killed the live session of that name (Oct 1, 2026). scripts/test.sh sets it
// before bun starts; refuse to run without it.
const tmuxRefusal = tmuxIsolationRefusal(childTmuxEnv())
if (tmuxRefusal) throw new Error(tmuxRefusal)
// The same for launchd: a CLI a test spawns runs a real `jobs sync`, and only HYDRA_NO_LAUNCHD, set before bun
// starts, keeps it off the real LaunchAgents. A broken guard once let one register in the live launchd (Nov 8, 2026).
if (execFileSync('sh', ['-c', 'printf "%s" "$HYDRA_NO_LAUNCHD"']).toString() !== '1') {
  throw new Error('tests could register jobs with the real launchd. Run them with `bun run test` (scripts/test.sh), which sets HYDRA_NO_LAUNCHD=1.')
}
process.env.HYDRA_CODEX_ROOT = join(dir, 'codex')

// The program of each non-Claude engine, so a spawn that a test stubs below the launch is not refused for a program this machine lacks
// (engines/engine-program.ts looks for it before anything is made). Only this process's PATH: a real tmux pane or child keeps its own.
const stubBin = join(dir, 'bin')
mkdirSync(stubBin, { recursive: true })
for (const name of ['agy', 'omp']) writeFileSync(join(stubBin, name), '#!/bin/sh\nexit 1\n', { mode: 0o755 })
writeFileSync(join(stubBin, 'codex'), '#!/bin/sh\n[ "$1" = --help ] && { echo "      --no-daemon"; exit 0; }\nexit 1\n', { mode: 0o755 })
process.env.PATH = `${stubBin}:${process.env.PATH ?? ''}`

applyHermeticGit(process.env)
if (!explicit) {
  // Best-effort: bun fires 'exit' unreliably here, so also sweep day-old dirs on the way in.
  process.on('exit', () => { killPrivateTmux(dir); try { rmSync(dir, { recursive: true, force: true }) } catch {} })
  sweepStaleTestDirs(tmpdir(), Date.now(), 24 * 60 * 60 * 1000)
}

// Fixtures name threads 'thread-1' or '1'; the real shapes are tested where they are the point (isDiscordThreadId, isSlackThreadId).
// What the guards exist to refuse is a session id or a name where a thread id belongs, so a uuid stays refused here too.
// Patched lazily on load via Bun.plugin so files that never load either gateway don't pay ~115ms to import discord.js + @slack/bolt.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const patchGateway = (cls: string, path: string) => ({
  contents: readFileSync(path, 'utf8') + `\n;(${cls}.prototype as any).isThreadId = (id: string): boolean => typeof id === 'string' && id !== '' && !${UUID}.test(id);\n`,
  loader: 'ts' as const,
})
const repoRoot = resolve(import.meta.dir)
plugin({
  name: 'hydra-fixture-thread-id',
  setup(build) {
    build.onLoad({ filter: new RegExp(`^${escapeRe(join(repoRoot, 'gateways', 'discord.ts'))}$`) }, ({ path }) => patchGateway('DiscordGateway', path))
    build.onLoad({ filter: new RegExp(`^${escapeRe(join(repoRoot, 'gateways', 'slack.ts'))}$`) }, ({ path }) => patchGateway('SlackGateway', path))
  },
})

// Cache buildPage() once per scripts/test.sh ephemeral run dir without adding a test hook to web/build.ts.
// Invariant: buildPage() takes zero args and reads only static repo files, so one cache file is valid for a single run.
const BUILD_PAGE_RE = /^export\s+async\s+function\s+buildPage\s*\(\s*\)\s*:\s*Promise<\s*string\s*>\s*\{/m
plugin({
  name: 'hydra-test-page-cache',
  setup(build) {
    build.onLoad({ filter: new RegExp(`^${escapeRe(join(repoRoot, 'web', 'build.ts'))}$`) }, ({ path }) => {
      const src = readFileSync(path, 'utf8')
      if (!BUILD_PAGE_RE.test(src)) throw new Error('test-setup: buildPage signature changed in web/build.ts')
      const wrapper = `
import { readFileSync as _pcRead, renameSync as _pcRename, rmSync as _pcRm, writeFileSync as _pcWrite } from 'fs'
export async function buildPage(): Promise<string> {
  const p = process.env.HYDRA_TEST_PAGE_CACHE
  if (p) {
    try { return _pcRead(p, 'utf8') } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
    }
  }
  const html = await _buildPageRaw()
  if (p) {
    const tmp = \`\${p}.\${process.pid}.\${Math.random().toString(36).slice(2)}.tmp\`
    try { _pcWrite(tmp, html); _pcRename(tmp, p) } catch (e) {
      _pcRm(tmp, { force: true })
      throw e
    }
  }
  return html
}
`
      return {
        contents: src.replace(BUILD_PAGE_RE, 'async function _buildPageRaw(): Promise<string> {') + wrapper,
        loader: 'ts' as const,
      }
    })
  },
})
