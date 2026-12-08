import { spawn, execFileSync } from 'child_process'
import { engineCommand } from './engine-program.js'
import { codexSpawnEnv } from '../shared/spawn-env.js'
import { SESSION_TOKEN_VAR } from '../shared/caller.js'
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, unlinkSync, writeFileSync } from 'fs'
import { homedir } from 'os'
import { dirname, join } from 'path'

// ~/.codex — or HYDRA_CODEX_ROOT, which tests point at a temp dir (test-setup.ts).
export function codexRoot(): string {
  return process.env.HYDRA_CODEX_ROOT ?? join(homedir(), '.codex')
}

export function codexHomeDir(homeName: string): string {
  return join(codexRoot(), `hydra-${homeName}`)
}

export function codexPidPath(homeName: string): string {
  return join(codexHomeDir(homeName), 'hydra-app-server.pid')
}

export type StartCodexAppServerOptions = {
  homeName: string
  cwd: string
  logPath: string
  model?: string
  /** The session's token (cli-caller.ts), in its environment: codexSpawnEnv drops any inherited identity, so this is the session's own. */
  sessionToken?: string
}

/** Argv for `codex app-server`: forwards HYDRA_SESSION_TOKEN from the app-server env to its hydra MCP sidecar without touching config.toml or putting the secret on argv. */
export function codexAppServerArgs(model?: string): string[] {
  const args = ['app-server', '--listen', 'unix://']
  if (model) args.push('-c', `model=${JSON.stringify(model)}`)
  args.push(
    '-c', 'approval_policy="never"',
    '-c', 'sandbox_mode="danger-full-access"',
    '-c', `mcp_servers.hydra.env_vars=[${JSON.stringify(SESSION_TOKEN_VAR)}]`,
  )
  return args
}

/** Start an app-server independently of tmux so the presentation surface is disposable. */
export function startCodexAppServer(options: StartCodexAppServerOptions): number {
  if (process.env.NODE_ENV === 'test') throw new Error('refusing to start a real codex app-server under bun test — give the adapter a fake process')
  // Idempotent: a prior spawn for this home may still be running (retry, crash-restart
  // race). Clear it first so its PID doesn't survive as an untracked orphan once this
  // call's pid file overwrite makes it unreachable via the normal stop path.
  stopCodexAppServer(options.homeName)

  const home = codexHomeDir(options.homeName)
  mkdirSync(home, { recursive: true, mode: 0o700 })
  mkdirSync(dirname(options.logPath), { recursive: true, mode: 0o700 })

  const args = codexAppServerArgs(options.model)

  const logFd = openSync(options.logPath, 'a', 0o600)
  try {
    const child = spawn(engineCommand('codex')!, args, {
      cwd: options.cwd,
      // Every command the session runs inherits this: no identity the daemon had, and the session's own token.
      env: codexSpawnEnv({ CODEX_HOME: home }, options.sessionToken ? { [SESSION_TOKEN_VAR]: options.sessionToken } : {}),
      detached: true,
      stdio: ['ignore', logFd, logFd],
    })
    if (!child.pid) throw new Error('codex app-server did not return a pid')
    child.unref()
    writeFileSync(codexPidPath(options.homeName), `${child.pid}\n`, { mode: 0o600 })
    return child.pid
  } finally {
    closeSync(logFd)
  }
}

/** Stop only a process that still looks like the app-server Hydra launched. */
export function stopCodexAppServer(homeName: string): boolean {
  const home = codexHomeDir(homeName)
  let killed = false

  // 1. Try pid file first (fast path)
  const pidPath = codexPidPath(homeName)
  if (existsSync(pidPath)) {
    const pid = Number.parseInt(readFileSync(pidPath, 'utf8').trim(), 10)
    try { unlinkSync(pidPath) } catch {}
    if (Number.isSafeInteger(pid) && pid > 1) {
      try {
        const command = execFileSync('ps', ['-p', String(pid), '-o', 'command='], { encoding: 'utf8', timeout: 2_000, killSignal: 'SIGKILL' })
        if (command.includes('codex') && command.includes('app-server')) {
          process.kill(pid, 'SIGTERM')
          killed = true
        }
      } catch {}
    }
  }

  // 2. Scan for orphans with matching CODEX_HOME (catches double-spawn races)
  try {
    const lines = execFileSync('ps', ['eww', '-A', '-o', 'pid=,command='], { encoding: 'utf8', timeout: 5000, killSignal: 'SIGKILL' })
    for (const line of lines.split('\n')) {
      if (!line.includes('codex') || !line.includes('app-server') || !line.includes(`CODEX_HOME=${home}`)) continue
      const orphanPid = Number.parseInt(line.trim(), 10)
      if (!Number.isSafeInteger(orphanPid) || orphanPid <= 1) continue
      try {
        process.kill(orphanPid, 'SIGTERM')
        process.stderr.write(`daemon: killed orphan codex app-server PID=${orphanPid} for ${homeName}\n`)
        killed = true
      } catch {}
    }
  } catch {}

  return killed
}
