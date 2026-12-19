import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import { chmodSync, mkdtempSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { gateway } from '../../infra/config.js'
import { registry } from '../../sessions/registry.js'
import { engineProgramRefusal, paneEnv } from '../../engines/engine-program.js'
import { PolicyRefusal } from '../../shared/launch-policy.js'
import { doSpawnSession } from '../../app/lifecycle/spawn.js'
import { handleSpawnIntercept } from '../../app/commands/global.js'
import { deliverToTarget } from '../../app/targets.js'
import { setHydra } from './test-hydra.js'

// A non-Claude engine whose program is not installed is refused before anything is made: no thread, no tmux session, no worktree.
const saved = { PATH: process.env.PATH, HYDRA_AGY_BIN: process.env.HYDRA_AGY_BIN, HYDRA_OMP_BIN: process.env.HYDRA_OMP_BIN, HYDRA_CODEX_BIN: process.env.HYDRA_CODEX_BIN }
const spies: Array<{ mockRestore(): void }> = []
let created: string[]
let sent: string[]

beforeEach(() => {
  process.env.PATH = mkdtempSync(join(tmpdir(), 'no-engines-'))   // a PATH with none of the programs
  delete process.env.HYDRA_AGY_BIN
  delete process.env.HYDRA_OMP_BIN
  delete process.env.HYDRA_CODEX_BIN
  spies.push(spyOn(paneEnv, 'path').mockImplementation(() => undefined))   // no tmux server's PATH unless a test gives one
  created = []; sent = []
  spies.push(spyOn(gateway, 'createThread').mockImplementation((async (...a: any[]) => { created.push(`createThread ${a[1]}`); return { id: 't1' } }) as any))
  spies.push(spyOn(gateway, 'send').mockImplementation((async (_c: string, text: string) => { sent.push(text); return { id: 'm' } }) as any))
  spies.push(spyOn(gateway, 'react').mockImplementation((async () => {}) as any))
  spies.push(setHydra({ operators: ['u1'], channels: { c1: {} } }))
})
afterEach(() => {
  for (const s of spies.splice(0)) s.mockRestore()
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v }
})

const refusalOf = (engine: 'agy' | 'codex' | 'omp', model?: string) => engineProgramRefusal(engine, model)!

test('the refusal names the engine, the program looked for, and what to do', () => {
  expect(refusalOf('agy', 'carbon')).toBe("carbon needs `agy`, which was not found on the daemon's or tmux's PATH or at HYDRA_AGY_BIN. Install it (curl -fsSL https://antigravity.google/cli/install.sh | bash), or pick another model.")
  expect(refusalOf('codex', 'sol')).toBe("sol needs `codex`, which was not found on the daemon's PATH or at HYDRA_CODEX_BIN. Install it (npm install -g @openai/codex), or pick another model.")
  expect(refusalOf('omp')).toBe("omp needs `omp`, which was not found on the daemon's or tmux's PATH or at HYDRA_OMP_BIN. Install it, or pick another model.")
})

test('Claude has no program of its own to look for', () => {
  expect(engineProgramRefusal('claude', 'sonnet')).toBeUndefined()
  expect(engineProgramRefusal(undefined)).toBeUndefined()
})

test('a program found on the PATH, or at the path its variable names, is not refused', () => {
  const dir = mkdtempSync(join(tmpdir(), 'engines-'))
  const exe = join(dir, 'agy')
  writeFileSync(exe, '#!/bin/sh\n'); chmodSync(exe, 0o755)
  process.env.HYDRA_AGY_BIN = exe
  expect(engineProgramRefusal('agy')).toBeUndefined()
  delete process.env.HYDRA_AGY_BIN
  process.env.PATH = dir
  expect(engineProgramRefusal('agy')).toBeUndefined()
  process.env.HYDRA_AGY_BIN = join(dir, 'gone')   // a variable that points nowhere is a miss, not a fall-through to the PATH
  expect(engineProgramRefusal('agy')).toBe(`HYDRA_AGY_BIN=${join(dir, 'gone')} is not an executable file. Fix it, or pick another model.`)
  process.env.HYDRA_AGY_BIN = './agy'   // the launch runs from the session's directory: only an absolute path names one file
  expect(engineProgramRefusal('agy')).toContain('must be an absolute path')
})

test('a bare name in the variable is looked up on the PATH, as the shell will', () => {
  const dir = mkdtempSync(join(tmpdir(), 'engines-'))
  const exe = join(dir, 'agy-beta')
  writeFileSync(exe, '#!/bin/sh\n'); chmodSync(exe, 0o755)
  process.env.HYDRA_AGY_BIN = 'agy-beta'
  expect(engineProgramRefusal('agy')).toContain('is not an executable file')   // not on the PATH yet
  process.env.PATH = dir
  expect(engineProgramRefusal('agy')).toBeUndefined()
})

test('a pane program is found on the tmux server\'s PATH too; a daemon-launched one only on the daemon\'s', () => {
  const dir = mkdtempSync(join(tmpdir(), 'engines-'))
  for (const name of ['agy', 'codex']) { writeFileSync(join(dir, name), '#!/bin/sh\n'); chmodSync(join(dir, name), 0o755) }
  ;(paneEnv.path as any).mockImplementation(() => dir)
  expect(engineProgramRefusal('agy')).toBeUndefined()   // a pane may find it
  expect(engineProgramRefusal('codex')).toContain('needs `codex`')   // the daemon itself launches codex: its own PATH decides
})

test('the refusal is a PolicyRefusal, so a revive does not back off from a fix the operator can make', async () => {
  const err = await doSpawnSession('x', 'c1', undefined, { model: 'sol' }).catch(e => e)
  expect(err).toBeInstanceOf(PolicyRefusal)
})

test('a handoff to a model whose program is missing ends nothing', async () => {
  const { handOff } = await import('../../app/lifecycle/handoff.js')
  let killed = false
  const { handoffIO } = await import('../../app/lifecycle/handoff.js')
  const spy = spyOn(handoffIO, 'killSession').mockImplementation((async () => { killed = true }) as any)
  const info: any = { sessionId: 's1', tmuxName: 'spark', threadId: 'th1', topic: 't', engine: 'claude', handoffSelection: { model: 'gpt-6.1-sol', engine: 'codex' } }
  registry.set('s1', info)
  try { await expect(handOff(info, '/tmp/x.md')).rejects.toThrow('needs `codex`') } finally { spy.mockRestore(); registry.delete('s1') }
  expect(killed).toBe(false)
})

for (const [engine, model] of [['agy', 'carbon'], ['codex', 'sol'], ['omp', 'omp-sonnet'], ['opencode', 'oc-sonnet']] as const) {
  test(`doSpawnSession refuses ${model} (${engine}) before a thread, a session or a worktree exists`, async () => {
    const before = [...registry.values()].length
    await expect(doSpawnSession('review this', 'c1', undefined, { model })).rejects.toThrow(`needs \`${engine}\``)
    expect(created).toEqual([])
    expect([...registry.values()].length).toBe(before)
  })
}

test('chat `spawn`: one refusal line in the channel, nothing created', async () => {
  await handleSpawnIntercept({ id: 'm1', channelId: 'c1', authorId: 'u1', authorUsername: 'u', content: '', isBot: false, isDM: false, isThread: false, attachments: [], createdAt: new Date() } as any, 'review this', 'sol', 'codex')
  expect(created).toEqual([])
  expect(sent.join('\n')).toContain('needs `codex`')
})

test('a schedule spawn is refused with the same line, nothing created', async () => {
  const out = await deliverToTarget({ spawn: { kickoff: 'go', model: 'neon', idle: '5m' } } as any, 'hello', { initiator: 'schedule' } as any)
  expect(out.ok).toBe(false)
  expect((out as any).reason).toContain('needs `agy`')
  expect(created).toEqual([])
})

test('the handoff command refuses a model whose program is missing before the session is asked for a letter', async () => {
  const { handleHandoffIntercept } = await import('../../app/commands/thread.js')
  const { transport } = await import('../../sessions/bridge-transport.js')
  const asked: any[] = []
  const spy = spyOn(transport, 'sendOrQueue').mockImplementation(((...a: any[]) => { asked.push(a); return 'sent' }) as any)
  registry.set('s2', { sessionId: 's2', tmuxName: 'spark', threadId: 'th2', topic: 't', engine: 'claude', createdAt: 1, lastActive: 1, sessionType: 'thread_owner' } as any)
  registry.setThread('th2', 's2')
  const msg: any = { id: 'm1', channelId: 'th2', effectiveThreadId: 'th2', isThread: true, authorId: 'u1', authorUsername: 'u', content: '', attachments: [], createdAt: new Date() }
  try { await handleHandoffIntercept(msg, { model: 'gpt-6.1-sol', engine: 'codex' }) } finally { spy.mockRestore(); registry.deleteThread('th2'); registry.delete('s2') }
  expect(asked).toEqual([])
  expect(sent.join('\n')).toContain('needs `codex`')
})

test('tmux is asked only when the daemon\'s PATH misses, and `-PATH` (none set) is no directory', async () => {
  const tmux = await import('../../infra/tmux.js')
  spies.forEach(s => s.mockRestore()); spies.length = 0   // the real paneEnv.path, over a stubbed tmuxSync
  let asked = 0, answer = '-PATH'
  spies.push(spyOn(tmux, 'tmuxSync').mockImplementation((() => { asked++; return answer }) as any))
  const dir = mkdtempSync(join(tmpdir(), 'engines-'))
  expect(paneEnv.path()).toBeUndefined()   // `-PATH`: unset
  answer = 'PATH=/a:/b\n'
  expect(paneEnv.path()).toBe('/a:/b')
  asked = 0
  writeFileSync(join(dir, 'agy'), '#!/bin/sh\n'); chmodSync(join(dir, 'agy'), 0o755)
  process.env.PATH = dir
  expect(engineProgramRefusal('agy')).toBeUndefined()
  expect(asked).toBe(0)   // found on the daemon's PATH: tmux is not asked
  process.env.PATH = mkdtempSync(join(tmpdir(), 'no-engines-'))
  expect(engineProgramRefusal('agy')).toContain('needs `agy`')
  expect(asked).toBe(1)
})
