// Differential fuzz for posts an app made under the operator's account (#1538). Two sides take the same generated stream:
//  - the connector as it is;
//  - the connector before the rule, given the stream without those posts. Before the rule a message's `app_id` and `bot_profile` were not
//    looked at, so that side is this build with both taken off every message.
// Equal deliveries (every word of them), outcomes and bindings mean such a post is not heard, leaves nothing behind, and nothing else changed.
// Never tried here: a crash or a restart, a full table or a spent tag cap, files, reactions, an unbind, or two messages in one delivery.
import { expect, test, afterAll } from 'bun:test'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { loadHydraConfig } from '../../../config/load.js'
import { testLoadEnv } from '../../../config/__tests__/load-env.js'
import { postedByApp } from '../../../shared/slack-author.js'
import { ConversationTable } from '../watch.js'
import { toEvent, type RawMessage } from '../catchup.js'
import { SLACK_LIMITS, type ConversationConfig, type HandleOutcome } from '../conversation-types.js'
import { BOT, SALES_BOT, directory } from './slack-config.js'
import { LANDED, refused } from './outcomes.js'

const NOW_BUILD = { ConversationTable, toEvent }
const withoutMarks = (m: RawMessage): RawMessage => { const { app_id: _a, bot_profile: _b, ...rest } = m; return { ...rest, ...(rest.message && { message: withoutMarks(rest.message) }) } }
const BEFORE_BUILD: typeof NOW_BUILD = { ConversationTable, toEvent: (channel, m) => toEvent(channel, withoutMarks(m)) }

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
const GROUP = 'G0GROUP01'
const SESSION = '1552619225032425525'
const APPS = ['default', 'sales'] as const

function genToml(r: R): string {
  const rule = (place: string, target: string, extra = '') => `[[rules]]\nplace = "slack:${place}"\n${extra}target = "${target}"`
  return [
    'operator = "op"',
    `[slack.apps.default]\nbot_token_env = "A_BOT"\nsocket_token_env = "A_APP"${chance(r, 0.6) ? '\noperator_token_env = "A_USER"' : ''}`,
    '[slack.apps.sales]\nbot_token_env = "S_BOT"\nsocket_token_env = "S_APP"',
    '[people.op]\naddresses = ["slack:UOP"]',
    '[people.alice]\naddresses = ["slack:UALICE"]\nroles = ["staff"]',
    ...(chance(r, 0.5) ? ['[people.peer]\naddresses = ["slack:UPEER"]'] : []),
    `[specialists.desk]\nworkdir = "/w/desk"\nreachable_by = [${pick(r, ['"role:anyone"', '"role:people"', '"role:staff"', ''])}]`,
    `[specialists.deals]\nworkdir = "/w/deals"\npinned_to = ["app:sales"]\nrestricted = true\nreachable_by = [${pick(r, ['"role:anyone"', '"role:people"'])}]`,
    ...['C0DESK', 'C0BOTH'].filter(() => chance(r, 0.8)).map(c => rule(c, 'specialist:desk')),
    ...(chance(r, 0.8) ? [rule(pick(r, ['C0SALES', 'C0BOTH']), 'specialist:deals', 'app = "app:sales"\n')] : []),
    ...(chance(r, 0.4) ? [rule('person-dm:alice', 'specialist:desk')] : []),
    ...(chance(r, 0.4) ? [rule(GROUP, 'specialist:desk')] : []),
    ...CHANNELS.filter(() => chance(r, 0.6)).map(c => `[places."slack:${c}"]\nmessages = "${pick(r, ['all', 'all', 'addressed'])}"`),
  ].join('\n')
}

type Inbound = { channel: string; raw: RawMessage; reread: boolean; down: boolean; bind?: { threadTs: string; to: string; app: typeof APPS[number] } }
const author = (m: RawMessage) => m.message ?? m
const underOperator = (m: RawMessage) => author(m).user === 'UOP' && postedByApp(author(m))

function genStream(r: R): Inbound[] {
  const out: Inbound[] = []
  const roots = new Map<string, string[]>()
  let seq = 999_999_000
  for (let j = 0; j < 45; j++) {
    seq += 5
    const channel = pick(r, [...CHANNELS, ...CHANNELS, 'D0BOT0001', 'D0ALICE01', GROUP])
    const known = roots.get(channel) ?? []
    // A reply goes to a thread already in the stream half the time: what an earlier message opened, or did not, then shows.
    const root = chance(r, 0.5) ? (known.length && chance(r, 0.5) ? pick(r, known) : `${seq}.000001`) : undefined
    const ts = `${seq + 1}.000001`
    roots.set(channel, [...known, root ?? ts])
    const user = pick(r, ['UOP', 'UOP', 'UOP', 'UALICE', 'UNOBODY', 'UPEER', BOT, SALES_BOT])
    const shape = pick(r, [{}, {}, { app_id: 'A9' }, { app_id: 'A9', subtype: 'thread_broadcast' }, { bot_profile: { id: 'B9' } }, { bot_id: 'B9', app_id: 'A9', bot_profile: { id: 'B9' } }, { bot_id: 'B9', subtype: 'bot_message' }, { subtype: 'thread_broadcast' }, { subtype: 'file_share' }] as Partial<RawMessage>[])
    const text = `${pick(r, ['', `<@${BOT}> `, `<@${SALES_BOT}> `])}msg ${j}`
    const base: RawMessage = { ts, ...(root && { thread_ts: root }), user, text, ...shape }
    const edit = chance(r, 0.2)
    const raw: RawMessage = edit ? { ts: `${seq + 3}.000001`, subtype: 'message_changed', message: { ...base, edited: { user, ts: `${seq + 2}.000001` } }, previous_message: { ts, user, text: 'before' } } : base
    out.push({ channel, raw, reread: !edit && chance(r, 0.3), down: chance(r, 0.1),
      ...(root && channel.startsWith('C') && chance(r, 0.5) && { bind: { threadTs: root, to: pick(r, ['desk', 'main', SESSION]), app: pick(r, APPS) } }) })
  }
  return out
}

const dirs: string[] = []
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }) })
const env = testLoadEnv({ home: '/home/op', sessionNames: [] })

/** One side: the whole stream through one app's table. `skip`: messages this side is not given (their binds still happen). */
async function run(build: typeof NOW_BUILD, toml: string, app: typeof APPS[number], members: Record<string, string[]>, stream: Inbound[], skip: (m: RawMessage) => boolean) {
  const loaded = loadHydraConfig(toml, env)
  if (!loaded.ok) throw new Error(loaded.errors.map(e => `${e.path}: ${e.message}`).join('\n'))
  const identities = { default: { botUserId: BOT }, sales: { botUserId: SALES_BOT } }
  const cfg: ConversationConfig = {
    hydra: loaded.config, app, botUserId: identities[app].botUserId, workspaceUrl: 'https://x.slack.com', directory: directory({}, { ...DMS }, [GROUP]),
    ...SLACK_LIMITS, coalesceMs: 60_000, maxConversations: 10_000, maxMentionsPer10Min: 10_000, identities, heardBy: c => members[c] ?? [], connected: () => [...APPS],
  }
  const dir = mkdtempSync(join(tmpdir(), 'op-app-post-fuzz-'))
  dirs.push(dir)
  const delivered: string[] = []
  let down = false
  const w = new build.ConversationTable({
    now: () => 1_000_000_000_000, file: join(dir, 'w.json'), log: () => {}, config: () => cfg, alert: () => {},
    deliver: async (t, msg, _key, fromOperator) => { if (down) return refused('down'); delivered.push(`${t.conversation} -> ${t.to} (operator ${fromOperator}): ${msg.replace(/SLACK-UNTRUSTED-[0-9a-f]+/g, 'FENCE')}`); return LANDED },
  })
  const outcomes: (HandleOutcome | 'skipped')[] = []
  const hear = async (i: Inbound, reread: boolean) => {
    const ev = build.toEvent(i.channel, i.raw)!
    const outcome = w.handle({ ...ev, ...(reread && { reread: true as const }), ...(app !== 'default' && { app }) })
    await w.flush()
    return outcome
  }
  for (const i of stream) {
    if (i.bind?.app === app) w.bind(i.channel, i.bind.threadTs, i.bind.to, 'cli', app === 'default' ? undefined : app)
    if (skip(i.raw)) { outcomes.push('skipped'); continue }
    down = i.down
    outcomes.push(await hear(i, i.reread))
  }
  // What failed to land is offered again, as a catch-up pass does.
  down = false
  for (const i of stream) if (!i.raw.message && !skip(i.raw)) outcomes.push(await hear(i, true))
  const bindings = w.list().map(e => `${e.app ?? 'default'}:${e.channel}:${e.threadTs} -> ${e.specialist} owed ${e.owed ?? []}`).sort()
  w.close()
  return { outcomes, delivered, bindings }
}

test('a stream with an app\'s posts under the operator\'s account is heard as the same stream without them was before the rule', async () => {
  const r = rng(20270101)
  const stats = { streams: 0, inbounds: 0, underOperator: 0, otherAppPosts: 0, deliveries: 0, heardBeforeTheRule: 0 }
  for (let n = 0; n < 100; n++) {
    const toml = genToml(r)
    const members = Object.fromEntries(CHANNELS.map(c => [c, APPS.filter(() => chance(r, 0.8))]))
    const stream = genStream(r)
    for (const app of APPS) {
      const now = await run(NOW_BUILD, toml, app, members, stream, () => false)
      const before = await run(BEFORE_BUILD, toml, app, members, stream, underOperator)
      const all = [...stream, ...stream.filter(i => !i.raw.message)]
      all.forEach((i, k) => { if (underOperator(i.raw)) expect(now.outcomes[k], JSON.stringify(i)).toBe('ignored') })
      expect(now.delivered).toEqual(before.delivered)
      expect(now.bindings).toEqual(before.bindings)
      expect(now.outcomes.filter((_, k) => !underOperator(all[k].raw))).toEqual(before.outcomes.filter(o => o !== 'skipped'))
      stats.deliveries += now.delivered.length
      // The control: the build before, given everything, did hear them.
      stats.heardBeforeTheRule += (await run(BEFORE_BUILD, toml, app, members, stream, () => false)).outcomes.slice(0, stream.length).filter((o, k) => underOperator(stream[k].raw) && o !== 'ignored').length
    }
    stats.streams++
    stats.inbounds += stream.length
    stats.underOperator += stream.filter(i => underOperator(i.raw)).length
    stats.otherAppPosts += stream.filter(i => !underOperator(i.raw) && postedByApp(author(i.raw))).length
  }
  console.log(`operator-app-post fuzz: ${JSON.stringify(stats)}`)
  expect(stats.underOperator).toBeGreaterThan(500)
  expect(stats.deliveries).toBeGreaterThan(400)
  expect(stats.heardBeforeTheRule).toBeGreaterThan(200)
}, 60_000)
