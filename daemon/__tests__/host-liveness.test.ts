// A tmux that does not answer reads the same through the host view as it did through the raw tmux calls:
// not dead, so nothing is reported gone. Every tmux call goes through infra/tmux.ts's seam, which times out here.
import { test, expect, afterEach, spyOn } from 'bun:test'
import { _setTmuxForTesting } from '../../infra/tmux.js'
import { engines } from '../../sessions/engine-instances.js'
import { registry } from '../../sessions/registry.js'
import type { SessionInfo } from '../../sessions/registry.js'
import { gateway } from '../../infra/config.js'
import { handleCLIRequest } from '../../app/cli-handler.js'
import { handleForkIntercept } from '../../app/commands/thread.js'
import { killSession } from '../../app/session-lifecycle.js'
import { backfillArtifacts } from '../../app/startup-backfills.js'

let stderr: string[] = []
const write = process.stderr.write
const { send, react } = gateway
afterEach(() => { _setTmuxForTesting(); process.stderr.write = write; ;(gateway as any).send = send; (gateway as any).react = react })

function seedHung(): SessionInfo {
  _setTmuxForTesting({ exec: (() => { throw Object.assign(new Error('spawnSync tmux ETIMEDOUT'), { code: 'ETIMEDOUT' }) }) as any })
  stderr = []
  process.stderr.write = ((l: string) => { stderr.push(String(l)); return true }) as any
  const info = { sessionId: 'sess-hl-1', topic: 't', threadId: 'thread-hl-1', createdAt: Date.now(), lastActive: Date.now(), tmuxName: 'hydra-hl-1', listening: false, engine: 'claude', adapter: engines.claude } as SessionInfo
  registry.set(info.sessionId, info)
  return info
}

test('hydra status prints a hung tmux as unreachable, not dead', async () => {
  const info = seedHung()
  try {
    const res = await handleCLIRequest({ type: 'cli', command: 'status', id: 'hl-status', params: { name: info.tmuxName } } as any)
    expect((res.data as any).tmux).toBe('unreachable')
  } finally { registry.delete(info.sessionId) }
})

test('the thread resume check: a hung tmux is not dead, so the pane is not re-surfaced', async () => {
  const info = seedHung()
  const sent: string[] = []
  ;(gateway as any).send = async (_c: string, t: string) => { sent.push(t); return { id: 'm' } }
  ;(gateway as any).react = async () => {}
  registry.setThread(info.threadId, info.sessionId)
  const surface = spyOn(engines.claude, 'surface').mockReturnValue(null)
  try {
    await handleForkIntercept({ id: 'm1', channelId: info.threadId, isThread: true, effectiveThreadId: info.threadId, content: 'fork' } as any)
    expect(surface).not.toHaveBeenCalled()
    expect(sent.some(t => t.includes('Cannot fork'))).toBe(false)
  } finally { surface.mockRestore(); registry.deleteThread(info.threadId); registry.delete(info.sessionId) }
})

test('kill by name: the deferred kill of a hung tmux is attempted, not skipped as already gone', async () => {
  const info = seedHung()
  const timers: Array<() => unknown> = []
  const set = globalThis.setTimeout
  ;(globalThis as any).setTimeout = (fn: () => void) => { timers.push(fn); return 0 }
  try {
    await killSession(info, 'session ended')
  } finally { globalThis.setTimeout = set; registry.delete(info.sessionId) }
  await Promise.all(timers.map(fn => fn()))
  expect(stderr.join('')).toContain(`deferred kill of "${info.tmuxName}" timed out: tmux not responding`)
})

test('the artifact backfill: a session whose tmux does not answer is still scanned, not skipped as gone', async () => {
  const info = seedHung()
  const fetched: string[] = []
  const orig = gateway.fetchMessages
  ;(gateway as any).fetchMessages = async (t: string) => { fetched.push(t); return [] }
  try {
    await backfillArtifacts()
  } finally { (gateway as any).fetchMessages = orig; registry.delete(info.sessionId) }
  expect(fetched).toContain(info.threadId)
})

// kill-session fails with an exit status (not a timeout) while has-session hangs: the session may still run.
function killFailsHasSessionHangs() {
  _setTmuxForTesting({ exec: ((_f: string, args: string[]) => {
    if (args[0] === 'kill-session') throw Object.assign(new Error('kill failed'), { status: 1 })
    throw Object.assign(new Error('spawnSync tmux ETIMEDOUT'), { code: 'ETIMEDOUT' })
  }) as any })
  process.stderr.write = (() => true) as any
}

test('the claude stop path: a kill that failed on a tmux that does not answer is uncertain, not stopped', async () => {
  killFailsHasSessionHangs()
  const info = { sessionId: 'sess-hl-2', topic: 't', threadId: 'thread-hl-2', createdAt: Date.now(), lastActive: Date.now(), tmuxName: 'hydra-hl-2', listening: false, engine: 'claude', adapter: engines.claude } as SessionInfo
  expect(await engines.claude.stop(info)).toMatchObject({ status: 'uncertain' })
})

test('the codex reconnect gate: a dead socket on a tmux that does not answer is still reachable', async () => {
  killFailsHasSessionHangs()
  const info = { sessionId: 'sess-hl-3', topic: 't', threadId: 'thread-hl-3', createdAt: Date.now(), lastActive: Date.now(), tmuxName: 'hydra-hl-3', listening: false, engine: 'codex', adapter: engines.codex } as SessionInfo
  registry.set(info.sessionId, info)
  try { expect(await (engines.codex as any).reachable(info)).toBe(true) } finally { registry.delete(info.sessionId) }
})
