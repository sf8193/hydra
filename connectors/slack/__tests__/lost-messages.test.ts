import { describe, test, expect, afterEach } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { ConversationTable } from '../watch.js'
import { HEARD_KEEP } from '../cursors.js'
import { catchUp, MAX_CALLS_CAP, type RawMessage, type SlackApi } from '../catchup.js'
import type { ConversationConfig } from '../conversation-types.js'
import { BOT, SALES_BOT, oneListener, sharedChannel, view } from './slack-config.js'
import { LANDED, refused } from './outcomes.js'

// A message the live stream lost is found by the next complete pass, whatever was heard after it; one heard has no second effect when it is read again.
const CH = 'C0FOOD', DM = 'D0PERSON1', T0 = 1_793_000_000
const at = (s: number) => `${T0 + s}.000001`
const tag = `<@${BOT}> a cart please`
const dirs: string[] = []
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }) })

const PEOPLE = oneListener(CH, 'helper', '["role:people"]', '[people.ana]\naddresses = ["slack:UA"]\n')
const DMS = `${oneListener(CH)}[[rules]]\nplace = "slack:app-dm:default"\ntarget = "specialist:helper"\n`

function setup(toml = oneListener(CH), over: Partial<ConversationConfig> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'slack-lost-'))
  dirs.push(dir)
  const file = join(dir, 'w.json')
  const s = {
    file, now: (T0 + 1000) * 1000, down: false, sent: [] as string[], to: [] as string[], logs: [] as string[], alerts: [] as string[], reactions: [] as string[],
    slack: {} as Record<string, RawMessage[]>, calls: 0, refuseThreads: new Set<string>(), cfg: view(toml, { coalesceMs: 1, ...over }), w: undefined as unknown as ConversationTable,
  }
  const make = () => {
    const w = new ConversationTable({ now: () => s.now, file, log: l => s.logs.push(l), config: () => s.cfg, alert: t => s.alerts.push(t), deliver: async (t, m) => { if (s.down) return refused('down'); s.sent.push(m); s.to.push(t.to); return LANDED } })
    w.setSlackActions({ react: async (_c: string, ts: string, name: string) => { s.reactions.push(`${name} ${ts}`) } } as never)
    return w
  }
  s.w = make()
  const after = (m: RawMessage, oldest: string, inclusive?: boolean) => inclusive ? Number(m.ts) >= Number(oldest) : Number(m.ts) > Number(oldest)
  const replies = (c: string, root: string) => (s.slack[c] ?? []).filter(m => m.ts === root || m.thread_ts === root)
  const api: SlackApi = {
    async history(a) {
      s.calls++
      const all = (s.slack[a.channel] ?? []).filter(m => !m.thread_ts && after(m, a.oldest)).sort((x, y) => Number(y.ts) - Number(x.ts)).map(m => ({ ...m, reply_count: replies(a.channel, m.ts!).length - 1 }))
      const i = Number(a.cursor ?? 0)
      return { messages: all.slice(i, i + 200), ...(i + 200 < all.length && { next: String(i + 200) }) }
    },
    async replies(a) {
      s.calls++
      if (s.refuseThreads.has(a.ts)) throw new Error("the operator's Slack token was refused (token_revoked)")
      const [root, ...rest] = replies(a.channel, a.ts).sort((x, y) => Number(x.ts) - Number(y.ts))
      const some = rest.filter(m => after(m, a.oldest, a.inclusive)), i = Number(a.cursor ?? 0)
      return { messages: [...(root ? [root] : []), ...some.slice(i, i + 200)], ...(i + 200 < some.length && { next: String(i + 200) }) }
    },
  }
  return Object.assign(s, {
    /** Posted in Slack; `live` says whether the live stream brought it. */
    post(sec: number, text: string, o: { thread?: number; live?: boolean; user?: string; channel?: string } = {}) {
      const channel = o.channel ?? CH, m: RawMessage = { ts: at(sec), user: o.user ?? 'UA', text, ...(o.thread !== undefined && { thread_ts: at(o.thread) }) }
      ;(s.slack[channel] ??= []).push(m)
      return o.live === false ? undefined : s.w.handle({ channel, ts: m.ts!, user: m.user, text, ...(m.thread_ts && { threadTs: m.thread_ts }) })
    },
    async pass(deep = true, a: SlackApi = api) { const r = await catchUp(s.w, a, s.cfg, { deep, now: () => s.now, log: l => s.logs.push(l) }); await s.w.flush(); return r },
    async restart() { await s.w.flush(); s.w.close(); s.w = make() },
    heard: (text: string) => s.sent.filter(m => m.includes(text)).length,
    api,
  })
}

for (const restart of [false, true]) describe(`lost live, then something later heard${restart ? ', then a restart' : ''}`, () => {
  test('a thread reply, with the later message in another thread, and with it in the same one', async () => {
    const s = setup()
    s.post(0, tag); s.post(1, tag)
    await s.w.flush(); await s.pass()
    s.post(10, 'lost reply', { thread: 0, live: false })
    s.post(20, 'later, elsewhere', { thread: 1 }); s.post(21, 'later, here', { thread: 0 })
    if (restart) await s.restart()
    expect((await s.pass()).acceptedTs).toEqual([at(10)])
    await s.pass()
    expect([s.heard('lost reply'), s.heard('later, elsewhere'), s.heard('later, here')]).toEqual([1, 1, 1])
  })

  test('a top-level tag', async () => {
    const s = setup()
    s.post(0, 'chat')
    await s.pass()
    s.post(10, `${tag} lost tag`, { live: false }); s.post(20, 'later chat')
    if (restart) await s.restart()
    expect((await s.pass()).acceptedTs).toEqual([at(10)])
    await s.pass()
    expect(s.heard('lost tag')).toBe(1)
  })

  test('a DM, the first one sent included', async () => {
    const s = setup(DMS)
    s.post(10, 'first dm, lost', { channel: DM, live: false }); s.post(20, 'second dm', { channel: DM })
    if (restart) await s.restart()
    await s.pass(); await s.pass()
    expect([s.heard('first dm, lost'), s.heard('second dm')]).toEqual([1, 1])
  })

  test('a reply in a bound thread of a channel no rule names', async () => {
    const s = setup(), c = 'C0ELSE'
    s.post(0, 'root', { channel: c, live: false })
    s.w.bind(c, at(0), 'helper', 'tool')
    s.post(1010, 'lost there', { channel: c, thread: 0, live: false }); s.post(1020, 'heard there', { channel: c, thread: 0 })
    if (restart) await s.restart()
    await s.pass(); await s.pass()
    expect([s.heard('lost there'), s.heard('heard there'), s.heard('root')]).toEqual([1, 1, 0])
  })
})

test('a pass that is not deep reads the channel and not its threads: a reply lost before it is still found by the next deep one', async () => {
  const s = setup()
  s.post(0, tag); await s.w.flush(); await s.pass()
  s.post(10, 'lost reply', { thread: 0, live: false }); s.post(20, 'later chat')
  await s.pass(false)
  expect(s.w.channelCursor(CH)).toBe(at(10))   // READ_LAG_S short of the newest
  await s.pass()
  expect(s.heard('lost reply')).toBe(1)
})

test("one cursor for every thread would lose this: a thread the operator's refused token skipped, in a pass that is complete all the same", async () => {
  const s = setup()
  s.post(0, tag); s.post(1, tag); await s.w.flush(); await s.pass()
  s.post(10, 'lost reply', { thread: 0, live: false }); s.post(20, 'later', { thread: 1 })
  s.refuseThreads.add(at(0))
  expect((await s.pass()).complete).toBe(true)
  s.refuseThreads.clear()
  await s.pass()
  expect(s.heard('lost reply')).toBe(1)
})

test('a message posted while a pass runs, once its channel was read, is found by the next', async () => {
  const s = setup()
  s.post(0, tag); await s.w.flush(); await s.pass()
  // What lands just after Slack answered a read, once for each kind of read.
  const then = (fn: () => void) => { let ran = false; return () => { if (!ran) { ran = true; fn() } } }
  const afterHistory = then(() => { s.post(30, `${tag} top lost`, { live: false }); s.post(60, 'heard meanwhile') })
  const afterReplies = then(() => { s.post(70, 'reply lost', { thread: 0, live: false }); s.post(100, 'heard too', { thread: 0 }) })
  const late: SlackApi = {
    history: async a => { const r = await s.api.history(a); afterHistory(); return r },
    replies: async a => { const r = await s.api.replies(a); afterReplies(); return r },
  }
  await s.pass(true, late)
  expect([s.heard('top lost'), s.heard('reply lost')]).toEqual([0, 0])
  await s.pass()
  expect([s.heard('top lost'), s.heard('reply lost')]).toEqual([1, 1])
})

test("history a few seconds behind the live feed: what it does not show yet is found by the next pass, though a later message was heard", async () => {
  const s = setup()
  s.post(0, tag); await s.w.flush(); await s.pass()
  s.post(100, `${tag} top lost`, { live: false }); s.post(101, 'reply lost', { thread: 0, live: false }); s.post(108, 'heard'); s.post(109, 'heard too', { thread: 0 })
  const shown = s.slack[CH]
  s.slack[CH] = shown.slice(0, 1)
  await s.pass()
  s.slack[CH] = shown
  await s.pass(); await s.pass()
  expect(['top lost', 'reply lost', 'heard too'].map(s.heard)).toEqual([1, 1, 1])
})

describe('a second reading of what was heard has no second effect, across a restart too', () => {
  const quiet = async (s: ReturnType<typeof setup>) => {
    await s.w.flush()
    const effects = () => ({ sent: s.sent.length, reactions: s.reactions.length, alerts: s.alerts.length, dropped: s.w.stats().dropped, refused: s.w.stats().refused, unrouted: s.w.stats().unrouted, said: s.logs.filter(l => !l.includes('catch-up')).length })
    for (const restart of [false, true]) {
      if (restart) await s.restart()
      const before = effects(), r = await s.pass()
      expect(r).toMatchObject({ complete: true, accepted: 0 })
      expect(r.handled).toBeGreaterThan(0)
      expect(effects()).toEqual(before)
    }
  }
  /** The table as a pass that never finishes leaves it: no cursor moves, so every reading brings all of it back. */
  const stuck = (s: ReturnType<typeof setup>) => { const pass = s.pass; s.pass = async () => { Object.assign(s.w, { channelRead() {}, threadRead() {}, passDone() {} }); return pass() } }
  const cases: [string, string | undefined, Partial<ConversationConfig>, (s: ReturnType<typeof setup>) => void, string[]][] = [
    ['delivered (a tag and a follow-up)', undefined, {}, s => { s.post(1, tag); s.post(2, 'more', { thread: 1 }) }, ['mention', 'follow-up']],
    ['refused', PEOPLE, {}, s => { s.post(1, tag, { user: 'USTRANGER' }) }, ['refused']],
    ['chatter no one hears', undefined, {}, s => { s.post(1, 'just talking') }, ['ignored']],
    ['dropped by the tag cap', undefined, { maxMentionsPer10Min: 1 }, s => { s.post(1, tag); s.post(2, tag) }, ['mention', 'ignored']],
    ['dropped by a full table', undefined, { maxConversations: 1 }, s => { s.post(1, tag); s.post(2, tag) }, ['mention', 'ignored']],
    ["the bot's own post", undefined, {}, s => { s.post(1, 'a scheduled post', { user: BOT }) }, ['subscribed']],
    ['a DM', DMS, {}, s => { s.post(1, 'hello', { channel: DM }) }, ['dm']],
  ]
  for (const [name, toml, over, act, want] of cases) test(name, async () => {
    const s = setup(toml, over), got: unknown[] = []
    s.post(0, 'first')
    const post = s.post.bind(s)
    s.post = ((...a: Parameters<typeof post>) => { const o = post(...a); got.push(o); return o }) as typeof post
    act(s)
    expect(got).toEqual(want)
    stuck(s)
    s.now += 11 * 60_000   // past the tag cap's window: a second look would let it through
    await quiet(s)
  })

  test('chatter heard before a tag opened its thread is not delivered to the conversation; nor is lost chatter', async () => {
    const s = setup()
    s.post(0, 'first'); await s.pass()
    s.post(1, 'chatter root'); s.post(2, 'chatter reply', { thread: 1 }); s.post(3, 'lost chatter', { thread: 1, live: false }); s.post(4, tag, { thread: 1 })
    await s.pass(); await s.pass()
    expect(s.sent).toHaveLength(1)
    expect(s.sent[0]).toContain('a cart please')
  })

  test('a reply heard after a lost tag, and passed over for want of a conversation, is delivered once the tag is found', async () => {
    const s = setup()
    s.post(0, 'first'); await s.pass()
    s.post(1, 'root'); s.post(2, tag, { thread: 1, live: false })
    expect(s.post(3, 'and a follow-up', { thread: 1 })).toBe('ignored')
    await s.pass(); await s.pass()
    expect([s.heard('a cart please'), s.heard('and a follow-up'), s.heard('root')]).toEqual([1, 1, 0])
  })

  test('a lost tag found after a later one opened the thread brings the replies between them', async () => {
    const s = setup()
    s.post(0, 'first'); await s.pass()
    s.post(1, 'root'); s.post(2, 'before both', { thread: 1 }); s.post(3, `${tag} one`, { thread: 1, live: false })
    s.post(4, 'between, heard', { thread: 1 }); s.post(5, 'between, lost', { thread: 1, live: false }); s.post(6, `${tag} two`, { thread: 1 })
    await s.pass(); await s.pass()
    expect(['before both', 'please one', 'between, heard', 'between, lost', 'please two'].map(s.heard)).toEqual([0, 1, 1, 1, 1])
  })

  test('one still owed is delivered by its replay, once, and is not counted as missed', async () => {
    const s = setup()
    s.post(0, 'first'); s.down = true
    s.post(1, tag); await s.w.flush()
    s.down = false
    expect((await s.pass()).accepted).toBe(0)
    await s.pass()
    expect(s.heard('a cart please')).toBe(1)
  })

  test('nothing from before a bind is read back, though the channel cursor is older', async () => {
    const s = setup(oneListener(CH))
    s.post(0, 'first'); await s.pass()
    s.post(1, 'root'); s.post(2, 'heard before the bind', { thread: 1 }); s.post(3, 'lost before the bind', { thread: 1, live: false })
    s.post(4, `${tag} lost tag before the bind`, { thread: 1, live: false })
    s.w.bind(CH, at(1), 'helper', 'tool')
    s.post(1005, 'lost after it', { thread: 1, live: false })
    await s.pass(); await s.pass()
    expect([s.heard('lost after it'), s.heard('before the bind'), s.heard('root')]).toEqual([1, 0, 0])
  })
})

describe('what a pass costs, and what stays quiet', () => {
  test('a channel quiet but for a long thread no one watches: read once, then only its end, however long it is', async () => {
    const s = setup()
    s.post(0, 'first'); await s.pass(); s.post(100, 'daily thread')
    const cost = async () => { const before = s.calls, r = await s.pass(); expect(r.complete).toBe(true); return s.calls - before }
    for (let n = 0; n < 3; n++) {
      for (let i = 0; i < 1000; i++) s.slack[CH].push({ ts: at(200 + n * 1000 + i), thread_ts: at(100), user: 'UA', text: 'chat' })
      expect(await cost()).toBeLessThanOrEqual(8)
    }
    expect(await cost()).toBeLessThanOrEqual(2)
    s.post(4000, `${tag} lost in it`, { thread: 100, live: false })
    await s.pass()
    expect(s.heard('lost in it')).toBe(1)
  })

  test('an unwatched thread too long for one pass is finished by the next ones', async () => {
    const s = setup()
    s.post(0, 'first'); await s.pass(); s.post(100, 'daily thread')
    for (let i = 0; i < 20_000; i++) s.slack[CH].push({ ts: at(200 + i), thread_ts: at(100), user: 'UA', text: 'chat' })
    s.post(30_000, `${tag} at its end`, { thread: 100, live: false })
    const passes = []
    for (let i = 0; i < 3; i++) passes.push((await s.pass()).complete)
    expect(passes).toEqual([false, true, true])
    expect(s.heard('at its end')).toBe(1)
  })

  test('a channel the bot cannot read says nothing when its list of heard messages is full, until it can be read', async () => {
    const s = setup(), c = 'C0ELSE'
    const shut: SlackApi = { ...s.api, history: async a => { if (a.channel === c) throw new Error('not_in_channel'); return s.api.history(a) } }
    s.post(0, tag, { channel: c })
    for (let i = 0; i < HEARD_KEEP + 10; i++) s.w.handle({ channel: c, ts: at(10 + i), user: 'UA', text: 'busy' })
    await s.pass(true, shut)
    expect(s.w.stats().dropped).toEqual({})
    await s.pass()   // the bot was invited: now there is something it will not find
    expect(s.w.stats().dropped).toEqual({ 'catch-up-gap': 1 })
  })

  test("a quiet DM that ends with the bot's own message goes on from now, not from that message on every pass", async () => {
    const s = setup(DMS)
    s.post(0, 'hello', { channel: DM }); s.post(20, 'an answer', { channel: DM, user: BOT })
    await s.w.flush(); await s.pass(); s.now += 600_000; await s.pass()
    expect(Number(s.w.channelCursor(DM))).toBe(s.now / 1000 - 10)
  })

  test('many watched threads and many DMs in one pass still finish', async () => {
    const s = setup(DMS, { maxConversations: 1000, maxMentionsPer10Min: 1000 })
    for (let i = 0; i < 300; i++) s.post(i, tag)
    for (let i = 0; i < 150; i++) s.post(400 + i, 'hi', { channel: `D0P${i}` })
    await s.w.flush()
    expect((await s.pass()).complete).toBe(true)
  })
})

test('a tag lost before the one that opened its thread is found, though a pass that skipped the channel read the thread', async () => {
  const s = setup(`${DMS}[[rules]]\napp = "app:default"\ntarget = "specialist:helper"\n`), c = 'C0ELSE', at1 = { channel: c, thread: 1020, user: 'UOP' }
  s.post(0, tag, { channel: c, user: 'UOP' }); await s.w.flush(); await s.pass()
  s.post(1020, 'root', { channel: c, user: 'UOP' }); s.post(1021, `${tag} one lost`, { ...at1, live: false }); s.post(1040, `${tag} two`, at1)
  // What a pass short of calls does: the channel waits for the next one, and the watched thread is read.
  const tagged = s.w.taggedChannels.bind(s.w)
  s.w.taggedChannels = () => []
  await s.pass()
  s.w.taggedChannels = tagged
  await s.pass()
  expect([s.heard('one lost'), s.heard('please two')]).toEqual([1, 1])
})

test('a DM dropped by a full table is not delivered once there is room', async () => {
  const s = setup(DMS, { maxConversations: 1 })
  s.post(0, tag)
  expect(s.post(1, 'dropped dm', { channel: DM })).toBe('ignored')
  await s.w.flush(); await s.pass()
  s.cfg = view(DMS, { coalesceMs: 1 })
  s.post(20, 'later dm', { channel: DM })
  await s.restart(); await s.pass()
  expect([s.heard('dropped dm'), s.heard('later dm')]).toEqual([0, 1])
})

test('a DM refused, then its sender admitted: only what they send from then on is delivered', async () => {
  const dms = (people: string) => `${oneListener(CH, 'helper', '["role:people"]', people)}[[rules]]\nplace = "slack:app-dm:default"\ntarget = "specialist:helper"\n`
  const s = setup(dms(''))
  expect(s.post(1, 'refused dm', { channel: DM })).toBe('refused')
  await s.pass()
  s.cfg = view(dms('[people.ana]\naddresses = ["slack:UA"]\n'), { coalesceMs: 1 })
  s.post(20, 'admitted dm', { channel: DM })
  await s.restart(); await s.pass()
  expect([s.heard('refused dm'), s.heard('admitted dm')]).toEqual([0, 1])
})

test('lost while the very first pass of a channel runs, with a live message after it: found by the next', async () => {
  const other = 'C0OTHER'
  const s = setup(`${oneListener(CH)}[[rules]]\nplace = "slack:${other}"\ntarget = "specialist:helper"\n`)
  s.now = T0 * 1000
  s.post(0, 'chat', { channel: other })
  await s.pass(true, { ...s.api, history: async a => { if (a.channel === other && !s.slack[CH]) { s.post(1, `${tag} top lost`, { live: false }); s.post(2, 'heard') } return s.api.history(a) } })
  await s.pass()
  expect(s.heard('top lost')).toBe(1)
})

test("one app's pass forgets nothing another app's pass may still bring back", () => {
  const s = setup()
  s.w.handle({ channel: CH, ts: at(1), user: 'UA', text: 'chat' })
  s.w.channelRead(CH, at(50))
  s.w.passDone('sales')
  expect(s.w.wasHeard(CH, at(1))).toBe(true)
  s.w.passDone()
  expect(s.w.wasHeard(CH, at(1))).toBe(false)
})

test("nor does it drop the cursor of a channel only the other app reads", () => {
  const s = setup(), cfgs: Record<string, ConversationConfig> = { default: view(oneListener(CH)), sales: view(sharedChannel('C0SALES'), { app: 'sales', botUserId: SALES_BOT }) }
  s.w = new ConversationTable({ now: () => s.now, file: s.file, log: () => {}, config: app => cfgs[app ?? 'default'], deliver: async () => LANDED })
  s.w.channelRead('C0SALES', at(1), 'sales')
  s.w.passDone()
  expect(s.w.channelCursor('C0SALES', 'sales')).toBe(at(1))
})

test("with the operator's token too, a reply passed over after a lost tag is delivered once the tag is found", async () => {
  const c = 'C0ELSE'
  const s = setup(`${oneListener(CH).replace('bot_token_env', 'operator_token_env = "OP_TOKEN"\nbot_token_env')}[[rules]]\napp = "app:default"\ntarget = "specialist:helper"\n`)
  s.post(0, tag, { user: 'UOP', channel: c }); await s.w.flush(); await s.pass()
  s.post(1020, 'root', { user: 'UOP', channel: c }); s.post(1021, `${tag} tag lost`, { user: 'UOP', channel: c, thread: 1020, live: false })
  expect(s.post(1022, 'the follow-up', { user: 'UOP', channel: c, thread: 1020 })).toBe('ignored')
  await s.pass(); await s.pass()
  expect([s.heard('tag lost'), s.heard('the follow-up')]).toEqual([1, 1])
})

describe('a message that came to nothing where catch-up does not read now is not taken as handled', () => {
  const ALL = (place: string) => `${oneListener(place)}[places."slack:${place}"]\nmessages = "all"\n`
  const named = (known: boolean) => view(ALL('#food'), { coalesceMs: 1, names: known ? { [CH]: 'food' } : {} })

  for (const taggedBefore of [false, true]) test(`a channel named by #name, its name not read yet${taggedBefore ? ', where the bot was tagged before' : ''}`, async () => {
    const s = setup()
    s.cfg = named(true)
    s.post(0, taggedBefore ? tag : 'first'); await s.w.flush(); await s.pass()
    s.cfg = named(false)
    expect(s.post(100, 'while the name was unread')).toBe('ignored')
    if (!taggedBefore) await s.pass()   // the names still can't be read: the channel keeps its cursor
    s.cfg = named(true)
    await s.pass(); await s.pass()
    expect(s.heard('while the name was unread')).toBe(1)
  })

  test("the bot's own DM, while whose DM it is could not be read", async () => {
    const toml = DMS.replace('bot_token_env', 'operator_token_env = "OP_TOKEN"\nbot_token_env'), s = setup()
    const dms = (known: boolean) => view(toml, { coalesceMs: 1, dms: known ? { [DM]: 'bot' } : {} })
    s.cfg = dms(true)
    s.post(0, 'first dm', { channel: DM }); await s.pass()
    s.w.unwatch(DM, s.w.list()[0].threadTs)
    s.cfg = dms(false)
    s.now += 600_000
    expect(s.post(1100, 'dm meanwhile', { channel: DM })).toBe('ignored')
    s.cfg = dms(true)
    await s.pass(); await s.pass()
    expect(s.heard('dm meanwhile')).toBe(1)
  })

  test('a channel taken out of hydra.toml: nothing there is kept, and nothing is said', async () => {
    const s = setup(ALL(CH))
    s.post(0, 'first'); await s.pass()
    s.w.unwatch(CH, at(0))
    s.cfg = view(ALL('C0OTHER'), { coalesceMs: 1 })
    for (let i = 1; i <= HEARD_KEEP + 10; i++) s.w.handle({ channel: CH, ts: at(i), user: 'UA', text: 'chat' })
    await s.pass(); await s.w.flush()
    expect([s.w.stats().dropped, s.alerts]).toEqual([{}, []])
    expect(JSON.parse(readFileSync(s.file, 'utf8')).heard[CH]?.ts ?? []).not.toContain(at(10))
  })
})

test('a channel put back in hydra.toml is read from then on: what was posted there meanwhile is not delivered', async () => {
  const all = (c: string) => view(`${oneListener(c)}[places."slack:${c}"]\nmessages = "all"\n`, { coalesceMs: 1 }), s = setup()
  s.cfg = all(CH); s.post(0, 'first'); await s.pass()
  s.cfg = all('C0OTHER'); s.now += 600_000; await s.pass()
  for (let i = 0; i < 40; i++) { s.now += 600_000; s.post(1700 + i * 600, 'while it was out', { live: i % 2 === 0 }); await s.pass() }
  s.cfg = all(CH); s.now += 600_000; await s.pass()
  s.now += 600_000; s.post(s.now / 1000 - T0 - 60, 'lost once back', { live: false }); await s.pass(); await s.pass()
  expect([s.heard('while it was out'), s.heard('lost once back')]).toEqual([0, 1])
})

test('a tag turned away with a 🚫 in a channel whose name is not known, while another name is unresolved, is not delivered later', async () => {
  const s = setup(`${oneListener('#typo')}[[rules]]\napp = "app:default"\ntarget = "specialist:helper"\n`, { maxMentionsPer10Min: 1 }), c = 'C0ELSE'
  s.post(0, tag, { channel: c }); await s.w.flush()
  expect(s.post(20, `${tag} turned away`, { channel: c })).toBe('ignored')
  s.now += 11 * 60_000
  await s.pass(); await s.pass()
  expect([s.heard('turned away'), s.w.stats().dropped]).toEqual([0, { 'tag-cap': 1 }])
})

describe('a tag found late, in a thread a session has bound since', () => {
  const SESSION = '1234567890123456789'
  const bound = async (before?: (s: ReturnType<typeof setup>) => void) => {
    const s = setup()
    s.post(0, 'first'); await s.pass()
    s.post(10, `${tag} one`); s.post(20, `${tag} lost early`, { thread: 10, live: false }); await s.w.flush()
    before?.(s)
    s.now = (T0 + 1100) * 1000
    s.w.bind(CH, at(10), SESSION, 'tool')
    s.post(1200, 'later', { thread: 10 }); await s.w.flush()
    return s
  }
  const holder = (s: ReturnType<typeof setup>) => s.w.get(CH, at(10))!.specialist

  for (const restart of [false, true]) test(`posted before the bind: the session keeps the thread and gets the tag${restart ? ', across a restart' : ''}`, async () => {
    const s = await bound()
    if (restart) await s.restart()
    await s.pass()
    expect(holder(s)).toBe(SESSION)
    expect(s.to[s.sent.findIndex(m => m.includes('lost early'))]).toBe(SESSION)
    expect([s.heard('lost early'), s.alerts.length]).toEqual([1, 0])
  })

  test('the session binding again what it already holds counts from the later bind', async () => {
    const s = await bound(s => { s.now = (T0 + 15) * 1000; s.w.bind(CH, at(10), SESSION, 'tool') })
    await s.pass()
    expect(holder(s)).toBe(SESSION)
  })

  test('posted after the bind: whoever answers there takes the thread, as with one heard live', async () => {
    const s = await bound()
    s.post(1300, `${tag} lost since`, { thread: 10, live: false })
    await s.pass()
    expect(holder(s)).not.toBe(SESSION)
  })

  test('a store that does not say when it was bound: a tag from after the conversation was opened still takes it', async () => {
    const s = await bound()
    await s.w.flush(); s.w.close()
    const store = JSON.parse(readFileSync(s.file, 'utf8'))
    for (const e of store.entries) { expect(e.boundAt).toBe((T0 + 1100) * 1000); delete e.boundAt; e.createdAt = (T0 + 10) * 1000 }
    writeFileSync(s.file, JSON.stringify(store))
    s.w = new ConversationTable({ now: () => s.now, file: s.file, log: () => {}, config: () => s.cfg, deliver: async () => LANDED })
    await s.pass()
    expect(holder(s)).not.toBe(SESSION)
  })
})

describe('two apps in one channel', () => {
  function two(ruled = CH) {
    const s = setup(sharedChannel(ruled)), ids = { default: { botUserId: BOT }, sales: { botUserId: SALES_BOT } }, apps = ['default', 'sales']
    const cfgs = Object.fromEntries(apps.map(app => [app, view(sharedChannel(ruled), { coalesceMs: 1, app, botUserId: ids[app as 'sales'].botUserId, identities: ids, heardBy: () => apps, connected: () => apps })]))
    s.w = new ConversationTable({ now: () => s.now, file: s.file, log: () => {}, config: app => cfgs[app ?? 'default'], deliver: async (t, m) => { s.sent.push(m); s.to.push(t.to); return LANDED } })
    return Object.assign(s, {
      both(sec: number, text: string, o: { thread?: number; live?: boolean } = {}) {
        s.post(sec, text, { ...o, live: false })
        if (o.live !== false) { s.now = (T0 + sec) * 1000; for (const app of apps) s.w.handle({ app, channel: CH, ts: at(sec), user: 'UA', text, ...(o.thread !== undefined && { threadTs: at(o.thread) }) }) }
      },
      async passes() { s.now += 600_000; for (const app of apps) await catchUp(s.w.forApp(app), s.api, cfgs[app], { deep: true, now: () => s.now, log: () => {} }); await s.w.flush() },
    })
  }

  test('a reply the first app already took is not delivered again through the second', async () => {
    const s = two()
    s.both(0, 'first'); await s.passes()
    s.both(10, `<@${BOT}> for the first`); s.both(11, `<@${SALES_BOT}> tag lost`, { thread: 10, live: false }); s.both(12, 'reply after it', { thread: 10 })
    await s.w.flush()
    await s.passes(); await s.passes()
    expect([s.heard('tag lost'), s.heard('reply after it')]).toEqual([1, 1])
  })

  test('nor in a thread both hold, in a channel no rule names, once the second is the more active there', async () => {
    const s = two('C0ELSE')
    s.now = T0 * 1000
    s.post(0, 'root', { live: false })
    s.w.bind(CH, at(0), 'crm', 'cli', 'default'); s.w.bind(CH, at(0), 'deals', 'cli', 'sales')
    s.both(12, 'for the first', { thread: 0 }); s.both(15, `<@${SALES_BOT}> for the second`, { thread: 0 })
    await s.w.flush()
    await s.passes(); await s.passes()
    expect([s.heard('for the first'), s.heard('for the second')]).toEqual([1, 1])
  })
})

describe('when there is too much', () => {
  test('a pass that reads more than the list of heard messages holds loses none of it', async () => {
    const s = setup(undefined, { maxMentionsPer10Min: 100 }), threads = 45, each = 120   // many short threads: a long owed list is slow to keep in order
    for (let t = 0; t < threads; t++) s.post(t, tag)
    await s.w.flush(); await s.pass()
    for (let t = 0; t < threads; t++) for (let i = 0; i < each; i++) s.post(100 + i * threads + t, `r${t}-${i}.`, { thread: t, live: false })
    for (let p = 0; p < 3; p++) expect((await s.pass()).complete).toBe(true)
    const got = new Set(s.sent.join('\n').match(/r\d+-\d+\./g)).size
    expect([got, s.w.stats().dropped]).toEqual([threads * each, {}])
  })

  test('a full list of heard messages delivers nothing twice, and says what is no longer looked for', async () => {
    const s = setup()
    s.post(0, 'first')
    s.post(1, tag)
    await s.w.flush()
    s.w.unwatch(CH, at(1))   // its own record of what was delivered goes with it
    for (let i = 0; i < HEARD_KEEP; i++) s.w.handle({ channel: CH, ts: at(10 + i), user: 'UA', text: 'busy' })
    expect((await s.pass(true, { ...s.api, history: async () => { throw new Error('ratelimited') } })).complete).toBe(false)
    expect(s.w.stats().dropped['catch-up-gap']).toBe(1)
    expect(s.alerts.join()).toContain(`so much was heard in ${CH} since catch-up last read it`)
    await s.restart()
    await s.pass()
    expect(s.heard('a cart please')).toBe(1)
  })

  test(`a channel whose window needs more than ${MAX_CALLS_CAP} calls goes forward pass by pass, and holds up neither another channel nor a watched thread`, async () => {
    const other = 'C0OTHER'
    const s = setup(`${oneListener(CH)}[[rules]]\nplace = "slack:${other}"\ntarget = "specialist:helper"\n`)
    s.post(0, 'first'); s.post(0, tag, { channel: other }); await s.w.flush(); await s.pass()
    for (let i = 1; i <= 900; i++) { s.post(i, 'chat', { live: false }); s.post(2000 + i, i === 890 ? `${tag} lost deep` : 'reply', { thread: i, live: false }) }
    s.post(50, 'lost elsewhere', { channel: other, thread: 0, live: false }); s.post(60, `${tag} lost top`, { channel: other, live: false })
    const cursors: number[] = []
    let passes = 0, r
    do { r = await s.pass(); passes++; cursors.push(Number(s.w.channelCursor(CH))); if (passes === 1) expect([s.heard('lost elsewhere'), s.heard('lost top')]).toEqual([1, 1]) } while (!r.complete && passes < 9)
    expect(r.complete).toBe(true)
    expect(passes).toBeGreaterThan(1)
    for (let i = 1; i < cursors.length; i++) expect(cursors[i]).toBeGreaterThan(cursors[i - 1])
    expect(s.heard('lost deep')).toBe(1)
  })

  test('a watched thread with more than a pass reads of it goes on from where the last one stopped', async () => {
    const s = setup()
    s.post(0, tag); await s.w.flush(); await s.pass()
    for (let i = 1; i <= 1500; i++) s.post(i, `reply ${i}.`, { thread: 0, live: false })
    expect((await s.pass()).complete).toBe(false)
    expect((await s.pass()).complete).toBe(true)
    for (const i of [1, 999, 1001, 1500]) expect(s.heard(`reply ${i}.`)).toBe(1)
  })
})

describe('the store', () => {
  test('an older build finds the newest message heard where it always did; a store it wrote last is read from there', async () => {
    const s = setup()
    s.post(0, tag); await s.w.flush(); await s.pass(); s.post(20, 'later'); await s.w.flush()
    const store = JSON.parse(readFileSync(s.file, 'utf8'))
    expect(store.channelCursors).toEqual({ [CH]: at(20) })
    expect(store.readCursors).toEqual({ [CH]: at(0) })
    // What the older build writes: its own fields, and the conversations as it found them.
    writeFileSync(s.file, JSON.stringify({ entries: store.entries, channelCursors: { [CH]: at(500) }, taggedIn: store.taggedIn, holds: true }))
    const again = new ConversationTable({ now: () => s.now, file: s.file, log: () => {}, config: () => s.cfg, deliver: async () => LANDED })
    expect(again.channelCursor(CH)).toBe(at(500))
    expect(again.get(CH, at(0))!.cursor).toBe(at(500))
  })
})
