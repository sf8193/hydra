// A restricted session (a specialist set to restricted = true). Each removed tool is refused where it is enforced
// (isToolAllowed, and executeTool behind it), each kept tool is refused outside the session's own conversation, and no
// shape of an unregistered or half-registered caller falls back to a wider surface.
import { afterEach, describe, expect, test } from 'bun:test'
import { executeTool, restrictedRefusal, PLACE_USE } from '../../app/bridge-dispatch.js'
import { registry } from '../../sessions/registry.js'
import { getToolsForSession, isToolAllowed, noteDeclaredRestrictions } from '../../sessions/tool-surface.js'
import { UNIVERSAL_TOOLS } from '../../shared/tool-definitions.js'
import { computeToolsForSession } from '../../engines/bridge-tools.js'
import { BASE_TOOLS } from '../../shared/constants.js'
import { ownConversationRefusal } from '../../connectors/slack/runtime.js'

process.stderr.write = (() => true) as any

const ALL: string[] = UNIVERSAL_TOOLS.map(t => t.name)
const namesOf = (id: string): string[] => getToolsForSession(id).map(t => t.name).sort()
const KEPT = ['reply', 'react', 'edit_message', 'delete_message', 'pin_message', 'unpin_message', 'fetch_messages', 'download_attachment', 'set_description', 'set_progress', 'send_to_thread', 'wait_for', 'hold']
/** Advertised to a specialist with no sends_to: send_to_thread is held back (the gate refuses it either way). */
const NO_SENDS = KEPT.filter(n => n !== 'send_to_thread')
const REMOVED = ['spawn_session', 'kill_session', 'peek_session', 'list_sessions', 'handoff', 'bind_conversation', 'watch_pr', 'ask_predecessor']

const mk = (id: string, extra: Record<string, unknown> = {}) => registry.set(id, {
  sessionId: id, tmuxName: id, topic: 't', threadId: `th-${id}`, createdAt: Date.now(), lastActive: Date.now(),
  listening: false, engine: 'claude', adapter: { stop: async () => {} }, sessionType: 'thread_owner', specialist: 'ops', policy: { specialist: 'ops', restricted: true, id: 'x' }, ...extra,
} as any)
const ids: string[] = []
const restricted = (extra: Record<string, unknown> = {}) => { const id = `sc-${ids.length}-${Math.random().toString(36).slice(2, 7)}`; ids.push(id); mk(id, extra); return id }
afterEach(() => { while (ids.length) registry.delete(ids.pop()!) })

describe('the surface of a restricted session', () => {
  test('is exactly the kept tools, advertised and enforced, over every tool the daemon defines', () => {
    const id = restricted()
    expect(ALL.filter(n => isToolAllowed(id, n)).sort()).toEqual([...KEPT].sort())
    expect(namesOf(id)).toEqual([...NO_SENDS].sort())
    expect([...BASE_TOOLS.restricted].map(String).sort()).toEqual([...KEPT].sort())
  })
  test.each(REMOVED)('%s is refused at isToolAllowed and at executeTool', async tool => {
    const id = restricted()
    expect(isToolAllowed(id, tool)).toBe(false)
    const r = await executeTool(tool, {}, id)
    expect(r.isError).toBe(true)
    expect(r.content[0].text).toBe(`${tool} is not available to a restricted session: it has set_description, set_progress, wait_for and hold (on itself) and, each only in its own conversation, reply, react, edit_message, delete_message, pin_message, unpin_message, fetch_messages, download_attachment`)   // once: the wrapper does not repeat the tool name; send_to_thread is not listed for a specialist with no sends_to
  })
  test('no capability or predecessor grants a restricted session a removed tool', () => {
    const id = restricted({ capabilities: ['protocol_spawn', 'protocol_context', 'main_handoff'], predecessor: { engine: 'claude', fork: { claudeSessionId: 'p', parentName: 'x' }, cwd: '/x' } })
    for (const tool of [...REMOVED, 'advance', 'extend_phase']) expect(isToolAllowed(id, tool)).toBe(false)
    expect(namesOf(id)).not.toContain('ask_predecessor')
  })
  test('computeToolsForSession itself grants no capability to a restricted type (the guard is live, not decoration)', () => {
    const plain = computeToolsForSession('restricted', new Set()).map(t => t.name).sort()
    const loaded = computeToolsForSession('restricted', new Set(['protocol_spawn', 'protocol_context', 'main_handoff', 'predecessor', 'conversations'])).map(t => t.name).sort()
    expect(loaded).toEqual(plain)
    expect(computeToolsForSession('thread_owner', new Set(['protocol_spawn', 'conversations'])).map(t => t.name)).toContain('bind_conversation')
  })
  // Guards: main, whose progress nothing stores, being asked for it.
  test('main\'s reply has no progress, in its schema or its description', () => {
    const reply = computeToolsForSession('master_orchestrator', new Set()).find(t => t.name === 'reply')! as { description: string; inputSchema: { properties: Record<string, unknown>; required: string[] } }
    expect(Object.keys(reply.inputSchema.properties)).not.toContain('progress')
    expect(reply.inputSchema.required).toEqual(['chat_id', 'text'])
    expect(reply.description).not.toContain('progress')
  })
  test('reply is advertised without files', () => {
    const reply = getToolsForSession(restricted()).find(t => t.name === 'reply')! as { inputSchema: { properties: Record<string, unknown> } }
    expect(Object.keys(reply.inputSchema.properties).sort()).toEqual(['broadcast', 'chat_id', 'idempotency_key', 'progress', 'reply_to', 'text'])
  })
})

describe('an unknown or unregistered caller is never handed thread_owner tools when it is restricted', () => {
  test('a bridge that declared restricted, with no registry record, gets the restricted surface', () => {
    noteDeclaredRestrictions('ghost-restricted', { restricted: true })
    expect(ALL.filter(n => isToolAllowed('ghost-restricted', n)).sort()).toEqual([...KEPT].sort())
    expect(namesOf('ghost-restricted')).toEqual([...NO_SENDS].sort())
    for (const tool of REMOVED) expect(isToolAllowed('ghost-restricted', tool)).toBe(false)
  })
  test('a record that says restricted wins over a bridge that declares nothing', () => {
    const id = restricted()
    expect(isToolAllowed(id, 'spawn_session')).toBe(false)
  })
  test('a record of another type whose bridge declares restricted is narrowed, never widened', () => {
    const id = restricted({ policy: undefined })
    expect(isToolAllowed(id, 'spawn_session')).toBe(true)
    noteDeclaredRestrictions(id, { restricted: true })
    expect(isToolAllowed(id, 'spawn_session')).toBe(false)
  })
  test('declaring any other type changes nothing', () => {
    noteDeclaredRestrictions('ghost-owner', {})
    expect(isToolAllowed('ghost-owner', 'spawn_session')).toBe(true)   // today's behaviour for an unregistered id, unchanged
  })
  test('an unregistered declared-restricted caller reaches no conversation at all', async () => {
    noteDeclaredRestrictions('ghost-restricted-2', { restricted: true })
    const r = await executeTool('reply', { chat_id: 'slack:C1:1.0', text: 'x' }, 'ghost-restricted-2')
    expect(r.isError).toBe(true)
    expect(r.content[0].text).toContain("not this session's own conversation")
  })
})

describe('a kept tool works only in the session\'s own conversation', () => {
  const own = (id: string) => registry.get(id)!.threadId
  test.each([['reply', 'chat_id'], ['react', 'chat_id'], ['edit_message', 'chat_id'], ['delete_message', 'chat_id'], ['pin_message', 'chat_id'], ['unpin_message', 'chat_id'], ['download_attachment', 'chat_id'], ['fetch_messages', 'chat_id']])('%s outside its own conversation is refused', async (tool, key) => {
    const id = restricted()
    for (const other of ['th-someone-else', '123456789', 'slack:C0OTHER:1.0', 'slack:app-dm:*', '']) {
      expect(restrictedRefusal(id, tool, { [key]: other, text: 'x', message_id: 'm', emoji: 'x' })).toBe(other ? `${tool}: ${key} ${other} is not this session's own conversation; a restricted session acts only in its own thread or in a Slack conversation bound to its specialist${other.startsWith('slack:') ? ` (${ownConversationRefusal(id, other, PLACE_USE[tool])})` : ''}` : `${tool}: ${key} is required: pass the ${key} of ${tool === 'fetch_messages' ? 'the conversation you are reading' : 'the message you are answering'}`)
    }
    expect(restrictedRefusal(id, tool, { text: 'x' })).toBe(`${tool}: chat_id is required: pass the chat_id of ${tool === 'fetch_messages' ? 'the conversation you are reading' : 'the message you are answering'}`)   // no place named at all
    const r = await executeTool(tool, { [key]: 'th-someone-else', text: 'x', message_id: 'm', emoji: 'x' }, id)
    expect(r.isError).toBe(true)
    expect(r.content[0].text).toContain("not this session's own conversation")
  })
  test.each([['reply', 'chat_id'], ['react', 'chat_id'], ['edit_message', 'chat_id'], ['delete_message', 'chat_id'], ['pin_message', 'chat_id'], ['unpin_message', 'chat_id'], ['download_attachment', 'chat_id'], ['fetch_messages', 'chat_id']])('%s in its own session thread passes the scope check', (tool, key) => {
    const id = restricted()
    expect(restrictedRefusal(id, tool, { [key]: own(id), text: 'x' })).toBeUndefined()
  })
  test('reply never carries files, even into its own thread', () => {
    const id = restricted()
    expect(restrictedRefusal(id, 'reply', { chat_id: own(id), text: 'x', files: ['/etc/passwd'] })).toBe('reply: a restricted session may not attach files of its own, so remove files (attachments are not sent)')
    expect(restrictedRefusal(id, 'reply', { chat_id: own(id), text: 'x', files: [] })).toBeUndefined()
  })
  test('set_description changes only its own description', () => {
    const id = restricted(); const other = restricted()
    expect(restrictedRefusal(id, 'set_description', { session_id: other, description: 'x' })).toBe("set_description: a restricted session describes only itself; session_id must be this session's own")
    expect(restrictedRefusal(id, 'set_description', { session_id: id, description: 'x' })).toBeUndefined()
  })
  // Guards: the place rule refusing set_progress for naming no conversation (it has no chat_id: it sets only the caller's own progress).
  test('set_progress, which names no place, is not refused', () => {
    expect(restrictedRefusal(restricted(), 'set_progress', { progress: { in_flight: 'i', next: 'n', needs_you: [] } })).toBeUndefined()
  })
  test('another session\'s thread is not its own, even by the same specialist', () => {
    const a = restricted(); const b = restricted()
    expect(restrictedRefusal(a, 'reply', { chat_id: own(b), text: 'x' })).toContain("not this session's own conversation")
  })
  test('security refusal runs before argument type validation', async () => {
    const id = restricted()
    const r = await executeTool('reply', { chat_id: 'th-someone-else', text: 'x', files: 42 }, id)
    expect(r.isError).toBe(true)
    expect(r.content[0].text).toContain("not this session's own conversation")
    expect(r.content[0].text).not.toContain('invalid argument')
  })
})
