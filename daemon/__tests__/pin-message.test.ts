// pin_message / unpin_message: a session pins (or unpins) the bot's own message where it may post. The place rule is reply's
// (an allowlisted channel or thread, or the operator's DM; a restricted or write-confined session only its own thread), the
// message must be one the bot wrote, and a gateway that cannot pin (Slack) says so instead of acting.
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { __test, executeTool } from '../../app/bridge-dispatch.js'
import { confinementIdFor } from '../../app/restricted.js'
import { gateway } from '../../infra/config.js'
import { registry } from '../../sessions/registry.js'
import { BASE_TOOLS } from '../../shared/constants.js'
import { setHydra } from './test-hydra.js'

const g = gateway as any
const saved = { pin: g.pin, unpin: g.unpin, author: g.messageAuthorId, botId: Object.getOwnPropertyDescriptor(g, 'botId'), stderr: process.stderr.write }
const calls: string[] = []
let authors: Record<string, string | null> = {}
let spies: { mockRestore(): void }[] = []

function session(id: string, policy?: object) {
  registry.set(id, {
    sessionId: id, tmuxName: id, topic: '', threadId: `${id}-thread`, threadUrl: `https://x/${id}`,
    createdAt: Date.now(), lastActive: Date.now(), listening: false, engine: 'claude',
    adapter: { stop: async () => {}, liveness: () => 'alive', isConnected: () => false }, sessionType: 'thread_owner', specialist: 'ops', ...(policy && { policy }),
  } as any)
}

beforeEach(() => {
  calls.length = 0
  authors = { mine: 'bot-1', theirs: 'person-9' }
  process.stderr.write = (() => true) as any
  Object.defineProperty(g, 'botId', { value: 'bot-1', configurable: true })
  g.pin = async (ch: string, id: string) => { calls.push(`pin ${ch} ${id}`) }
  g.unpin = async (ch: string, id: string) => { calls.push(`unpin ${ch} ${id}`) }
  g.messageAuthorId = async (_ch: string, id: string) => id in authors ? authors[id] : 'nobody'   // null comes back as null: the no-bot-id test needs it
  spies = [
    spyOn(gateway, 'fetchChannel').mockImplementation((async (id: string) => id === 'elsewhere'
      ? { id, isThread: false, isDM: false, parentId: null }
      : id.startsWith('dm-') ? { id, isThread: false, isDM: true, recipientId: id.slice(3) }
      : { id, isThread: true, parentId: 'pin-parent' }) as any),
    setHydra({ operators: ['u1'], channels: { 'pin-parent': {} } }),
  ]
  session('pin-owner')
  session('pin-restricted', { specialist: 'ops', restricted: true, id: 'x' })
  const w = { workdir: '/w', denyCommands: [], cannotRead: ['/s'], servers: [] }
  session('pin-confined', { specialist: 'ops', restricted: false, canOnlyWriteTo: w, id: confinementIdFor(w) })
})

afterEach(() => {
  g.pin = saved.pin; g.unpin = saved.unpin; g.messageAuthorId = saved.author
  if (saved.botId) Object.defineProperty(g, 'botId', saved.botId); else delete g.botId
  process.stderr.write = saved.stderr
  for (const s of spies) s.mockRestore()
  for (const id of ['pin-owner', 'pin-restricted', 'pin-confined']) registry.delete(id)
})

describe('pin_message and unpin_message', () => {
  test.each([['pin_message', 'pinned', 'pin'], ['unpin_message', 'unpinned', 'unpin']] as const)('%s: the bot\'s own message in an allowlisted thread is %s', async (tool, said, verb) => {
    const r = await executeTool(tool, { chat_id: 'pin-owner-thread', message_id: 'mine' }, 'pin-owner')
    expect(r.isError).toBeUndefined()
    expect(r.content[0]!.text).toBe(`${said} (id: mine)`)
    expect(calls).toEqual([`${verb} pin-owner-thread mine`])
  })

  test('a message the bot did not write is refused and nothing is pinned', async () => {
    const r = await executeTool('pin_message', { chat_id: 'pin-owner-thread', message_id: 'theirs' }, 'pin-owner')
    expect(r.isError).toBe(true)
    expect(r.content[0]!.text).toContain('pin_message: message theirs was not sent by this bot')
    expect(calls).toEqual([])
  })

  test('unpin_message: a message the bot did not write is refused and nothing is unpinned', async () => {
    const r = await executeTool('unpin_message', { chat_id: 'pin-owner-thread', message_id: 'theirs' }, 'pin-owner')
    expect(r.isError).toBe(true)
    expect(r.content[0]!.text).toContain('unpin_message: message theirs was not sent by this bot')
    expect(calls).toEqual([])
  })

  test.each(['pin_message', 'unpin_message'] as const)('%s: a channel the daemon is not in is refused', async (tool) => {
    const r = await executeTool(tool, { chat_id: 'elsewhere', message_id: 'mine' }, 'pin-owner')
    expect(r.isError).toBe(true)
    expect(r.content[0]!.text).toContain('channel elsewhere is not allowlisted')
    expect(calls).toEqual([])
  })

  test('when the author cannot be read, the pin is refused and nothing is pinned', async () => {
    g.messageAuthorId = async () => { throw new Error('Unknown Message') }
    const r = await executeTool('pin_message', { chat_id: 'pin-owner-thread', message_id: 'mine' }, 'pin-owner')
    expect(r.isError).toBe(true)
    expect(r.content[0]!.text).toContain('Unknown Message')
    expect(calls).toEqual([])
  })

  test('a restricted session pins only in its own thread', async () => {
    const other = await executeTool('pin_message', { chat_id: 'pin-owner-thread', message_id: 'mine' }, 'pin-restricted')
    expect(other.isError).toBe(true)
    expect(other.content[0]!.text).toContain("is not this session's own conversation")
    const own = await executeTool('pin_message', { chat_id: 'pin-restricted-thread', message_id: 'mine' }, 'pin-restricted')
    expect(own.isError).toBeUndefined()
    expect(calls).toEqual(['pin pin-restricted-thread mine'])
  })

  test.each([['pin_message', 'pin'], ['unpin_message', 'unpin']] as const)('%s: a restricted session in a Slack conversation that is not its own is told it cannot %s there', async (tool, verb) => {
    const r = await executeTool(tool, { chat_id: 'slack:C0NONE:1793732224.093059', message_id: '1793732224.093059' }, 'pin-restricted')
    expect(r.isError).toBe(true)
    expect(r.content[0]!.text).toContain(`is not an open conversation, so there is nothing there to ${verb}`)
    expect(calls).toEqual([])
  })

  test('a gateway that cannot pin says so and does nothing', async () => {
    g.pin = undefined
    const r = await executeTool('pin_message', { chat_id: 'pin-owner-thread', message_id: 'mine' }, 'pin-owner')
    expect(r.isError).toBe(true)
    expect(r.content[0]!.text).toMatch(/^pin_message: pinning is not available on /)
    expect(calls).toEqual([])
  })

  test('the operator\'s DM may be pinned in; another person\'s DM may not', async () => {
    expect((await executeTool('pin_message', { chat_id: 'dm-stranger', message_id: 'mine' }, 'pin-owner')).isError).toBe(true)
    expect((await executeTool('pin_message', { chat_id: 'dm-u1', message_id: 'mine' }, 'pin-owner')).isError).toBeUndefined()
    expect(calls).toEqual(['pin dm-u1 mine'])
  })

  test('with no bot id known, nothing counts as the bot\'s own', async () => {
    Object.defineProperty(g, 'botId', { value: null, configurable: true })
    authors.mine = null   // the author is unknown too: only the guard on botId refuses, not a mismatch
    const r = await executeTool('pin_message', { chat_id: 'pin-owner-thread', message_id: 'mine' }, 'pin-owner')
    expect(r.isError).toBe(true)
    expect(calls).toEqual([])
  })

  test('a write-confined session pins only in its own thread', async () => {
    expect((await executeTool('pin_message', { chat_id: 'pin-owner-thread', message_id: 'mine' }, 'pin-confined')).content[0]!.text).toContain("is not this session's own conversation")
    expect((await executeTool('pin_message', { chat_id: 'pin-confined-thread', message_id: 'mine' }, 'pin-confined')).isError).toBeUndefined()
    expect(calls).toEqual(['pin pin-confined-thread mine'])
  })

  test('a private protocol helper may not pin: a pin is a public write', () => {
    expect(__test!.PRIVATE_HELPER_ALLOWED_TOOLS.has('pin_message')).toBe(false)
    expect(__test!.PRIVATE_HELPER_ALLOWED_TOOLS.has('unpin_message')).toBe(false)
  })

  test('a Slack conversation is refused: Slack pins are not wired', async () => {
    const r = await executeTool('pin_message', { chat_id: 'slack:C0ABC:1793732224.093059', message_id: '1793732224.093059' }, 'pin-owner')
    expect(r.isError).toBe(true)
    expect(r.content[0]!.text).toContain('pin_message: pinning is not available in a Slack conversation')
    expect(calls).toEqual([])
  })

  test('every base that edits a message may also pin one', () => {
    for (const [base, tools] of Object.entries(BASE_TOOLS)) {
      expect([base, tools.has('pin_message'), tools.has('unpin_message')]).toEqual([base, tools.has('edit_message'), tools.has('edit_message')])
    }
  })
})
