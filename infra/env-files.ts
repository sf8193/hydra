import { readFileSync } from 'fs'
import { join } from 'path'
import { FALLBACK_TOKEN_VAR } from '../shared/claude-signin.js'
import { parseEnvLine, sourceEnvText } from '../shared/env-parse.js'

/** Load process.env from .env files, in order (sourceEnvText). A missing file is skipped; an unreadable one is said. */
export function sourceEnvFiles(paths: string[], opts?: { override?: boolean }): void {
  for (const path of paths) {
    let body: string
    try { body = readFileSync(path, 'utf8') } catch (err) {
      const code = (err as { code?: string }).code
      if (code !== 'ENOENT') process.stderr.write(`hydra: cannot read ${path} (${code}) — falling back to defaults\n`)
      continue
    }
    sourceEnvText(body, opts)
  }
}

/**
 * Backfills the fallback Claude token (FALLBACK_TOKEN_VAR) from the state dir's .env, else the checkout's: the real env wins.
 * The daemon and the CLI both call it first, so main (which the CLI starts) and every session the daemon starts get the same
 * token. The CLI reads nothing else from the checkout's .env, so a value there never outranks the platform's state .env.
 */
export function sourceFallbackToken(hydraDir: string, stateDir: string): void {
  for (const path of [join(stateDir, '.env'), join(hydraDir, '.env')]) {
    if (process.env[FALLBACK_TOKEN_VAR]?.trim()) return
    let body = ''
    try { body = readFileSync(path, 'utf8') } catch { continue } // sourceEnvFiles says an unreadable file
    const value = body.split('\n').map(parseEnvLine).filter(kv => kv?.[0] === FALLBACK_TOKEN_VAR).map(kv => kv![1].trim()).find(Boolean)
    if (value) process.env[FALLBACK_TOKEN_VAR] = value
  }
}
