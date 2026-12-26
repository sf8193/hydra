// Wall-clock reads go through shared/clock.ts, so a test can set the time and a flake cannot hide in `Date.now()`.
// A production file may not use `Date.now` or `new Date()` (no argument). `new Date(ms)` is a conversion and stays allowed.
// Only the clock is covered: `setTimeout` and `setInterval` still use real time, and so do the root `scripts/` and `mod/`.
// The scan is lexical: a line that opens with a regex after an expression with no semicolon can hide a read from it.
// `git ls-files` skips untracked files, so `git add` first.
//   bun scripts/check-clock.ts

import { execFileSync } from 'child_process'
import { readFileSync } from 'fs'
import { join } from 'path'
import { fileURLToPath } from 'url'
import { stripCommentsAndStrings } from './check-owners.js'

/**
 * Ways to read the clock: `Date.now` (called, or passed as a function), `new Date` with no argument, a bare `Date()` call,
 * `Date[...]`, and `Date` taken as a value (`= Date`), which is how an alias would hide `Date.now`.
 */
const READ = /\bDate\s*\.\s*now\b|\bnew\s+Date\b(?!\s*\(\s*[^\s)])|(?<![.\w])Date\s*\(\s*\)|(?<![.\w])Date\s*\[|=\s*Date(?![\w$.(\[])/g

/** The one file that reads the clock for everyone else. */
export const OWNER = 'shared/clock.ts'

const skip = (p: string) =>
  !/\.tsx?$/.test(p)
  || p.endsWith('.d.ts')
  || p.endsWith('.test.ts')
  || /(^|\/)(__tests__|node_modules)\//.test(p)
  || /^(docs|scripts|mods\.local|mod)\//.test(p)  // scripts/ is standalone tooling; mod/ is a separate plugin that cannot import shared/
  || p === 'test-setup.ts'
  || p === OWNER

export function clockReads(text: string): number {
  return stripCommentsAndStrings(text).match(READ)?.length ?? 0
}

export function violations(files: Array<{ path: string; text: string }>): string[] {
  const out: string[] = []
  for (const { path, text } of files) {
    if (skip(path)) continue
    const count = clockReads(text)
    if (count > 0) out.push(`${path}: ${count} raw clock read(s) — use nowMs() / nowDate() from shared/clock.ts`)
  }
  return out
}

if (import.meta.main) {
  const env = { ...process.env }
  for (const k of Object.keys(env)) if (k.startsWith('GIT_')) delete env[k]
  const cwd = fileURLToPath(new URL('../', import.meta.url))
  const paths = execFileSync('git', ['ls-files', '*.ts', '*.tsx'], { cwd, env, encoding: 'utf8' }).split('\n').filter(Boolean)
  const files = paths.map(path => ({ path, text: readFileSync(join(cwd, path), 'utf8') }))
  const found = violations(files)
  if (found.length) {
    console.error(`check-clock: ${found.length} violation(s)\n${found.join('\n')}`)
    process.exit(1)
  }
}
