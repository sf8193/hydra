// The operator's `Y<n> <words>` reaches the need's session only where no session owns the conversation, by the route a message written in that session's thread takes; no one else's does.
import { afterAll, afterEach, beforeAll, beforeEach, expect, spyOn, test } from 'bun:test'
import { gateway } from '../../infra/config.js'
import { registry, threadRegistry, type SessionInfo } from '../../sessions/registry.js'
import { needRecord, needByHandle, closeNeed } from '../../infra/need-state.js'
import { transport } from '../../sessions/bridge-transport.js'
import { _setHydraConfigForTesting } from '../../infra/hydra-config.js'
import type { HydraConfig } from '../../config/types.js'

let onMessage: (msg: any) => Promise<void>
const reacted: string[][] = []
const threads: any[][] = []
/** The thread a channel that opens threads starts for a message (unset: starting it fails, as before). */
let newThread: string | undefined
const typed: string[] = []
const endSeen: string[] = []
const spies: Array<{ mockRestore(): void }> = []
/** Which session each thread belongs to, and which sessions have no bridge. */
const owners: Record<string, string> = {}
const unplugged = new Set<string>()
const muted = new Set<string>()
/** The parent channel of each session thread (`ch` unless said), as the gateway reports it. */
const parents: Record<string, string> = {}

// The suite runs as the discord platform (CHAT_PLATFORM unset).
const config = (): HydraConfig => ({
  operator: 'op', connectors: {}, gateways: {}, slackApps: {}, specialists: {}, schedules: {}, rules: [],
  gateSettings: { discord: { off: false, ackReaction: '🔔' } },
  places: {},
  channels: { 'discord:ch': { threadReply: true, access: { mention: false, allow: 'anyone' } }, 'discord:main': { threadReply: false, access: { mention: false, allow: 'anyone' } }, 'discord:ch2': { threadReply: true, access: { mention: false, allow: 'anyone' } } },
  people: { op: { id: 'op', addresses: ['discord:op'], roles: [], name: 'op' } },
})

beforeAll(async () => {
  spies.push(spyOn(gateway, 'onMessage').mockImplementation(((cb: any) => { onMessage = cb }) as any))
  spies.push(spyOn(gateway, 'send').mockImplementation((async () => ({ id: 'x' })) as any))
  spies.push(spyOn(gateway, 'isMentioned').mockImplementation((async () => false) as any))
  spies.push(spyOn(gateway, 'typing').mockImplementation((async (c: string) => { typed.push(c) }) as any))
  spies.push(spyOn(gateway, 'react').mockImplementation((async (...a: any[]) => { reacted.push(a) }) as any))
  spies.push(spyOn(gateway, 'startThreadOnMessage').mockImplementation((async (...a: any[]) => { threads.push(a); if (newThread) return newThread; throw new Error('stop here') }) as any))
  spies.push(spyOn(threadRegistry, 'markEndSeen').mockImplementation(((id: string) => { endSeen.push(id); return false }) as any))
  spies.push(spyOn(gateway, 'fetchChannel').mockImplementation((async (id: string) => ({ id, isDM: false, isThread: true, parentId: parents[id] ?? 'ch' })) as any))
  spies.push(spyOn(registry, 'getByThread').mockImplementation(((id: string) => owners[id]) as any))
  spies.push(spyOn(transport, 'bridgeState').mockImplementation(((id: string) => ({ connected: !unplugged.has(id) })) as any))
  ;(await import('../../app/router.js')).bindRouter()
})
afterAll(() => { for (const s of spies) s.mockRestore() })
beforeEach(() => { reacted.length = 0; threads.length = 0; typed.length = 0; endSeen.length = 0; newThread = undefined; _setHydraConfigForTesting(config()) })
afterEach(() => { _setHydraConfigForTesting(undefined); threadRegistry.threads.clear() })

/** Where a message is written: a thread (of `ch`), the top level of a channel, or a DM. */
const origins: Record<string, { channelId: string; isThread: boolean; isDM: boolean; parentChannelId: string | null }> = {
  main: { channelId: 'main', isThread: false, isDM: false, parentChannelId: null },
  ch: { channelId: 'ch', isThread: false, isDM: false, parentChannelId: null },
  dm: { channelId: 'dm1', isThread: false, isDM: true, parentChannelId: null },
}
const say = async (authorId: string, content = 'hello there', thread = 'T1', settleMs = 30, attachments: any[] = []) => {
  const at = origins[thread] ?? { channelId: thread, isThread: true, isDM: false, parentChannelId: 'ch' }
  await onMessage({
    id: 'm1', ...at, authorId, authorUsername: authorId, content, isBot: false, attachments, createdAt: new Date(),
    effectiveThreadId: at.isThread ? thread : null, referenceMessageId: null, hasExistingThread: false, existingThreadId: null,
  }).catch(() => {})
  await new Promise(r => setTimeout(r, settleMs))   // a session thread's delivery is not awaited by the router
}

const session = (id: string, threadId: string, sessionType = 'thread_owner') => registry.set(id, { sessionId: id, tmuxName: id, threadId, topic: 't', createdAt: 1, lastActive: 1, listening: !muted.has(id), engine: 'claude', sessionType } as SessionInfo)
/** A need of `ask-s` (its thread `T-ask`), and another session `other-s` (its thread `T-other`); both have a bridge unless unplugged. */
const asked = () => {
  session('ask-s', 'T-ask'); session('other-s', 'T-other')
  owners['T-ask'] = 'ask-s'; owners['T-other'] = 'other-s'
  return needRecord(`router-${Date.now()}`, 'ask-s', 1, 'approve it')!.handle
}
const delivered: Array<{ to: string; m: any }> = []
const notes: string[] = [], noteTo: string[] = []
beforeAll(() => {
  spies.push(spyOn(transport, 'sendOrQueue').mockImplementation(((id: string, m: any) => { delivered.push({ to: id, m }); return true }) as any))
  spies.push(spyOn(gateway, 'send').mockImplementation((async (c: string, t: string) => { noteTo.push(c); notes.push(t); return { id: 'x' } }) as any))
})
afterEach(() => { delivered.length = 0; notes.length = 0; noteTo.length = 0; unplugged.clear(); muted.clear(); for (const k of Object.keys(parents)) delete parents[k]; for (const k of Object.keys(owners)) delete owners[k]; registry.delete('ask-s'); registry.delete('other-s'); registry.delete('guest-s') })
const gotWords = (to: string, words: string) => delivered.some(d => d.to === to && String(d.m.content).includes(words))

// Guards: the router not taking `Y<n> <words>`, taking it from anyone, or taking it where a session owns the conversation.
test('the operator writing `Y<n> <words>` where no session owns the conversation has it delivered to the need\'s session, as written in its own thread, ticked 📨', async () => {
  const n = asked()
  await say('op', `Y${n} yes, go ahead`)
  expect(reacted.some(r => r[2] === '📨')).toBe(true)
  expect(gotWords('ask-s', `[Y${n}: approve it]\nyes, go ahead`)).toBe(true)
  expect(delivered.some(d => d.to === 'main')).toBe(false)
  const d = delivered.find(x => x.to === 'ask-s')!
  expect(JSON.stringify(d.m.meta)).toContain('T-ask')                 // in its thread, as that thread's own message
})

test('in a session\'s own thread the message goes to that session, unchanged, whatever the handle', async () => {
  const n = asked()
  await say('op', `Y${n} yes, go ahead`, 'T-other')
  expect(gotWords('other-s', `Y${n} yes, go ahead`)).toBe(true)
  expect(gotWords('other-s', '[Y')).toBe(false)
  expect(delivered.some(d => d.to === 'ask-s')).toBe(false)
  expect(reacted.some(r => r[2] === '📨')).toBe(false)
})

test('in the need\'s own thread, the message goes to its session as written', async () => {
  const n = asked()
  await say('op', `Y${n} yes, go ahead`, 'T-ask')
  expect(gotWords('ask-s', `Y${n} yes, go ahead`)).toBe(true)
  expect(delivered.length).toBe(1)
})

test('where the need\'s session has no bridge, the reply goes where a message written in its thread would (main), not into a dead session', async () => {
  const n = asked()
  unplugged.add('ask-s')
  await say('op', `Y${n} yes, go ahead`)
  expect(delivered.some(d => d.to === 'ask-s')).toBe(false)
  expect(gotWords('main', 'yes, go ahead')).toBe(true)
  expect(typed.includes('T-ask') || reacted.some(r => r[0] === 'T-ask')).toBe(false)   // and nothing is typed or ticked in the dead session's thread
})

test('a session bound to this chat (bind_session) hears the message, as written: a handle is taken only where main would have heard it', async () => {
  const n = asked()
  session('hear-s', 'T-hear'); owners['T-hear'] = 'hear-s'
  ;(threadRegistry as any).threads.set('T-hear', { threadId: 'T-hear', hears: ['T1'], sessionHistory: [] })
  try {
    await say('op', `Y${n} yes, go ahead`)
    expect(gotWords('hear-s', `Y${n} yes, go ahead`)).toBe(true)
    expect(gotWords('hear-s', '[Y')).toBe(false)
    expect(delivered.some(d => d.to === 'ask-s')).toBe(false)
    expect(reacted.some(r => r[2] === '📨')).toBe(false)
    expect(notes).toEqual([])
  } finally { registry.delete('hear-s') }
})

test('written at the top level of a channel (one that opens threads, or not) or in a DM, it reaches the need\'s session, ticked 📨, with no thread opened and nothing dropped', async () => {
  const n = asked()
  for (const where of ['main', 'ch', 'dm']) {
    delivered.length = 0; reacted.length = 0
    await say('op', `Y${n} yes, go ahead`, where)
    expect(gotWords('ask-s', `[Y${n}: approve it]\nyes, go ahead`)).toBe(true)
    expect(delivered.length).toBe(1)
    expect(reacted.some(r => r[2] === '📨')).toBe(true)
    expect(threads.length).toBe(0)
  }
})

test('the re-dispatch is made in the session thread\'s own parent channel: a thread under another allowed channel is taken; under one this daemon does not act in, the message goes to main as written, with a note, and is never ticked 📨', async () => {
  const n = asked()
  parents['T-ask'] = 'ch2'
  await say('op', `Y${n} yes, go ahead`, 'main')
  expect(gotWords('ask-s', 'yes, go ahead')).toBe(true)
  delivered.length = 0; reacted.length = 0; notes.length = 0
  parents['T-ask'] = 'elsewhere'
  await say('op', `Y${n} yes, go ahead`, 'main')
  expect(delivered.map(d => d.to)).toEqual(['main'])
  expect(gotWords('main', `Y${n} yes, go ahead`)).toBe(true)
  expect(reacted.some(r => r[2] === '📨')).toBe(false)
  expect(notes.length).toBe(1)
})

test('a dead session\'s own thread is still that session\'s: a handle written there is not taken', async () => {
  const n = asked()
  session('dead-s', 'T-dead'); owners['T-dead'] = 'dead-s'; unplugged.add('dead-s')
  await say('op', `Y${n} yes, go ahead`, 'T-dead')
  expect(delivered.some(d => d.to === 'ask-s')).toBe(false)
  expect(gotWords('main', `Y${n} yes, go ahead`)).toBe(true)
  expect(reacted.some(r => r[2] === '📨')).toBe(false)
  registry.delete('dead-s')
})

test('where the need\'s session is muted, the reply is not taken (an untagged message in its thread is not heard): it goes to main as written, with a note', async () => {
  muted.add('ask-s')
  const n = asked()
  await say('op', `Y${n} yes, go ahead`)
  expect(reacted.some(r => r[2] === '📨')).toBe(false)
  expect(delivered.some(d => d.to === 'ask-s')).toBe(false)
  expect(gotWords('main', `Y${n} yes, go ahead`)).toBe(true)
  expect(notes.length).toBe(1); expect(notes[0]).toContain('muted')
})

test('a guest\'s need is not taken (a guest shares its host\'s thread, so the words would reach the host): the message goes to main as written, with a note, ticked nothing', async () => {
  asked()
  session('guest-s', 'T-ask', 'thread_guest')
  const n = needRecord(`router-guest-${Date.now()}`, 'guest-s', 1, 'approve it')!.handle
  await say('op', `Y${n} yes, go ahead`)
  expect(delivered.map(d => d.to)).toEqual(['main'])
  expect(gotWords('main', `Y${n} yes, go ahead`)).toBe(true)
  expect(reacted.some(r => r[2] === '📨')).toBe(false)
  expect(notes.length).toBe(1); expect(notes[0]).toContain('guest')
})

test('a thread a session has ever held is owned, killed or not: a handle written there is not taken', async () => {
  const n = asked()
  ;(threadRegistry as any).threads.set('T-gone', { threadId: 'T-gone', hears: [], sessionHistory: [] })   // no live session maps to it
  await say('op', `Y${n} yes, go ahead`, 'T-gone')
  expect(delivered.some(d => d.to === 'ask-s')).toBe(false)
  expect(gotWords('main', `Y${n} yes, go ahead`)).toBe(true)
  expect(reacted.some(r => r[2] === '📨')).toBe(false)
  expect(notes).toEqual([])
})

test('the note for a handle that is no need lands where the message itself lands: in the channel it was written in, or in the thread a channel that opens threads starts for it, never apart from it', async () => {
  asked()
  await say('op', 'Y99999 hello', 'main')
  expect(noteTo).toEqual(['main'])
  noteTo.length = 0; notes.length = 0; delivered.length = 0
  newThread = 'T-new'
  await say('op', 'Y99999 hello', 'ch')
  expect(noteTo).toEqual(['T-new']); expect(notes[0]).toContain('99999')
  expect(gotWords('main', 'Y99999 hello')).toBe(true)
})

test('a taken reply gets no 🔔, no typing indicator and no crash-seen mark in the need\'s thread: they belong to the operator\'s own message or nowhere', async () => {
  const n = asked()
  await say('op', `Y${n} yes, go ahead`, 'main')
  expect(gotWords('ask-s', 'yes, go ahead')).toBe(true)
  expect(reacted.filter(r => r[0] === 'T-ask')).toEqual([])
  expect(typed.includes('T-ask')).toBe(false)
  expect(endSeen.includes('T-ask')).toBe(false)
  expect(reacted.some(r => r[0] === 'main' && r[2] === '📨')).toBe(true)
  reacted.length = 0; typed.length = 0
  await say('op', 'plain words', 'T-ask')                             // a message written there is acknowledged as ever
  expect(typed.includes('T-ask')).toBe(true); expect(endSeen.includes('T-ask')).toBe(true)
})

test('a handle message with an attachment is not taken (its id would name a message the session cannot fetch): it goes to main with the attachment intact, with a note', async () => {
  const n = asked()
  await say('op', `Y${n} see this`, 'main', 30, [{ id: 'att1', name: 'a.png', contentType: 'image/png', size: 1 }])
  expect(delivered.map(d => d.to)).toEqual(['main'])
  expect(delivered[0]!.m.meta).toMatchObject({ attachment_count: '1', attachments: 'a.png (image/png, 0KB)' })
  expect(reacted.some(r => r[2] === '📨')).toBe(false)
  expect(notes.length).toBe(1); expect(notes[0]).toContain('attachment')
})

test('an unknown or closed handle swallows nothing: the message goes to main as written, with a one-line note', async () => {
  asked()
  await say('op', 'Y99999 hello')
  expect(gotWords('main', 'Y99999 hello')).toBe(true)
  expect(delivered.some(d => d.to === 'ask-s')).toBe(false)
  expect(notes.length).toBe(1)
  expect(notes[0]).not.toContain('\n')
})

test('another person writing `Y<n> <words>` reaches no session but the one it would have', async () => {
  const n = asked()
  await say('someone-else', `Y${n} yes, go ahead`)
  expect(reacted.some(r => r[2] === '📨')).toBe(false)
  expect(delivered.some(d => d.to === 'ask-s')).toBe(false)
})

// Guards: the change differing from its parent (the gateway drawing no needs) anywhere but the cases it means to. Each generated message is routed twice, with needs drawn and not.
test('fuzz against the parent: over generated messages the delivery is the same, except a handle the operator writes where no session owns the conversation', async () => {
  const drawn = gateway.homeDrawing
  const ids = { live: asked() }
  session('mute-s', 'T-mute'); owners['T-mute'] = 'mute-s'; muted.add('mute-s'); session('mute-s', 'T-mute')
  session('dead-s', 'T-dead'); owners['T-dead'] = 'dead-s'; unplugged.add('dead-s')
  session('guest-s', 'T-ask', 'thread_guest')
  ;(threadRegistry as any).threads.set('T-gone', { threadId: 'T-gone', hears: [], sessionHistory: [] })
  newThread = 'T-new'
  const need = (id: string, s: string) => needRecord(`fuzz-${id}-${Date.now()}`, s, 1, `act of ${s}`)!.handle
  const nMute = need('m', 'mute-s'), nDead = need('d', 'dead-s'), nGone = need('g', 'no-such'), nClosed = need('c', 'ask-s'), nGuest = need('u', 'guest-s')
  const closed = needByHandle(nClosed)!; closeNeed(closed.id, 2)
  let seed = 20260101
  const rnd = (n: number) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return (seed >> 8) % n }
  const pick = <T,>(xs: T[]): T => xs[rnd(xs.length)]!
  const handles = [ids.live, nMute, nDead, nGone, nClosed, nGuest, 99999, 0, 88888]
  const shapes: Array<(h: number) => string> = [h => `Y${h} yes`, h => `Y${h}`, h => `y${h} yes`, h => `Y${h}x yes`, h => `  Y${h}   two  words`, h => `Y${h}\nline two`, h => `Y${h}: no`, h => `ok Y${h} yes`, () => 'hello there', () => 'Yes please', h => `Y${h}0 yes`]
  const count = { same: 0, taken: 0, noted: 0 }
  const route = async (author: string, content: string, thread: string, on: boolean, attached: boolean) => {
    ;(gateway as any).homeDrawing = on ? drawn : undefined
    delivered.length = 0; notes.length = 0; noteTo.length = 0; reacted.length = 0; typed.length = 0; endSeen.length = 0
    await say(author, content, thread, 12, attached ? [{ id: 'att1', name: 'a.png', contentType: 'image/png', size: 1 }] : [])
    return { delivered: delivered.map(d => [d.to, String(d.m.content)]), reacted: reacted.map(r => r[2]), notes: [...notes], noteTo: [...noteTo], typed: [...typed], endSeen: [...endSeen] }
  }
  try {
    const runs = Number(process.env.FUZZ_N) || 300
    for (let i = 0; i < runs; i++) {
      const author = pick(['op', 'op', 'op', 'stranger']), thread = pick(['T1', 'T1', 'T-other', 'T-ask', 'T-mute', 'T-dead', 'T-gone', 'main', 'ch', 'dm']), h = pick(handles), attached = rnd(5) === 0
      const content = pick(shapes)(h)
      const parent = await route(author, content, thread, false, attached)
      const child = await route(author, content, thread, true, attached)
      const reply = /^\s*Y(\d+)\s+(\S[\s\S]*)$/.exec(content)
      const unowned = thread === 'T1' || thread in origins   // a thread with no session, the top level of a channel, a DM: a session's own thread (live, muted, dead or killed) is that session's
      if (author !== 'op' || !unowned || !reply) { expect(child).toEqual(parent); count.same++; continue }
      const n = Number(reply[1]), to = attached ? undefined : n === ids.live ? 'ask-s' : n === nDead ? 'main' : undefined
      if (to) {                                             // taken: the need's session hears it as written in its thread (main, as a message there would, if it has no bridge)
        expect(child.reacted).toContain('📨')
        expect(child.delivered.length).toBe(1)
        expect(child.delivered[0]![1]).toContain(`[Y${n}: act of`.replace('act of', n === nDead ? 'act of dead-s' : 'approve it'))
        expect(child.delivered[0]![0]).toBe(to)
        expect(child.typed.concat(child.endSeen).filter(c => c === 'T-ask' || c === 'T-dead')).toEqual([])   // nothing is typed or marked in the need's thread (the writer's own message may be, where it was written)
        expect(child.reacted).toEqual(['📨'])
        count.taken++
      } else {                                              // not taken: delivered exactly as before, with one note, except where the handle is no handle at all
        expect({ ...child, notes: [], noteTo: [] }).toEqual({ ...parent, notes: [], noteTo: [] })
        expect(child.notes.length).toBe(1)
        expect(child.noteTo).toEqual([thread === 'ch' ? 'T-new' : origins[thread]?.channelId ?? thread])   // the note lands where the message does
        count.noted++
      }
    }
  } finally { (gateway as any).homeDrawing = drawn }
  expect(count.same + count.taken + count.noted).toBe(Number(process.env.FUZZ_N) || 300)
  expect(count.same).toBeGreaterThan(50); expect(count.taken).toBeGreaterThan(3); expect(count.noted).toBeGreaterThan(3)
  if (process.env.FUZZ_COUNTS) process.stderr.write(`fuzz: ${JSON.stringify(count)}\n`)
}, 600_000)
