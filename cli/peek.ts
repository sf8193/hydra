import { execSync } from 'child_process'
import { tmuxNewSession } from '../infra/tmux-session.js'
import { exactTarget } from '../infra/tmux-target.js'
import { randomUUID } from 'crypto'
import { resolveSocket, sendRequest, shq, tmuxExists, tmuxKill } from './helpers.js'
import type { CLIRequest, CLIResponseView } from '../shared/cli-protocol.js'

// Everything peek touches outside itself — tests swap these fields (and restore
// them) instead of mock.module()ing child_process for the whole test run.
export const peekIO: {
  execSync: (cmd: string, opts?: object) => string | Buffer
  tmuxNewSession: typeof tmuxNewSession
  resolveSocket: typeof resolveSocket
  sendRequest: (socketPath: string, request: CLIRequest, timeoutMs?: number) => Promise<CLIResponseView>
  tmuxExists: typeof tmuxExists
  tmuxKill: typeof tmuxKill
  exit: (code: number) => never
} = {
  execSync: execSync as (cmd: string, opts?: object) => string | Buffer,
  tmuxNewSession, resolveSocket, sendRequest, tmuxExists, tmuxKill,
  exit: (code: number): never => process.exit(code),
}

type SessionEntry = {
  name: string
  description?: string
  status: string
  tmuxTarget?: string
}

const tmux = (cmd: string) => peekIO.execSync(cmd, { stdio: 'pipe' })
const tmuxRead = (cmd: string) => String(peekIO.execSync(cmd, { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] })).trim()

async function getLiveSessions(socketPath: string): Promise<SessionEntry[]> {
  const response = await peekIO.sendRequest(socketPath, {
    type: 'cli', command: 'list', id: randomUUID(), params: {},
  })
  if (!response.ok) return []
  const data = response.data as SessionEntry[]
  return data.filter(s => s.status !== 'ended')
}

function attachSession(session: SessionEntry): void {
  if (!peekIO.tmuxExists(session.name)) {
    console.error(`error: tmux session "${session.name}" not found`)
    peekIO.exit(1)
  }
  try { tmux(`tmux select-window -t ${shq(exactTarget(session.tmuxTarget ?? session.name))}`) } catch {}
  console.log(`\x1b[2m(detach: ctrl+b d)\x1b[0m`)
  try {
    peekIO.execSync(`tmux attach-session -t ${shq(exactTarget(session.name))}`, { stdio: 'inherit' })
  } catch {}
}

function buildPeekSession(sessions: SessionEntry[]): void {
  const peekName = 'hydra-peek'
  const exactPeek = (window = '') => shq(exactTarget(`${peekName}:${window}`))

  // Kill existing peek session
  peekIO.tmuxKill(peekName)

  const windowName = (s: SessionEntry) => s.description ? `${s.name}: ${s.description}` : s.name

  // Create peek session and set window-size so linked windows expand to peek's terminal size
  peekIO.tmuxNewSession(['-d', '-s', peekName])
  tmux(`tmux set-option -t ${exactPeek()} window-size largest`)

  // Link each session's window, tracking which ones succeed and their tmux window index
  const linked: Array<{ session: SessionEntry; windowIndex: string }> = []
  for (const s of sessions) {
    if (!peekIO.tmuxExists(s.name)) continue
    try {
      tmux(`tmux link-window -s ${shq(exactTarget(s.tmuxTarget ?? `${s.name}:0`))} -t ${exactPeek()}`)
      const idx = tmuxRead(`tmux list-windows -t ${exactPeek()} -F '#{window_index}' | tail -1`)
      linked.push({ session: s, windowIndex: idx })
    } catch {}
  }

  // Remove the empty initial window (only if we linked at least one)
  if (linked.length > 0) {
    try { tmux(`tmux kill-window -t ${exactPeek('0')}`) } catch {}
  }

  if (linked.length === 0) {
    peekIO.tmuxKill(peekName)
    console.log('no live tmux sessions to peek')
    peekIO.exit(0)
  }

  // Rename windows using the tracked indices (avoids index/name mismatch)
  for (const { session, windowIndex } of linked) {
    try { tmux(`tmux rename-window -t ${exactPeek(windowIndex)} ${shq(windowName(session))}`) } catch {}
  }

  tmux(`tmux set-option -t ${exactPeek()} allow-rename off`)

  // Set window-size largest on source sessions so shared windows expand
  for (const { session } of linked) {
    try { tmux(`tmux set-option -t ${shq(exactTarget(session.name))} window-size largest`) } catch {}
  }

  // Custom status bar
  tmux(`tmux set-option -t ${exactPeek()} status-style 'bg=colour235,fg=colour248'`)
  tmux(`tmux set-option -t ${exactPeek()} status-left '#[fg=colour16,bg=colour214,bold] PEEK #[default] '`)
  tmux(`tmux set-option -t ${exactPeek()} status-left-length 10`)
  tmux(`tmux set-option -t ${exactPeek()} status-right ' #[fg=colour248]n/p:switch  w:list  d:exit '`)
  tmux(`tmux set-option -t ${exactPeek()} status-right-length 30`)
  tmux(`tmux set-option -t ${exactPeek()} window-status-format ' #[fg=colour248]#W '`)
  tmux(`tmux set-option -t ${exactPeek()} window-status-current-format ' #[fg=colour214,bold]#W '`)

  // Select first window (most recently active)
  tmux(`tmux select-window -t ${exactPeek(linked[0].windowIndex)}`)

  // Attach and open chooser (filtered to only peek windows)
  // Not using -r (read-only) because it blocks all keybindings including ctrl+b n/p navigation.
  // link-window shares the PTY, but Claude reads from the bridge socket not stdin, so input
  // from the peek client has no effect on agent behavior.
  console.log(`\x1b[2m(${linked.length} sessions · sorted by most recent)\x1b[0m`)
  try {
    peekIO.execSync(`tmux attach-session -t ${exactPeek()} \\; choose-tree -wf '#{==:#{session_name},hydra-peek}'`, { stdio: 'inherit' })
  } catch (err) {
    process.stderr.write(`peek: attach failed: ${err instanceof Error ? err.message : String(err)}\n`)
  } finally {
    for (const { session } of linked) {
      try { tmux(`tmux set-option -u -t ${shq(exactTarget(session.name))} window-size`) } catch {}
    }
    peekIO.tmuxKill(peekName)
  }
}

/** A specialist's name or a thread id: the daemon says which session that is (`status` resolves both). */
async function byDaemonName(socketPath: string, name: string, sessions: SessionEntry[]): Promise<SessionEntry | undefined> {
  const response = await peekIO.sendRequest(socketPath, { type: 'cli', command: 'status', id: randomUUID(), params: { name } })
  const resolved = response.ok ? (response.data as { name?: string }).name : undefined
  return resolved ? sessions.find(s => s.name === resolved) : undefined
}

export async function peek(args: string[], daemonName?: string): Promise<void> {
  const socketPath = peekIO.resolveSocket(daemonName)
  const sessions = await getLiveSessions(socketPath)

  if (sessions.length === 0) {
    console.log('no live sessions')
    peekIO.exit(0)
  }

  // hydra peek <name> — attach to specific session
  if (args.length > 0) {
    const target = sessions.find(s => s.name === args[0]) ?? await byDaemonName(socketPath, args[0], sessions)
    if (!target) {
      console.error(`error: no live session named "${args[0]}"`)
      console.error(`live: ${sessions.map(s => s.name).join(', ')}`)
      peekIO.exit(1)
      return
    }
    attachSession(target)
    return
  }

  // hydra peek (no args) — single session: attach directly, multiple: chooser
  if (sessions.length === 1) {
    attachSession(sessions[0])
    return
  }

  buildPeekSession(sessions)
}
