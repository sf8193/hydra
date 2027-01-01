// Z1: `hydra attach <name>` end to end. The real CLI runs as a subprocess against
// a unix socket served by the real handleCLIRequest; tmux is the fake shim, which
// logs `attach-session -t <target>` instead of attaching.

import { describe, test, expect, beforeEach, afterEach } from 'bun:test'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { handleCLIRequest } from '../../app/cli-handler.js'
import { registry } from '../../sessions/registry.js'
import { engines } from '../../sessions/engine-instances.js'
import { fakeCodexAdapter } from './test-harness.js'
import { withFakeTmux, type FakeTmux } from './fake-tmux.js'
import { hosts } from '../../infra/host/pool.js'
import { WsHost } from '../../infra/host/ws-host.js'
import { attachArgv } from '../../infra/host/ssh-argv.js'
import type { HostName } from '../../shared/host-protocol.js'

const CLI = join(import.meta.dir, '..', '..', 'cli', 'hydra.ts')

let fake: FakeTmux
let home: string
let server: ReturnType<typeof Bun.listen>
const ids: string[] = []

beforeEach(() => {
  fake = withFakeTmux({ subprocess: true })
  home = mkdtempSync(join(tmpdir(), 'hz1-'))
  const dir = join(home, '.claude', 'channels', 'test')
  mkdirSync(dir, { recursive: true })
  server = Bun.listen({
    unix: join(dir, 'daemon.sock'),
    socket: {
      async data(socket, data) {
        const res = await handleCLIRequest(JSON.parse(data.toString().split('\n')[0]))
        socket.write(JSON.stringify(res) + '\n')
      },
    },
  })
})

afterEach(() => {
  server.stop(true)
  for (const id of ids.splice(0)) registry.delete(id)
  rmSync(home, { recursive: true, force: true })
  fake.restore()
})

let n = 0
function seed(engine: 'claude' | 'codex', extra: Record<string, unknown> = {}): string {
  const sessionId = `z1-${engine}-${++n}`
  ids.push(sessionId)
  registry.set(sessionId, { sessionId, tmuxName: `z1${engine}${n}`, threadId: `${sessionId}-t`, engine, createdAt: Date.now(),
    adapter: engines[engine], ...extra } as any)
  return `z1${engine}${n}`
}

async function attach(name: string, path = process.env.PATH) {
  const p = Bun.spawn(['bun', CLI, 'attach', name], { env: { ...process.env, HOME: home, PATH: path }, stdout: 'pipe', stderr: 'pipe' })
  const [code, stderr] = await Promise.all([p.exited, new Response(p.stderr).text()])
  return { code, stderr, attached: fake.calls().filter(c => c.startsWith('attach')) }
}

describe('hydra attach (Z1)', () => {
  test('claude session → tmux attach to its session', async () => {
    const name = seed('claude'); fake.alive(name)
    const r = await attach(name)
    expect(r.attached).toEqual([`attach-session -t =${name}:`])
    expect(r.code).toBe(0)
  })

  const codexAdapter = (connected: boolean) => fakeCodexAdapter({ isConnected: () => connected })

  test('codex session → tmux attach to its hydra-chat window', async () => {
    const name = seed('codex', { codexThreadId: 'T-z1', adapter: codexAdapter(true) }); fake.alive(name)
    const r = await attach(name)
    expect(r.attached).toEqual([`attach-session -t =${name}:hydra-chat`])
    expect(r.code).toBe(0)
  })

  // Only the anchor survives a dead app-server; no TUI is started against it.
  test('codex session, app-server gone (anchor tmux only) → exit 1, no TUI started', async () => {
    const name = seed('codex', { codexThreadId: 'T-z1d', adapter: codexAdapter(false) }); fake.alive(name)
    const r = await attach(name)
    expect(r.code).toBe(1)
    expect(r.attached).toEqual([])
    expect(fake.calls().some(c => c.startsWith('new-window'))).toBe(false)
  })

  // A real `bun` subprocess + socket round trip; bun's default 5s per-test timeout has been hit under
  // loaded CI (exit 143 = SIGTERM), not a hang in the code under test — seen Sep 2026.
  test('no surface (tmux gone) → exit 1, nothing attached', async () => {
    const name = seed('claude')
    const r = await attach(name)
    expect(r.code).toBe(1)
    expect(r.attached).toEqual([])
    expect(r.stderr).toContain(name)
  }, 15000)

  // A plain status is read-only: only has-session (tmux field) and capture-pane
  // (context %) — never the surface repair that creates tmux or runs codex resume.
  test('plain status on a codex session issues no mutating tmux commands', async () => {
    const name = seed('codex', { codexThreadId: 'T-z1s' }); fake.alive(name)
    const res = await handleCLIRequest({ type: 'cli', command: 'status', id: 'z1s', params: { name } })
    expect(res.ok).toBe(true)
    expect((res.data as any).attachTarget).toBeUndefined()
    const verbs = [...new Set(fake.calls().map(c => c.split(' ')[0]))].sort()
    expect(verbs.filter(v => v !== 'has-session' && v !== 'capture-pane')).toEqual([])
  })

  // Regression: a session whose tmux is on another machine is attached over ssh to that machine; the local tmux is never asked for it.
  test('a session on a declared remote host → ssh -t to that host runs tmux attach there', async () => {
    const MINI = 'mini2' as HostName
    hosts.configure([new WsHost({ config: { name: MINI, tokenEnv: 'HYDRA_HOST_TOKEN_MINI2', ssh: 'u@mini2' }, daemonId: 'test-d' })])
    try {
      const name = seed('claude', { host: MINI })
      const bin = join(home, 'sshbin'), out = join(home, 'ssh-args.txt'); mkdirSync(bin)
      writeFileSync(join(bin, 'ssh'), `#!/bin/sh\nprintf '%s\\n' "$@" > ${out}\n`); chmodSync(join(bin, 'ssh'), 0o755)
      const r = await attach(name, `${bin}:${process.env.PATH}`)
      expect(r.code).toBe(0)
      expect(r.attached).toEqual([])
      expect((await Bun.file(out).text()).trim().split('\n')).toEqual(['-t', '-o', 'StrictHostKeyChecking=yes', '--', 'u@mini2', 'env', 'PATH=/opt/homebrew/bin:/usr/local/bin:$PATH', 'tmux', 'attach-session', '-t', `'=${name}:'`])
    } finally { hosts.configure([]) }
  }, 15000)

  // Regression: a declared remote host without `ssh` says no ssh target is configured (distinct from an undeclared host).
  test('a session on a declared remote host without ssh → exit 1 naming missing ssh target', async () => {
    const MINI = 'mini-nossh' as HostName
    hosts.configure([new WsHost({ config: { name: MINI, tokenEnv: 'HYDRA_HOST_TOKEN_MINI_NOSSH' }, daemonId: 'test-d' })])
    try {
      const name = seed('claude', { host: MINI })
      const r = await attach(name)
      expect(r.code).toBe(1)
      expect(r.stderr).toContain('no ssh target configured')
    } finally { hosts.configure([]) }
  }, 15000)

  // Regression: a record naming a host hydra.toml no longer declares must not fall back to the local tmux, which may hold an unrelated session of that name.
  test('a session on an undeclared host → exit 1, local tmux is not asked', async () => {
    const name = seed('claude', { host: 'gone' as HostName }); fake.alive(name)
    const r = await attach(name)
    expect(r.code).toBe(1)
    expect(r.attached).toEqual([])
    expect(r.stderr).toContain('does not declare')
  }, 15000)

  // tmux killed by a signal leaves spawnSync's status null: attach must still fail.
  test('tmux attach killed by a signal → exit 1', async () => {
    const name = seed('claude'); fake.alive(name)
    const bin = join(home, 'sigbin'); mkdirSync(bin)
    writeFileSync(join(bin, 'tmux'), '#!/bin/sh\nkill -9 $$\n'); chmodSync(join(bin, 'tmux'), 0o755)
    const r = await attach(name, `${bin}:${process.env.PATH}`)
    expect(r.code).toBe(1)
  })

  // Regression: the far login shell re-reads the attach command line, so a tmux name is quoted, not trusted to be tame.
  test('attachArgv quotes the tmux name for the far shell', () => {
    expect(attachArgv('u@h', "a b;c'd").at(-1)).toBe(`'=a b;c'\\''d:'`)
  })
})
