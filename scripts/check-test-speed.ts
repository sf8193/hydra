// Test-speed ratchet: lexical backstop + total-suite timing guard.
// Two checks share one owner:
//   1. Static lint (`bun scripts/check-test-speed.ts`): bans new real sleeps (any non-`.unref()`
//      `Bun.sleep`/`Bun.sleepSync`/`setTimeout`, `timers/promises` sleeps, or calls to local sleep helpers
//      whose delay is not a constant literal <= MAX_SLEEP_MS) and new OS subprocess spawns across
//      `*.test.ts(x)` and `__tests__/` helpers. Existing files sit in shrink-only maps below.
//      Lexical, not proof — the structure is the answer.
//   2. Total-suite timing guard (`bun scripts/check-test-speed.ts --elapsed-sec <n>`):
//      called by `scripts/test.sh` after every full-suite or sharded CI pass (--total <n> enforces
//      the 4-way shard budget: 60s warn / 90s fail). Warns locally (> 60s), warns in CI (> 135s full
//      / > 60s shard), and fails only in CI (> 180s full / > 90s shard).
//   bun scripts/check-test-speed.ts --list   print ALLOWED_SLEEPS / ALLOWED_SPAWNS for the current tree

import { execFileSync } from 'child_process'
import { readFileSync } from 'fs'
import { join } from 'path'
import { fileURLToPath } from 'url'
import { stripCommentsAndStrings } from './check-owners.js'

export const MAX_SLEEP_MS = 50
export const LOCAL_WARN_TOTAL_SEC = 60
/** 4x PARALLEL ubuntu-latest CI runs take ~105s; 135s warns on creep, 180s fails on runaway regression. */
export const CI_WARN_TOTAL_SEC = 135
export const CI_MAX_TOTAL_SEC = 180
/** 4-way CI shards are bounded by the heaviest browser file (~31s locally) plus runner overhead. */
export const CI_WARN_SHARD_SEC = 60
export const CI_MAX_SHARD_SEC = 90

/** Existing test/helper files with non-trivial real sleeps (count ceiling). Only shrinks. */
export const ALLOWED_SLEEPS: Readonly<Record<string, number>> = {
  'web/__tests__/browser-more.test.ts': 11,
  'config/__tests__/server-sandbox.test.ts': 10,
  'web/__tests__/browser-home.test.ts': 10,
  'web/__tests__/browser-panel.test.ts': 7,
  'daemon/__tests__/end-archive.test.ts': 7,
  'daemon/__tests__/codex-model.test.ts': 6,
  'daemon/__tests__/send-refusal.test.ts': 6,
  'gateways/__tests__/slack-event-dedupe.test.ts': 6,
  'connectors/slack/__tests__/parent-child-bind.test.ts': 5,
  'daemon/__tests__/rolling-notes.test.ts': 5,
  'web/__tests__/browser-chat.test.ts': 5,
  'web/__tests__/browser-phone.test.ts': 1,
  'web/__tests__/browser-terminal.test.ts': 4,
  'web/__tests__/hydras.test.ts': 2,
  'daemon/__tests__/ephemeral-done-end.test.ts': 3,
  'daemon/__tests__/hydra-config.test.ts': 3,
  'daemon/__tests__/pre-handoff-hook.test.ts': 3,
  'gateways/__tests__/slack-socket-mode.test.ts': 3,
  'web/__tests__/browser-keyboard.test.ts': 3,
  'config/__tests__/watch.test.ts': 2,
  'connectors/slack/__tests__/parent-child-bind-fuzz.test.ts': 2,
  'daemon/__tests__/bridge-flap.test.ts': 2,
  'daemon/__tests__/codex-key-replacement.tmux.test.ts': 2,
  'daemon/__tests__/codex-liveness.test.ts': 2,
  'daemon/__tests__/codex-runtime-boot.test.ts': 2,
  'daemon/__tests__/host-ssh.test.ts': 2,
  'daemon/__tests__/test-harness.ts': 2,
  'daemon/__tests__/web-keys.test.ts': 1,
  'daemon/__tests__/web-revive.test.ts': 2,
  'daemon/__tests__/write-confinement-mcp.live.test.ts': 2,
  'gateways/__tests__/discord-backfill-gateway.test.ts': 2,
  'web/__tests__/browser-harness.ts': 2,
  'web/__tests__/tap.test.ts': 2,
  'connectors/slack/__tests__/apps.test.ts': 1,
  'daemon/__tests__/agy-engine.test.ts': 1,
  'daemon/__tests__/agy-engine.tmux.test.ts': 1,
  'daemon/__tests__/bridge-host-link.test.ts': 1,
  'daemon/__tests__/bridge-life-report.test.ts': 1,
  'daemon/__tests__/codex-delivery-outcomes.test.ts': 1,
  'daemon/__tests__/codex-process.test.ts': 1,
  'daemon/__tests__/codex-queue-regressions.test.ts': 1,
  'daemon/__tests__/confined-shell-probe.ts': 1,
  'daemon/__tests__/first-start-flush.test.ts': 1,
  'daemon/__tests__/identity-discovery.test.ts': 1,
  'daemon/__tests__/interact.test.ts': 1,
  'daemon/__tests__/main-down.test.ts': 1,
  'daemon/__tests__/main-handoff.test.ts': 1,
  'daemon/__tests__/omp-bridge-extension.test.ts': 1,
  'daemon/__tests__/omp-engine.tmux.test.ts': 1,
  'daemon/__tests__/omp-spawn.tmux.test.ts': 1,
  'daemon/__tests__/reply-byline.test.ts': 1,
  'daemon/__tests__/set-progress-reply-guard.test.ts': 1,
  'daemon/__tests__/vitals.tmux.test.ts': 1,
  'daemon/__tests__/write-confinement-escape.live.test.ts': 1,
  'daemon/__tests__/write-confinement-keychain.live.test.ts': 1,
  'daemon/__tests__/write-confinement-socket.live.test.ts': 1,
  'infra/__tests__/guard.test.ts': 1,
}

/** Existing test/helper files that spawn OS subprocesses (count ceiling). Only shrinks. */
export const ALLOWED_SPAWNS: Readonly<Record<string, number>> = {
  'daemon/__tests__/web-cited.test.ts': 5,
  'config/__tests__/server-sandbox.test.ts': 25,
  'daemon/__tests__/agy-engine.test.ts': 9,
  'cli/__tests__/init.test.ts': 13,
  'cli/__tests__/jobs.test.ts': 10,
  'daemon/__tests__/write-confinement-keychain.live.test.ts': 9,
  'cli/__tests__/linux-init.test.ts': 9,
  // A Mac app is what the compiler, codesign and plutil say it is.
  'cli/__tests__/mac-app.test.ts': 6,
  'daemon/__tests__/codex-key-replacement.tmux.test.ts': 5,
  'daemon/__tests__/codex-launch-surface.tmux.test.ts': 5,
  'shared/__tests__/spawn-env.test.ts': 5,
  'cli/__tests__/helpers-config.test.ts': 4,
  'connectors/clock/__tests__/jobs-clock.test.ts': 4,
  'daemon/__tests__/vitals.tmux.test.ts': 4,
  'daemon/__tests__/agy-hook.test.ts': 3,
  'daemon/__tests__/env-wins-on-restart.test.ts': 3,
  'daemon/__tests__/session-token-launch.test.ts': 3,
  'shared/__tests__/bridge-life.test.ts': 3,
  'cli/__tests__/config-check.test.ts': 2,
  'cli/__tests__/slack.test.ts': 2,
  'cli/__tests__/spawn-args.test.ts': 2,
  'cli/__tests__/watchdog-freeze.test.ts': 2,
  'daemon/__tests__/agy-engine.tmux.test.ts': 2,
  'daemon/__tests__/bridge-transport.test.ts': 2,
  'daemon/__tests__/config-proposals.test.ts': 2,
  'daemon/__tests__/decision-measures.test.ts': 2,
  'daemon/__tests__/name-collision.tmux.test.ts': 2,
  'daemon/__tests__/revive-worktree.test.ts': 2,
  'daemon/__tests__/write-confinement-socket.live.test.ts': 2,
  '__tests__/core-abstractions.test.ts': 1,
  '__tests__/topology-freshness.test.ts': 1,
  'cli/__tests__/jobs-launchd.test.ts': 1,
  'cli/__tests__/watchdog-tick.test.ts': 1,
  'config/__tests__/add.test.ts': 1,
  'config/__tests__/people.test.ts': 1,
  'daemon/__tests__/adopted-worktrees.test.ts': 1,
  'daemon/__tests__/auto-handoff-persist.test.ts': 1,
  'daemon/__tests__/boot-refusal.test.ts': 1,
  'daemon/__tests__/bridge-life-report.test.ts': 1,
  'daemon/__tests__/chat-platform-env.test.ts': 1,
  'daemon/__tests__/check-cycles.test.ts': 1,
  'daemon/__tests__/check-dynamic-imports.test.ts': 1,
  'daemon/__tests__/check-layers.test.ts': 1,
  'daemon/__tests__/check-rules.test.ts': 1,
  'daemon/__tests__/claude-needs-auth.test.ts': 1,
  'daemon/__tests__/cli-attach.test.ts': 1,
  'daemon/__tests__/cli-spawn-flags.test.ts': 1,
  'daemon/__tests__/codex-key-submit.test.ts': 1,
  'daemon/__tests__/codex-liveness-gates.test.ts': 1,
  'daemon/__tests__/codex-piggyback.test.ts': 1,
  'daemon/__tests__/codex-process.test.ts': 1,
  'daemon/__tests__/codex-runtime-boot.test.ts': 1,
  'daemon/__tests__/confined-shell-probe.ts': 1,
  'daemon/__tests__/daemon-pid-file.test.ts': 1,
  'daemon/__tests__/daemon-wiring.test.ts': 1,
  'daemon/__tests__/decision-rules.test.ts': 1,
  'daemon/__tests__/deliver-gate.test.ts': 1,
  'daemon/__tests__/git-fixture.ts': 1,
  'daemon/__tests__/handoff-log.test.ts': 1,
  'daemon/__tests__/host-remote.ts': 1,
  'daemon/__tests__/identity-discovery.test.ts': 1,
  'daemon/__tests__/import-guard.test.ts': 1,
  'daemon/__tests__/mods.test.ts': 1,
  'daemon/__tests__/omp-engine.tmux.test.ts': 1,
  'daemon/__tests__/omp-spawn.tmux.test.ts': 1,
  'daemon/__tests__/restricted-claude.live.test.ts': 1,
  'daemon/__tests__/session-catalog.test.ts': 1,
  'daemon/__tests__/test-setup-guard.test.ts': 1,
  'daemon/__tests__/tmux.test.ts': 1,
  'daemon/__tests__/tsconfig-coverage.test.ts': 1,
  'daemon/__tests__/web-keys.test.ts': 1,
  'daemon/__tests__/write-confinement-escape.live.test.ts': 1,
  'daemon/__tests__/write-confinement-mcp.live.test.ts': 1,
  'daemon/__tests__/write-confinement-operator-config-cli.test.ts': 1,
  'gateways/__tests__/discord-allowed-mentions.test.ts': 1,
  'gateways/__tests__/web.test.ts': 1,
  'infra/__tests__/guard.test.ts': 1,
  'scripts/web-browser.ts': 1,
  'web/__tests__/hydras.test.ts': 1,
  'web/__tests__/tap.test.ts': 1,
}

const isTestOrHelper = (p: string) =>
  p === 'scripts/web-browser.ts'
  || (/\.tsx?$/.test(p)
    && !p.endsWith('.d.ts')
    && !/(^|\/)node_modules\//.test(p)
    && (/\.test\.tsx?$/.test(p) || /(^|\/)__tests__\//.test(p)))

/** True when `expr` is a constant numeric literal <= `maxMs` (e.g. `0`, `10`, `50`, `1e1`). Variables return false. */
function isShortConstantMs(expr: string, maxMs: number): boolean {
  const clean = expr.trim()
  if (!/^\d[\d_]*(\.\d[\d_]*)?(e[+-]?\d+)?$/i.test(clean)) return false
  const ms = Number(clean.replace(/_/g, ''))
  return Number.isFinite(ms) && ms <= maxMs
}

/** Extract top-level comma-separated args and closing `)` index starting right after `(`. */
function scanCall(src: string, openIdx: number): { args: string[]; closeIdx: number } {
  const args: string[] = []
  let depth = 1
  let start = openIdx + 1
  for (let i = openIdx + 1; i < src.length; i++) {
    const c = src[i]
    if (c === '(' || c === '[' || c === '{') depth++
    else if (c === ')' || c === ']' || c === '}') {
      depth--
      if (depth === 0) {
        args.push(src.slice(start, i))
        return { args, closeIdx: i }
      }
    } else if (c === ',' && depth === 1) {
      args.push(src.slice(start, i))
      start = i + 1
    }
  }
  return { args, closeIdx: src.length - 1 }
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const SLEEP_CALL_RE = /(?<![.\w])(?:Bun\s*\.\s*sleep(?:Sync)?|(?:(?:globalThis|window)\s*\.\s*)?setTimeout)\s*\(/g
const SLEEP_HELPER_RE = /\b(?:const|let|var)\s+(\w+)\s*=\s*\(([^)]*)\)\s*=>\s*new\s+Promise(?:<[^>]*>)?\s*\([^)]*\bsetTimeout\s*\(/g
const TIMERS_IMPORT_RE = /\bimport\s*\{([^}]*)\}\s*from\s*['"](?:node:)?timers\/promises['"]/g

/**
 * Count real sleep/timer calls that are neither `setTimeout(...).unref()` safety timeouts nor constant delays
 * <= `maxSleepMs`. Also counts calls to local `setTimeout` sleep helpers and `timers/promises` `setTimeout`.
 */
export function sleepCalls(text: string, maxSleepMs = MAX_SLEEP_MS): number {
  const clean = stripCommentsAndStrings(text)
  let count = 0
  for (const m of clean.matchAll(SLEEP_CALL_RE)) {
    const openIdx = m.index! + m[0].length - 1
    const { args, closeIdx } = scanCall(clean, openIdx)
    if (/^\s*\.\s*unref\s*\(/.test(clean.slice(closeIdx + 1))) continue
    const isSleep = m[0].startsWith('Bun')
    const delayArg = isSleep ? args[0] : args[1]
    if (delayArg !== undefined && isShortConstantMs(delayArg, maxSleepMs)) continue
    count++
  }

  // Local sleep helpers (`const sleep = (ms) => new Promise(r => setTimeout(r, ms))`) and `timers/promises` `setTimeout`.
  // Map value is true when a 0-arg call defaults to <= maxSleepMs (e.g. `ms = 0`).
  const helpers = new Map<string, boolean>()
  for (const m of clean.matchAll(SLEEP_HELPER_RE)) {
    const name = m[1]!
    const params = m[2]!.trim()
    const stOpen = m.index! + m[0].length - 1
    const { args: stArgs } = scanCall(clean, stOpen)
    if (stArgs[1] !== undefined && isShortConstantMs(stArgs[1], maxSleepMs)) continue
    const defMatch = /=\s*([^,)]+)/.exec(params)
    const shortDefault = defMatch !== null && isShortConstantMs(defMatch[1]!, maxSleepMs)
    helpers.set(name, shortDefault)
  }
  for (const m of text.matchAll(TIMERS_IMPORT_RE)) {
    if (clean.slice(m.index!, m.index! + 6) !== 'import') continue
    const braceOffset = m[0].indexOf('{')
    const cleanBrace = clean.slice(m.index! + braceOffset + 1, m.index! + braceOffset + 1 + m[1]!.length)
    for (const spec of cleanBrace.split(',')) {
      const trimmed = spec.trim()
      if (!trimmed || /^type\s+/.test(trimmed)) continue
      const [orig, alias] = trimmed.split(/\s+as\s+/).map(s => s.trim())
      if (orig === 'setTimeout' && alias) helpers.set(alias, true)
    }
  }
  for (const [name, shortDefault] of helpers) {
    const re = new RegExp(`(?<![.\\w])${escapeRe(name)}\\s*\\(`, 'g')
    for (const m of clean.matchAll(re)) {
      const openIdx = m.index! + m[0].length - 1
      const { args } = scanCall(clean, openIdx)
      const first = args[0]?.trim() ?? ''
      if (first === '' && shortDefault) continue
      if (first !== '' && isShortConstantMs(first, maxSleepMs)) continue
      count++
    }
  }
  return count
}

const DIRECT_SPAWN_RE = /\b(?:Bun\s*\.\s*spawn(?:Sync)?|execFileSync|execSync|spawnSync)\s*\(/g
const CP_SPEC = String.raw`['"](?:node:)?child_process['"]`
const CP_IMPORT_RE = new RegExp(
  String.raw`\bimport\s+(?:(\w+)\s*,\s*\{([^}]*)\}|\{([^}]*)\}|\*\s*as\s+(\w+)|(\w+))\s+from\s+${CP_SPEC}`,
  'g',
)
const CP_REQUIRE_RE = new RegExp(
  String.raw`\b(?:const|let|var)\s+(?:\{([^}]*)\}|(\w+))\s*=\s*(?:require|await\s+import)\s*\(\s*${CP_SPEC}\s*\)`,
  'g',
)

function addNamedAsync(specList: string, out: Set<string>, destructured: boolean): void {
  for (const spec of specList.split(',')) {
    const trimmed = spec.trim()
    if (!trimmed || /^type\s+/.test(trimmed)) continue
    const sep = destructured ? /\s*:\s*/ : /\s+as\s+/
    const [orig, alias] = trimmed.split(sep).map(s => s.trim())
    if (orig === 'spawn' || orig === 'exec' || orig === 'execFile') {
      out.add(alias || orig)
    }
  }
}

/** Count OS subprocess spawn calls without matching Hydra's own `spawn(...)` helpers or string fixtures. */
export function spawnCalls(text: string): number {
  const clean = stripCommentsAndStrings(text)
  let count = (clean.match(DIRECT_SPAWN_RE) ?? []).length
  const importedAsync = new Set<string>()
  const importedNamespaces = new Set<string>()

  for (const m of text.matchAll(CP_IMPORT_RE)) {
    // stripCommentsAndStrings preserves exact offsets, so a blanked keyword means this match was inside a string or comment.
    if (clean.slice(m.index!, m.index! + 6) !== 'import') continue
    const defWithNamed = m[1]
    const braceRaw = m[2] ?? m[3]
    const nsName = m[4] ?? m[5] ?? defWithNamed
    if (nsName) importedNamespaces.add(nsName)
    if (braceRaw !== undefined) {
      const braceOffset = m[0].indexOf('{')
      const cleanBrace = clean.slice(m.index! + braceOffset + 1, m.index! + braceOffset + 1 + braceRaw.length)
      addNamedAsync(cleanBrace, importedAsync, false)
    }
  }

  for (const m of text.matchAll(CP_REQUIRE_RE)) {
    const kwLen = m[0].startsWith('const') ? 5 : 3
    if (clean.slice(m.index!, m.index! + kwLen) !== m[0].slice(0, kwLen)) continue
    if (m[2]) importedNamespaces.add(m[2])
    if (m[1] !== undefined) {
      const braceOffset = m[0].indexOf('{')
      const cleanBrace = clean.slice(m.index! + braceOffset + 1, m.index! + braceOffset + 1 + m[1].length)
      addNamedAsync(cleanBrace, importedAsync, true)
    }
  }

  for (const name of importedAsync) {
    const re = new RegExp(`(?<![.\\w])${escapeRe(name)}\\s*\\(`, 'g')
    count += (clean.match(re) ?? []).length
  }
  for (const ns of importedNamespaces) {
    const re = new RegExp(`\\b${escapeRe(ns)}\\s*\\.\\s*(?:spawn|exec|execFile)\\s*\\(`, 'g')
    count += (clean.match(re) ?? []).length
  }
  return count
}

function checkRatchet(
  kind: 'sleep' | 'spawn',
  counts: Map<string, number>,
  allowed: Readonly<Record<string, number>>,
  seen: Set<string>,
  mapName: string,
  fixHint: string,
): string[] {
  const out: string[] = []
  for (const [path, count] of counts) {
    const cap = allowed[path]
    if (cap !== undefined) {
      if (count > cap) {
        out.push(`${path}: ${count} ${kind} call(s) (cap ${cap}) — ${fixHint}`)
      } else if (count < cap) {
        out.push(`${path}: ${count} ${kind} call(s) (cap is ${cap}) — lower the cap in ${mapName} in scripts/check-test-speed.ts to ${count}`)
      }
    } else {
      out.push(`${path}: ${count} ${kind} call(s) — ${fixHint}`)
    }
  }
  for (const path of Object.keys(allowed)) {
    if (!seen.has(path)) {
      out.push(`${path}: file no longer exists — delete this entry from ${mapName} in scripts/check-test-speed.ts`)
    } else if (!counts.has(path)) {
      out.push(`${path}: 0 ${kind} calls — delete this entry from ${mapName} in scripts/check-test-speed.ts`)
    }
  }
  return out
}

export function violations(
  files: Array<{ path: string; text: string }>,
  allowedSleeps: Readonly<Record<string, number>> = ALLOWED_SLEEPS,
  allowedSpawns: Readonly<Record<string, number>> = ALLOWED_SPAWNS,
  maxSleepMs = MAX_SLEEP_MS,
): string[] {
  const seen = new Set<string>()
  const sleeps = new Map<string, number>()
  const spawns = new Map<string, number>()
  for (const { path, text } of files) {
    if (!isTestOrHelper(path)) continue
    seen.add(path)
    const sc = sleepCalls(text, maxSleepMs)
    if (sc > 0) sleeps.set(path, sc)
    const sp = spawnCalls(text)
    if (sp > 0) spawns.set(path, sp)
  }
  return [
    ...checkRatchet('sleep', sleeps, allowedSleeps, seen, 'ALLOWED_SLEEPS', `avoid real sleeps > ${maxSleepMs}ms or variable timers in tests; use fake clocks, setTimeout(...).unref(), or condition polling`),
    ...checkRatchet('spawn', spawns, allowedSpawns, seen, 'ALLOWED_SPAWNS', 'avoid spawning subprocesses in unit tests; test in-process, or if the test really needs to start a program, add or raise its cap in ALLOWED_SPAWNS in scripts/check-test-speed.ts'),
  ]
}

const envIsCI = () => Boolean(process.env.CI && process.env.CI !== '0' && process.env.CI !== 'false')

/** Total-suite or shard timing guard: warns locally (never fails on host load), warns and hard-fails only in CI. */
export function timingViolations(
  elapsedSec: number,
  isCI = envIsCI(),
  totalShards = 1,
): { errors: string[]; warnings: string[] } {
  if (!Number.isSafeInteger(totalShards) || totalShards < 1) {
    throw new Error(`totalShards must be a positive safe integer, got ${totalShards}`)
  }
  const sharded = totalShards > 1
  const label = sharded ? `test shard (${totalShards}-way)` : 'full test suite'
  // Shard caps are calibrated for 4-way CI (bounded by the heaviest browser test + runner overhead).
  const ciWarn = sharded ? CI_WARN_SHARD_SEC : CI_WARN_TOTAL_SEC
  const ciMax = sharded ? CI_MAX_SHARD_SEC : CI_MAX_TOTAL_SEC
  if (isCI) {
    if (elapsedSec > ciMax) {
      return { errors: [`${label} took ${elapsedSec}s (CI max ${ciMax}s)`], warnings: [] }
    }
    if (elapsedSec > ciWarn) {
      return { errors: [], warnings: [`${label} took ${elapsedSec}s (CI target <= ${ciWarn}s)`] }
    }
    return { errors: [], warnings: [] }
  }
  if (elapsedSec > LOCAL_WARN_TOTAL_SEC) {
    return { errors: [], warnings: [`${label} took ${elapsedSec}s (target <= ${LOCAL_WARN_TOTAL_SEC}s)`] }
  }
  return { errors: [], warnings: [] }
}

export type ParsedCli =
  | { mode: 'static'; list: boolean }
  | { mode: 'elapsed'; elapsedSec: number; totalShards: number }
  | { mode: 'error'; message: string }

/** Parse CLI flags strictly so malformed `--elapsed-sec` / `--total` args never silently exit 0. */
export function parseCliArgs(argv: readonly string[]): ParsedCli {
  let elapsedSec: number | undefined
  let totalShards: number | undefined
  let list = false

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    if (arg === '--list') {
      list = true
    } else if (arg === '--elapsed-sec') {
      const val = argv[++i]
      if (!val || !/^\d+(\.\d+)?$/.test(val)) {
        return { mode: 'error', message: `--elapsed-sec must be a non-negative number, got "${val ?? ''}"` }
      }
      elapsedSec = Number(val)
    } else if (arg === '--total') {
      const val = argv[++i]
      if (!val || !/^[1-9]\d*$/.test(val) || !Number.isSafeInteger(Number(val))) {
        return { mode: 'error', message: `--total must be a positive integer, got "${val ?? ''}"` }
      }
      totalShards = Number(val)
    } else {
      return { mode: 'error', message: `unknown argument: ${arg}` }
    }
  }

  if (totalShards !== undefined && elapsedSec === undefined) {
    return { mode: 'error', message: '--total requires --elapsed-sec' }
  }
  if (elapsedSec !== undefined) return { mode: 'elapsed', elapsedSec, totalShards: totalShards ?? 1 }
  return { mode: 'static', list }
}

if (import.meta.main) {
  const cwd = fileURLToPath(new URL('../', import.meta.url))
  const parsed = parseCliArgs(process.argv.slice(2))
  if (parsed.mode === 'error') {
    console.error(`check-test-speed: ${parsed.message}`)
    process.exit(1)
  }
  if (parsed.mode === 'elapsed') {
    const { errors, warnings } = timingViolations(parsed.elapsedSec, undefined, parsed.totalShards)
    for (const w of warnings) console.error(`check-test-speed: warning: ${w}`)
    if (errors.length) {
      console.error(`check-test-speed: ${errors.join('\n')}`)
      process.exit(1)
    }
    process.exit(0)
  }

  const env = { ...process.env }
  for (const k of Object.keys(env)) if (k.startsWith('GIT_')) delete env[k]
  const paths = execFileSync('git', ['ls-files', '*.ts', '*.tsx'], { cwd, env, encoding: 'utf8' })
    .split('\n')
    .filter(p => p && isTestOrHelper(p))
  const files = paths.map(path => ({ path, text: readFileSync(join(cwd, path), 'utf8') }))

  if (parsed.list) {
    const sleepList = files.map(f => [f.path, sleepCalls(f.text)] as const).filter(([, n]) => n > 0).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    const spawnList = files.map(f => [f.path, spawnCalls(f.text)] as const).filter(([, n]) => n > 0).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    console.log('export const ALLOWED_SLEEPS: Readonly<Record<string, number>> = {')
    for (const [p, n] of sleepList) console.log(`  '${p}': ${n},`)
    console.log('}\n')
    console.log('export const ALLOWED_SPAWNS: Readonly<Record<string, number>> = {')
    for (const [p, n] of spawnList) console.log(`  '${p}': ${n},`)
    console.log('}')
    process.exit(0)
  }

  const found = violations(files)
  if (found.length) {
    console.error(`check-test-speed: ${found.length} violation(s)\n${found.join('\n')}`)
    process.exit(1)
  }
}
