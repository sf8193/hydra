import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdtempSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { executeTool } from '../../app/bridge-dispatch.js'
import { handoffSpawnOpts } from '../../app/lifecycle/handoff.js'
import { openHandoffThread, waitFor, type HandoffThread } from './handoff-thread.js'

let thread: HandoffThread, letter: string
const savedPath = process.env.PATH
beforeEach(() => {
  letter = join(mkdtempSync(join(tmpdir(), 'hand-refused-')), 'HANDOFF.md'); writeFileSync(letter, '# Goal\nx\n# Next action\ny\n')
  thread = openHandoffThread('flint')
})
afterEach(() => { thread.restore(); process.env.PATH = savedPath })

test('a handoff refused because the new model cannot start leaves the session running, and tells it and the thread so', async () => {
  process.env.PATH = mkdtempSync(join(tmpdir(), 'no-engines-'))
  thread.info.handoffSelection = { model: 'gpt-6.1-sol', engine: 'codex' }
  thread.info.handoffNote = { text: 'n', artifact: letter }
  expect((await executeTool('handoff', { path: letter }, thread.info.sessionId)).isError).toBeFalsy()
  await waitFor(() => thread.sent.length > 0)
  expect(thread.sent.join('\n')).toContain('was refused, and nothing was ended')
  expect(thread.sent.join('\n')).not.toContain('respawn')   // that would kill a live session
  expect(thread.sent.join('\n')).toContain('handoff <another model>')
  expect(thread.delivered.some(m => String(m.content).includes('The handoff did not happen, and you are still running'))).toBe(true)
  expect(thread.spawned).toEqual([])
  expect(thread.info.handoffSelection).toBeUndefined()   // its next plain handoff is not refused for the same model
})

test("an ephemeral session's handoff successor is ephemeral too, with its idle limit", () => {
  thread.info.ephemeral = true; thread.info.idleTtlMs = 60_000
  expect(handoffSpawnOpts(thread.info, letter)).toMatchObject({ ephemeral: true, idleTtlMs: 60_000 })
  thread.info.ephemeral = false
  expect(handoffSpawnOpts(thread.info, letter).ephemeral).toBeUndefined()
})

test('a PolicyRefusal after the kill is not "nothing was ended": that report is only for a handoff stopped before it', async () => {
  const { reportHandoffFailure, HandoffNotStarted } = await import('../../app/session-lifecycle.js')
  const { PolicyRefusal } = await import('../../shared/launch-policy.js')
  await reportHandoffFailure(thread.info, letter, new PolicyRefusal('launch policy refused the successor'))
  expect(thread.sent.at(-1)).toContain('failed: launch policy refused the successor')
  expect(thread.sent.at(-1)).toContain('respawn')
  expect(thread.sent.at(-1)).not.toContain('nothing was ended')
  await reportHandoffFailure(thread.info, letter, new HandoffNotStarted('sol needs `codex`'))
  expect(thread.sent.at(-1)).toContain('nothing was ended')
})

test('a handoff refused for the model hydra.toml gives says so, and that a plain handoff is refused again', async () => {
  const { HandoffNotStarted, reportHandoffFailure } = await import('../../app/session-lifecycle.js')
  await reportHandoffFailure(thread.info, letter, new HandoffNotStarted('sol needs `codex`', 'ops'))
  expect(thread.sent.at(-1)).toContain('comes from [specialists.ops] in hydra.toml')
  expect(thread.sent.at(-1)).toContain('refused the same way')
  expect(thread.delivered.some(m => String(m.content).includes('[specialists.ops]'))).toBe(true)
  await reportHandoffFailure(thread.info, letter, new HandoffNotStarted('sol needs `codex`'))
  expect(thread.sent.at(-1)).not.toContain('hydra.toml')
})
