import { spawn } from 'child_process'
import { randomUUID } from 'crypto'
import { basename, dirname } from 'path'
import { existsSync, openSync, readFileSync, readSync, closeSync, rmSync } from 'fs'
import { SESSION_IDENTITY_VARS, scrubbedSpawnEnv } from '../shared/spawn-env.js'
import type { HostTaskAnswer } from '../shared/host-protocol.js'
import { claudeConfigDir } from '../shared/constants.js'
import { claudeSignIn, signInEnv } from './claude-signin.js'
import { projectDirName, transcriptPathFor } from './usage.js'

// One-shot forks: the read-only one behind ask_predecessor, run by the host (check-owners: host tasks), and the cut behind "Fork from here".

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
  return { ...env, CLAUDE_CONFIG_DIR: claudeConfigDir() }
}

/** Injectable for tests: the real one runs `claude`, detached so a timeout can kill its whole process group (rg, hooks). */
export const claudeForkProcess = { spawn: (args: string[], opts: { cwd: string; env: NodeJS.ProcessEnv }) => spawn('claude', args, { ...opts, stdio: ['ignore', 'pipe', 'pipe'], detached: true }) }

type ForkResult = HostTaskAnswer['ask_fork']

const FORK_KILL_GRACE_MS = 5_000
const FORK_OUTPUT_CHARS = 400

export function killFork(child: { pid?: number; kill: (sig: NodeJS.Signals) => boolean }, sig: NodeJS.Signals): void {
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
  if (!existsSync(cwd)) return { ok: false, reason: `the predecessor's directory ${cwd} no longer exists` }
  // Signed in as a session's launch is: the login while it holds, else the fallback (infra/claude-signin.ts). In its environment, not its arguments.
  const env = signInEnv(await claudeSignIn(claudeConfigDir()), askForkEnv())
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
      resolve({ ok: false, reason: `the fork gave no answer within ${Math.round(timeoutMs / 1000)}s` })
    }, timeoutMs)
    child.on('error', e => { clearTimeout(timer); resolve({ ok: false, reason: `could not run claude: ${e.message}` }) })
    child.on('close', (code, signal) => {
      clearTimeout(timer)
      const answer = out.trim()
      if (code !== 0) resolve({ ok: false, reason: `the fork ${signal ? `was killed by ${signal}` : `exited ${code}`}: ${forkFailureOutput(out, err)}` })
      else if (!answer) resolve({ ok: false, reason: 'the fork returned an empty answer' })
      else resolve({ ok: true, text: answer })
    })
  })
}

/** A long conversation is sent whole once. */
export const CUT_TIMEOUT_MS = 180_000

const LAUNCH_CWD_HEAD_BYTES = 256 * 1024

/**
 * The directory a Claude session was launched from, read from its transcript: the first
 * recorded cwd whose project-dir name matches the dir the transcript lives in. `--resume`
 * looks transcripts up by that dir, and a session forked into a worktree was launched
 * from SPAWN_CWD, not from its worktree.
 */
export function claudeLaunchCwd(claudeSessionId: string): string | undefined {
  const path = transcriptPathFor(claudeSessionId)
  if (!path) return undefined
  const dir = basename(dirname(path))
  let head: string
  try {
    const fd = openSync(path, 'r')
    try {
      const buf = Buffer.alloc(LAUNCH_CWD_HEAD_BYTES)
      head = buf.toString('utf8', 0, readSync(fd, buf, 0, buf.length, 0))
    } finally { closeSync(fd) }
  } catch { return undefined }
  for (const line of head.split('\n')) {
    try {
      const cwd = (JSON.parse(line) as { cwd?: unknown }).cwd
      if (typeof cwd === 'string' && projectDirName(cwd) === dir) return cwd
    } catch {}  // blank, or the truncated last line
  }
  return undefined
}

/** The one run that writes a shorter conversation: no tools, hooks or MCP servers, so it does nothing and registers as nothing. */
const cutArgv = (from: string, at: string, id: string, model?: string): string[] => [
  '--resume', from, '--fork-session', '--session-id', id,
  // Claude honours this only with -p, and ignores it in silence without.
  '--resume-session-at', at,
  '--strict-mcp-config', '--tools', '', '--settings', '{"disableAllHooks":true}',
  ...(model ? ['--model', model] : []),
  '-p', '--', 'Reply with just OK.',
]

/** Removes a cut conversation nothing came of. */
export function dropCut(id: string): void {
  const path = transcriptPathFor(id)
  if (path) rmSync(path, { force: true })
}

/**
 * A new conversation holding `from` up to the line `at`, and nothing after. The flag can change with a Claude update without a word,
 * so the new log is read back: it must have that line and none that came after it in the old.
 */
export async function cutConversation(from: string, at: string, cwd: string, model?: string): Promise<{ id: string; /** When that line was written. */ at: string } | { error: string }> {
  const source = transcriptPathFor(from)
  if (!source) return { error: 'its history is gone' }
  const read = () => readFileSync(source, 'utf8').split('\n')
  const uuidOf = (line: string): string | undefined => {
    try { const l = JSON.parse(line) as { type?: string; uuid?: string }; return l.type === 'user' || l.type === 'assistant' ? l.uuid : undefined } catch { return undefined }
  }
  const before = read(), cut = before.findIndex(l => uuidOf(l) === at)
  if (cut < 0) return { error: 'that point is not in its history' }
  const when = (JSON.parse(before[cut]!) as { timestamp: string }).timestamp
  const id = randomUUID()
  const ran = await runFork(cutArgv(from, at, id, model), cwd, CUT_TIMEOUT_MS)
  const path = transcriptPathFor(id)
  const made = ran.ok && path ? readFileSync(path, 'utf8') : ''
  const has = new Set(made.split('\n').map(uuidOf))
  // Read again: the source may have written a turn while the run was out.
  const later = read().slice(cut + 1).map(uuidOf).filter(uuid => uuid !== undefined)
  if (has.has(at) && !later.some(uuid => has.has(uuid))) return { id, at: when }
  dropCut(id)
  return { error: ran.ok ? 'Claude did not cut the history there' : ran.reason }
}
