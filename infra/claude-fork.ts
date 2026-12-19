import { spawn } from 'child_process'
import { existsSync } from 'fs'
import { SESSION_IDENTITY_VARS, scrubbedSpawnEnv } from '../shared/spawn-env.js'
import { CLAUDE_CONFIG } from './config.js'
import { claudeSignIn, signInEnv } from './claude-signin.js'

// The one-shot read-only fork behind ask_predecessor. Only the host runs it (check-owners: host tasks).

// Read-only by construction, not by instruction: only the read tools exist, in plan mode.
// No MCP servers (plugins' included), so the fork can't register with Hydra; no session
// persistence, so it leaves no transcript. `--` keeps a question starting with '-' from being a flag.
export function askForkArgv(claudeSessionId: string, question: string, model?: string): string[] {
  return [
    '--resume', claudeSessionId, '--fork-session', '--no-session-persistence',
    '--strict-mcp-config', '--permission-mode', 'plan', '--tools', 'Read,Grep,Glob',
    ...(model ? ['--model', model] : []),
    '-p', '--', `${question}\n\nAnswer only; change nothing.`,
  ]
}

// The fork must not look like any Hydra session: no identity or daemon socket to register with.
export function askForkEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env = scrubbedSpawnEnv(base)
  for (const v of [...SESSION_IDENTITY_VARS, 'HYDRA_ROLE', 'DAEMON_SOCK', 'TMUX', 'TMUX_PANE']) delete env[v]
  return { ...env, CLAUDE_CONFIG_DIR: CLAUDE_CONFIG }
}

/** Injectable for tests: the real one runs `claude`, detached so a timeout can kill its whole process group (rg, hooks). */
export const claudeForkProcess = { spawn: (args: string[], opts: { cwd: string; env: NodeJS.ProcessEnv }) => spawn('claude', args, { ...opts, stdio: ['ignore', 'pipe', 'pipe'], detached: true }) }

type ForkResult = { ok: true; text: string } | { ok: false; reason: string }

const FORK_KILL_GRACE_MS = 5_000
const FORK_OUTPUT_CHARS = 400

function killFork(child: { pid?: number; kill: (sig: NodeJS.Signals) => boolean }, sig: NodeJS.Signals): void {
  try { if (child.pid) { process.kill(-child.pid, sig); return } } catch { /* group already gone: fall through to the pid */ }
  try { child.kill(sig) } catch { /* already exited */ }
}

// Both streams, each from its start (an error's message line comes first; a stack's tail is its deepest frames).
export function forkFailureOutput(stdout: string, stderr: string): string {
  const parts = [['stderr', stderr.trim()], ['stdout', stdout.trim()]].filter(([, t]) => t)
  return parts.length ? parts.map(([name, t]) => `${name}: ${t.length > FORK_OUTPUT_CHARS ? t.slice(0, FORK_OUTPUT_CHARS) + '…' : t}`).join(' | ') : 'no output'
}

/** The fork's answer text, or why there is none (the declared failures — a timeout, a bad folder, a non-zero exit — are data, and its caller decides what they mean; an unexpected bug, as in the sign-in or the spawn call, still throws). */
export async function runFork(args: string[], cwd: string, timeoutMs: number): Promise<ForkResult> {
  // Otherwise spawn's ENOENT reads as "claude is not installed".
  if (!existsSync(cwd)) return { ok: false, reason: `ask_predecessor: the predecessor's directory ${cwd} no longer exists` }
  // Signed in as a session's launch is: the login while it holds, else the fallback (infra/claude-signin.ts). In its environment, not its arguments.
  const env = signInEnv(await claudeSignIn(CLAUDE_CONFIG), askForkEnv())
  return new Promise(resolve => {
    const child = claudeForkProcess.spawn(args, { cwd, env })
    let out = '', err = ''
    child.stdout?.setEncoding('utf8'); child.stderr?.setEncoding('utf8')
    child.stdout?.on('data', (d: string) => { out += d })
    child.stderr?.on('data', (d: string) => { err += d })
    const timer = setTimeout(() => {
      killFork(child, 'SIGTERM')
      // The group, not just claude: its children can outlive it.
      setTimeout(() => killFork(child, 'SIGKILL'), FORK_KILL_GRACE_MS).unref()
      resolve({ ok: false, reason: `ask_predecessor: the fork gave no answer within ${Math.round(timeoutMs / 1000)}s` })
    }, timeoutMs)
    child.on('error', e => { clearTimeout(timer); resolve({ ok: false, reason: `ask_predecessor: could not run claude: ${e.message}` }) })
    child.on('close', (code, signal) => {
      clearTimeout(timer)
      const answer = out.trim()
      if (code !== 0) resolve({ ok: false, reason: `ask_predecessor: the fork ${signal ? `was killed by ${signal}` : `exited ${code}`}: ${forkFailureOutput(out, err)}` })
      else if (!answer) resolve({ ok: false, reason: 'ask_predecessor: the fork returned an empty answer' })
      else resolve({ ok: true, text: answer })
    })
  })
}
