// The items API: which sessions are given it, what `reply` and `set_progress` take on it, and what the session is told.
import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import { handleCLIRequest } from '../../app/cli-handler.js'
import { executeTool } from '../../app/bridge-dispatch.js'
import { asksNow, doingOf } from '../../app/thread-board.js'
import * as slackRuntime from '../../connectors/slack/runtime.js'
import { codexStaticTools, withPlan, withPreview, type SessionTool } from '../../engines/bridge-tools.js'
import { gateway } from '../../infra/config.js'
import { on } from '../../infra/event-bus.js'
import { transport } from '../../sessions/bridge-transport.js'
import { issueSessionToken } from '../../sessions/cli-caller.js'
import { killsInProgress } from '../../sessions/kills.js'
import { registry, sessionItemsOf, threadRegistry, type SessionInfo, type ThreadMetadata } from '../../sessions/registry.js'
import { getToolsForSession, launchesOnItemsApi } from '../../sessions/tool-surface.js'
import { discord } from '../../shared/gateways/discord.js'
import { isPushedSince } from '../../shared/items.js'
import { stampMergeSha } from '../../sessions/items.js'
import { parseToolCall } from '../../shared/tool-args.js'
import { UNIVERSAL_TOOLS, V5_TOOLS } from '../../shared/tool-definitions.js'
import { fakeAdapter } from './test-harness.js'
import { setHydra } from './test-hydra.js'
import './arm-gate.js'

const PR = 'https://github.com/o/r/pull/42'
let posts: string[] = [], spies: { mockRestore(): void }[] = []

function session(id: string, over: Partial<SessionInfo> = {}): SessionInfo {
  const info = { sessionId: id, tmuxName: `${id}-name`, threadId: `t-${id}`, threadUrl: `https://x.test/${id}`, topic: '', createdAt: 1, lastActive: 1, listening: false, engine: 'claude', sessionType: 'thread_owner', parentId: null, adapter: fakeAdapter(), ...over } as SessionInfo
  registry.set(id, info)
  registry.setThread(info.threadId, id)
  threadRegistry.threads.set(info.threadId, { threadId: info.threadId, threadUrl: info.threadUrl, topic: '', respawnCount: 0, createdAt: 1, lastActive: 1, totalMessages: 0, sessionHistory: [] } as unknown as ThreadMetadata)
  return info
}
const call = async (name: string, args: Record<string, unknown>, id = 'v5') => { const r = await executeTool(name, args, id); return { text: r.content[0]!.text as string, failed: !!r.isError } }
const reply = (said: Record<string, unknown>, chat_id = 't-v5') => call('reply', { chat_id, text: 'hi', ...said })
const fields = (t: SessionTool | undefined) => t && Object.keys((t.inputSchema as { properties: object }).properties)
const replyOf = (tools: SessionTool[]) => tools.find(t => t.name === 'reply')

beforeEach(() => {
  process.stderr.write = (() => true) as never
  posts = []
  spies = [
    spyOn(gateway, 'send').mockImplementation((async (_c: string, text: string) => { posts.push(text); return { id: `m${posts.length}` } }) as never),
    spyOn(gateway, 'getMessageUrl').mockImplementation(((c: string, m: string) => `https://x.test/${c}/${m}`) as never),
    spyOn(gateway, 'fetchChannel').mockImplementation((async (id: string) => ({ id, isThread: true, parentId: 'p' })) as never),
    spyOn(transport, 'has').mockReturnValue(true),
    setHydra({ operators: ['u1'], channels: { p: {} } }),
  ]
  session('v5', { itemsApi: true })
})
afterEach(() => {
  for (const s of spies) s.mockRestore()
  for (const id of [...registry.sessions.keys()]) registry.delete(id)
  for (const id of [...registry.threadToSession.keys()]) registry.deleteThread(id)
  threadRegistry.threads.clear(); killsInProgress.clear()
  delete process.env.HYDRA_V5_SESSIONS; delete (discord as { drawsChats?: boolean }).drawsChats
})

// Guards: the tools every session loads growing back past the size they were cut to.
test('reply, set_progress and hold together are at most 4,300 bytes, the checklist included', () => {
  const size = (ts: readonly unknown[]) => ts.reduce((n: number, t) => n + Buffer.byteLength(JSON.stringify(t)), 0)
  const hold = UNIVERSAL_TOOLS.find(t => t.name === 'hold')!
  expect(size([V5_TOOLS.reply, V5_TOOLS.set_progress, hold])).toBeLessThanOrEqual(4300)
  expect(size([withPreview(withPlan(V5_TOOLS.reply)), withPlan(V5_TOOLS.set_progress), hold])).toBeLessThanOrEqual(4300)
})

// Guards: a running session's tools changing when the daemon restarts with another list; a name matched in part; main told of fields nothing stores.
test('a session has the tools its launch had; HYDRA_V5_SESSIONS decides only the next launch, by name or for all', () => {
  const launches = (v: string | undefined) => { if (v === undefined) delete process.env.HYDRA_V5_SESSIONS; else process.env.HYDRA_V5_SESSIONS = v; return [launchesOnItemsApi('otter'), launchesOnItemsApi('ot')] }
  expect([undefined, '', ' , ', 'otter', 'x, ot', '*'].map(launches)).toEqual([[false, false], [false, false], [false, false], [true, false], [false, true], [true, true]])
  session('old')
  expect([fields(replyOf(getToolsForSession('old'))), fields(replyOf(getToolsForSession('v5')))]).toEqual([expect.arrayContaining(['progress']), expect.arrayContaining(['now', 'items'])])
  expect(fields(replyOf(getToolsForSession('v5')))).not.toContain('progress')
  const main = replyOf(getToolsForSession('main'))!
  expect(main.description).toBe(V5_TOOLS.main)
  expect(['now', 'items', 'progress'].filter(f => fields(main)!.includes(f) || (main.inputSchema as { required: string[] }).required.includes(f))).toEqual([])
  process.env.HYDRA_V5_SESSIONS = ''
  expect(fields(replyOf(getToolsForSession('v5')))).toContain('items')
})

// Guards: the checklist lost on the items API, or nested where its tool has no `progress`.
test('the checklist is beside items, and in `progress` only where the tool has one', () => {
  discord.drawsChats = true
  session('old')
  const plan = (id: string) => ['reply', 'set_progress'].map(n => { const p = (getToolsForSession(id).find(t => t.name === n)!.inputSchema as { properties: Record<string, { properties?: object }> }).properties; return ['plan' in p, 'plan' in (p.progress?.properties ?? {})] })
  expect([plan('v5'), plan('old')]).toEqual([[[true, false], [true, false]], [[false, true], [false, true]]])
})

// Guards: Codex, which lists its tools without asking the daemon, offered the other API than its session is on.
test('the static tool list follows HYDRA_V5_API', () => {
  expect([fields(replyOf(codexStaticTools(false, false, true)))!.includes('items'), fields(replyOf(codexStaticTools(false, false)))!.includes('items')]).toEqual([true, false])
  process.env.HYDRA_V5_API = '1'
  try { expect(fields(replyOf(codexStaticTools()))).toContain('items') } finally { delete process.env.HYDRA_V5_API }
})

test('a call speaks one API or the other, and an unknown argument is refused on both', () => {
  for (const tool of ['reply', 'set_progress']) {
    const at = tool === 'reply' ? { chat_id: 'c' } : {}
    expect(parseToolCall(tool, { ...at, now: null, items: [], plan: [] })).toMatchObject({ ok: true, call: { args: { now: null, items: [] } } })
    expect(parseToolCall(tool, { ...at, progress: null })).toMatchObject({ ok: true, call: { args: { progress: null } } })
    for (const both of [{ now: 'x' }, { items: [] }, { plan: [] }]) expect(parseToolCall(tool, { ...at, progress: null, ...both })).toMatchObject({ ok: false, error: expect.stringContaining('not both') })
    expect(parseToolCall(tool, { ...at, now: null, items: [], needs_you: [] })).toMatchObject({ ok: false, error: expect.stringContaining('"needs_you"') })
  }
})

// Guards: an ask with no link to the reply that states it; a bad item, or items that are no list, losing the post or the good ones.
test('a reply posts, then stores what it says, and tells the session what is open', async () => {
  const r = await reply({ now: 'testing', items: [{ key: 'Wire', on: 'you', ask: 'answer', text: 'Resend it?' }, { on: 'me' }, { key: 'Docs', on: 'me' }] })
  expect(r).toEqual({ failed: false, text: 'sent (id: m1)\nitem skipped: an item needs a key\nopen: Wire → the operator (answer) · Docs → me' })
  const info = registry.get('v5')!
  expect([info.now, sessionItemsOf(info)[0]!.on]).toMatchObject(['testing', { contextMsgId: 'm1', contextMsgUrl: 'https://x.test/t-v5/m1' }])
  const bad = await reply({ now: 7, items: 'Docs' })
  expect([bad.failed, posts.length, info.now]).toEqual([false, 2, 'testing'])
  expect(bad.text).toContain('items ignored'); expect(bad.text).toContain('now was not read')
  const idle = registry.get('v5')!; delete idle.now; await reply({ now: null, items: [{ key: 'Wire', on: 'done' }] })
  expect((await reply({ now: 7, items: [] })).text).not.toContain('you are idle')
  killsInProgress.add('v5')
  expect(await reply({ now: 'late', items: [] })).toEqual({ failed: false, text: 'sent (id: m5)\nprogress ignored: the session is being ended' })
})

test('a reply that leaves both out is asked for now and items, not for a `progress` its tool does not have', async () => {
  expect((await reply({})).text).toContain('items ignored: they must be a list')
})

// Guards: Home linking an ask to a message in someone else's conversation.
test('an ask sent in a reply elsewhere, or with set_progress, has no message to link to', async () => {
  spies.push(spyOn(slackRuntime, 'replyInConversation').mockImplementation((async (...a: unknown[]) => { (a.at(-1) as () => void)(); return 'posted' }) as never))
  const ask = (key: string) => ({ now: null, items: [{ key, on: 'you', text: 'Pay' }] })
  expect((await reply(ask('a'), 'slack:C0ABC:1793732224.093059')).text).toBe('posted\nopen: a → the operator (do)')
  await reply(ask('b'), 't-else')
  await call('set_progress', ask('c'))
  expect(sessionItemsOf(registry.get('v5')!).map(i => [i.key, 'contextMsgId' in i.on || 'contextMsgUrl' in i.on])).toEqual([['a', false], ['b', false], ['c', false]])
})

// Guards: a session idle on its own work told nothing, or nudged while it works or waits on the operator.
test('set_progress posts nothing, and an idle session with work on "me" and no ask open is told so', async () => {
  const say = async (now: string | null, ...items: unknown[]) => (await call('set_progress', { now, items })).text
  expect(await say(null)).toBe('set, nothing posted')
  expect(await say(null, { key: 'Docs', on: 'me' })).toMatch(/^set, nothing posted\nopen: Docs → me\nyou are idle.*\(Docs\)$/)
  expect(await say('writing')).not.toContain('idle')
  expect(await say(null, { key: 'Wire', on: 'you' })).not.toContain('idle')
  discord.drawsChats = true
  for (const bad of [{ now: 'new', items: {} }, { now: 7, items: [{ key: 'X', on: 'me' }] }]) expect(await call('set_progress', { ...bad, plan: [{ step: 'build', state: 'now' }] })).toMatchObject({ failed: true, text: expect.stringContaining('nothing was changed') })
  const info = registry.get('v5')!
  expect([posts, info.now, sessionItemsOf(info).map(i => i.key), threadRegistry.get(info.threadId)!.plan]).toEqual([[], undefined, ['Docs', 'Wire'], undefined])
})

test('a merge whose PR was pushed since it was asked says so in what is open', async () => {
  await reply({ now: null, items: [{ key: 'PR', on: 'you', ask: 'merge', url: PR }] })
  const item = () => sessionItemsOf(registry.get('v5')!)[0]!, askId = (item().on as { askId: string }).askId
  stampMergeSha(askId, 1, 'aaa', false, 1); stampMergeSha(askId, 1, 'bbb', true, 2)
  expect(isPushedSince(item())).toBe(true)
  expect((await reply({ now: null, items: [] })).text).toBe('sent (id: m2)\nopen: PR → the operator (merge) (pushed since)')
})

test('the checklist sent beside items is kept on the thread', async () => {
  discord.drawsChats = true
  await call('set_progress', { now: 'x', items: [], plan: [{ step: 'build', state: 'now' }] })
  expect(threadRegistry.get('t-v5')!.plan!.steps).toEqual([{ step: 'build', state: 'now' }])
  expect((await call('set_progress', { now: 'x', items: [], plan: 'x' })).text).toContain('plan not kept')
})

// Guards: an ask from before the switch left on Home for good, or gone without its session knowing.
test('the first write with items ends the old `progress`, and names what it asked and the items do not', async () => {
  const info = registry.get('v5')!
  const old = () => { info.progress = { inFlight: 'x', next: 'y', needsYou: ['Pay it?'], holder: 'me', at: Date.now(), overview: { at: 1, items: [{ key: 'Tax', move: 'file it', holder: 'you', seen: 1 }, { key: 'Wire', move: 'send it', holder: 'you', seen: 1 }] } } }
  const ended: unknown[] = [], off = on('session:progress-set', e => { ended.push([e.was?.next, e.info.progress]) }, 'test')
  old()
  expect((await reply({ now: null, items: 'x' })).text).not.toContain('cleared')
  const { text } = await reply({ now: null, items: [{ key: 'Wire', on: 'you', text: 'send it' }] })
  expect(text).toContain('"Tax: file it", "Pay it?". Send again')
  expect([info.progress, asksNow().map(a => a.text)]).toEqual([undefined, ['send it']])
  expect((await reply({ now: null, items: [] })).text).not.toContain('cleared')
  off(); expect(ended).toEqual([['y', undefined]])
  old()
  await reply({ progress: null })   // the mod's relay of a last message
  expect(info.progress).toBeDefined()
})

// Guards: what a session asked gone from Home for a list of which nothing was taken; `[]`, or real work in `now`, no longer ending it.
test('a list with nothing taken and no `now` leaves the old `progress`', async () => {
  const info = registry.get('v5')!
  const after = async (now: string | number | null, items: unknown[]) => { info.progress = { inFlight: 'x', next: 'y', needsYou: ['Pay it?'], holder: 'me', at: Date.now() }; const { text } = await reply({ now, items }); return [!!info.progress, text.includes('"Pay it?". Send again')] }
  expect([await after(null, [{ on: 'me' }]), await after(null, []), await after('testing', [{ on: 'me' }]), await after(null, [{ on: 'me' }, { key: 'Docs', on: 'me' }])]).toEqual([[true, false], [false, true], [false, true], [false, true]])
  expect([await after('   ', [{ on: 'me' }]), await after(7, [])]).toEqual([[true, false], [true, false]])
  info.now = 'testing'
  expect(await after(7, [{ on: 'me' }])).toEqual([true, false])
})

// Guards: an item left open by the items API hiding an overview item of its key with nobody told.
test('a session back on `progress` is told of its items that still stand', async () => {
  await reply({ now: null, items: [{ key: 'Wire', on: 'you', text: 'Pay' }, { key: 'Docs', on: 'me' }, { key: 'Old', on: 'me' }] })
  await reply({ now: null, items: [{ key: 'Old', on: 'done' }] })
  delete registry.get('v5')!.itemsApi
  const progress = { in_flight: 'a', next: 'b', needs_you: [], holder: 'me', overview: { items: [{ key: 'Wire', move: 'send it', holder: 'me' }] } }
  const stand = 'open items still stand from the items API (Wire, Docs) and take precedence over overview entries of the same key'
  for (const r of [await reply({ progress }), await call('set_progress', { progress })]) { expect(r.failed).toBe(false); expect(r.text).toContain(stand) }
  discord.drawsChats = true
  const { text } = await reply({ progress: { ...progress, next_url: 'ftp://x', plan: 'x' } })
  for (const note of ['next_url dropped', 'plan not kept', stand]) expect(text).toContain(note)
  await reply({ now: null, items: [{ key: 'Wire', on: 'done' }, { key: 'Docs', on: 'done' }] })
  expect((await reply({ progress })).text).not.toContain('still stand')
})

// Guards: a null taken for nothing sent, and its session asked for the `progress` it did not mean to send.
test('a null is answered in the words of the API it was sent on', async () => {
  session('old')
  for (const said of [{ items: null }, { plan: null }]) expect((await call('reply', { chat_id: 't-old', text: 'hi', ...said }, 'old')).text).toContain('items ignored: they must be a list')
  expect((await call('set_progress', { progress: null })).text).toContain('send { now, items } to change it')
  expect((await call('set_progress', { progress: null }, 'old')).text).toContain('send { in_flight, next, needs_you, holder } to change it')
})

// Guards: a script on either API refused, or a script's typo taken as said.
test('`hydra progress` takes now and items, a bare progress, or one under its name', async () => {
  const { token, hash } = issueSessionToken(), info = session('cli', { sessionTokenHash: hash })
  const send = (progress: unknown) => handleCLIRequest({ type: 'cli', command: 'progress', id: 'x', params: { sessionId: 'cli', progress }, caller: { token } } as never)
  const old = { in_flight: 'a', next: 'b', needs_you: [], holder: 'me' }
  expect(await send({ progress: old })).toMatchObject({ ok: true })
  expect(info.progress!.next).toBe('b')
  expect(await send({ ...old, next: 'c' })).toMatchObject({ ok: true })
  expect(info.progress!.next).toBe('c')
  expect(await send({ now: 'merging', items: [{ key: 'PR', on: 'me' }] })).toMatchObject({ ok: true, data: 'set, nothing posted\nopen: PR → me' })
  expect([info.now, info.progress]).toEqual(['merging', undefined])
  // Guards: what it was doing said for good, once it speaks by `progress` again.
  expect(await send({ ...old, plan: [] })).toMatchObject({ ok: true })
  expect([info.now, info.nowSeen, doingOf(info).inFlight]).toEqual([undefined, undefined, 'a'])
  expect(await send({ now: 'x', items: [], next: 'b' })).toMatchObject({ ok: false, error: expect.stringContaining('"next"') })
})
