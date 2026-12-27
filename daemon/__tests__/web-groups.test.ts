// The web app's groups: what the board says of each chat, the operator's move, and what redraws an open page.
import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import { liveDeps, startWebServer } from '../../app/web-server.js'
import { setChatGroup, withGroups } from '../../app/web-sessions.js'
import { getConversationTable } from '../../connectors/slack/runtime.js'
import { WebGateway } from '../../gateways/web.js'
import { DEFAULT_SESSION_CHANNEL, gateway } from '../../infra/config.js'
import { _setHydraConfigForTesting, currentHydraConfig } from '../../infra/hydra-config.js'
import { registry, threadRegistry } from '../../sessions/registry.js'
import type { HydraConfig } from '../../config/types.js'
import type { BoardSession, HomeBoard } from '../../shared/home-board.js'

const id = (n: number) => `web-00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const app = (name: string) => ({ id: name, displayName: name.toUpperCase(), description: '', botTokenEnv: 'X' })
const config = (over: Partial<HydraConfig>): HydraConfig => ({ ...currentHydraConfig(), groups: [], slackApps: {}, specialists: {}, ...over })
const board = (...sessions: (Partial<BoardSession> & { sessionId: string })[]) => ({ sessions }) as unknown as HomeBoard
const groupsOf = (b: HomeBoard) => b.sessions.map(s => s.group)

const added: { sessions: string[]; threads: string[] } = { sessions: [], threads: [] }
function session(sessionId: string, threadId: string, over: object = {}, meta: object = {}) {
  registry.set(sessionId, { sessionId, tmuxName: sessionId, engine: 'claude', threadId, sessionType: 'thread_owner', createdAt: 1, parentId: null, adapter: { liveness: () => 'alive', isConnected: () => false }, ...over } as never)
  registry.setThread(threadId, sessionId)
  threadRegistry.set(threadId, { threadId, topic: 't', sessionHistory: [], ...meta } as never)
  added.sessions.push(sessionId); added.threads.push(threadId)
}
const stops: (() => void)[] = []
afterEach(() => {
  for (const stop of stops.splice(0)) stop()
  for (const s of added.sessions.splice(0)) registry.delete(s)
  for (const t of added.threads.splice(0)) { registry.deleteThread(t); threadRegistry.delete(t) }
  _setHydraConfigForTesting(undefined)
})

describe('withGroups', () => {
  // Guards: a daemon with nothing to group changing its board, or a non-Slack one creating the Slack conversation table.
  test('leaves the board alone with no groups and at most one Slack app, and reads no table without Slack', () => {
    const table = () => { throw new Error('read') }
    const b = board({ sessionId: 's' })
    expect(withGroups(b, config({}), table)).toBe(b)
    expect(withGroups(b, config({ slackApps: { default: app('default') } }), table)).toBe(b)
    expect(withGroups(b, config({ groups: [{ id: 'trading', label: 'Trading' }] }), table).groups).toEqual([{ id: 'trading', label: 'Trading' }])
  })

  // Guards: a source of a chat's Slack app or folder dropped, a move beaten by a rule, a guess beating a rule, or a child given a group.
  test('puts each root chat in a group from every source', () => {
    const cfg = config({
      slackApps: { born: app('born'), pinned: app('pinned'), speaks: app('speaks'), bound: app('bound'), renamed: app('renamed') },
      specialists: { desk: { id: 'desk', renamedFrom: [], pinnedTo: ['pinned'] }, crm: { id: 'crm', renamedFrom: [], speaksAs: 'speaks' }, ops: { id: 'ops', renamedFrom: ['old'] } } as never,
      groups: [{ id: 'repo', label: 'Repo', paths: ['/repo'] }],
    })
    session('born', id(1), { conversation: { specialist: 'x', id: 'slack:born:C1:1793732224.093059' } })
    session('pinned', id(2), { policy: { specialist: 'desk' } })
    session('speaks', id(3), { policy: { specialist: 'crm' } })
    session('bound', id(4))
    session('renamed', id(12), { policy: { specialist: 'ops' } })
    session('worktree', id(5), { worktree: { repo: '/repo/a' } })
    session('adopted', id(6), { adoptedWorktrees: [{ repo: '/repo' }] })
    session('cwd', id(7), { sessionMetadata: { cwd: '/repo/b' } })
    session('moved', id(8), { worktree: { repo: '/repo' } }, { group: '' })
    session('guess', id(9), {}, { inferredGroup: 'repo' })
    session('ruled', id(10), { conversation: { id: 'slack:born:C2' } }, { inferredGroup: 'repo' })
    session('damaged', id(11), { conversation: { id: 'slack:!' } })
    const names = ['born', 'pinned', 'speaks', 'bound', 'renamed', 'worktree', 'adopted', 'cwd', 'moved', 'guess', 'ruled', 'damaged']
    const made = withGroups(board(...names.map(sessionId => ({ sessionId, ...(sessionId === 'born' && { children: [{ sessionId: 'worktree' } as BoardSession] }) }))), cfg,
      () => [{ app: 'bound', specialist: id(4) }, { app: 'bound' }, { app: 'renamed', specialist: 'old' }])
    expect(groupsOf(made)).toEqual(['slack:born', 'slack:pinned', 'slack:speaks', 'slack:bound', 'slack:renamed', 'repo', 'repo', 'repo', undefined, 'repo', 'slack:born', undefined])
    expect(made.sessions[0]!.children![0]!.group).toBeUndefined()
  })
})

describe('moving a chat', () => {
  const cfg = () => _setHydraConfigForTesting(config({ groups: [{ id: 'trading', label: 'Trading' }] }))
  function serve() {
    const web = Object.assign(new WebGateway('/unused'), { operators: () => ['sam'] })
    const server = startWebServer(web.page, 0, '', { ...liveDeps, takes: () => true, board: async () => { throw new Error('not asked') } })
    stops.push(server.stop)
    const base = `http://127.0.0.1:${server.port}`
    const move = async (thread: string, body: unknown) => (await fetch(`${base}/api/chats/${thread}/group`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })).status
    return { web, base, move }
  }
  async function events(base: string) {
    const reader = (await fetch(`${base}/api/events`)).body!.pipeThrough(new TextDecoderStream()).getReader()
    let text = ''
    const boards = () => text.split('"board"').length - 1
    return { boards, until: async (n: number) => { while (boards() < n) text += (await reader.read()).value } }
  }

  // Guards: a move that is not saved, is saved as "unmoved" for Other, or leaves open pages stale.
  test('stores the group, or "" for none, and tells open pages', async () => {
    cfg(); session('s', id(1))
    const { base, move } = serve()
    const seen = await events(base)
    const saved = spyOn(threadRegistry, 'persist')
    try {
      expect(await move(id(1), { group: 'trading' })).toBe(200)
      expect([threadRegistry.get(id(1))!.group, saved.mock.calls.length]).toEqual(['trading', 1])
      expect(await move(id(1), { group: null })).toBe(200)
      expect([threadRegistry.get(id(1))!.group, saved.mock.calls.length]).toEqual(['', 2])
    } finally { saved.mockRestore() }
    await seen.until(2)
  })

  // Guards: moving main, a chat that is none, a child that follows its parent, or into a group that does not exist.
  test('refuses what cannot be moved', async () => {
    cfg(); session('root', id(1)); session('child', id(2), { parentId: 'root' }); session('orphan', id(3), { parentId: 'gone' })
    // Main's chat can have a record: it is refused all the same.
    threadRegistry.set(DEFAULT_SESSION_CHANNEL, { threadId: DEFAULT_SESSION_CHANNEL, topic: 't', sessionHistory: [] } as never)
    added.threads.push(DEFAULT_SESSION_CHANNEL)
    const { move } = serve()
    expect(await move(DEFAULT_SESSION_CHANNEL, { group: 'trading' })).toBe(404)
    expect(await move(id(9), { group: 'trading' })).toBe(404)
    expect(await move(id(2), { group: 'trading' })).toBe(409)
    expect(await move(id(1), { group: 'nope' })).toBe(400)
    for (const body of [{}, { group: ' ' }, { group: 1 }, null]) expect(await move(id(1), body)).toBe(400)
    expect(threadRegistry.get(id(1))!.group).toBeUndefined()
    expect(await move(id(3), { group: 'trading' })).toBe(200)
    Object.assign(registry.get('root')!, { adapter: { liveness: () => 'dead', isConnected: () => false } })
    expect(setChatGroup(id(2), 'trading')).toBeUndefined()
  })

  // Guards: an edit of hydra.toml not redrawing an open page, or a stopped server still listening for one.
  test('a config load redraws until the server stops', async () => {
    let looked = 0
    const web = Object.assign(new WebGateway('/unused'), { operators: () => ['sam'] })
    const server = startWebServer(web.page, 0, '', { ...liveDeps, board: async () => { looked++; throw new Error('not asked') } })
    let running = true
    const stop = () => { if (running) server.stop(); running = false }
    stops.push(stop)
    const seen = await events(`http://127.0.0.1:${server.port}`)
    cfg()
    await seen.until(1)
    stop()
    // A redraw also looks at the board, which is how a stopped server still listening would show.
    const stopped = looked
    cfg()
    expect(looked).toBe(stopped)
  })
})

// Guards: a chat that gains or loses a Slack binding keeping its old group on an open page until a refresh.
test('a Slack bind and unbind redraw the web page', () => {
  let redraws = 0
  const had = (gateway as { page?: unknown }).page
  ;(gateway as { page?: unknown }).page = { redraw: () => { redraws++ } }
  try {
    const table = getConversationTable()
    table.bind('C0GROUPS', '1793732224.093059', id(1))
    expect(redraws).toBe(1)
    table.bind('C0GROUPS', '1793732224.093059', id(2))
    expect(redraws).toBe(2)
    table.unwatch('C0GROUPS', '1793732224.093059', undefined, true)
    expect(redraws).toBe(3)
  } finally {
    getConversationTable().unwatch('C0GROUPS', '1793732224.093059', undefined, true)
    ;(gateway as { page?: unknown }).page = had
  }
})
