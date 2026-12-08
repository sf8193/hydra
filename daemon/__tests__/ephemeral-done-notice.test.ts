import { afterEach, expect, spyOn, test } from 'bun:test'
import { buildInitialPrompt } from '../../app/lifecycle/spawn-stages.js'
import { EPHEMERAL_DONE_NOTICE } from '../../shared/prompts/session.js'
import { _setRecoveryDeps, _resetRecoveryDeps } from '../../app/recovery.js'
import { deliverToTarget } from '../../app/targets.js'

// An ephemeral session ends when it posts `[done]`, so every start of one tells it so (#1008): one sentence, added where the first prompt is built.
const base = { sessionId: 's1', tmuxName: 'spark', threadId: 't1', topic: 'check the build', engine: 'claude' as const, effectiveCwd: '/tmp', isHandoff: false, isFork: false, isResurrect: false, isResume: false }
const count = (text: string) => text.split(EPHEMERAL_DONE_NOTICE).length - 1

const starts: Array<[string, Partial<typeof base> & Record<string, unknown>, Record<string, unknown>]> = [
  ['a fresh spawn (CLI --ephemeral, a jobs.toml spawn job, a schedule spawn)', {}, {}],
  ['a fork', { isFork: true, originFrom: 'maple' }, {}],
  ['a fork that carries a prefix (the fork command)', { isFork: true, originFrom: 'maple' }, { promptPrefix: 'Read the parent thread first.' }],
  ['a resurrection (respawn after death, a specialist revived fresh)', { isResurrect: true, originFrom: 'maple' }, {}],
  ['a handoff', { isHandoff: true, originFrom: 'maple' }, {}],
  ['a resume on an engine that takes its prompt at launch', { isResume: true }, {}],
]

for (const [name, params, extra] of starts) {
  test(`${name}: told once when ephemeral, not told otherwise`, () => {
    const told = buildInitialPrompt({ ...base, ...params, opts: { ephemeral: true, ...extra } } as any).prompt
    expect(count(told)).toBe(1)
    const not = buildInitialPrompt({ ...base, ...params, opts: { ...extra } } as any).prompt
    expect(count(not)).toBe(0)
  })
}

afterEach(() => _resetRecoveryDeps())

test('a schedule spawn asks for an ephemeral session, so its first prompt carries the notice', async () => {
  const asked: any[] = []
  _setRecoveryDeps({ doSpawnSession: (async (...a: any[]) => { asked.push(a); throw new Error('stop') }) as any } as any)
  await deliverToTarget({ spawn: { kickoff: 'go', idle: '5m' } } as any, 'hello', { initiator: 'schedule' } as any)
  expect(asked[0][3].ephemeral).toBe(true)
  expect(count(buildInitialPrompt({ ...base, opts: asked[0][3] }).prompt)).toBe(1)
})

test('a Claude resume of an ephemeral session is sent the notice with its resume notice', async () => {
  const spawn = await import('../../app/lifecycle/spawn.js')
  const { transport } = await import('../../sessions/bridge-transport.js')
  const { tryResume } = await import('../../app/lifecycle/revive.js')
  const sent: any[] = []
  const spies = [
    spyOn(spawn, 'doSpawnSession').mockImplementation((async () => ({ name: 'spark', sessionId: 's2', threadId: 't1', url: '' })) as any),
    spyOn(transport, 'has').mockImplementation((() => true) as any),
    spyOn(transport, 'sendOrQueue').mockImplementation(((_id: string, m: any) => { sent.push(m); return 'sent' }) as any),
  ]
  try {
    await tryResume({ topic: 'x', threadId: 't1', claudeSessionId: 'c1', ephemeral: true, idleTtlMs: 60_000 })
    await tryResume({ topic: 'x', threadId: 't1', claudeSessionId: 'c1' })
  } finally { for (const s of spies) s.mockRestore() }
  expect(count(sent[0].content)).toBe(1)
  expect(count(sent[1].content)).toBe(0)
})
