// A post an app made under the operator's account is not the operator's message, on any path it can come by (#1538).
// Each message is raw, as Slack sends it, and goes through the real listener (the socket's own view, then the message handler) or a catch-up pass:
// an event built by hand would skip `toEvent`, where the app's mark was lost.
import { noToken } from './fake-slack-config.js'
import { describe, test, expect, afterEach } from 'bun:test'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { ConversationTable } from '../watch.js'
import { ConnectedApps } from '../apps.js'
import { SlackListener, type RawEvent, type SlackAppLike } from '../listener.js'
import { catchUp, retryOwedEdits, _resetCatchUpLogs, type RawMessage, type SlackApi } from '../catchup.js'
import type { SocketEmitter } from '../../../infra/socket-supervisor.js'
import { createResumeDetector } from '../../../shared/resume.js'
import type { DeliverOutcome } from '../../../app/targets.js'
import { BASE, BOT, hydra, view } from './slack-config.js'
import { LANDED, refused } from './outcomes.js'

const CH = 'C0FOOD', BOT_DM = 'D0BOT0001', ALICE_DM = 'D0ALICE01', GROUP = 'G0GROUP01'
const SESSION = '1552619225032425525'
const NOW_S = 1_793_000_000
const ROOT = `${NOW_S - 100}.000001`
const at = (s: number) => `${NOW_S + s}.000001`
const UNDER_OPERATOR = "an app posted it under the operator's account"

const TOML = `${BASE.replace('[people.op]', 'operator_token_env = "USER_TOKEN"\n[people.op]')}
[people.alice]
addresses = ["slack:UALICE"]
[specialists.desk]
workdir = "/w/desk"
reachable_by = ["role:anyone"]
[places."slack:${CH}"]
messages = "all"
${[CH, 'person-dm:alice', GROUP].map(p => `[[rules]]\nplace = "slack:${p}"\ntarget = "specialist:desk"\n`).join('')}`

/** The shapes an app's post has under a person's account, read from real Slack but for the last (an app as itself, naming the person). */
const APP_SHAPES: [string, Partial<RawMessage>][] = [
  ["with the person's token", { app_id: 'A1' }],
  ["with the person's token, also sent to the channel", { app_id: 'A1', subtype: 'thread_broadcast' }],
  ['as itself', { bot_id: 'B1', app_id: 'A1', bot_profile: { id: 'B1' } }],
]
const HAND_SHAPES: [string, Partial<RawMessage>][] = [
  ['typed', {}],
  ['a file', { subtype: 'file_share', files: [{ id: 'F1', name: 'a.txt' }] }],
  ['also sent to the channel', { subtype: 'thread_broadcast' }],
]

class FakeClient implements SocketEmitter {
  private h = new Map<string, (() => void)[]>()
  on(e: string, fn: () => void) { this.h.set(e, [...(this.h.get(e) ?? []), fn]); return this }
  emit(e: string) { for (const fn of this.h.get(e) ?? []) fn() }
}
const dirs: string[] = []
const listeners: SlackListener[] = []
afterEach(() => { _resetCatchUpLogs(); for (const l of listeners.splice(0)) l.stop(); for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }) })

async function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'op-app-post-'))
  dirs.push(dir)
  const sent: { to: string; msg: string; fromOperator?: boolean; toldAt?: number }[] = []
  const logs: string[] = []
  const alerts: string[] = []
  const slack: { history: Record<string, RawMessage[]>; replies: RawMessage[]; down: boolean } = { history: {}, replies: [], down: false }
  const since = (list: RawMessage[], oldest: string, inclusive?: boolean) => list.filter(m => Number(m.ts) > Number(oldest) || (inclusive && m.ts === oldest))
  const api: SlackApi = {
    history: async a => ({ messages: since(slack.history[a.channel] ?? [], a.oldest, a.inclusive) }),
    replies: async a => ({ messages: since(slack.replies, a.oldest, a.inclusive) }),
    dms: async () => [{ channel: BOT_DM, user: 'UOP' }],
    otherParties: async () => [{ channel: ALICE_DM, user: 'UALICE' }, { channel: BOT_DM, user: BOT }],
  }
  const h = hydra(TOML)
  let listener: SlackListener | undefined
  const now = () => NOW_S * 1000
  const w = new ConversationTable({
    now, file: join(dir, 'w.json'), filesDir: join(dir, 'files'), log: l => logs.push(l), alert: t => { alerts.push(t) }, config: () => listener?.view() ?? view(TOML),
    deliver: async (t, msg, _key, fromOperator, toldAt): Promise<DeliverOutcome> => { if (slack.down) return refused('down'); sent.push({ to: t.to, msg, fromOperator, toldAt }); return LANDED },
  })
  let message: (e: RawEvent) => void = () => {}
  let wire: (e: RawEvent, via: 'bot' | 'user' | 'unknown') => void = () => {}
  const client = new FakeClient()
  listener = new SlackListener({ autoEnable: noToken(),
    watcher: w, hydra: () => h, app: 'default', apps: new ConnectedApps(), tokens: () => ({ app: 'xapp-S', bot: 'xoxb-S', user: 'xoxp-S' }),
    now, log: l => logs.push(l), alert: async () => true, resumes: createResumeDetector({ now, lastSleep: async () => null, log: () => {} }),
    fetch: async () => ({ ok: true }), membershipWaitMs: 20,
    createApp: () => ({
      onMessage: fn => { message = fn }, onWire: fn => { wire = fn }, onReaction: () => {}, onRename: () => {},
      channels: async () => [], start: async () => { client.emit('connected') }, stop: async () => {}, emitter: () => client,
      authTest: async () => ({ botId: 'BBOT', userId: BOT, url: 'https://x.slack.com/' }),
      userName: async () => undefined, react: async () => {}, post: async () => '9.000001', download: async () => {}, api,
    } as SlackAppLike),
  })
  listeners.push(listener)
  await listener.start()
  const settle = async () => { await Bun.sleep(5); await w.flush() }
  await settle()
  const live = async (e: RawEvent) => { const raw = { type: 'message', ...e }; wire(raw, 'user'); message(raw); await settle() }
  const pass = async () => { await catchUp(w, api, listener!.view()!, { deep: true, now, log: l => logs.push(l) }); await settle() }
  return { w, sent, logs, alerts, slack, api, live, pass }
}
type T = Awaited<ReturnType<typeof setup>>

/** Where a message under the operator's account can come from. `bound`: a session listens in ROOT. */
const PLACES: { name: string; bound?: true; raw: RawEvent; kind: string; to: string }[] = [
  { name: 'a reply in a thread a session listens to', bound: true, raw: { channel: CH, ts: at(1), thread_ts: ROOT, text: 'words' }, kind: 'follow-up', to: SESSION },
  { name: 'a tag', raw: { channel: CH, ts: at(1), text: `<@${BOT}> words` }, kind: 'mention', to: 'desk' },
  { name: 'a top-level post', raw: { channel: CH, ts: at(1), text: 'words' }, kind: 'follow-up', to: 'desk' },
  { name: "the operator's DM with the bot", raw: { channel: BOT_DM, channel_type: 'im', ts: at(1), text: 'words' }, kind: 'dm', to: 'main' },
  { name: "a DM read with the operator's token", raw: { channel: ALICE_DM, channel_type: 'im', ts: at(1), text: 'words' }, kind: 'dm', to: 'desk' },
  { name: "a group DM read with the operator's token", raw: { channel: GROUP, channel_type: 'mpim', ts: at(1), text: 'words' }, kind: 'dm', to: 'desk' },
  { name: 'a tag in a group DM', raw: { channel: GROUP, channel_type: 'mpim', ts: at(1), text: `<@${BOT}> words` }, kind: 'dm', to: 'desk' },
  { name: 'a tag in a DM with another person', raw: { channel: ALICE_DM, channel_type: 'im', ts: at(1), text: `<@${BOT}> words` }, kind: 'dm', to: 'desk' },
]
const open = (t: T, p: { bound?: true }) => { if (p.bound) t.w.bind(CH, ROOT, SESSION, 'tool') }
const said = (t: T) => t.logs.filter(l => l.includes(UNDER_OPERATOR))

describe.each(PLACES)('live: $name', p => {
  test.each(APP_SHAPES)('an app posting %s is not heard', async (_, shape) => {
    const t = await setup(); open(t, p)
    const before = t.w.list().length
    await t.live({ user: 'UOP', ...p.raw, ...shape })
    expect(t.sent).toEqual([])
    expect(t.w.list()).toHaveLength(before)   // and it opens no conversation
  })
  test.each(HAND_SHAPES)("the operator's own message is heard as theirs: %s", async (_, shape) => {
    const t = await setup(); open(t, p)
    await t.live({ user: 'UOP', ...p.raw, ...shape })
    expect(t.sent.map(s => [s.to, s.fromOperator])).toEqual([[p.to, true]])
    // Only a tag or the bot's own DM is written to the app, and so answers the questions asked before it was sent; the rest is overheard.
    expect(t.sent[0].toldAt).toBe(p.raw.text!.includes(BOT) || p.raw.channel === BOT_DM ? Math.floor(parseFloat(at(1)) * 1000) : undefined)
    expect(t.sent[0].msg).toContain(`[${p.kind} `)
    expect(t.sent[0].msg).toContain('operator=true')
  })
  test("under someone else's account an app's post made with their token is heard as before, with no operator standing", async () => {
    const t = await setup(); open(t, p)
    await t.live({ user: 'UALICE', ...p.raw, app_id: 'A1' })
    if (p.to === 'main') return expect(t.sent).toEqual([])   // main hears only the operator, by hand or not
    expect(t.sent.map(s => [s.to, s.fromOperator])).toEqual([[p.to, false]])
    expect(t.sent[0].msg).toContain('operator=false')
  })
})

describe('catch-up reads what the live stream missed by the same rule', () => {
  // A group DM is not scanned: catch-up reads one only as a thread it holds.
  for (const p of PLACES.filter(p => p.raw.channel !== GROUP && p.raw.channel !== ALICE_DM)) for (const [name, shape, heard] of [["an app's post", { app_id: 'A1' }, false], ["the operator's own", {}, true]] as const) {
    test(`${p.name}: ${name} is ${heard ? '' : 'not '}heard`, async () => {
      const t = await setup(); open(t, p)
      const { channel, channel_type: _, ...m } = p.raw
      const raw = { user: 'UOP', ...m, ...shape }
      t.w.startChannel(channel!, at(-50))
      if (p.bound) t.slack.replies = [raw]; else t.slack.history[channel!] = [raw]
      await t.pass()
      expect(t.sent.map(s => s.to)).toEqual(heard ? [p.to] : [])
    })
  }
})

describe('what is said about it', () => {
  test('in a conversation, or tagging the bot, it is said once and truly: the app is not called undeclared', async () => {
    const t = await setup(); t.w.bind(CH, ROOT, SESSION, 'tool')
    for (const e of [{ ts: at(1), thread_ts: ROOT, text: 'x' }, { ts: at(2), text: `<@${BOT}> x` }]) for (let i = 0; i < 2; i++) await t.live({ channel: CH, user: 'UOP', app_id: 'A1', ...e })
    expect(said(t)).toHaveLength(2)
    expect(t.logs.join('')).not.toContain('does not declare')
  })
  test('in a DM it is said', async () => {
    const t = await setup()
    await t.live({ channel: BOT_DM, channel_type: 'im', user: 'UOP', app_id: 'A1', ts: at(1), text: 'x' })
    expect(said(t)).toHaveLength(1)
  })
})

test('one accepted before this rule and still owed is settled, and said', async () => {
  const t = await setup(); t.w.bind(CH, ROOT, SESSION, 'tool')
  const m: RawMessage = { user: 'UOP', ts: at(1), thread_ts: ROOT, text: 'words' }
  // The build before this rule kept no mark, so it took the post as typed.
  t.slack.down = true
  await t.live({ channel: CH, ...m })
  expect(t.w.get(CH, ROOT)!.owed).toEqual([at(1)])
  t.slack.down = false
  t.slack.replies = [{ ...m, app_id: 'A1' }]
  await t.pass()
  expect(t.w.get(CH, ROOT)!.owed ?? []).toEqual([])
  expect(t.sent).toEqual([])
  expect(said(t)).toHaveLength(1)
  expect(t.logs.join('')).not.toContain('no longer declares')
})

describe('an edit', () => {
  const edit = (shape: Partial<RawMessage>, text = 'after'): RawEvent => ({ channel: CH, ts: at(9), subtype: 'message_changed',
    message: { ts: at(1), thread_ts: ROOT, user: 'UOP', text, edited: { user: 'UOP', ts: at(8) }, ...shape }, previous_message: { ts: at(1), user: 'UOP', text: 'before' } })

  test.each(APP_SHAPES)("of an app's post made %s is not heard", async (_, shape) => {
    const t = await setup(); t.w.bind(CH, ROOT, SESSION, 'tool')
    await t.live(edit(shape))
    expect(t.sent).toEqual([])
  })
  test.each(HAND_SHAPES)("of the operator's own message is heard: %s", async (_, shape) => {
    const t = await setup(); t.w.bind(CH, ROOT, SESSION, 'tool')
    await t.live(edit(shape))
    expect(t.sent).toHaveLength(1)
    expect(t.sent[0].msg).toContain('| after')
  })
  test("owed from before this rule: let go when the message read back is an app's, delivered when it is the operator's", async () => {
    for (const [shape, heard] of [[{ app_id: 'A1' }, false], [{}, true]] as const) {
      const t = await setup(); t.w.bind(CH, ROOT, SESSION, 'tool')
      t.slack.down = true
      await t.live(edit({}))
      expect(t.w.get(CH, ROOT)!.owedEdits).toBeDefined()
      t.slack.down = false
      t.slack.replies = [{ ...edit(shape).message! }]
      await retryOwedEdits(t.w, t.api, { log: () => {} })
      await t.w.flush()
      expect(t.w.get(CH, ROOT)!.owedEdits).toBeUndefined()
      expect(t.sent).toHaveLength(heard ? 1 : 0)
    }
  })
})
