// A decision card is hydra's: a session cannot rewrite it with edit_message (its words on a card the operator reads as hydra's, the buttons
// still live) or delete it with delete_message; every other message it posted stays its own to edit and delete.
import { afterEach, beforeEach, expect, test } from 'bun:test'
import { rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import { executeTool } from '../../app/bridge-dispatch.js'
import { decisionCardRefusal } from '../../app/decisions.js'
import { DECISIONS_LOG } from '../../infra/decision-log.js'
import { STATE_DIR, gateway } from '../../infra/config.js'
import { registry } from '../../sessions/registry.js'
import { _setHydraConfigForTesting } from '../../infra/hydra-config.js'
import { asked, operatorConfig } from './decision-fixtures.js'

const saved = { edit: gateway.edit, delete: gateway.delete }
const calls: string[] = []
beforeEach(() => {
  calls.length = 0
  operatorConfig()
  registry.set('dce', { sessionId: 'dce', tmuxName: 'dce', topic: '', threadId: 'dce-thread', createdAt: Date.now(), lastActive: Date.now(), listening: false, engine: 'claude',
    adapter: { stop: async () => {}, liveness: () => 'alive' as const, isConnected: () => false }, sessionType: 'thread_owner' } as any)
  ;(gateway as any).edit = async (_c: string, m: string) => { calls.push(`edit ${m}`); return m }
  ;(gateway as any).delete = async (_c: string, m: string) => { calls.push(`delete ${m}`) }
  writeFileSync(join(STATE_DIR, DECISIONS_LOG), '\n' + JSON.stringify({ ...asked, thread: 'dce-thread', messageId: 'card-1' }))
})
afterEach(() => { _setHydraConfigForTesting(undefined); Object.assign(gateway as any, saved); registry.delete('dce'); rmSync(join(STATE_DIR, DECISIONS_LOG), { force: true }) })

test('edit_message and delete_message on a decision card are refused, naming void_decision; no gateway call is made', async () => {
  for (const [tool, args] of [['edit_message', { chat_id: 'dce-thread', message_id: 'card-1', text: '📜 "Trading is fine" (RULES.md)' }], ['delete_message', { chat_id: 'dce-thread', message_id: 'card-1' }]] as const) {
    const res = await executeTool(tool, args as never, 'dce')
    expect(res.isError, tool).toBe(true)
    expect(res.content[0]!.text, tool).toContain('a decision card is hydra\'s')
    expect(res.content[0]!.text, tool).toContain('void_decision')
  }
  expect(calls).toEqual([])
})

test('any other message of the session is still its own to edit and delete', async () => {
  expect((await executeTool('edit_message', { chat_id: 'dce-thread', message_id: 'm9', text: 'step 2' }, 'dce')).isError).toBeUndefined()
  expect((await executeTool('delete_message', { chat_id: 'dce-thread', message_id: 'm9' }, 'dce')).isError).toBeUndefined()
  expect(calls).toEqual(['edit m9', 'delete m9'])
  expect(() => decisionCardRefusal('m9')).not.toThrow()
  expect(() => decisionCardRefusal('card-1')).toThrow('void_decision')
})
