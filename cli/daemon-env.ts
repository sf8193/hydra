import { execFileSync } from 'child_process'
import { readFileSync } from 'fs'
import { join } from 'path'

import { envFileKeys, isStaleDaemonEnvVar } from '../shared/env-parse.js'
import { tmuxSpawn, type HydraConfig } from './helpers.js'

function readStateEnvKeys(stateDir: string): Set<string> {
  try { return envFileKeys(readFileSync(join(stateDir, '.env'), 'utf8')) } catch { return new Set() }
}

/**
 * The environment handed to tmux when starting or restarting a daemon: drops stale Hydra/auto/session vars
 * and keys from the state-dir `.env` (except caller-wins vars), so a session running `hydra restart` neither passes its
 * own stale env nor freezes it into a cold tmux server.
 */
export function daemonSpawnEnv(base: NodeJS.ProcessEnv, stateDir: string): NodeJS.ProcessEnv {
  const keys = readStateEnvKeys(stateDir)
  const out: NodeJS.ProcessEnv = {}
  for (const [k, v] of Object.entries(base)) {
    if (!isStaleDaemonEnvVar(k, keys)) out[k] = v
  }
  return out
}

const TMUX_ENV_SWEEP_TIMEOUT_MS = 500

/**
 * Sweeps stale Hydra/auto/session/`.env` variables from tmux's global environment before launching a daemon, so a value
 * frozen when tmux started (including one since removed from `.env`) does not leak into the restarted daemon.
 * Returns the swept names. No-op when tmux is absent or no server is running.
 */
export function sweepStaleTmuxEnv(stateDir: string, exec: typeof execFileSync = execFileSync): string[] {
  const env = process.env as Record<string, string | undefined>
  let raw = ''
  try {
    raw = String(exec('tmux', ['show-environment', '-g'], { encoding: 'utf8', stdio: 'pipe', timeout: TMUX_ENV_SWEEP_TIMEOUT_MS, killSignal: 'SIGKILL', env }))
  } catch { return [] }
  const keys = readStateEnvKeys(stateDir)
  const stale: string[] = []
  for (const line of raw.split('\n')) {
    if (!line || line.startsWith('-')) continue
    const eq = line.indexOf('=')
    if (eq <= 0) continue
    const name = line.slice(0, eq)
    if (isStaleDaemonEnvVar(name, keys)) stale.push(name)
  }
  if (stale.length === 0) return []
  stale.sort()
  const argv = stale.flatMap((v, i) => (i === 0 ? [] : [';']).concat('set-environment', '-gr', v))
  try {
    exec('tmux', argv, { stdio: 'pipe', timeout: TMUX_ENV_SWEEP_TIMEOUT_MS, killSignal: 'SIGKILL', env })
  } catch { /* best-effort: daemon boot still overrides from state-dir .env */ }
  return stale
}

/** Start a daemon tmux session without inheriting stale session or tmux-global Hydra config variables. */
export function daemonTmuxSpawn(cfg: Pick<HydraConfig, 'stateDir'>, name: string, command: string): void {
  sweepStaleTmuxEnv(cfg.stateDir)
  tmuxSpawn(name, command, daemonSpawnEnv(process.env, cfg.stateDir))
}
