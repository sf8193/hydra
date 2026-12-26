// Differential & stateful fuzz for Slack connector operator edits:
// 1. Differential vs `deliver_edits = false` on generated raw inbounds without live operator self-edits (0 divergence).
// 2. Stateful differential fuzz (`deliver_edits = true` vs `false` on identical event streams) with live edits, offline edits,
//    two apps, DMs, transient failures, waiting at max_sessions, unbind/rebind, restarts, sweep, and catch-up:
//    verifies EVERY ordinary message reaches the exact same target the exact same number of times with the exact same text
//    (except messages edited while sitting in the coalescing window, which carry the updated text).
import { describe, expect, test, afterAll } from 'bun:test'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { loadHydraConfig } from '../../../config/load.js'
import { testLoadEnv } from '../../../config/__tests__/load-env.js'
import { ConversationTable } from '../watch.js'
import { catchUp, retryOwedEdits, toEvent, _resetCatchUpLogs, type RawMessage, type SlackApi } from '../catchup.js'
import { SLACK_LIMITS, type ConversationConfig, type HandleOutcome } from '../conversation-types.js'
import { BOT, SALES_BOT, directory, sharedChannel, view } from './slack-config.js'
import { LANDED, refused } from './outcomes.js'
import type { DeliverOutcome } from '../../../app/targets.js'

process.stderr.write = (() => true) as any

function rng(seed: number) {
  return () => {
    seed = (seed + 0x6D2B79F5) | 0
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}
type R = () => number
const pick = <T,>(r: R, xs: readonly T[]): T => xs[Math.floor(r() * xs.length)]
const chance = (r: R, p: number) => r() < p

const CHANNELS = ['C0DESK', 'C0SALES', 'C0BOTH', 'C0ELSE'] as const
const DMS = { D0BOT0001: 'bot', D0ALICE01: 'UALICE' } as const
const USERS = ['UOP', 'UALICE', 'UBOB', 'UNOBODY', BOT, SALES_BOT] as const
const SESSION = '1552619225032425525'
const WAIT = { ok: false, exit: 5, wait: true, reason: 'max_sessions' } as unknown as DeliverOutcome

function genToml(r: R): string {
  const sales = chance(r, 0.7)
  const lines = [
    'operator = "op"',
    `[slack.apps.default]\nbot_token_env = "A_BOT"\nsocket_token_env = "A_APP"${chance(r, 0.5) ? '\noperator_token_env = "A_USER"' : ''}`,
    ...(sales ? ['[slack.apps.sales]\nbot_token_env = "S_BOT"\nsocket_token_env = "S_APP"'] : []),
    '[people.op]\naddresses = ["slack:UOP"]',
    '[people.alice]\naddresses = ["slack:UALICE"]\nroles = ["staff"]',
    '[people.bob]\naddresses = ["slack:UBOB"]',
    `[specialists.desk]\nworkdir = "/w/desk"\nreachable_by = [${pick(r, ['"role:anyone"', '"role:people"', '"role:staff"', ''])}]`,
    ...(sales ? [`[specialists.deals]\nworkdir = "/w/deals"\npinned_to = ["app:sales"]\nrestricted = true\nreachable_by = [${pick(r, ['"role:anyone"', '"role:people"', '"role:staff"'])}]`] : []),
  ]
  const rule = (place: string | undefined, target: string, extra = '') =>
    `[[rules]]\n${place ? `place = "slack:${place}"\n` : ''}${extra}target = "${target}"`
  if (chance(r, 0.8)) lines.push(rule(pick(r, ['C0DESK', 'C0BOTH']), 'specialist:desk', chance(r, 0.2) ? 'person = "role:staff"\n' : ''))
  if (sales && chance(r, 0.8)) lines.push(rule(pick(r, ['C0SALES', 'C0BOTH']), 'specialist:deals', 'app = "app:sales"\n'))
  if (chance(r, 0.2)) lines.push(rule(pick(r, ['C0ELSE', 'C0DESK']), 'main'))
  if (chance(r, 0.2)) lines.push(rule('app-dm:default', 'specialist:desk'))
  if (chance(r, 0.35)) lines.push(`[places."slack:${pick(r, CHANNELS)}"]\nmessages = "${pick(r, ['all', 'addressed'])}"${sales && chance(r, 0.5) ? `\ndefault_app = "app:${pick(r, ['default', 'sales'])}"` : ''}`)
  return lines.join('\n')
}

type GenInbound = { channel: string; raw: RawMessage; bound?: { threadTs: string; to: string; app: 'default' | 'sales' } }

function genInboundsNoOpEdits(r: R): GenInbound[] {
  const out: GenInbound[] = []
  let seq = 2000
  for (let j = 0; j < 45; j++) {
    seq += 5
    const channel = pick(r, [...CHANNELS, ...CHANNELS, 'D0BOT0001', 'D0ALICE01'])
    const isDm = channel.startsWith('D')
    const rootTs = `${seq}.000001`
    const reply = !isDm && chance(r, 0.45)
    const ts = reply ? `${seq + 1}.000001` : rootTs
    const bound = !isDm && chance(r, 0.35)
      ? { threadTs: rootTs, to: pick(r, ['desk', 'deals', 'main', SESSION]), app: pick(r, ['default', 'sales'] as const) }
      : undefined
    const tags = pick(r, ['', `<@${BOT}> `, `<@${SALES_BOT}> `, `<@${SALES_BOT}> <@${BOT}> `])
    const kind = pick(r, ['plain', 'plain', 'plain', 'other-edit', 'bot-edit', 'unfurl', 'reply-count', 'no-prev', 'delete', 'join', 'catchup-edited'] as const)

    if (kind === 'plain') {
      out.push({ channel, bound, raw: { ts, ...(reply && { thread_ts: rootTs }), user: pick(r, USERS), text: `${tags}msg ${j}` } })
    } else if (kind === 'delete' || kind === 'join') {
      out.push({ channel, bound, raw: { ts, ...(reply && { thread_ts: rootTs }), user: pick(r, USERS), subtype: kind === 'delete' ? 'message_deleted' : 'channel_join', text: `${tags}sys` } })
    } else if (kind === 'unfurl' || kind === 'reply-count') {
      const user = pick(r, ['UOP', 'UALICE'])
      out.push({
        channel, bound,
        raw: {
          ts: `${seq + 2}.000099`, subtype: 'message_changed',
          message: { ts, ...(reply && { thread_ts: rootTs }), user, text: `${tags}same text`, ...(kind === 'reply-count' && { edited: { user, ts: `${seq + 2}.000001` } }) },
          previous_message: { ts, user, text: `${tags}same text` },
        },
      })
    } else if (kind === 'no-prev') {
      out.push({
        channel, bound,
        raw: { ts: `${seq + 2}.000099`, subtype: 'message_changed', message: { ts, ...(reply && { thread_ts: rootTs }), user: 'UOP', text: `${tags}new`, edited: { user: 'UOP', ts: `${seq + 2}.000001` } } },
      })
    } else if (kind === 'bot-edit') {
      out.push({
        channel, bound,
        raw: {
          ts: `${seq + 2}.000099`, subtype: 'message_changed',
          message: { ts, ...(reply && { thread_ts: rootTs }), user: pick(r, ['UOP', BOT]), bot_id: 'B0FAKE', subtype: pick(r, ['bot_message', undefined]), text: `${tags}bot new`, edited: { user: 'UOP', ts: `${seq + 2}.000001` } },
          previous_message: { ts, user: 'UOP', text: 'bot old' },
        },
      })
    } else if (kind === 'other-edit') {
      const [author, editor] = pick(r, [['UALICE', 'UALICE'], ['UBOB', 'UBOB'], ['UNOBODY', 'UNOBODY'], ['UALICE', 'UOP'], ['UOP', 'UALICE']] as const)
      out.push({
        channel, bound,
        raw: {
          ts: `${seq + 2}.000099`, subtype: 'message_changed',
          message: { ts, ...(reply && { thread_ts: rootTs }), user: author, text: `${tags}edited by ${editor}`, edited: { user: editor, ts: `${seq + 2}.000001` } },
          previous_message: { ts, user: author, text: 'before' },
        },
      })
    } else {
      out.push({ channel, bound, raw: { ts, ...(reply && { thread_ts: rootTs }), user: pick(r, ['UOP', 'UALICE']), text: `${tags}catchup`, edited: { user: 'UOP', ts: `${seq + 2}.000001` } } })
    }
  }
  return out
}

const env = testLoadEnv({ home: '/home/op', sessionNames: [] })
const dirs: string[] = []
afterAll(() => { _resetCatchUpLogs(); for (const d of dirs) rmSync(d, { recursive: true, force: true }) })

async function runSide(toml: string, app: 'default' | 'sales', members: Record<string, string[]>, inbounds: GenInbound[]) {
  const loaded = loadHydraConfig(toml, env)
  if (!loaded.ok) return null
  if (!loaded.config.slackApps[app]) return { outcomes: inbounds.map(() => 'ignored' as HandleOutcome), delivered: [] as string[], bindings: [] as string[] }
  const several = Object.keys(loaded.config.slackApps).length > 1
  const ids: Record<string, { botUserId: string }> = { default: { botUserId: BOT }, ...(several && { sales: { botUserId: SALES_BOT } }) }
  const cfg: ConversationConfig = {
    hydra: loaded.config, app, botUserId: ids[app].botUserId, workspaceUrl: 'https://x.slack.com',
    directory: directory({}, { ...DMS }), ...SLACK_LIMITS, coalesceMs: 1, maxConversations: 10_000, maxMentionsPer10Min: 10_000,
    ...(several && { identities: ids, heardBy: (ch: string) => members[ch] ?? [], connected: () => Object.keys(ids) }),
  }
  const dir = mkdtempSync(join(tmpdir(), 'op-edits-fuzz-'))
  dirs.push(dir)
  const delivered: string[] = []
  const w = new ConversationTable({
    now: () => 1_000_000_000_000, file: join(dir, 'w.json'), log: () => {}, config: () => cfg, alert: () => {},
    deliver: async (t, msg): Promise<DeliverOutcome> => { delivered.push(`${t.conversation}->${t.to}:${msg.includes('[edit ') ? 'edit' : 'msg'}`); return LANDED },
  })
  const outcomes = inbounds.map(item => {
    if (item.bound && item.bound.app === app) w.bind(item.channel, item.bound.threadTs, item.bound.to, 'cli', app === 'default' ? undefined : app)
    const ev = toEvent(item.channel, item.raw)
    if (!ev) return 'ignored' as HandleOutcome
    return w.handle({ ...ev, ...(app !== 'default' && { app }) })
  })
  await w.flush()
  const bindings = w.list().map(e => `${e.app ?? 'default'}:${e.channel}:${e.threadTs}->${e.specialist ?? ''}`).sort()
  return { outcomes, delivered, bindings }
}

const genMembers = (r: R): Record<string, string[]> =>
  Object.fromEntries(CHANNELS.map(c => [c, ['default', 'sales'].filter(() => chance(r, 0.5))]))

// Parse ordinary items from a delivered envelope: returns `{ ts, text }[]` for non-edit items.
function parseOrdinary(envelope: string): Array<{ ts: string; text: string }> {
  const lines = envelope.split('\n')
  const out: Array<{ ts: string; text: string }> = []
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^\[(follow-up|mention|dm) ts="([^"]+)"/)
    if (!m) continue
    const body: string[] = []
    while (i + 1 < lines.length && lines[i + 1].startsWith('| ')) { i++; body.push(lines[i].slice(2)) }
    out.push({ ts: m[2], text: body.join('\n') })
  }
  return out
}

type Step =
  | { kind: 'post'; where: 'thread' | 'dm'; user: 'UOP' | 'UALICE'; ts: string; text: string; flush: boolean; mode: 'ok' | 'fail' | 'wait' }
  | { kind: 'edit-live'; where: 'thread' | 'dm'; targetIdx: number; editedTs: string; text: string; flush: boolean; mode: 'ok' | 'fail' | 'wait' }
  | { kind: 'edit-offline'; where: 'thread' | 'dm'; targetIdx: number; editedTs: string; text: string }
  | { kind: 'catchup'; deep: boolean; mode: 'ok' | 'fail' | 'wait' }
  | { kind: 'restart' }
  | { kind: 'sweep'; advanceMs: number }
  | { kind: 'unbind-rebind' }

function genScenario(r: R): { withSales: boolean; steps: Step[] } {
  const withSales = chance(r, 0.5)
  let seq = 200_010
  const steps: Step[] = []
  for (let i = 0; i < 20; i++) {
    const k = pick(r, ['post', 'post', 'edit-live', 'edit-live', 'edit-offline', 'catchup', 'restart', 'sweep', 'unbind-rebind'] as const)
    const mode = pick(r, ['ok', 'ok', 'ok', 'fail', 'wait'] as const)
    const where = pick(r, ['thread', 'thread', 'dm'] as const)
    if (k === 'post') {
      const ts = `${++seq}.000001`
      const user = where === 'dm' ? 'UOP' : pick(r, ['UOP', 'UALICE'] as const)
      const tag = where === 'thread' && withSales && chance(r, 0.3) ? `<@${SALES_BOT}> ` : ''
      steps.push({ kind: 'post', where, user, ts, text: `${tag}msg-${i}`, flush: chance(r, 0.55), mode })
    } else if (k === 'edit-live') {
      steps.push({ kind: 'edit-live', where, targetIdx: Math.floor(r() * 100), editedTs: `${++seq}.000001`, text: `live-${i}`, flush: chance(r, 0.55), mode })
    } else if (k === 'edit-offline') {
      steps.push({ kind: 'edit-offline', where, targetIdx: Math.floor(r() * 100), editedTs: `${++seq}.000001`, text: `offline-${i}` })
    } else if (k === 'catchup') {
      steps.push({ kind: 'catchup', deep: chance(r, 0.5), mode })
    } else if (k === 'sweep') {
      steps.push({ kind: 'sweep', advanceMs: pick(r, [60_000, 3_600_000, 26 * 3_600_000]) })
    } else {
      steps.push({ kind: k })
    }
  }
  return { withSales, steps }
}

async function runStateful(scenario: { withSales: boolean; steps: Step[] }, editsOn: boolean) {
  _resetCatchUpLogs()
  const CH = 'C0FOOD', DM = 'D0BOT1', ROOT = '3000.000001'
  const extra = `[people.alice]\naddresses = ["slack:UALICE"]\nroles = ["staff"]\n${editsOn ? '' : '[slack]\ndeliver_edits = false\n'}`
  const toml = sharedChannel(CH, extra)
  const identities = { default: { botUserId: BOT }, sales: { botUserId: SALES_BOT } }
  const dir = mkdtempSync(join(tmpdir(), 'op-edits-stateful-'))
  dirs.push(dir)
  const file = join(dir, 'w.json')
  let now = 200_000 * 1000
  const memo = new Map<string, string>()
  const decideOwningApp = (c: string, ts: string, d: () => string) => { const k = c + ts; if (!memo.has(k)) memo.set(k, d()); return memo.get(k)! }
  const common = { identities, coalesceMs: 5, decideOwningApp, heardBy: () => ['default', 'sales'], connected: () => ['default', 'sales'] }
  const byApp: Record<'default' | 'sales', ConversationConfig> = {
    default: view(toml, common),
    sales: view(toml, { app: 'sales', botUserId: SALES_BOT, ...common }),
  }

  const preBindTs = new Set(['3100.000001', '3101.000001'])
  const threadMsgs: RawMessage[] = [
    { ts: ROOT, user: 'UALICE', text: 'root' },
    { ts: '3100.000001', thread_ts: ROOT, user: 'UOP', text: 'pre-bind op' },
    { ts: '3101.000001', thread_ts: ROOT, user: 'UALICE', text: `<@${BOT}> pre-bind alice tag` },
  ]
  const dmMsgs: RawMessage[] = []
  const opThread: RawMessage[] = [threadMsgs[1]]
  const opDm: RawMessage[] = []

  const apiFor = (): SlackApi => ({
    history: async ({ channel, oldest, latest, inclusive, limit }) => {
      if (channel !== DM) return { messages: [] }
      let list = dmMsgs.filter(m => {
        const t = Number(m.ts)
        return (inclusive ? t >= Number(oldest) : t > Number(oldest)) && (!latest || (inclusive ? t <= Number(latest) : t < Number(latest)))
      })
      if (limit) list = list.slice(0, limit)
      return { messages: list }
    },
    replies: async ({ oldest, inclusive, limit }) => {
      let list = threadMsgs.filter(m => m.ts === ROOT || Number(m.ts) > Number(oldest) || (inclusive && m.ts === oldest))
      if (limit) list = list.slice(0, limit)
      return { messages: list }
    },
  })

  let mode: 'ok' | 'fail' | 'wait' = 'ok'
  const idemp = new Set<string>()
  const ordinary = new Map<string, Array<{ to: string; text: string }>>()
  const editedInWindow = new Set<string>()
  let editsDelivered = 0

  const makeTable = () => new ConversationTable({
    now: () => now, file, log: () => {}, config: a => byApp[(a ?? 'default') as 'default' | 'sales'],
    deliver: async (target, msg, key): Promise<DeliverOutcome> => {
      if (mode === 'fail') return refused('down')
      if (mode === 'wait') return WAIT
      if (idemp.has(key)) return { ...LANDED, duplicate: true } as DeliverOutcome
      idemp.add(key)
      for (const o of parseOrdinary(msg)) {
        expect(preBindTs.has(o.ts), `pre-bind ${o.ts} replayed`).toBe(false)
        ordinary.set(o.ts, [...(ordinary.get(o.ts) ?? []), { to: target.to, text: o.text }])
      }
      if (msg.includes('[edit ')) editsDelivered++
      return LANDED
    },
  })

  let w = makeTable()
  w.bind(CH, ROOT, SESSION, 'tool', 'default')
  const both = (ch: string, m: RawMessage) => {
    for (const app of (ch === DM ? ['default'] : ['default', 'sales']) as ('default' | 'sales')[]) {
      const ev = toEvent(ch, m)
      if (ev) w.handle({ ...ev, app })
    }
  }
  if (scenario.withSales) {
    const m: RawMessage = { ts: '200005.000001', thread_ts: ROOT, user: 'UOP', text: `<@${SALES_BOT}> sales join` }
    threadMsgs.push(m); opThread.push(m); both(CH, m); await w.flush()
  }

  for (const s of scenario.steps) {
    now += 1000
    if (s.kind === 'post') {
      mode = s.mode
      const ch = s.where === 'dm' ? DM : CH
      const m: RawMessage = { ts: s.ts, ...(s.where === 'thread' && { thread_ts: ROOT }), user: s.user, text: s.text }
      if (s.where === 'dm') { dmMsgs.push(m); opDm.push(m) } else { threadMsgs.push(m); if (s.user === 'UOP') opThread.push(m) }
      both(ch, m)
      if (s.flush) await w.flush()
    } else if (s.kind === 'edit-live') {
      mode = s.mode
      const pool = s.where === 'dm' ? opDm : opThread
      if (!pool.length) continue
      const target = pool[s.targetIdx % pool.length]
      const prev = target.text ?? ''
      target.text = s.text
      target.edited = { user: 'UOP', ts: s.editedTs }
      const ch = s.where === 'dm' ? DM : CH
      // Track if this message was sitting in any app's pending coalescing window (the one allowed text difference).
      if (editsOn && (['default', 'sales'] as const).some(a => (w as any).delivery.pendingHas(`${a === 'default' ? '' : `${a}:`}${ch}:${s.where === 'dm' ? '0.000000' : ROOT}`, target.ts!))) {
        editedInWindow.add(target.ts!)
      }
      both(ch, { ts: `${s.editedTs.split('.')[0]}.000099`, subtype: 'message_changed', message: { ...target }, previous_message: { ts: target.ts, user: 'UOP', text: prev } })
      if (s.flush) await w.flush()
    } else if (s.kind === 'edit-offline') {
      const pool = s.where === 'dm' ? opDm : opThread
      if (!pool.length) continue
      const target = pool[s.targetIdx % pool.length]
      target.text = s.text
      target.edited = { user: 'UOP', ts: s.editedTs }
    } else if (s.kind === 'catchup') {
      mode = s.mode
      for (const app of ['default', 'sales'] as const) {
        await catchUp(w.forApp(app), apiFor(), byApp[app], { deep: s.deep, now: () => now, log: () => {} })
        await retryOwedEdits(w.forApp(app), apiFor(), { log: () => {} })
      }
      await w.flush()
    } else if (s.kind === 'restart') {
      w.close(); w = makeTable()
    } else if (s.kind === 'sweep') {
      now += s.advanceMs; w.sweep()
    } else if (s.kind === 'unbind-rebind') {
      w.unwatch(CH, ROOT, 'default'); w.bind(CH, ROOT, SESSION, 'tool', 'default')
    }
  }

  mode = 'ok'
  for (const app of ['default', 'sales'] as const) {
    await catchUp(w.forApp(app), apiFor(), byApp[app], { deep: true, now: () => now, log: () => {} })
    await retryOwedEdits(w.forApp(app), apiFor(), { log: () => {} })
  }
  await w.flush()
  return { ordinary, editedInWindow, editsDelivered }
}

describe('differential and stateful fuzz for operator edits', () => {
  test('zero divergence vs deliver_edits = false on all generated inbounds without live operator self-edits', async () => {
    const r = rng(20261225)
    const stats = { configs: 0, inbounds: 0, handled: 0, agree: 0, differ: 0 }
    for (let i = 0; i < 150; i++) {
      const base = genToml(r)
      const off = `${base}\n[slack]\ndeliver_edits = false\n`
      const members = genMembers(r)
      const inbounds = genInboundsNoOpEdits(r)
      const sides = await Promise.all((['default', 'sales'] as const).map(async app => [await runSide(off, app, members, inbounds), await runSide(base, app, members, inbounds)] as const))
      if (sides.some(([a, b]) => !a || !b)) continue
      stats.configs++
      stats.inbounds += inbounds.length
      for (const [a, b] of sides) {
        expect(a!.bindings).toEqual(b!.bindings)
        expect(a!.delivered).toEqual(b!.delivered)
        for (let j = 0; j < inbounds.length; j++) {
          stats.handled++
          if (a!.outcomes[j] === b!.outcomes[j]) stats.agree++
          else stats.differ++
        }
      }
    }
    console.log(`operator-edits fuzz (no live operator edits): ${JSON.stringify(stats)}`)
    expect(stats.configs).toBeGreaterThan(100)
    expect(stats.differ).toBe(0)
  })

  test('stateful differential fuzz: edits on vs off deliver every ordinary message to the exact same target, count, and text (except in-window edits)', async () => {
    const r = rng(20261228)
    const stats = { runs: 0, ordinaryChecked: 0, inWindowUpdated: 0, editsDelivered: 0 }
    for (let run = 0; run < 150; run++) {
      const scenario = genScenario(r)
      const off = await runStateful(scenario, false)
      const on = await runStateful(scenario, true)
      const offKeys = [...off.ordinary.keys()].sort()
      const onKeys = [...on.ordinary.keys()].sort()
      expect(onKeys, `ordinary message set differs in run ${run}`).toEqual(offKeys)
      for (const ts of offKeys) {
        const a = off.ordinary.get(ts)!
        const b = on.ordinary.get(ts)!
        expect(b.length, `delivery count differs for ${ts} in run ${run}`).toBe(a.length)
        for (let k = 0; k < a.length; k++) {
          expect(b[k].to, `target differs for ${ts} in run ${run}`).toBe(a[k].to)
          if (on.editedInWindow.has(ts)) stats.inWindowUpdated++
          else expect(b[k].text, `text differs for non-in-window ${ts} in run ${run}`).toBe(a[k].text)
        }
        stats.ordinaryChecked++
      }
      stats.editsDelivered += on.editsDelivered
      stats.runs++
    }
    console.log(`operator-edits stateful differential fuzz: ${JSON.stringify(stats)}`)
    expect(stats.ordinaryChecked).toBeGreaterThan(300)
    expect(stats.editsDelivered).toBeGreaterThan(50)
  }, 60_000)
})
