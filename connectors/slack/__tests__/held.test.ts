import { describe, test, expect, beforeEach, afterEach, mock } from 'bun:test'
import * as bolt from '@slack/bolt'
import * as web from '@slack/web-api'
import { rmSync } from 'fs'
import { join } from 'path'

// A held post end to end: the CLI's `held` command (`hydra deliver --at`, `--cancel`, `--held`) through the CLI handler, the door, held.ts, the
// keyed post and the real Slack client (boltApp), with Slack faked at the SDK's edge, as Slack behaves: a scheduled message posts at its time
// with its blocks and no metadata (Slack's docs: one scheduled with metadata does not post at all), and a post made with chat.postMessage keeps
// both. Slack's list of scheduled messages names no thread, block or text.
type Block = { type: string; block_id?: string; text?: unknown }
type Msg = { ts: string; thread_ts?: string; user?: string; bot_id?: string; text?: string; blocks?: Block[]; metadata?: { event_type?: string; event_payload?: Record<string, unknown> } }
type Scheduled = { id: string; channel: string; post_at: number; text: string; blocks?: Block[]; thread_ts?: string; metadata?: unknown }
const slack = {
  threads: new Map<string, Msg[]>(),
  scheduled: [] as Scheduled[],
  calls: [] as { method: string; args: Record<string, unknown> }[],
  /** The next call of a method fails so. */
  fail: {} as Record<string, Error>,
  n: 0,
  /** Run once, after the next read (of a thread, or of the scheduled list) has answered: what Slack does between two reads. */
  afterRead: undefined as (() => void) | undefined,
  /** How far Slack's clock is behind this Mac's, ms: its `date_created`. */
  behind: 0,
}
const read = <T>(r: T): T => { const f = slack.afterRead; slack.afterRead = undefined; f?.(); return r }
const apiError = (code: string) => Object.assign(new Error(`An API error occurred: ${code}`), { data: { ok: false, error: code } })
const call = (method: string, args: Record<string, unknown>) => {
  slack.calls.push({ method, args })
  const f = slack.fail[method]
  if (f) { delete slack.fail[method]; throw f }
}
const threadOf = (channel: string, ts: string) => [...slack.threads.entries()].find(([k, ms]) => k.startsWith(`${channel}:`) && ms.some(m => m.ts === ts))?.[1]
/** Slack at a time: each scheduled message due by then posts into its thread as the bot, with no metadata; one scheduled with metadata never posts. */
function slackAt(ms: number): void {
  for (const s of slack.scheduled.filter(x => x.post_at * 1000 <= ms)) {
    slack.scheduled.splice(slack.scheduled.indexOf(s), 1)
    if (s.metadata) continue
    slack.threads.get(`${s.channel}:${s.thread_ts}`)!.push({ ts: `${s.post_at}.000200`, thread_ts: s.thread_ts, user: 'UBOT', bot_id: 'BBOT', text: s.text, ...(s.blocks && { blocks: s.blocks }) })
  }
}
class FakeWeb {
  constructor(public token: string) {}
  chat = {
    postMessage: async (a: Record<string, unknown>) => {
      call('chat.postMessage', a)
      const ts = `${700 + ++slack.n}.000001`
      slack.threads.get(`${a.channel}:${a.thread_ts}`)!.push({ ts, thread_ts: a.thread_ts as string, user: 'UBOT', bot_id: 'BBOT', text: a.text as string, ...(a.blocks ? { blocks: a.blocks as Block[] } : {}), ...(a.metadata ? { metadata: a.metadata as Msg['metadata'] } : {}) })
      return { ok: true, ts }
    },
    scheduleMessage: async (a: Record<string, unknown>) => {
      call('chat.scheduleMessage', a)
      const id = `Q${++slack.n}`
      slack.scheduled.push({ id, channel: a.channel as string, post_at: a.post_at as number, text: a.text as string, ...(a.blocks ? { blocks: a.blocks as Block[] } : {}), thread_ts: a.thread_ts as string, ...(a.metadata ? { metadata: a.metadata } : {}) })
      return { ok: true, scheduled_message_id: id, post_at: String(a.post_at) }
    },
    deleteScheduledMessage: async (a: Record<string, unknown>) => {
      call('chat.deleteScheduledMessage', a)
      const i = slack.scheduled.findIndex(s => s.id === a.scheduled_message_id)
      if (i < 0) throw apiError('invalid_scheduled_message_id')
      slack.scheduled.splice(i, 1)
      return { ok: true }
    },
  }
  auth = { test: async () => ({ ok: true, user_id: 'UBOT' }) }
}
const appClient = {
  conversations: {
    replies: async (a: { channel: string; ts: string; include_all_metadata?: boolean }) => {
      call('conversations.replies', a)
      const t = threadOf(a.channel, a.ts)
      if (!t) throw apiError('thread_not_found')
      return read({ ok: true, messages: t.map(m => a.include_all_metadata ? m : { ...m, metadata: undefined }) })
    },
  },
  chat: {
    scheduledMessages: {
      list: async (a: { channel: string }) => {
        call('chat.scheduledMessages.list', a)
        return read({ ok: true, scheduled_messages: slack.scheduled.filter(s => s.channel === a.channel).map(s => ({ id: s.id, channel_id: s.channel, post_at: s.post_at, date_created: Math.floor((Date.now() - slack.behind) / 1000) })), response_metadata: { next_cursor: '' } })
      },
    },
  },
}
class FakeApp { receiver: unknown; client = appClient; constructor(opts: { receiver: unknown }) { this.receiver = opts.receiver } message() {} event() {} }
mock.module('@slack/bolt', () => ({ ...bolt, App: FakeApp }))
mock.module('@slack/web-api', () => ({ ...web, WebClient: FakeWeb }))

const { boltApp } = await import('../listener.js')
const { slackRuntimeDeps, getConversationTable } = await import('../runtime.js')
const { handleCLIRequest } = await import('../../../app/cli-handler.js')
const { checkHeld, heldSlack, heldStore, HeldStore, _reloadHeldStore, heldBlockId, listedAs, CHECK_AFTER_MS, KEEP_SETTLED_MS, GIVE_UP_AFTER_MS, HELD_TEXT_MAX } = await import('../held.js')
const { POST_BACKSTOP_MS } = await import('../outcome.js')
const { HELD_PER_CALLER, heldView } = await import('../../../app/held-terms.js')
const { NOT_CONFIRMED_HOLD_MS, idemMetadata } = await import('../post-once.js')
const { STATE_DIR } = await import('../../../infra/config.js')
const { registry } = await import('../../../sessions/registry.js')
const { _setHydraConfigForTesting } = await import('../../../infra/hydra-config.js')
const { setSpecialistThread, _reloadSpecialists } = await import('../../../sessions/specialists.js')
const { hydra, view, BASE } = await import('./slack-config.js')
const { withFakeTmux } = await import('../../../daemon/__tests__/fake-tmux.js')
const { sessionTokenHash } = await import('../../../sessions/cli-caller.js')
process.stderr.write = (() => true) as typeof process.stderr.write

const FOOD = 'food-t'
const TOML = `${BASE}
[specialists.${FOOD}]
workdir = "/w/food"
reachable_by = ["role:anyone"]
[[rules]]
place = "slack:C1"
target = "specialist:${FOOD}"
`
const ROOT = '9.000001'
const TO = `slack:C1:${ROOT}`
const FILE = join(STATE_DIR, 'slack-held.json')
const HOUR = 60 * 60_000
let n = 0
const TEXT = 'Reminder: the wording for job 42 is due today.'
const req = (params: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({ type: 'cli', command: 'held', id: `held-${++n}`, params, ...extra })
const hold = (over: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) =>
  handleCLIRequest(req({ action: 'hold', to: TO, message: TEXT, key: 'remind:42:v1', at: new Date(at).toISOString(), ...over }, extra))
const cancel = (key: string, extra: Record<string, unknown> = {}) => handleCLIRequest(req({ action: 'cancel', key }, extra))
const list = (extra: Record<string, unknown> = {}) => handleCLIRequest(req({ action: 'list' }, extra))
/** The one block a held post is: its text, and its key in the block's id. */
const block = (key = 'remind:42:v1', text = TEXT) => ({ type: 'section', block_id: heldBlockId(key), text: { type: 'mrkdwn', text } })
/** A stored record, as a test seeds it. */
const record = (over: Record<string, unknown>) => ({ key: 'k', app: 'default', channel: 'C1', root: ROOT, text: 't', postAt: at, by: 'operator', owner: 'main', state: 'scheduled', askedAt: 0, ...over }) as Parameters<ReturnType<typeof heldStore>['put']>[0]
const called = (method: string) => slack.calls.filter(c => c.method === method)
const alerts: { text: string; owner: string }[] = []
/** Every app is in hydra.toml but `gone`; every declared app is connected but `down`. */
const fx = { alert: (text: string, owner: string) => { alerts.push({ text, owner }) }, log: () => {}, declared: (app: string) => app !== 'gone', connected: (app: string) => app !== 'down' }
/** The check at a time, as a catch-up pass runs it. */
const check = (ms: number, store = heldStore()) => checkHeld(store, a => heldSlack(slackRuntimeDeps, a), 'default', fx, () => ms)
let at = 0

const realTimeout = globalThis.setTimeout
beforeEach(() => {
  slack.threads = new Map([[`C1:${ROOT}`, [{ ts: ROOT, user: 'UPERSON', text: 'remind me tomorrow' }, { ts: '9.000002', thread_ts: ROOT, user: 'UPERSON', text: 'please' }]]])
  slack.scheduled = []; slack.calls = []; slack.fail = {}; slack.n = 0; slack.afterRead = undefined; slack.behind = 0; alerts.length = 0
  at = Date.now() + HOUR
  _setHydraConfigForTesting(hydra(TOML))
  setSpecialistThread(FOOD, 'food-thread-1')
  const v = view(TOML, { botId: 'BBOT' })
  const a = boltApp({ app: 'xapp-1', bot: 'xoxb-BOT' })
  slackRuntimeDeps.view = () => v
  slackRuntimeDeps.api = () => a.api
  slackRuntimeDeps.post = (channel, threadTs, text, _app, message) => a.post(channel, threadTs, text, message ? { message } : undefined)
  slackRuntimeDeps.held = () => a.held!
  rmSync(FILE, { force: true }); _reloadHeldStore()
  globalThis.setTimeout = ((fn: () => void, ms?: number) => realTimeout(fn, ms === NOT_CONFIRMED_HOLD_MS ? 1 : ms)) as typeof setTimeout
})
afterEach(() => {
  globalThis.setTimeout = realTimeout
  for (const e of getConversationTable().list()) getConversationTable().unwatch(e.channel, e.threadTs)
  for (const id of ['h-food', 'h-other', 'h-op']) registry.delete(id)
  _setHydraConfigForTesting(undefined)
  rmSync(join(STATE_DIR, 'specialist-threads.json'), { force: true }); _reloadSpecialists()
  rmSync(FILE, { force: true }); _reloadHeldStore()
})

describe('the tests #1071 asks for', () => {
  test('the same key twice: one Slack schedule; the second answers exit 2 with the held post, and asks nothing of Slack', async () => {
    expect(await hold()).toMatchObject({ ok: true, result: 'done', data: { held: { key: 'remind:42:v1', state: 'scheduled', held_by: 'slack', channel: 'C1', thread_ts: ROOT, post_at: new Date(at).toISOString() } } })
    expect(heldStore().get('remind:42:v1')).toMatchObject({ scheduledId: 'Q1', by: 'operator' })
    const before = slack.calls.length
    expect(await hold()).toMatchObject({ ok: false, exitCode: 2, result: 'done', error: expect.stringContaining('already held with key "remind:42:v1": scheduled'), data: { held: { key: 'remind:42:v1', state: 'scheduled' } } })
    expect(slack.calls.length).toBe(before)
    expect(called('chat.scheduleMessage')).toHaveLength(1)
    // As the bot, into the thread, at the time in whole seconds, the text as given in one section block carrying the key, and no metadata: Slack would not post it.
    const args = called('chat.scheduleMessage')[0]!.args
    expect(args).toEqual({ channel: 'C1', thread_ts: ROOT, post_at: Math.floor(at / 1000), text: TEXT, blocks: [block()] })
    expect('metadata' in args).toBe(false)
  })

  test('cancel: Slack deletes it, nothing posts at its time or after; it stays listed as cancelled, and its key taken', async () => {
    await hold()
    expect(await cancel('remind:42:v1')).toMatchObject({ ok: true, data: { cancelled: { key: 'remind:42:v1', state: 'cancelled' } } })
    expect(called('chat.deleteScheduledMessage')[0]!.args).toEqual({ channel: 'C1', scheduled_message_id: 'Q1' })
    slackAt(at + CHECK_AFTER_MS); await check(at + CHECK_AFTER_MS)
    expect(called('chat.postMessage')).toHaveLength(0)
    expect(slack.threads.get(`C1:${ROOT}`)).toHaveLength(2)
    expect(await list()).toMatchObject({ ok: true, data: { heldPosts: [{ key: 'remind:42:v1', state: 'cancelled' }] } })
    expect(await hold({ message: 'the new wording' })).toMatchObject({ ok: false, error: expect.stringContaining('is held by a post that was cancelled; it will not post, and the key stays taken 7 days: use a new key') })
    expect(await hold({ key: 'remind:42:v2', message: 'the new wording' })).toMatchObject({ ok: true, data: { held: { key: 'remind:42:v2', state: 'scheduled' } } })
  })

  test('the daemon killed across its time: Slack posts it, with its block and no metadata; the first pass after the restart finds it and posts nothing', async () => {
    await hold()
    slackAt(at)                                   // the daemon is down: Slack posts it alone
    _reloadHeldStore()                            // the daemon starts again, reading the file
    await check(at + 3 * HOUR)                    // its first catch-up pass, hours later
    expect(called('chat.postMessage')).toHaveLength(0)
    const thread = slack.threads.get(`C1:${ROOT}`)!
    expect(thread).toHaveLength(3)
    expect(thread[2]!.metadata).toBeUndefined()
    expect(heldStore().get('remind:42:v1')).toMatchObject({ state: 'posted', ts: `${Math.floor(at / 1000)}.000200` })
    expect(heldStore().get('remind:42:v1')!.lateMin).toBeUndefined()
    await check(at + 4 * HOUR)
    expect(called('chat.postMessage')).toHaveLength(0)
  })

  test('the schedule deleted on Slack\'s side: one late post, with the key in its metadata and its block, marked late; later passes post nothing more', async () => {
    await hold()
    slack.scheduled = []                          // Slack dropped it
    await check(at + CHECK_AFTER_MS - 1)          // not yet due for the check
    expect(called('conversations.replies')).toHaveLength(1)   // the root check when it was held, nothing since
    await check(at + 12 * 60_000)
    expect(called('chat.postMessage')).toHaveLength(1)
    expect(called('chat.postMessage')[0]!.args).toMatchObject({ channel: 'C1', thread_ts: ROOT, text: TEXT, blocks: [block()], metadata: { event_type: 'hydra_idem', event_payload: { key: heldBlockId('remind:42:v1') } } })
    expect(heldStore().get('remind:42:v1')).toMatchObject({ state: 'posted', lateMin: 12, ts: '702.000001' })
    await check(at + 20 * 60_000); _reloadHeldStore(); await check(at + 30 * 60_000)
    expect(called('chat.postMessage')).toHaveLength(1)
    expect(await list()).toMatchObject({ data: { heldPosts: [{ key: 'remind:42:v1', state: 'posted', late_by: 12, ts: '702.000001' }] } })
  })

  test('--not-after passed: no post, expired, and one alert to whoever held it', async () => {
    await hold({ notAfter: new Date(at + 5 * 60_000).toISOString() })
    slack.scheduled = []
    await check(at + CHECK_AFTER_MS)
    expect(called('chat.postMessage')).toHaveLength(0)
    expect(heldStore().get('remind:42:v1')).toMatchObject({ state: 'expired' })
    expect(alerts).toEqual([{ owner: 'main', text: expect.stringContaining('The held post with key remind:42:v1 for slack:C1:9.000001 was not posted') }])
    await check(at + 2 * CHECK_AFTER_MS)
    expect(alerts).toHaveLength(1)
  })
})

describe('no second copy: Slack\'s copy is the message carrying its block', () => {
  test('a bot message with the same text but no block, another key\'s block, or the block before its time is not it', async () => {
    await hold()
    const thread = slack.threads.get(`C1:${ROOT}`)!
    const sec = Math.floor(at / 1000)
    thread.push({ ts: `${sec}.000300`, thread_ts: ROOT, user: 'UBOT', bot_id: 'BBOT', text: TEXT })
    thread.push({ ts: `${sec}.000400`, thread_ts: ROOT, user: 'UBOT', bot_id: 'BBOT', text: TEXT, blocks: [block('remind:43:v1')] })
    thread.push({ ts: `${sec - 600}.000500`, thread_ts: ROOT, user: 'UBOT', bot_id: 'BBOT', text: TEXT, blocks: [block()] })
    thread.push({ ts: `${sec}.000600`, thread_ts: ROOT, user: 'UPERSON', text: TEXT, blocks: [block()] })
    slack.scheduled = []
    await check(at + CHECK_AFTER_MS)
    expect(called('chat.postMessage')).toHaveLength(1)
  })

  test('Slack\'s copy found by its block whatever Slack did to the text: escaped, a link wrapped, an emoji code, trimmed', async () => {
    await hold({ message: 'Q&A <today> :tada: see https://example.test/pr/7 \n' })
    slackAt(at)
    slack.threads.get(`C1:${ROOT}`)!.at(-1)!.text = 'Q&amp;A &lt;today&gt; 🎉 see <https://example.test/pr/7>'
    await check(at + CHECK_AFTER_MS)
    expect(called('chat.postMessage')).toHaveLength(0)
    expect(heldStore().get('remind:42:v1')).toMatchObject({ state: 'posted', ts: `${Math.floor(at / 1000)}.000200` })
  })

  test('two held posts with the same text and time: Slack drops one and posts the other; each is told apart by its block, and the dropped one is posted late, once', async () => {
    await hold()
    await hold({ key: 'remind:42:v1-copy' })
    slack.scheduled.splice(0, 1)                  // Slack drops the first; the second posts
    slackAt(at)
    await check(at + CHECK_AFTER_MS)
    const b = heldStore().get('remind:42:v1-copy')!, a = heldStore().get('remind:42:v1')!
    expect(b).toMatchObject({ state: 'posted', ts: `${Math.floor(at / 1000)}.000200` })
    expect(a).toMatchObject({ state: 'posted', lateMin: 10 })
    expect(a.ts).not.toBe(b.ts)
    expect(called('chat.postMessage')).toHaveLength(1)
    expect(called('chat.postMessage')[0]!.args).toMatchObject({ blocks: [block()] })
  })

  test('a message another held post already holds is not this one\'s, even carrying its block (the second guard)', async () => {
    await hold()
    slackAt(at)
    const copy = slack.threads.get(`C1:${ROOT}`)!.at(-1)!
    heldStore().put(record({ key: 'other', state: 'posted', ts: copy.ts, settledAt: at }))
    await check(at + CHECK_AFTER_MS)
    expect(called('chat.postMessage')).toHaveLength(1)
  })

  test('a plain keyed post with the held key in the thread is not its copy: the late post is made, keyed apart', async () => {
    await hold()
    slack.scheduled = []
    slack.threads.get(`C1:${ROOT}`)!.push({ ts: `${Math.floor(at / 1000)}.000700`, thread_ts: ROOT, user: 'UBOT', bot_id: 'BBOT', text: 'other', metadata: { event_type: 'hydra_idem', event_payload: { key: 'remind:42:v1' } } })
    await check(at + CHECK_AFTER_MS)
    expect(called('chat.postMessage')).toHaveLength(1)
    expect(heldStore().get('remind:42:v1')).toMatchObject({ state: 'posted', ts: '702.000001' })
  })

  test('two unclear ones in one channel at the same time, Slack took one: neither takes the other\'s message; a cancel of the other holds; at the check the one is found by its block', async () => {
    slack.fail['chat.scheduleMessage'] = new Error('A request error occurred: timeout')
    await hold()
    slack.fail['chat.scheduleMessage'] = new Error('A request error occurred: timeout')
    await hold({ key: 'remind:42:v1-b' })
    // Slack took the first only; hydra never heard its id.
    slack.scheduled.push({ id: 'Q9', channel: 'C1', post_at: Math.floor(at / 1000), text: TEXT, blocks: [block()], thread_ts: ROOT })
    for (const k of ['remind:42:v1', 'remind:42:v1-b']) { const h = heldStore().get(k)!; heldStore().put({ ...h, askedAt: 0 }) }
    expect(await hold({ key: 'remind:42:v1-b' })).toMatchObject({ ok: false, exitCode: 75, error: expect.stringContaining('waits on Slack\'s answer too') })
    expect(await cancel('remind:42:v1-b')).toMatchObject({ ok: false, exitCode: 75, error: expect.stringContaining('hydra will not post it') })
    expect(heldStore().get('remind:42:v1-b')!.state).toBe('cancelling')
    expect(called('chat.scheduleMessage')).toHaveLength(2)
    expect(called('chat.deleteScheduledMessage')).toHaveLength(0)
    slackAt(at)
    await check(at + CHECK_AFTER_MS)
    expect(heldStore().get('remind:42:v1')).toMatchObject({ state: 'posted', ts: `${Math.floor(at / 1000)}.000200` })
    expect(heldStore().get('remind:42:v1-b')!.state).toBe('cancelled')
    expect(called('chat.postMessage')).toHaveLength(0)
  })

  test('two unclear ones in one channel at the same time, Slack took neither: not listed, so each is asked again after the hold, or posted late at the check', async () => {
    for (const key of ['remind:42:v1', 'remind:42:v1-b']) { slack.fail['chat.scheduleMessage'] = new Error('A request error occurred: timeout'); await hold({ key }) }
    for (const k of ['remind:42:v1', 'remind:42:v1-b']) { const h = heldStore().get(k)!; heldStore().put({ ...h, askedAt: 0 }) }
    expect(await hold()).toMatchObject({ ok: true, data: { held: { state: 'scheduled' } } })
    slack.scheduled = []                          // Slack drops that one too
    await check(at + CHECK_AFTER_MS)
    expect(called('chat.postMessage')).toHaveLength(2)
    for (const k of ['remind:42:v1', 'remind:42:v1-b']) expect(heldStore().get(k)).toMatchObject({ state: 'posted', lateMin: 10 })
  })

  test('Slack still lists it at the check (it is late): wait, and post nothing; it posts, and the next pass finds it', async () => {
    await hold()
    await check(at + CHECK_AFTER_MS)
    expect(called('chat.postMessage')).toHaveLength(0)
    expect(heldStore().get('remind:42:v1')!.state).toBe('scheduled')
    slackAt(at + CHECK_AFTER_MS + 60_000)
    await check(at + CHECK_AFTER_MS + 2 * 60_000)
    expect(called('chat.postMessage')).toHaveLength(0)
    expect(heldStore().get('remind:42:v1')!.state).toBe('posted')
  })

  test('a schedule sent with no clear answer that Slack did take: exit 75; the retry finds it on Slack\'s list; one schedule in all', async () => {
    slack.fail['chat.scheduleMessage'] = new Error('A request error occurred: timeout')
    const r = await hold()
    expect(r).toMatchObject({ ok: false, exitCode: 75, result: 'deferred', error: expect.stringContaining('not confirmed: Slack may have scheduled it') })
    expect(heldStore().get('remind:42:v1')!.state).toBe('scheduling')
    expect(await list()).toMatchObject({ data: { heldPosts: [{ key: 'remind:42:v1', state: 'scheduled' }] } })
    // The timeout came after Slack took it: Slack lists it, with the id hydra never heard.
    slack.scheduled.push({ id: 'Q9', channel: 'C1', post_at: Math.floor(at / 1000), text: TEXT, blocks: [block()], thread_ts: ROOT })
    expect(await hold()).toMatchObject({ exitCode: 2, data: { held: { state: 'scheduled' } } })
    expect(heldStore().get('remind:42:v1')!.scheduledId).toBe('Q9')
    expect(called('chat.scheduleMessage')).toHaveLength(1)
  })

  test('Slack\'s list cannot tell two unclear ones apart (same channel and time, no id yet): not confirmed, and nothing is asked again', async () => {
    slack.fail['chat.scheduleMessage'] = new Error('A request error occurred: timeout')
    await hold()
    for (const id of ['Q8', 'Q9']) slack.scheduled.push({ id, channel: 'C1', post_at: Math.floor(at / 1000), text: TEXT, thread_ts: ROOT })
    expect(await hold()).toMatchObject({ ok: false, exitCode: 75, error: expect.stringContaining("Slack's list cannot tell them apart") })
    expect(called('chat.scheduleMessage')).toHaveLength(1)
    expect(listedAs(record({ askedAt: 0 }), [{ id: 'Q8', post_at: Math.floor(at / 1000) }, { id: 'Q9', post_at: Math.floor(at / 1000) }], { ts: new Set(), ids: new Set(['Q8']), unclearAt: new Set() })).toEqual({ id: 'Q9', post_at: Math.floor(at / 1000) })
  })

  test('a schedule with no clear answer that Slack never took: after the hold, the retry schedules it once', async () => {
    slack.fail['chat.scheduleMessage'] = new Error('A request error occurred: timeout')
    expect(await hold()).toMatchObject({ exitCode: 75 })
    const h = heldStore().get('remind:42:v1')!
    heldStore().put({ ...h, askedAt: h.askedAt - POST_BACKSTOP_MS - NOT_CONFIRMED_HOLD_MS })
    expect(await hold()).toMatchObject({ ok: true, data: { held: { state: 'scheduled' } } })
    expect(called('chat.scheduleMessage')).toHaveLength(2)
    expect(slack.scheduled).toHaveLength(1)
  })

  test('an unconfirmed one whose time has passed is left to the check: a retry asks Slack nothing', async () => {
    slack.fail['chat.scheduleMessage'] = new Error('A request error occurred: timeout')
    await hold()
    const h = heldStore().get('remind:42:v1')!
    heldStore().put({ ...h, postAt: Date.now() - 1000, askedAt: 0 })
    const before = slack.calls.length
    expect(await hold()).toMatchObject({ exitCode: 2, data: { held: { state: 'scheduled' } } })
    expect(slack.calls.length).toBe(before)
  })
})

describe('refusals: nothing is scheduled, and the key stays free', () => {
  const refused = async (over: Record<string, unknown>, why: string, extra: Record<string, unknown> = {}) => {
    expect(await hold(over, extra)).toMatchObject({ ok: false, error: expect.stringContaining(why) })
    expect(called('chat.scheduleMessage')).toHaveLength(0)
    expect(heldStore().all()).toHaveLength(0)
  }
  test('times: none with no zone, past, more than 60 days ahead, --not-after before --at; none at all', async () => {
    await refused({ at: '2026-12-06T09:00:00' }, 'must be an ISO time with its zone')
    for (const bad of ['2027-02-30T09:00Z', '2027-01-05T24:00Z', '2027-01-05T09:60Z']) await refused({ at: bad }, 'must be an ISO time with its zone')
    await refused({ at: new Date(Date.now() - 1000).toISOString() }, 'has passed')
    await refused({ at: new Date(Date.now() + 61 * 24 * HOUR).toISOString() }, 'more than 60 days ahead')
    await refused({ notAfter: new Date(at - 1000).toISOString() }, 'is before --at')
    await refused({ at: undefined }, 'nothing was scheduled: a held post needs --at')
  })

  test('not a Slack thread: a session or specialist target (#1072), a channel\'s top level, a reply inside the thread (naming the root)', async () => {
    await refused({ to: `specialist:${FOOD}` }, 'a held delivery to a session is not built (#1072)')
    await refused({ to: 'slack:C1' }, 'a held post goes into a thread')
    await refused({ to: 'slack:C1:9.000002' }, "nothing was scheduled: 9.000002 is a reply inside the thread of 9.000001; give the thread's root ts (9.000001)")
  })

  test('the text: none, blank, or over one section block\'s 3,000 characters (counted as characters, not bytes); no key', async () => {
    await refused({ message: undefined }, 'nothing was scheduled: the message is required')
    await refused({ message: '  \n' }, 'nothing was scheduled: the text is empty')
    await refused({ message: '🎉'.repeat(HELD_TEXT_MAX + 1) }, `the text is ${HELD_TEXT_MAX + 1} characters, over the ${HELD_TEXT_MAX}`)
    await refused({ key: undefined }, 'a held post needs --idempotency-key')
    await refused({ key: ' k' }, 'nothing was scheduled: idempotency_key must be one line')
    expect(await hold({ message: '🎉'.repeat(HELD_TEXT_MAX) })).toMatchObject({ ok: true })
  })

  test('an action the command does not know', async () => {
    expect(await handleCLIRequest(req({ action: 'later' }))).toMatchObject({ ok: false, error: 'held: no action "later" (hold, cancel or list)' })
  })

  test('Slack refuses it: nothing held, the key free for the next call', async () => {
    slack.fail['chat.scheduleMessage'] = apiError('time_in_past')
    await expect(hold()).resolves.toMatchObject({ ok: false, result: 'failed', error: 'nothing was scheduled: Slack refused it (An API error occurred: time_in_past)' })
    expect(heldStore().get('remind:42:v1')).toBeUndefined()
    expect(await hold()).toMatchObject({ ok: true })
  })

  test('the cap: 50 waiting per caller', async () => {
    for (let i = 0; i < HELD_PER_CALLER; i++) heldStore().put(record({ key: `k${i}`, scheduledId: `Q${i}` }))
    expect(await hold()).toMatchObject({ ok: false, error: expect.stringContaining('operator has 50 held posts waiting, the most one caller may (50)') })
    expect(called('chat.scheduleMessage')).toHaveLength(0)
  })
})

describe('who may', () => {
  // A session is known by the token it presents, and only while it lives (its tmux session is up).
  let tmux: ReturnType<typeof withFakeTmux>
  const as = (id: string) => ({ caller: { token: `tok-${id}` } })
  beforeEach(() => {
    tmux = withFakeTmux()
    for (const [id, threadId] of [['h-food', 'food-thread-1'], ['h-other', 'other-thread-1']] as const) {
      registry.set(id, { sessionId: id, tmuxName: id, threadId, sessionType: 'thread_owner', engine: 'claude', createdAt: Date.now(), lastActive: Date.now(), sessionTokenHash: sessionTokenHash(`tok-${id}`) } as never)
      tmux.alive(id)
    }
    getConversationTable().bind('C1', ROOT, FOOD)
  })
  afterEach(() => tmux.restore())

  test('a session holds into a conversation it answers, as its specialist; one that does not answer it, or an unverified caller, is refused', async () => {
    expect(await hold({}, as('h-food'))).toMatchObject({ ok: true, data: { held: { key: 'remind:42:v1' } } })
    expect(heldStore().get('remind:42:v1')).toMatchObject({ by: `specialist:${FOOD}`, owner: FOOD })
    expect(await hold({ key: 'remind:43:v1' }, as('h-other'))).toMatchObject({ ok: false, error: expect.stringContaining('goes only to a conversation bound to your specialist') })
    expect(await hold({ key: 'remind:44:v1' }, { caller: { inSession: true } })).toMatchObject({ ok: false, error: expect.stringContaining("hydra can't tell which session is asking") })
    expect(called('chat.scheduleMessage')).toHaveLength(1)
  })

  test('--held and --cancel: a caller\'s own; the operator\'s, every one; another caller\'s key is not reused', async () => {
    await hold({}, as('h-food'))
    await hold({ key: 'op:1' })
    expect(await list(as('h-food'))).toMatchObject({ data: { heldPosts: [{ key: 'remind:42:v1' }] } })
    expect(((await list()).data as { heldPosts: unknown[] }).heldPosts).toHaveLength(2)
    expect(await cancel('op:1', as('h-food'))).toMatchObject({ ok: false, error: 'nothing was cancelled: you hold no post with the key op:1' })
    expect(await hold({ key: 'op:1' }, as('h-food'))).toMatchObject({ ok: false, error: 'nothing was scheduled: the key op:1 is held by operator; use your own key' })
    expect(await cancel('remind:42:v1')).toMatchObject({ ok: true })
  })

  test('a session with no specialist holds as its thread, not its name: a session named operator is not the operator, and one key held by two callers at once goes to one', async () => {
    registry.set('h-op', { sessionId: 'h-op', tmuxName: 'operator', threadId: 'op-thread-1', sessionType: 'thread_owner', engine: 'claude', createdAt: Date.now(), lastActive: Date.now(), sessionTokenHash: sessionTokenHash('tok-h-op') } as never)
    tmux.alive('operator')
    const [a, b] = await Promise.all([hold(), hold({}, as('h-food'))])
    expect(called('chat.scheduleMessage')).toHaveLength(1)
    expect([a, b].filter(r => r.ok)).toHaveLength(1)
    expect([a, b].find(r => !r.ok)).toMatchObject({ error: expect.stringContaining('use your own key') })
    expect(await list(as('h-op'))).toMatchObject({ ok: true, data: { heldPosts: [] } })
    expect(await cancel('remind:42:v1', as('h-op'))).toMatchObject({ ok: false, error: expect.stringContaining('you hold no post') })
    heldStore().put(record({ key: 'mine', by: 'session:op-thread-1', owner: 'op-thread-1' }))
    expect(await list(as('h-op'))).toMatchObject({ data: { heldPosts: [{ key: 'mine' }] } })
  })
})

describe('cancel, late', () => {
  test('Slack will not delete it within a minute of its time: refused, shown as scheduled, and hydra never posts it; the check settles it cancelled', async () => {
    await hold()
    const h = heldStore().get('remind:42:v1')!
    heldStore().put({ ...h, postAt: Date.now() + 30_000 })   // within a minute of its time
    slack.scheduled = []   // Slack is posting it: it no longer has it to delete, and the post does not land
    expect(await cancel('remind:42:v1')).toMatchObject({ ok: false, error: expect.stringContaining('Slack has posted it, or posts it within a minute') })
    expect(heldStore().get('remind:42:v1')!.state).toBe('cancelling')
    expect(await list()).toMatchObject({ data: { heldPosts: [{ state: 'scheduled' }] } })
    await check(Date.now() + HOUR)
    expect(called('chat.postMessage')).toHaveLength(0)
    expect(heldStore().get('remind:42:v1')).toMatchObject({ state: 'cancelled' })
  })

  test('a cancel with no clear answer after Slack deleted it: exit 75, and the check after its time posts nothing and settles it cancelled', async () => {
    await hold()
    slack.fail['chat.deleteScheduledMessage'] = new Error('A request error occurred: timeout')
    slack.scheduled = []   // Slack deleted it, and the answer was lost
    expect(await cancel('remind:42:v1')).toMatchObject({ ok: false, exitCode: 75, error: expect.stringContaining('hydra will not post it') })
    expect(heldStore().get('remind:42:v1')!.state).toBe('cancelling')
    await check(at + CHECK_AFTER_MS)
    expect(called('chat.postMessage')).toHaveLength(0)
    expect(heldStore().get('remind:42:v1')).toMatchObject({ state: 'cancelled' })
  })

  test('Slack lost it long before its time: the cancel settles it cancelled, and nothing posts', async () => {
    await hold()
    slack.scheduled = []
    expect(await cancel('remind:42:v1')).toMatchObject({ ok: true, data: { cancelled: { key: 'remind:42:v1', state: 'cancelled' } } })
    await check(at + CHECK_AFTER_MS)
    expect(called('chat.postMessage')).toHaveLength(0)
  })

  test('the retry of a cancel: Slack no longer has it, far from its time: cancelled', async () => {
    await hold()
    slack.fail['chat.deleteScheduledMessage'] = new Error('A request error occurred: timeout')
    slack.scheduled = []
    expect(await cancel('remind:42:v1')).toMatchObject({ exitCode: 75 })
    expect(await cancel('remind:42:v1')).toMatchObject({ ok: true, data: { cancelled: { state: 'cancelled' } } })
  })

  test('a settled one is not cancelled: posted, expired, or cancelled already', async () => {
    await hold(); slackAt(at); await check(at + CHECK_AFTER_MS)
    expect(await cancel('remind:42:v1')).toMatchObject({ ok: false, error: expect.stringContaining('is posted') })
    await hold({ key: 'remind:50:v1', message: 'another reminder', notAfter: new Date(at).toISOString() }); slack.scheduled = []
    await check(at + CHECK_AFTER_MS)
    expect(await cancel('remind:50:v1')).toMatchObject({ ok: false, error: 'nothing was cancelled: the held post with key remind:50:v1 is expired' })
    await hold({ key: 'remind:51:v1' }); await cancel('remind:51:v1')
    expect(await cancel('remind:51:v1')).toMatchObject({ ok: false, error: 'nothing was cancelled: the held post with key remind:51:v1 is cancelled' })
  })
})

describe('found by the fourth review', () => {
  test('a key reused in a thread where its late post was made over 7 days before: Slack drops the new one, and hydra posts it once, not taking the old one', async () => {
    const old = `${Math.floor((at - 8 * 24 * HOUR) / 1000)}.000300`
    slack.threads.get(`C1:${ROOT}`)!.push({ ts: old, thread_ts: ROOT, user: 'UBOT', bot_id: 'BBOT', text: TEXT, blocks: [block()], metadata: idemMetadata(heldBlockId('remind:42:v1')) })
    await hold()
    slack.scheduled = []                                 // Slack drops the new one
    await check(at + CHECK_AFTER_MS)
    expect(called('chat.postMessage')).toHaveLength(1)
    const h = heldStore().get('remind:42:v1')!
    expect(h.state).toBe('posted')
    expect(h.ts).not.toBe(old)
    expect(h.lateMin).toBeDefined()
  })

  test('a restart after days down: another app\'s pass does not settle a held post before its app has had a day to join; then it does', async () => {
    heldStore().put(record({ key: 'down:1', app: 'down', scheduledId: 'Q7' }))
    _reloadHeldStore()                                    // the daemon starts again, days after the post's time
    await check(at + 3 * GIVE_UP_AFTER_MS)
    await check(at + 3 * GIVE_UP_AFTER_MS + 6 * HOUR)
    expect(heldStore().get('down:1')!.state).toBe('scheduled')
    expect(alerts).toHaveLength(0)
    await check(at + 4 * GIVE_UP_AFTER_MS)
    expect(heldStore().get('down:1')).toMatchObject({ state: 'failed', why: expect.stringContaining('has not been connected for a day') })
  })
})

describe('found by the third review', () => {
  test('a cancel while Slack may still be taking it marks it cancelling: hydra never posts it late, and the check settles it cancelled', async () => {
    slack.fail['chat.scheduleMessage'] = new Error('A request error occurred: timeout')
    await hold()
    expect(await cancel('remind:42:v1')).toMatchObject({ ok: false, exitCode: 75, error: expect.stringContaining('hydra will not post it') })
    expect(heldStore().get('remind:42:v1')!.state).toBe('cancelling')
    await check(at + CHECK_AFTER_MS)
    expect(called('chat.postMessage')).toHaveLength(0)
    expect(heldStore().get('remind:42:v1')!.state).toBe('cancelled')
  })

  test('a key is held for one conversation: a retry into another thread, or through another app, is refused and asks Slack nothing', async () => {
    slack.fail['chat.scheduleMessage'] = new Error('A request error occurred: timeout')
    await hold()
    const h = heldStore().get('remind:42:v1')!
    heldStore().put({ ...h, askedAt: 0 })
    const before = slack.calls.length
    expect(await hold({ to: 'slack:C1:9.000003' })).toMatchObject({ ok: false, error: 'nothing was scheduled: the key remind:42:v1 is held for slack:C1:9.000001; use a new key for another conversation' })
    heldStore().put({ ...heldStore().get('remind:42:v1')!, app: 'sales' })
    expect(await hold()).toMatchObject({ ok: false, error: expect.stringContaining('is held for slack:sales:C1:9.000001') })
    expect(slack.calls.length).toBe(before)
  })

  test('Slack posts it between the check\'s two reads: the list is read first, so the thread read finds Slack\'s copy, and hydra posts nothing', async () => {
    await hold()
    slack.afterRead = () => slackAt(at)            // Slack, late, posts it just after the check's first read
    await check(at + CHECK_AFTER_MS)
    expect(called('chat.postMessage')).toHaveLength(0)
    expect(heldStore().get('remind:42:v1')).toMatchObject({ state: 'posted', ts: `${Math.floor(at / 1000)}.000200` })
    expect(heldStore().get('remind:42:v1')!.lateMin).toBeUndefined()
  })

  test('Slack posts it after both reads, before hydra\'s late post: the late post\'s own read finds Slack\'s copy by its block, and posts nothing', async () => {
    await hold()
    const id = slack.scheduled[0]!
    slack.scheduled = []                           // not listed: Slack has taken it off the list, and posts it after the check has read the thread
    slack.afterRead = () => { slack.afterRead = () => { slack.scheduled.push(id); slackAt(at) } }
    await check(at + CHECK_AFTER_MS)
    expect(called('chat.postMessage')).toHaveLength(0)
    expect(heldStore().get('remind:42:v1')).toMatchObject({ state: 'posted', ts: `${Math.floor(at / 1000)}.000200` })
  })

  test('Slack\'s clock behind this Mac\'s: an unclear schedule Slack took is still found on its list, and not scheduled again', async () => {
    slack.behind = 10 * 60_000
    slack.fail['chat.scheduleMessage'] = new Error('A request error occurred: timeout')
    await hold()
    slack.scheduled.push({ id: 'Q9', channel: 'C1', post_at: Math.floor(at / 1000), text: TEXT, blocks: [block()], thread_ts: ROOT })
    const h = heldStore().get('remind:42:v1')!
    heldStore().put({ ...h, askedAt: Date.now() - POST_BACKSTOP_MS - NOT_CONFIRMED_HOLD_MS })
    expect(await hold()).toMatchObject({ ok: false, exitCode: 2 })
    expect(heldStore().get('remind:42:v1')!.scheduledId).toBe('Q9')
    expect(called('chat.scheduleMessage')).toHaveLength(1)
  })

  test('this Mac\'s clock behind Slack\'s: Slack\'s late copy, its ts past the check\'s now, is still its copy', async () => {
    await hold()
    slack.scheduled = []
    slack.threads.get(`C1:${ROOT}`)!.push({ ts: `${Math.floor((at + CHECK_AFTER_MS) / 1000) + 120}.000200`, thread_ts: ROOT, user: 'UBOT', bot_id: 'BBOT', text: TEXT, blocks: [block()] })
    await check(at + CHECK_AFTER_MS)
    expect(called('chat.postMessage')).toHaveLength(0)
    expect(heldStore().get('remind:42:v1')!.state).toBe('posted')
  })

  test('an app in hydra.toml that has not connected for a day past a held post\'s time: another app\'s pass settles it failed, with an alert', async () => {
    heldStore().put(record({ key: 'down:1', app: 'down', scheduledId: 'Q7' }))
    await check(at + CHECK_AFTER_MS)
    expect(heldStore().get('down:1')!.state).toBe('scheduled')
    await check(at + CHECK_AFTER_MS + GIVE_UP_AFTER_MS)
    expect(heldStore().get('down:1')).toMatchObject({ state: 'failed', why: expect.stringContaining('has not been connected for a day') })
    expect(alerts).toEqual([{ owner: 'main', text: expect.stringContaining('its Slack app down has not been connected') }])
  })
})

describe('found by the review', () => {
  test('an unclear schedule whose answer came late: an immediate retry asks nothing new while Slack may still be taking it', async () => {
    slack.fail['chat.scheduleMessage'] = new Error('A request error occurred: timeout')
    expect(await hold()).toMatchObject({ exitCode: 75 })
    const h = heldStore().get('remind:42:v1')!
    heldStore().put({ ...h, askedAt: Date.now() - POST_BACKSTOP_MS })   // the timeout arrived a backstop after it was asked
    expect(await hold()).toMatchObject({ ok: false, exitCode: 75 })
    expect(called('chat.scheduleMessage')).toHaveLength(1)
  })

  test('a retry with other text schedules the held text, whole: block and fallback agree', async () => {
    slack.fail['chat.scheduleMessage'] = new Error('A request error occurred: timeout')
    await hold()
    const h = heldStore().get('remind:42:v1')!
    heldStore().put({ ...h, askedAt: 0 })
    await hold({ message: 'the reworded text' })
    expect(called('chat.scheduleMessage')[1]!.args).toMatchObject({ text: TEXT, blocks: [block()] })
  })

  test('a thread that cannot be read: the next passes try again; after a day of failed reads, failed with an alert, and no post', async () => {
    await hold()
    slack.scheduled = []; slack.threads.clear()
    await check(at + 3 * GIVE_UP_AFTER_MS)          // the first check, days late (the Mac was off): a failed read is not yet a day of them
    expect(heldStore().get('remind:42:v1')).toMatchObject({ state: 'scheduled', unreadSince: at + 3 * GIVE_UP_AFTER_MS })
    expect(alerts).toHaveLength(0)
    await check(at + 4 * GIVE_UP_AFTER_MS + 1)
    expect(heldStore().get('remind:42:v1')).toMatchObject({ state: 'failed', why: expect.stringContaining('could not be checked') })
    expect(heldStore().get('remind:42:v1')!.unreadSince).toBeUndefined()
    expect(alerts).toEqual([{ owner: 'main', text: expect.stringContaining('could not be checked for a day') }])
    expect(called('chat.postMessage')).toHaveLength(0)
  })

  test('a read that works again clears the count of failed reads', async () => {
    await hold()                                     // Slack still holds it: late, so the check waits
    const thread = slack.threads.get(`C1:${ROOT}`)!
    slack.threads.clear()
    await check(at + CHECK_AFTER_MS)
    expect(heldStore().get('remind:42:v1')!.unreadSince).toBe(at + CHECK_AFTER_MS)
    slack.threads.set(`C1:${ROOT}`, thread)
    await check(at + 2 * CHECK_AFTER_MS)
    expect(heldStore().get('remind:42:v1')).toMatchObject({ state: 'scheduled' })
    expect(heldStore().get('remind:42:v1')!.unreadSince).toBeUndefined()
  })

  test('a late post Slack refuses: failed, with an alert to whoever held it', async () => {
    await hold(); slack.scheduled = []
    slack.fail['chat.postMessage'] = apiError('channel_not_found')
    await check(at + CHECK_AFTER_MS)
    // The view first: bun's toMatchObject leaves its matcher in the object it was given, the stored record.
    expect(await list()).toMatchObject({ data: { heldPosts: [{ state: 'failed', reason: expect.stringContaining('channel_not_found') }] } })
    expect(heldStore().get('remind:42:v1')).toMatchObject({ state: 'failed', why: expect.stringContaining('channel_not_found') })
    expect(alerts).toEqual([{ owner: 'main', text: expect.stringContaining("hydra's late post was refused") }])
  })

  test('cancel of a scheduling one Slack did take: found on Slack\'s list by its time, and deleted', async () => {
    slack.fail['chat.scheduleMessage'] = new Error('A request error occurred: timeout')
    await hold()
    slack.scheduled.push({ id: 'Q9', channel: 'C1', post_at: Math.floor(at / 1000), text: TEXT, blocks: [block()], thread_ts: ROOT })
    expect(await cancel('remind:42:v1')).toMatchObject({ ok: true })
    expect(called('chat.deleteScheduledMessage')[0]!.args).toEqual({ channel: 'C1', scheduled_message_id: 'Q9' })
    expect(slack.scheduled).toHaveLength(0)
  })

  test('a store that cannot be read: the check alerts once, until it can be read again', async () => {
    const { writeFileSync } = await import('fs')
    writeFileSync(FILE, '{ not json'); _reloadHeldStore()
    await check(at + CHECK_AFTER_MS); await check(at + 2 * CHECK_AFTER_MS)
    expect(alerts).toEqual([{ owner: 'main', text: expect.stringContaining('Held posts are not being checked') }])
    rmSync(FILE, { force: true }); _reloadHeldStore()
    await check(at + 3 * CHECK_AFTER_MS)
  })

  test('an expired key held again: exit 1, it will not post', async () => {
    await hold({ notAfter: new Date(at).toISOString() }); slack.scheduled = []
    await check(at + CHECK_AFTER_MS)
    expect(await hold()).toMatchObject({ ok: false, result: 'failed', error: expect.stringContaining('is held by a post that was expired') })
  })

  test('one key, two calls at once: one schedule', async () => {
    const [a, b] = await Promise.all([hold(), hold()])
    expect([a.exitCode ?? 0, b.exitCode ?? 0].sort()).toEqual([0, 2])
    expect(called('chat.scheduleMessage')).toHaveLength(1)
  })

  test('a held post of an app no longer in hydra.toml: settled failed by any app\'s pass once past its time, with an alert; a cancelling one, cancelled', async () => {
    heldStore().put(record({ key: 'gone:1', app: 'gone', scheduledId: 'Q7' }))
    heldStore().put(record({ key: 'gone:2', app: 'gone', state: 'cancelling', scheduledId: 'Q8' }))
    heldStore().put(record({ key: 'gone:3', app: 'gone', scheduledId: 'Q9', postAt: at + HOUR }))
    await check(at + CHECK_AFTER_MS)
    expect(slack.calls).toHaveLength(0)
    expect(heldStore().get('gone:1')).toMatchObject({ state: 'failed', settledAt: at + CHECK_AFTER_MS })
    expect(heldStore().get('gone:2')!.state).toBe('cancelled')
    expect(heldStore().get('gone:3')!.state).toBe('scheduled')
    expect(alerts).toEqual([{ owner: 'main', text: expect.stringContaining('its Slack app gone is no longer in hydra.toml') }])
  })

  test('another app\'s held post is not this app\'s check', async () => {
    heldStore().put(record({ key: 'other:1', app: 'sales', scheduledId: 'Q7' }))
    await check(at + CHECK_AFTER_MS)
    expect(slack.calls).toHaveLength(0)
    expect(heldStore().get('other:1')!.state).toBe('scheduled')
  })
})

describe('the view a caller builds on', () => {
  test('every state shows as one of five; hydra\'s own in-between states as scheduled; times in ISO', () => {
    const shown = (over: Record<string, unknown>) => heldView(record({ key: 'k', postAt: Date.UTC(2026, 11, 6, 9), ...over }))
    expect(shown({ state: 'scheduling' })).toEqual({ key: 'k', state: 'scheduled', held_by: 'slack', channel: 'C1', thread_ts: ROOT, post_at: '2026-12-06T09:00:00.000Z' })
    expect(shown({ state: 'cancelling' }).state).toBe('scheduled')
    expect(shown({ state: 'posted', ts: '5.1', lateMin: 0 })).toMatchObject({ state: 'posted', ts: '5.1', late_by: 0 })
    expect(shown({ state: 'failed', why: 'w' })).toMatchObject({ state: 'failed', reason: 'w' })
    for (const state of ['cancelled', 'expired'] as const) expect(shown({ state }).state).toBe(state)
  })
})

describe('the store', () => {
  test('a settled held post is kept KEEP_SETTLED_MS, then dropped; a waiting one is kept however old', () => {
    let now = 1_000_000
    const s = new HeldStore(FILE, () => now)
    s.put(record({ key: 'done', state: 'posted', ts: '1.0', settledAt: now, postAt: 0 }))
    s.put(record({ key: 'gone', state: 'cancelled', settledAt: now, postAt: 0 }))
    s.put(record({ key: 'waiting', state: 'scheduled', scheduledId: 'Q1', postAt: 0 }))
    expect(new HeldStore(FILE, () => now + KEEP_SETTLED_MS).all().map(h => h.key).sort()).toEqual(['done', 'gone', 'waiting'])
    now += KEEP_SETTLED_MS + 1
    expect(new HeldStore(FILE, () => now).all().map(h => h.key)).toEqual(['waiting'])
  })

  test('a file that cannot be read refuses every use, and says which file', async () => {
    const { writeFileSync } = await import('fs')
    writeFileSync(FILE, '{ not json')
    _reloadHeldStore()
    expect(await hold()).toMatchObject({ ok: false, error: expect.stringContaining(`the held posts in ${FILE} cannot be read`) })
    expect(called('chat.scheduleMessage')).toHaveLength(0)
  })
})
