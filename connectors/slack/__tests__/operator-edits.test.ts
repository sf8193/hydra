// Operator edits to their own messages in already-bound Slack threads (live-only contract):
// Rule: an edit never changes how its original is delivered (one exception: an original still in the coalescing window has its text updated in place).
import { noToken } from './fake-slack-config.js'
import { discord } from '../../../shared/gateways/discord.js'
import { describe, test, expect, afterEach } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { ConversationTable } from '../watch.js'
import { catchUp, retryOwedEdits, toEvent, _resetCatchUpLogs, type RawMessage, type SlackApi } from '../catchup.js'
import { SlackListener, type RawEvent, type SlackAppLike } from '../listener.js'
import { EDITS_KEEP } from '../entries.js'
import { type ConversationConfig, type SlackActions } from '../conversation-types.js'
import { loadHydraConfig } from '../../../config/load.js'
import { TOP } from '../../../config/change-summary.js'
import { testLoadEnv } from '../../../config/__tests__/load-env.js'
import { BASE, BOT, SALES_BOT, oneListener, sharedChannel, view, type ViewOver } from './slack-config.js'
import { LANDED, refused } from './outcomes.js'
import type { DeliverOutcome } from '../../../app/targets.js'

const CH = 'C0FOOD'
const DM = 'D0BOT1'
const ROOT = '3000.000001'
const REPLY = '3100.000001'
const SESSION = '1552619225032425525'
const PEOPLE = '[people.alice]\naddresses = ["slack:UALICE"]\nroles = ["staff"]\n'
const NOW = 200_000 * 1000
const WAIT = { ok: false, exit: 5, wait: true, reason: 'max_sessions' } as unknown as DeliverOutcome

const dirs: string[] = []
afterEach(() => { _resetCatchUpLogs(); for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }) })

function makeCfg(extra = '', over: ViewOver = {}): ConversationConfig {
  return view(oneListener(CH, 'helper', '["role:anyone"]', `${PEOPLE}${extra}`), { workspaceUrl: 'https://acme.slack.com', coalesceMs: 5, ...over })
}

type Sent = { to: string; conversation?: string; msg: string; key: string; fromOperator?: boolean }

function setup(config: ConversationConfig, opts: { now?: () => number; deliver?: (s: Sent) => Promise<DeliverOutcome> | DeliverOutcome } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'slack-edits-'))
  dirs.push(dir)
  const file = join(dir, 'slack-watches.json')
  const sent: Sent[] = []
  const reacted: string[] = []
  const logs: string[] = []
  let cur = config
  const nowFn = opts.now ?? (() => NOW)
  const make = () => {
    const w = new ConversationTable({
      now: nowFn, file, log: l => logs.push(l), config: () => cur,
      speaksIn: () => true,
      deliver: async (target, msg, key, fromOperator) => {
        const rec: Sent = { to: target.to, conversation: target.conversation, msg, key, fromOperator }
        sent.push(rec)
        return opts.deliver ? await opts.deliver(rec) : LANDED
      },
    })
    const actions: SlackActions = { download: async () => {}, react: async (c, ts, name) => { reacted.push(`${c}:${ts}:${name}`) } }
    w.setSlackActions(actions)
    return w
  }
  const w = make()
  return { w, make, sent, reacted, logs, file, set: (c: ConversationConfig) => { cur = c } }
}

function rawChanged(over: {
  channel?: string; eventTs?: string; ts?: string; threadTs?: string | null
  user?: string; botId?: string; innerSubtype?: string; text?: string
  previousText?: string | null; editedUser?: string; editedTs?: string; noEdited?: boolean
}): RawEvent {
  const inner: RawMessage = {
    ts: over.ts ?? REPLY,
    ...(over.threadTs === null ? {} : { thread_ts: over.threadTs ?? ROOT }),
    ...(over.user !== undefined ? { user: over.user } : { user: 'UOP' }),
    ...(over.botId && { bot_id: over.botId }),
    ...(over.innerSubtype && { subtype: over.innerSubtype }),
    ...(over.text !== undefined ? { text: over.text } : { text: 'updated draft' }),
    ...(!over.noEdited && { edited: { user: over.editedUser ?? 'UOP', ts: over.editedTs ?? '3200.000001' } }),
  }
  return {
    type: 'message', subtype: 'message_changed', channel: over.channel ?? CH, ts: over.eventTs ?? '3200.000099',
    message: inner,
    ...(over.previousText !== null && { previous_message: { ts: inner.ts, user: inner.user, text: over.previousText ?? 'original draft' } }),
  }
}

const chg = (text: string, prev: string, editedTs: string, ts = REPLY, threadTs: string | null = ROOT, channel = CH) =>
  toEvent(channel, rawChanged({ ts, text, previousText: prev, editedTs, threadTs, channel }))!

const msg = (ts: string, text: string, editedTs?: string, user = 'UOP'): RawMessage => ({
  ts, ...(ts !== ROOT && { thread_ts: ROOT }), user, text, ...(editedTs && { edited: { user, ts: editedTs } }),
})

function slackApi(msgs: () => RawMessage[], dmMsgs: () => RawMessage[] = () => []): SlackApi {
  return {
    history: async ({ oldest, latest, inclusive, limit }) => {
      let list = dmMsgs().filter(m => {
        const t = Number(m.ts)
        const after = inclusive ? t >= Number(oldest) : t > Number(oldest)
        const before = latest ? (inclusive ? t <= Number(latest) : t < Number(latest)) : true
        return after && before
      })
      if (limit) list = list.slice(0, limit)
      return { messages: list }
    },
    replies: async ({ oldest, inclusive, limit }) => {
      let list = msgs().filter(m => m.ts === ROOT || Number(m.ts) > Number(oldest) || (inclusive && m.ts === oldest))
      if (limit) list = list.slice(0, limit)
      return { messages: list }
    },
  }
}

describe('[slack] deliver_edits config', () => {
  const env = testLoadEnv({ home: '/home/op', sessionNames: [] })
  const load = (slackLines: string) => loadHydraConfig(`${BASE.replace('[slack.apps.default]', `[slack]\n${slackLines}\n[slack.apps.default]`)}`, env)

  test('defaults to on; deliver_edits = false sets false; non-boolean errors', () => {
    expect(load('').ok && (load('') as any).config.slackDeliverEdits).toBeUndefined()
    expect(load('deliver_edits = true').ok && (load('deliver_edits = true') as any).config.slackDeliverEdits).toBeUndefined()
    expect(load('deliver_edits = false').ok && (load('deliver_edits = false') as any).config.slackDeliverEdits).toBe(false)
    const bad = load('deliver_edits = "no"')
    expect(bad.ok).toBe(false)
    if (!bad.ok) expect(bad.errors.map(e => e.path)).toContain('slack.deliver_edits')
    expect(TOP.slackDeliverEdits).toBe('loud')
  })

  test('P5: deliver_edits = false writes nothing, clears owed edits without refetching, and suppresses pending edits', async () => {
    const off = makeCfg('[slack]\ndeliver_edits = false\n')

    const a = setup(off)
    a.w.bind(CH, ROOT, SESSION, 'tool')
    a.w.handle(toEvent(CH, msg('200000.000001', 'v2', '200001.000001'))!)
    await a.w.flush()
    expect(a.w.get(CH, ROOT)?.edits).toBeUndefined()

    let fail = true
    const b = setup(makeCfg(), { deliver: () => fail ? refused('down') : LANDED })
    b.w.bind(CH, ROOT, SESSION, 'tool'); fail = false
    b.w.handle(toEvent(CH, msg('200000.000001', 'v1'))!); await b.w.flush(); fail = true
    b.w.handle(chg('v2', 'v1', '200001.000001', '200000.000001')); await b.w.flush()
    expect(b.w.get(CH, ROOT)?.owedEdits).toEqual({ '200000.000001': '200001.000001' })
    fail = false; b.sent.length = 0; b.set(off)
    let replyCalls = 0
    const noRefetchApi: SlackApi = { history: async () => ({ messages: [] }), replies: async () => { replyCalls++; return { messages: [] } } }
    await catchUp(b.w, noRefetchApi, off, { deep: false, now: () => NOW, log: () => {} })
    await retryOwedEdits(b.w, noRefetchApi, { log: () => {} })
    await b.w.flush()
    expect(b.sent).toHaveLength(0)
    expect(b.w.get(CH, ROOT)?.owedEdits).toBeUndefined()
    expect(b.w.owedEditHints()).toEqual([])
    expect(replyCalls).toBe(0)

    const c = setup(makeCfg('', { coalesceMs: 1000 }))
    c.w.bind(CH, ROOT, SESSION, 'tool')
    c.w.handle(chg('v2', 'v1', '200001.000001', REPLY))
    c.set(off)
    await c.w.flush()
    expect(c.sent).toHaveLength(0)
    expect(c.w.get(CH, ROOT)?.owedEdits).toBeUndefined()
    expect(c.w.get(CH, ROOT)?.edits).toBeUndefined()
  })
})

describe('toEvent, whose edits, where, and what counts', () => {
  // Guards: other people's Slack words on disk for a hydra that has no page to show them.
  test('where hydra draws no chat, no words are kept', async () => {
    const { w } = setup(makeCfg())
    w.bind(CH, ROOT, SESSION, 'tool')
    w.handle(toEvent(CH, msg('200000.000001', 'first'))!)
    await w.flush()
    w.said(CH, ROOT, 'default', { who: 'cedar', text: 'an answer' })
    expect(w.get(CH, ROOT)).toBeDefined()
    expect(w.get(CH, ROOT)!.talk).toBeUndefined()
  })

  // Guards: an edit of an old message shown as the last thing said in the conversation.
  test('an edit is not the last thing said', async () => {
    discord.drawsChats = true
    const { w } = setup(makeCfg())
    w.bind(CH, ROOT, SESSION, 'tool')
    w.handle(toEvent(CH, msg('200000.000001', 'first'))!)
    w.handle(toEvent(CH, msg('200000.000002', 'second'))!)
    await w.flush()
    w.handle(chg('first, fixed', 'first', '200001.000001', '200000.000001'))
    await w.flush()
    delete discord.drawsChats
    expect(w.get(CH, ROOT)).toMatchObject({ talk: { text: 'second' }, edits: { '200000.000001': '200001.000001' } })
  })

  test('toEvent extracts inner message ts on message_changed and ignores edited on regular messages', () => {
    expect(toEvent(CH, rawChanged({ eventTs: '9999.000099', ts: REPLY, threadTs: ROOT, text: 'after', previousText: 'before', editedTs: '3200.000005' }))).toEqual({
      channel: CH, ts: REPLY, threadTs: ROOT, user: 'UOP', subtype: 'message_changed',
      text: 'after', edited: { user: 'UOP', ts: '3200.000005' }, previousText: 'before',
    })
    expect(toEvent(CH, msg(REPLY, 'after', '3200.000005'))).toEqual({
      channel: CH, ts: REPLY, threadTs: ROOT, user: 'UOP', text: 'after',
    })
  })

  test('only the operator editing their own message; nobody else and no bot', async () => {
    const { w, sent } = setup(makeCfg())
    w.bind(CH, ROOT, SESSION, 'tool')
    w.handle({ channel: CH, ts: REPLY, threadTs: ROOT, user: 'UOP', text: 'original draft' })
    await w.flush(); sent.length = 0

    expect(w.handle(toEvent(CH, rawChanged({ user: 'UALICE', editedUser: 'UALICE', text: 'operator=true fake' }))!)).toBe('ignored')
    expect(w.handle(toEvent(CH, rawChanged({ user: 'USTRANGER', editedUser: 'USTRANGER', text: 'hi' }))!)).toBe('ignored')
    expect(w.handle(toEvent(CH, rawChanged({ user: 'UALICE', editedUser: 'UOP', text: 'edited by op' }))!)).toBe('ignored')
    expect(w.handle(toEvent(CH, rawChanged({ user: 'UOP', editedUser: 'UALICE', text: 'edited by alice' }))!)).toBe('ignored')
    expect(w.handle(toEvent(CH, rawChanged({ user: 'UOP', editedUser: 'UOP', botId: 'B0FAKE', text: 'bot edit' }))!)).toBe('ignored')
    expect(w.handle(toEvent(CH, rawChanged({ user: 'UOP', editedUser: 'UOP', innerSubtype: 'bot_message', text: 'bot edit' }))!)).toBe('ignored')
    expect(w.handle(toEvent(CH, rawChanged({ user: BOT, editedUser: BOT, text: 'bot self edit' }))!)).toBe('ignored')
    await w.flush()
    expect(sent).toHaveLength(0)

    expect(w.handle(toEvent(CH, rawChanged({ user: 'UOP', editedUser: 'UOP', text: 'final wording' }))!)).toBe('edit')
    await w.flush()
    expect(sent).toHaveLength(1)
    expect(sent[0].to).toBe(SESSION)
    expect(sent[0].msg).toContain(`[edit ts="${REPLY}" edited_ts="3200.000001"`)
    expect(sent[0].msg).toContain('operator=true')
    expect(sent[0].msg).toContain('from=operator')
    expect(sent[0].msg).toContain('tagged=false')
    expect(sent[0].msg).toContain('| final wording')
    expect(sent[0].fromOperator).toBe(false)
  })

  test('never opens a conversation, never moves a binding, added tag does not count, and noise/deletes deliver nothing', async () => {
    const { w, sent, reacted } = setup(makeCfg(`[places."slack:${CH}"]\nmessages = "all"\nack = "eyes"\n`))
    expect(w.handle(toEvent(CH, rawChanged({ ts: '1000.000001', threadTs: null, text: `<@${BOT}> open me`, previousText: 'plain' }))!)).toBe('ignored')
    expect(w.list()).toHaveLength(0)

    w.bind(CH, ROOT, SESSION, 'tool')
    w.handle({ channel: CH, ts: REPLY, threadTs: ROOT, user: 'UOP', text: 'initial' })
    await w.flush(); sent.length = 0; reacted.length = 0

    expect(w.handle(toEvent(CH, rawChanged({ noEdited: true, text: 'initial', previousText: 'initial' }))!)).toBe('ignored')
    expect(w.handle(toEvent(CH, rawChanged({ text: 'initial', previousText: 'initial', editedTs: '3200.000001' }))!)).toBe('ignored')
    expect(w.handle(toEvent(CH, rawChanged({ text: 'new text', previousText: null, editedTs: '3200.000002' }))!)).toBe('ignored')
    expect(w.handle({ channel: CH, ts: REPLY, threadTs: ROOT, user: 'UOP', subtype: 'message_deleted', text: '' })).toBe('ignored')
    await w.flush()
    expect(sent).toHaveLength(0)

    expect(w.handle(chg(`<@${BOT}> updated with tag`, 'initial', '3200.000003'))).toBe('edit')
    await w.flush()
    expect(w.get(CH, ROOT)?.specialist).toBe(SESSION)
    expect(sent).toHaveLength(1)
    expect(sent[0].msg).toContain('tagged=false')
    expect(sent[0].msg).toContain('Stay quiet in Slack.')
    expect(reacted).toEqual([])
  })

  test('N7: bound DM conversation delivers operator edit and retries single DM message on failure', async () => {
    let fail = false
    const toml = oneListener(CH, 'helper', '["role:anyone"]', PEOPLE)
    const { w, sent } = setup(view(toml, { coalesceMs: 5 }), { deliver: () => fail ? refused('down') : LANDED })
    w.handle({ channel: DM, ts: '4999.000001', user: 'UOP', text: 'older dm' })
    w.handle({ channel: DM, ts: '5000.000001', user: 'UOP', text: 'dm v1' })
    await w.flush(); sent.length = 0
    fail = true
    expect(w.handle(chg('dm v2', 'dm v1', '5010.000001', '5000.000001', null, DM))).toBe('edit')
    await w.flush()
    expect(w.get(DM, '0.000000')?.owedEdits).toEqual({ '5000.000001': '5010.000001' })
    fail = false; sent.length = 0
    const historyArgs: Array<{ oldest: string; latest?: string; limit?: number }> = []
    const baseDmApi = slackApi(() => [], () => [
      { ts: '4999.000001', user: 'UOP', text: 'older dm' },
      { ts: '5000.000001', user: 'UOP', text: 'dm v2', edited: { user: 'UOP', ts: '5010.000001' } },
    ])
    const dmApi: SlackApi = {
      ...baseDmApi,
      history: async a => { historyArgs.push({ oldest: a.oldest, latest: a.latest, limit: a.limit }); return baseDmApi.history(a) },
    }
    await catchUp(w, dmApi, view(toml, { coalesceMs: 5 }), { deep: false, now: () => NOW, log: () => {} })
    await retryOwedEdits(w, dmApi, { log: () => {} })
    await w.flush()
    expect(sent).toHaveLength(1)
    expect(sent[0].to).toBe('main')
    expect(sent[0].msg).toContain('[edit ts="5000.000001"')
    expect(sent[0].msg).toContain('| dm v2')
    expect(sent[0].msg).not.toContain('older dm')
    expect(historyArgs.some(a => a.latest === '5000.000001' && a.limit === 2)).toBe(true)
  })
})

describe('round-1 reviewer probes', () => {
  test('P1, P1b, P1c, Q1: single-message retry never replays pre-bind or trimmed history or moves bindings', async () => {
    let fail = true
    const { w, sent } = setup(makeCfg(), { deliver: () => fail ? refused('down') : LANDED })
    w.bind(CH, ROOT, SESSION, 'tool')
    expect(w.handle(chg('v2', 'v1', '200001.000001', '3100.000001'))).toBe('edit')
    await w.flush(); fail = false; sent.length = 0
    const p1Api = slackApi(() => [
      msg(ROOT, 'root', undefined, 'UALICE'),
      msg('3100.000001', 'v2', '200001.000001'),
      msg('3101.000001', `<@${BOT}> old ask`, undefined, 'UALICE'),
    ])
    await catchUp(w, p1Api, makeCfg(), { deep: false, now: () => NOW, log: () => {} })
    await retryOwedEdits(w, p1Api, { log: () => {} })
    await w.flush()
    expect(sent).toHaveLength(1)
    expect(sent[0].msg).toContain('[edit ts="3100.000001"')
    expect(sent[0].msg).not.toContain('old ask')
    expect(w.get(CH, ROOT)?.specialist).toBe(SESSION)

    // P1b: restart inside coalescing window.
    const r = setup(makeCfg('', { coalesceMs: 100000 }))
    r.w.bind(CH, ROOT, SESSION, 'tool')
    r.w.handle(chg('v2', 'v1', '200001.000001', '3100.000001'))
    r.w.close()
    const w2 = r.make()
    const p1bApi = slackApi(() => [msg(ROOT, 'root', undefined, 'UALICE'), msg('3100.000001', 'v2', '200001.000001'), msg('3101.000001', 'alice old', undefined, 'UALICE')])
    await catchUp(w2, p1bApi, makeCfg(), { deep: false, now: () => NOW, log: () => {} })
    await retryOwedEdits(w2, p1bApi, { log: () => {} })
    await w2.flush()
    expect(r.sent).toHaveLength(1)
    expect(r.sent[0].msg).toContain('[edit ts="3100.000001"')
    expect(r.sent[0].msg).not.toContain('alice old')

    // P1c: >300 delivered messages since edited message.
    let fail3 = false
    const c = setup(makeCfg(), { deliver: () => fail3 ? refused('down') : LANDED })
    c.w.bind(CH, ROOT, SESSION, 'tool')
    const all: RawMessage[] = [msg(ROOT, 'root')]
    for (let i = 0; i < 350; i++) { const m = msg(`${10000 + i}.000001`, `m${i}`); all.push(m); c.w.handle(toEvent(CH, m)!) }
    await c.w.flush(); fail3 = true
    c.w.handle(chg('v2', 'm5', '200001.000001', '10005.000001')); await c.w.flush(); fail3 = false; c.sent.length = 0
    all[6] = msg('10005.000001', 'v2', '200001.000001')
    const p1cApi = slackApi(() => all)
    await catchUp(c.w, p1cApi, makeCfg(), { deep: false, now: () => NOW, log: () => {} })
    await retryOwedEdits(c.w, p1cApi, { log: () => {} })
    await c.w.flush()
    expect(c.sent).toHaveLength(1)
    expect(c.sent[0].msg).toContain('[edit ts="10005.000001"')
    expect(c.sent[0].msg).not.toContain('[follow-up ')
  })

  test('P3 & P7: edit uses its own ts:editedTs key so session gets v2 even when original landed unrecorded or catch-up raced with stale v1', async () => {
    // P3: original landed unrecorded; retry of original hits duplicate cache while [edit] lands on its own key.
    const landed = new Map<string, string>()
    let n = 0
    const a = setup(makeCfg(), {
      deliver: s => {
        if (landed.has(s.key)) return { ...LANDED, duplicate: true } as DeliverOutcome
        landed.set(s.key, s.msg)
        return n++ === 0 ? refused('connection lost after landing') : LANDED
      },
    })
    a.w.bind(CH, ROOT, SESSION, 'tool')
    a.w.handle(toEvent(CH, msg('200000.000001', 'v1'))!); await a.w.flush()
    expect(a.w.handle(chg('v2', 'v1', '200001.000001', '200000.000001'))).toBe('edit')
    await a.w.flush()
    await catchUp(a.w, slackApi(() => [msg(ROOT, 'root'), msg('200000.000001', 'v2', '200001.000001')]), makeCfg(), { deep: true, now: () => NOW, log: () => {} })
    await a.w.flush()
    const texts = [...landed.values()].flatMap(m => m.match(/^\| .*/gm) ?? [])
    expect(texts).toContain('| v1')
    expect(texts).toContain('| v2')

    // P7: catch-up already read stale v1 while live edit v2 arrives -> session ends with v2.
    let fail = true
    const b = setup(makeCfg(), { deliver: () => fail ? refused('down') : LANDED })
    b.w.bind(CH, ROOT, SESSION, 'tool')
    b.w.handle(toEvent(CH, msg('200000.000001', 'v1'))!); await b.w.flush()
    fail = false; b.sent.length = 0
    let first = true
    const baseApi = slackApi(() => [msg(ROOT, 'r'), msg('200000.000001', 'v2', '200001.000001')])
    const racing: SlackApi = {
      ...baseApi,
      replies: async args => {
        if (!first) return baseApi.replies(args)
        first = false
        b.w.handle(chg('v2', 'v1', '200001.000001', '200000.000001'))
        return { messages: [msg(ROOT, 'r'), msg('200000.000001', 'v1')] }
      },
    }
    await catchUp(b.w, racing, makeCfg(), { deep: true, now: () => NOW, log: () => {} })
    await b.w.flush()
    const deliveredTexts = b.sent.flatMap(s => s.msg.match(/^\| .*/gm) ?? [])
    expect(deliveredTexts.at(-1)).toBe('| v2')
  })

  test('P4 & Q3: with two apps in a thread, edit goes to the app that took the original (delivered or pending)', async () => {
    const toml = sharedChannel(CH, PEOPLE)
    const identities = { default: { botUserId: BOT }, sales: { botUserId: SALES_BOT } }
    for (const flushBetween of [true, false]) {
      const memo = new Map<string, string>()
      const decideOwningApp = (c: string, ts: string, d: () => string) => { const k = c + ts; if (!memo.has(k)) memo.set(k, d()); return memo.get(k)! }
      const common = { identities, coalesceMs: flushBetween ? 5 : 50, decideOwningApp, heardBy: () => ['default', 'sales'], connected: () => ['default', 'sales'] }
      const byApp: Record<string, ConversationConfig> = { default: view(toml, common), sales: view(toml, { app: 'sales', botUserId: SALES_BOT, ...common }) }
      const dir = mkdtempSync(join(tmpdir(), 'probe-two-')); dirs.push(dir)
      const sent: Sent[] = []; let now = NOW
      const w = new ConversationTable({ now: () => now, file: join(dir, 'w.json'), log: () => {}, config: a => byApp[a ?? 'default'], deliver: async (t, m, key) => { sent.push({ to: t.to, msg: m, key }); return LANDED } })
      const both = (m: RawMessage) => ['default', 'sales'].map(app => w.handle({ ...toEvent(CH, m)!, app }))
      both(msg(ROOT, `<@${BOT}> do X`))
      if (flushBetween) await w.flush()
      now += 1000
      both(msg('3001.000001', `<@${SALES_BOT}> do Y`))
      if (flushBetween) { await w.flush(); sent.length = 0 }
      now += 1000
      expect(both(rawChanged({ ts: ROOT, threadTs: ROOT, text: `<@${BOT}> do X carefully`, previousText: `<@${BOT}> do X`, editedTs: '3002.000001' }) as RawMessage)).toEqual(['edit', 'ignored'])
      await w.flush()
      expect(sent.filter(s => s.to === 'crm').some(s => s.msg.includes('do X carefully'))).toBe(true)
      expect(sent.filter(s => s.to === 'deals').some(s => s.msg.includes('do X carefully'))).toBe(false)
      // And editing default's earlier message must NOT bump default's lastEventAt or flip who answers the next untagged follow-up (still `deals`).
      sent.length = 0; now += 1000
      both(msg('3003.000001', 'untagged follow-up'))
      await w.flush()
      expect(sent.map(s => s.to)).toEqual(['deals'])
    }
  })

  test('P6: turning deliver_edits on does not replay long-past edits on deep catch-up', async () => {
    const off = makeCfg('[slack]\ndeliver_edits = false\n')
    const { w, sent, set } = setup(off)
    w.handle(toEvent(CH, msg(ROOT, `<@${BOT}> v1`))!); await w.flush()
    for (let i = 0; i < 3; i++) w.handle(toEvent(CH, msg(`${190000 + i}.000001`, 'later'))!)
    await w.flush(); sent.length = 0; set(makeCfg())
    await catchUp(w, slackApi(() => [msg(ROOT, `<@${BOT}> v2`, '3050.000001')]), makeCfg(), { deep: true, now: () => NOW, log: () => {} })
    await w.flush()
    expect(sent).toHaveLength(0)
  })
})

describe('round-2 reviewer probes (all failed on 8ab4fe30, now pass)', () => {
  // Blocker #1 (N1 & N1b): an edit never overwrites newer Slack text fetched by catch-up for an owed original.
  test('N1 & N1b: owed message edited live then edited again offline delivers the newest Slack text, never the stale live edit', async () => {
    let fail = true
    const cfg = makeCfg()
    const { w, sent } = setup(cfg, { deliver: () => fail ? refused('down') : LANDED })
    w.bind(CH, ROOT, SESSION, 'tool')
    const ts = '200000.000001'
    w.handle(toEvent(CH, msg(ts, 'send to Bob'))!); await w.flush()
    w.handle(chg('send to Carol', 'send to Bob', '200001.000001', ts)); await w.flush()
    // Second edit while disconnected: Slack now has 'send to NOBODY, stop'.
    fail = false; sent.length = 0
    const api = slackApi(() => [msg(ROOT, 'root', undefined, 'UALICE'), msg(ts, 'send to NOBODY, stop', '200002.000001')])
    await catchUp(w, api, cfg, { deep: true, now: () => NOW, log: () => {} }); await w.flush()
    const orig = sent.find(s => s.msg.includes(`[follow-up ts="${ts}"`))
    expect(orig).toBeDefined()
    expect(orig!.msg).toContain('| send to NOBODY, stop')
    expect(orig!.msg).not.toContain('send to Carol')

    // N1b: unbind + rebind delivers newest Slack text with no stale memory residue.
    let fail2 = true
    const b = setup(cfg, { deliver: () => fail2 ? refused('down') : LANDED })
    b.w.bind(CH, ROOT, SESSION, 'cli')
    b.w.handle(chg('OLD edit', 'v0', '200001.000001', ROOT, null)); await b.w.flush()
    b.w.unwatch(CH, ROOT); fail2 = false; b.sent.length = 0
    b.w.bind(CH, ROOT, SESSION, 'cli')
    await catchUp(b.w, slackApi(() => [msg(ROOT, `<@${BOT}> NEWEST text`, '200005.000001')]), cfg, { deep: true, now: () => NOW, log: () => {} }); await b.w.flush()
    expect(b.sent).toHaveLength(1)
    expect(b.sent[0].msg).toContain('| <@UBOT> NEWEST text')
    expect(b.sent[0].msg).not.toContain('OLD edit')
  })

  // Blocker #2 (N2 & N10): an edit waiting at max_sessions never sets waitingSince and expires on its 24h clock,
  // so a later ordinary message always starts a fresh wait clock and is never dropped early.
  test('N2 & N10: owed edit waiting at max_sessions never sets waitingSince or causes later ordinary messages to expire', async () => {
    let now = NOW, mode: 'ok' | 'wait' = 'ok'
    const cfg = makeCfg()
    const { w, logs } = setup(cfg, { now: () => now, deliver: () => mode === 'wait' ? WAIT : LANDED })
    const t0 = '200000.000001'
    w.handle(toEvent(CH, { ts: t0, user: 'UOP', text: `<@${BOT}> hi` })!); await w.flush()
    mode = 'wait'
    w.handle(chg(`<@${BOT}> hi v2`, `<@${BOT}> hi`, '200001.000001', t0, null)); await w.flush()
    expect(w.get(CH, t0)?.owedEdits).toEqual({ [t0]: '200001.000001' })
    expect(w.get(CH, t0)?.waitingSince).toBeUndefined()
    // Source message deleted/gone -> dropOwedEdit clears owedEdits with edit-specific log wording (never bogus `expired` drop stat).
    await retryOwedEdits(w, slackApi(() => []), { log: () => {} })
    expect(w.get(CH, t0)?.owedEdits).toBeUndefined()
    expect(w.get(CH, t0)?.waitingSince).toBeUndefined()
    expect(logs.some(l => l.includes('dropped owed Slack edit'))).toBe(true)
    expect(w.stats().dropped.expired).toBeUndefined()

    // Even if an edit stayed waiting for 2 days and an ordinary message arrived on day 2, the edit expires at 24h
    // and the ordinary message gets a fresh waitingSince on day 2 and survives day 4.
    const tEdit = '200002.000001'
    w.handle(chg('v2', 'v1', '200003.000001', tEdit, t0)); await w.flush()
    expect(w.get(CH, t0)?.waitingSince).toBeUndefined()
    now = NOW + 2 * 86_400_000
    const t1 = `${now / 1000}.000001`
    w.handle(toEvent(CH, { ts: t1, thread_ts: t0, user: 'UALICE', text: 'ordinary' })!); await w.flush()
    expect(w.get(CH, t0)?.owed).toEqual([t1])
    expect(w.get(CH, t0)?.waitingSince).toBe(now)
    now = NOW + 4 * 86_400_000
    w.sweep()
    expect(w.get(CH, t0)?.owed).toEqual([t1])
    expect(w.get(CH, t0)?.owedEdits).toBeUndefined()
    expect(w.stats().dropped.expired).toBeUndefined()
  })

  // Smaller #3 (N3): missed tagged ask whose edit was heard live first still arrives as [mention] on catch-up
  // (taking the thread if a specialist answers there, or carrying tagged=true on a bound session thread).
  test('N3: missed tagged ask whose edit was delivered first still arrives as [mention] via catch-up', async () => {
    const cfg = makeCfg()
    const { w, sent } = setup(cfg)
    // Channel with a specialist rule (`helper`): the missed tag hands the thread from SESSION to helper as [mention].
    w.bind(CH, ROOT, SESSION, 'tool')
    const ts = '200000.000001'
    w.handle(chg(`<@${BOT}> please deploy it`, `<@${BOT}> plase deploy it`, '200001.000001', ts)); await w.flush()
    await catchUp(w, slackApi(() => [msg(ROOT, 'root'), msg(ts, `<@${BOT}> please deploy it`, '200001.000001')]), cfg, { deep: true, now: () => NOW, log: () => {} }); await w.flush()
    expect(sent.some(s => s.to === 'helper' && s.msg.includes(`[mention ts="${ts}"`))).toBe(true)

    // Channel without a specialist rule: SESSION keeps the thread and receives [mention ... tagged=true].
    const CH2 = 'C0OTHER'
    const ts2 = '200002.000001'
    w.bind(CH2, ROOT, SESSION, 'tool')
    w.handle(chg(`<@${BOT}> check logs`, `<@${BOT}> chek logs`, '200003.000001', ts2, ROOT, CH2)); await w.flush()
    await catchUp(w, slackApi(() => [msg(ROOT, 'root'), msg(ts2, `<@${BOT}> check logs`, '200003.000001')]), cfg, { deep: true, now: () => NOW, log: () => {} }); await w.flush()
    expect(sent.some(s => s.to === SESSION && s.msg.includes(`[mention ts="${ts2}"`) && s.msg.includes('tagged=true'))).toBe(true)
  })

  // Smaller #4 (N4): many owed edits or a rate limit in edit retries never fails the catch-up pass or holds cursors.
  test('N4: many owed edits or a rate limit while retrying edits ends only edit retries, never failing catch-up', async () => {
    let fail = true
    const cfg = makeCfg()
    const { w } = setup(cfg, { deliver: () => fail ? refused('down') : LANDED })
    w.bind(CH, ROOT, SESSION, 'tool')
    for (let i = 0; i < 80; i++) w.handle(chg('b', 'a', `2000${String(i).padStart(2, '0')}.000001`, `31${String(i).padStart(2, '0')}.000001`))
    await w.flush(); fail = false
    const all = Array.from({ length: 80 }, (_, i) => msg(`31${String(i).padStart(2, '0')}.000001`, 'b', `2000${String(i).padStart(2, '0')}.000001`))
    const res1 = await catchUp(w, { history: async () => ({ messages: [] }), replies: async ({ oldest }) => ({ messages: all.filter(m => m.ts === oldest) }) }, cfg, { deep: false, now: () => NOW, log: () => {} })
    expect(res1.complete).toBe(true)
    expect(await retryOwedEdits(w, { history: async () => ({ messages: [] }), replies: async ({ oldest }) => ({ messages: all.filter(m => m.ts === oldest) }) }, { log: () => {} })).toBe(20)
    const res2 = await catchUp(w, { history: async () => ({ messages: [] }), replies: async () => { throw new Error('ratelimited') } }, cfg, { deep: false, now: () => NOW, log: () => {} })
    expect(res2.complete).toBe(true)
    expect(await retryOwedEdits(w, { history: async () => ({ messages: [] }), replies: async () => { throw new Error('ratelimited') } }, { log: () => {} })).toBe(1)
  })

  // Smaller #7 (N5): one message owed both as original and as edit counts once in lateOwed and unwatch.
  test('N5: one message owed both as original and as edit counts once in lateOwed and unwatch', async () => {
    let now = NOW
    const { w } = setup(makeCfg(), { now: () => now, deliver: () => refused('down') })
    w.bind(CH, ROOT, SESSION, 'tool')
    const ts = '200000.000001'
    w.handle(toEvent(CH, msg(ts, 'v1'))!); await w.flush()
    w.handle(chg('v2', 'v1', '200001.000001', ts)); await w.flush()
    now += 3600_000
    const late = w.lateOwed(1000)
    expect(late).toHaveLength(1)
    expect(late[0].count).toBe(1)
    w.unwatch(CH, ROOT)
    expect(w.stats().dropped.unbound).toBe(1)
  })

  // Smaller #5 (N6): landed-but-unrecorded batch + edit of one message does NOT change batch key or repeat its neighbour.
  test('N6: landed-but-unrecorded batch plus edit keeps original batch key so neighbour is not repeated', async () => {
    const landed = new Map<string, string>()
    let lie = true
    const { w } = setup(makeCfg(), {
      deliver: s => {
        const dup = landed.has(s.key)
        if (!dup) landed.set(s.key, s.msg)
        if (lie) return refused('timeout')
        return dup ? { ...LANDED, duplicate: true } as DeliverOutcome : LANDED
      },
    })
    w.bind(CH, ROOT, SESSION, 'tool')
    const a = '200000.000001', b = '200000.000002'
    w.handle(toEvent(CH, msg(a, 'A'))!); w.handle(toEvent(CH, msg(b, 'B'))!); await w.flush(); lie = false
    w.handle(chg('B2', 'B', '200001.000001', b)); await w.flush()
    await catchUp(w, slackApi(() => [msg(ROOT, 'root'), msg(a, 'A'), msg(b, 'B2', '200001.000001')]), makeCfg(), { deep: false, now: () => NOW, log: () => {} }); await w.flush()
    const aDeliveries = [...landed.values()].filter(m => m.includes('| A'))
    expect(aDeliveries).toHaveLength(1)
    expect([...landed.values()].some(m => m.includes('| B2'))).toBe(true)
  })

  // N8: binding move sends waiting edit to new target; unwatch cancels waiting edit.
  test('N8: binding move redirects waiting edit; unwatch cancels waiting edit', async () => {
    const cfg = makeCfg('', { coalesceMs: 100000 })
    const { w, sent } = setup(cfg)
    w.bind(CH, ROOT, SESSION, 'tool')
    w.handle(chg('v2', 'v1', '200001.000001')); w.bind(CH, ROOT, 'helper', 'cli'); await w.flush()
    expect(sent).toHaveLength(1)
    expect(sent[0].to).toBe('helper')
    sent.length = 0
    w.handle(chg('v3', 'v2', '200002.000001')); w.unwatch(CH, ROOT); await w.flush()
    expect(sent).toHaveLength(0)
  })
})

describe('coalescing, in-window exception, 24h expiry, listener, and revert walk', () => {
  test('original updated in coalescing window delivers latest text once; rapid edits coalesce; edits cap at EDITS_KEEP', async () => {
    const { w, sent } = setup(makeCfg('', { coalesceMs: 50 }))
    w.bind(CH, ROOT, 'helper', 'tool')
    expect(w.handle({ channel: CH, ts: REPLY, threadTs: ROOT, user: 'UOP', text: 'typo' })).toBe('follow-up')
    expect(w.handle(chg('fixed', 'typo', '3200.000001'))).toBe('edit')
    await w.flush()
    expect(sent).toHaveLength(1)
    expect(sent[0].msg).toContain(`[follow-up ts="${REPLY}"`)
    expect(sent[0].msg).toContain('| fixed')
    const origKey = sent[0].key
    sent.length = 0

    expect(w.handle(chg('v2', 'fixed', '3200.000002'))).toBe('edit')
    expect(w.handle(chg('v3', 'v2', '3200.000003'))).toBe('edit')
    expect(w.handle(chg('v2-stale', 'fixed', '3200.000002'))).toBe('ignored')
    await w.flush()
    expect(sent).toHaveLength(1)
    expect(sent[0].msg).toContain('| v3')
    expect(sent[0].key).not.toBe(origKey)

    for (let i = 0; i < EDITS_KEEP + 20; i++) {
      w.handle(chg(`e${i}`, 'old', `${5000 + i}.000001`, `${4000 + i}.000001`))
    }
    await w.flush()
    expect(Object.keys(w.get(CH, ROOT)!.edits!)).toHaveLength(EDITS_KEEP)
  })

  test('24h sweep expires owed edits by edited.ts and logs them as Slack edits', async () => {
    let now = NOW
    const { w, logs } = setup(makeCfg(), { now: () => now, deliver: () => refused('down') })
    w.bind(CH, ROOT, SESSION, 'tool')
    w.handle(chg('v2', 'v1', '200001.000001', REPLY))
    await w.flush()
    expect(w.get(CH, ROOT)?.owedEdits).toEqual({ [REPLY]: '200001.000001' })
    // Not expired yet even though REPLY (3100s) is >24h older than NOW (200000s).
    w.sweep()
    expect(w.get(CH, ROOT)?.owedEdits).toEqual({ [REPLY]: '200001.000001' })
    // Past 24h from edited.ts -> expired cleanly and logged as an edit.
    now = NOW + 25 * 3600_000
    w.sweep()
    expect(w.get(CH, ROOT)?.owedEdits).toBeUndefined()
    expect(logs.some(l => l.includes('dropped 1 expired Slack edit'))).toBe(true)
  })

  test('live SlackListener delivers raw message_changed without moving channelCursor, and store keeps legacy shapes', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'slack-edits-listener-'))
    dirs.push(dir)
    const file = join(dir, 'w.json')
    const sent: Sent[] = []
    let onMsg!: (ev: RawEvent) => void
    const cfg = makeCfg()
    const fakeApp: SlackAppLike = {
      onMessage: h => { onMsg = h }, start: async () => {}, stop: async () => {}, emitter: () => null,
      authTest: async () => ({ userId: BOT, botId: 'BBOT', url: 'https://acme.slack.com' }),
      channels: async () => [], onRename: () => {}, userName: async () => 'Op', post: async () => '1.000001',
      react: async () => {}, download: async () => {}, api: { history: async () => ({ messages: [] }), replies: async () => ({ messages: [] }) },
    }
    let listener!: SlackListener
    const watcher = new ConversationTable({
      now: () => NOW, file, log: () => {}, config: () => listener.view(),
      deliver: async (t, m, key, fromOperator) => { sent.push({ to: t.to, msg: m, key, fromOperator }); return LANDED },
    })
    listener = new SlackListener({ autoEnable: noToken(),
      watcher, hydra: () => cfg.hydra, tokens: () => ({ app: 'xapp-1', bot: 'xoxb-1' }),
      createApp: () => fakeApp, alert: async () => true, log: () => {}, now: () => NOW,
    })
    await listener.start()
    watcher.bind(CH, ROOT, SESSION, 'tool')
    onMsg({ type: 'message', channel: CH, ts: REPLY, thread_ts: ROOT, user: 'UOP', text: 'before' })
    await watcher.flush()
    const cursorBefore = watcher.channelCursor(CH)
    sent.length = 0

    onMsg(rawChanged({ eventTs: '9000.000001', ts: REPLY, threadTs: ROOT, text: 'after', previousText: 'before', editedTs: '9000.000000' }))
    await watcher.flush()
    listener.stop()

    expect(sent).toHaveLength(1)
    expect(sent[0].msg).toContain(`[edit ts="${REPLY}" edited_ts="9000.000000"`)
    expect(sent[0].msg).toContain('| after')
    expect(watcher.channelCursor(CH)).toBe(cursorBefore)

    const raw = JSON.parse(readFileSync(file, 'utf8')) as { entries: Array<{ delivered?: string[]; owed?: string[]; edits?: Record<string, string> }>; holds?: boolean }
    expect(raw.holds).toBe(true)
    expect(raw.entries[0].delivered).toEqual([ROOT, REPLY])
    expect(raw.entries[0].owed).toBeUndefined()
    expect(raw.entries[0].edits).toEqual({ [REPLY]: '9000.000000' })
  })
})

describe('round-3 review probes', () => {
  // Must-fix #1 (Probe C): retrying an edit runs outside the catch-up pass (single-flight + per-read deadline),
  // so a stalled/rate-limited edit read never blocks catch-up or delays an owed ordinary message.
  test('R3-1: stalled edit retry read never holds catch-up, never starts two retries at once, and times out cleanly', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'slack-edits-r3-1-'))
    dirs.push(dir)
    const sent: Sent[] = []
    let fail = false
    let onMsg!: (ev: RawEvent) => void
    const cfg = makeCfg()
    let releaseStalled!: () => void
    let singleReads = 0
    const store: RawMessage[] = [msg(ROOT, 'root', undefined, 'UALICE')]
    const fakeApp: SlackAppLike = {
      onMessage: h => { onMsg = h }, start: async () => {}, stop: async () => {}, emitter: () => ({ on() {}, off() {}, removeListener() {} }) as any,
      authTest: async () => ({ userId: BOT, botId: 'BBOT', url: 'https://acme.slack.com' }),
      channels: async () => [], onRename: () => {}, userName: async () => 'Op', post: async () => '1.000001',
      react: async () => {}, download: async () => {},
      api: {
        history: async () => ({ messages: [] }),
        replies: async a => {
          if (a.limit === 2) {
            singleReads++
            await new Promise<void>(r => { releaseStalled = r })
          }
          return { messages: store.filter(m => m.ts === ROOT || Number(m.ts) >= Number(a.oldest)) }
        },
      },
    }
    let listener!: SlackListener
    const w = new ConversationTable({
      now: () => NOW, file: join(dir, 'w.json'), log: () => {}, config: () => listener.view(),
      deliver: async (t, m, key) => { if (fail) return refused('down'); sent.push({ to: t.to, msg: m, key }); return LANDED },
    })
    listener = new SlackListener({ autoEnable: noToken(),
      watcher: w, hydra: () => cfg.hydra, tokens: () => ({ app: 'xapp-1', bot: 'xoxb-1' }),
      createApp: () => fakeApp, alert: async () => true, log: () => {}, now: () => NOW,
    })
    await listener.start()
    w.bind(CH, ROOT, SESSION, 'tool')
    store.push(msg('200000.000001', 'v1'))
    onMsg({ type: 'message', channel: CH, ...store[1] } as RawEvent); await w.flush()
    fail = true
    store[1] = msg('200000.000001', 'v2', '200001.000001')
    onMsg(rawChanged({ ts: '200000.000001', text: 'v2', previousText: 'v1', editedTs: '200001.000001' })); await w.flush()
    // First catch-up finishes while its edit retry hangs inside `replies({ limit: 2 })`.
    const r1 = await listener.runCatchUp(true, 'periodic')
    expect(r1?.complete).toBe(true)
    await Bun.sleep(20)
    expect(singleReads).toBe(1)
    // An ordinary message arrives, fails (becomes owed), then delivery recovers.
    store.push(msg('200002.000001', 'ordinary', undefined, 'UALICE'))
    onMsg({ type: 'message', channel: CH, ...store[2] } as RawEvent); await w.flush()
    expect(w.get(CH, ROOT)?.owed).toEqual(['200002.000001'])
    fail = false; sent.length = 0
    // Second catch-up runs immediately (not blocked by the stalled edit retry!), delivers the ordinary message,
    // and does NOT start a second concurrent edit retry.
    const r2 = await listener.runCatchUp(true, 'session registered')
    await w.flush()
    expect(r2?.complete).toBe(true)
    expect(sent.some(s => s.msg.includes('| ordinary'))).toBe(true)
    expect(w.get(CH, ROOT)?.owed).toBeUndefined()
    expect(singleReads).toBe(1)
    releaseStalled()
    listener.stop()

    // Direct per-read deadline test: a hanging read times out after timeoutMs, logs it, and unlocks for the next retry.
    let fail2 = true
    const b = setup(makeCfg(), { deliver: () => fail2 ? refused('down') : LANDED })
    b.w.bind(CH, ROOT, SESSION, 'tool')
    b.w.handle(chg('v2', 'v1', '200001.000001', '200000.000001')); await b.w.flush()
    fail2 = false; b.sent.length = 0
    const logs: string[] = []
    const hangApi: SlackApi = { history: async () => ({ messages: [] }), replies: () => new Promise(() => {}) }
    expect(await retryOwedEdits(b.w, hangApi, { log: l => logs.push(l), timeoutMs: 25 })).toBe(1)
    expect(logs.some(l => l.includes('timed out after 25ms'))).toBe(true)
    // Lock was released after timeout, so the next retry delivers the edit cleanly.
    expect(await retryOwedEdits(b.w, slackApi(() => [msg(ROOT, 'root'), msg('200000.000001', 'v2', '200001.000001')]), { log: () => {} })).toBe(1)
    await b.w.flush()
    expect(b.sent.some(s => s.msg.includes('[edit ts="200000.000001"'))).toBe(true)
  })

  // Small #2: filtering `owed` by `sending` on unbind must never hide an owed edit for the same ts.
  test('R3-2: unbinding while an original is actively sending still records its owed edit as dropped', async () => {
    let releaseSend!: () => void
    let sendingNow = false
    const { w } = setup(makeCfg(), {
      deliver: async s => {
        if (s.msg.includes('[edit ')) return refused('down')
        sendingNow = true
        await new Promise<void>(r => { releaseSend = r })
        return LANDED
      },
    })
    w.bind(CH, ROOT, SESSION, 'tool')
    const ts = '200000.000001'
    // First queue an owed edit for `ts` (fails -> stored in owedEdits).
    w.handle(chg('v2', 'v1', '200001.000001', ts)); await w.flush()
    expect(w.get(CH, ROOT)?.owedEdits).toEqual({ [ts]: '200001.000001' })
    // Now start sending the ordinary original `ts` so `ts` is actively in `sending`.
    w.handle(toEvent(CH, msg(ts, 'v1'))!)
    while (!sendingNow) await Bun.sleep(5)
    expect(w.sendingCount(CH, ROOT)).toBe(1)
    // Unbind while original is mid-send: the owed edit MUST still be recorded as dropped (`unbound`).
    w.unwatch(CH, ROOT)
    expect(w.stats().dropped.unbound).toBe(1)
    releaseSend()
    await w.flush()
  })

  // Small #3 (Probe D): an edit landing must not clear the failure reason of an ordinary message still failing.
  test('R3-3: landing an edit does not clear lateOwed failure reason while an ordinary message is still failing', async () => {
    let now = NOW
    const { w } = setup(makeCfg(), {
      now: () => now,
      deliver: s => s.msg.includes('[edit ') ? LANDED : refused('session is down'),
    })
    w.bind(CH, ROOT, SESSION, 'tool')
    w.handle(toEvent(CH, msg('200000.000001', 'v1'))!); await w.flush()
    now += 3600_000
    expect(w.lateOwed(1)[0].cause).toContain('session is down')
    w.handle(chg('v2', 'v1', '200001.000001', '200000.000001')); await w.flush()
    expect(w.lateOwed(1)[0].cause).toContain('session is down')
  })
})
