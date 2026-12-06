import { describe, test, expect } from 'bun:test'
import { engines } from '../../sessions/engine-instances.js'
import { executeTool } from '../../app/bridge-dispatch.js'
import { registry } from '../../sessions/registry.js'
import './arm-gate.js'

process.stderr.write = (() => true) as any

const session = (id: string, tmuxName: string, parentId?: string) => registry.set(id, {
  sessionId: id, topic: 't', threadId: `thread-${id}`, createdAt: Date.now(), lastActive: Date.now(),
  tmuxName, listening: false, engine: 'claude', adapter: engines.claude, sessionType: 'thread_owner' as const,
  ...(parentId ? { parentId, originType: 'spawn' } : {}),
} as any)

describe('review_session', () => {
  // Guards: a session starting a review (up to 20 critic rounds) on a thread that is not its own child's.
  test('a sibling cannot start a review of another session\'s child', async () => {
    session('rv-child', 'rv-child', 'rv-parent')
    session('rv-sibling', 'rv-sibling', 'rv-parent')
    try {
      const result = await executeTool('review_session', { name: 'rv-child' }, 'rv-sibling')
      expect(result.isError).toBe(true)
      expect(result.content[0].text).toContain('review denied')
    } finally {
      registry.delete('rv-child'); registry.delete('rv-sibling')
    }
  })

  // Guards: the parent passes the permission gate and gets the same request checks as the chat command.
  test('the parent reaches the shared review checks', async () => {
    session('rv-parent', 'rv-parent')
    session('rv-kid', 'rv-kid', 'rv-parent')
    try {
      const result = await executeTool('review_session', { name: 'rv-kid', modifiers: ['no-such-lens'] }, 'rv-parent')
      expect(result.isError).toBe(true)
      expect(result.content[0].text).toContain('Unknown modifier')
    } finally {
      registry.delete('rv-parent'); registry.delete('rv-kid')
    }
  })
})
