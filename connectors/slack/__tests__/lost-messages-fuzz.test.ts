import { test, expect } from 'bun:test'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import type { RawMessage, SlackApi } from '../catchup.js'
import { BOT, oneListener, view } from './slack-config.js'
import { LANDED, refused } from './outcomes.js'

/**
 * Generated runs of messages heard live, lost by the live stream, passes (deep or not, finished, failed part way or short of calls), failed
 * deliveries, binds and restarts, a channel named by #name while its name is not known, and a channel taken out of hydra.toml. Every message that should be heard is delivered exactly once by the end, and no other is delivered.
 * What should be heard is worked out from the order of the run alone, never from the table.
 *
 * Never tried: two apps, threads read as the operator, edits and reactions, bots, a crash before the store is written, any other config change (a channel put back in hydra.toml included), a pass or a tag while a name is not known, tags
 * past their cap, history more than 9 seconds behind the live feed, a tag lost in an unwatched thread seconds before the pass that reads it, a full table, more than HEARD_KEEP messages, more than five pages of anything, threads in a DM, a message that arrives while a pass reads, and a tag lost in a thread that is neither
 * watched nor new since the last pass (a pass cannot know of it, so the generator does not lose one).
 *
 * LOST_FUZZ_CODE=<dir of another build's connectors/slack> runs the same runs on that build and prints what it gets wrong.
 */
const OTHER = process.env.LOST_FUZZ_CODE
const RUNS = Number(process.env.LOST_FUZZ_RUNS ?? 400)
const TAGS = 'C0TAGS', ALL = 'C0ALL', DM = 'D0PERSON1', QUIET = 'C0QUIET', NAMED = 'C0NAMED', GONE = 'C0GONE'
const toml = (gone: boolean) => `${oneListener(TAGS)}[[rules]]\nplace = "slack:${ALL}"\ntarget = "specialist:helper"\n[[rules]]\nplace = "slack:app-dm:default"\ntarget = "specialist:helper"\n[places."slack:${ALL}"]\nmessages = "all"\n${['#named', ...(gone ? [] : [GONE])].map(p => `[[rules]]\nplace = "slack:${p}"\ntarget = "specialist:helper"\n[places."slack:${p}"]\nmessages = "all"\n`).join('')}`
const rng = (seed: number) => () => { seed = (seed + 0x6D2B79F5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296 }

async function run(seed: number, dir: string, code: { ConversationTable: any; catchUp: any }, counts: Record<string, number>): Promise<string[]> {
  const r = rng(seed), pick = <T>(xs: T[]): T => xs[Math.floor(r() * xs.length)]
  const count = (k: string) => { counts[k] = (counts[k] ?? 0) + 1 }
  let gone = false, nameKnown = true
  const views = [false, true].map(g => [false, true].map(names => view(toml(g), { coalesceMs: 100_000, maxMentionsPer10Min: 1e6, maxConversations: 1000, names: names ? { [NAMED]: 'named' } : {} })))
  const cfg = () => views[Number(gone)][Number(nameKnown)]
  let clock = 1_793_000_000, down = false, budget = Infinity
  const sent: string[] = [], file = join(dir, `${seed}.json`)
  const make = () => new code.ConversationTable({ now: () => clock * 1000, file, log: () => {}, config: () => cfg(), deliver: async (_t: unknown, m: string) => { if (down) return refused('down'); sent.push(...[...m.matchAll(/#(\d+)#/g)].map(x => x[1])); return LANDED } })
  let w = make()
  type Posted = RawMessage & { ts: string; channel: string; live: boolean; n: number; tagged: boolean }
  const slack: Posted[] = []
  /** How many seconds this pass's reads run behind the live feed. */
  let lag = 0
  const shown = () => slack.filter(m => Number(m.ts) <= clock + 1 - lag)
  const spend = () => { if (--budget < 0) throw new Error('ratelimited') }
  const page = (ms: Posted[], cursor?: string) => { const i = Number(cursor ?? 0); return { messages: ms.slice(i, i + 20), ...(i + 20 < ms.length && { next: String(i + 20) }) } }
  const api: SlackApi = {
    async history(a) { spend(); return page(shown().filter(m => m.channel === a.channel && !m.thread_ts && Number(m.ts) > Number(a.oldest)).map(m => ({ ...m, reply_count: shown().filter(x => x.channel === m.channel && x.thread_ts === m.ts).length })).reverse(), a.cursor) },
    async replies(a) { spend(); return page(shown().filter(m => m.channel === a.channel && (m.ts === a.ts || (m.thread_ts === a.ts && (a.inclusive ? Number(m.ts) >= Number(a.oldest) : Number(m.ts) > Number(a.oldest))))), a.cursor) },
  }
  /** When each thread is watched from: what makes an untagged reply in it heard. */
  const opened = new Map<string, number>()
  const should = new Set<string>()
  /** Threads a pass is sure to learn of still: begun since the last one, finished or not. */
  let fresh = new Set<string>()
  const post = (channel: string, root: string | undefined, tagged: boolean, live: boolean) => {
    clock += 1 + Math.floor(r() * 20)
    if ((channel === NAMED && !nameKnown) || (channel === GONE && gone)) { tagged = false; if (live) count(`heard in a channel ${channel === NAMED ? 'whose name is not known' : 'taken out of hydra.toml'}`) }
    const n = slack.length + 1, ts = `${clock}.${String(n).padStart(6, '0')}`, key = `${channel}:${root ?? ts}`
    if (!live && root && !opened.has(key) && !fresh.has(key)) live = true   // no pass could find it
    const m: Posted = { ts, channel, user: 'UA', text: `${tagged ? `<@${BOT}> ` : ''}#${n}#`, live, n, tagged, ...(root && { thread_ts: root }) }
    slack.push(m)
    if (!root) fresh.add(key)
    const heard = tagged || channel === ALL || channel === NAMED || (channel === GONE && !gone) || channel === DM || opened.has(key)
    if (heard && !(channel === QUIET && !opened.has(key))) { should.add(String(n)); if (!opened.has(key) && !(channel === DM && !root)) opened.set(key, n) }
    count(live ? 'live' : 'lost'); if (!live && should.has(String(n))) count('lost that should be heard')
    if (live) w.handle({ channel, ts, user: 'UA', text: m.text, ...(root && { threadTs: root }) })
  }
  const pass = async (deep: boolean, behind = 0) => {
    lag = behind
    nameKnown = true   // a pass reads the names first
    // A tag lost in a thread no one watched yet, and not shown yet when the thread is read: no later pass knows of it either.
    if (slack.some(m => !m.live && m.thread_ts && opened.get(`${m.channel}:${m.thread_ts}`) === m.n && Number(m.ts) > clock + 1 - lag)) lag = 0
    if (lag) count('passes behind the live feed')
    const before = new Set(slack.filter(m => !m.thread_ts).map(m => `${m.channel}:${m.ts}`))
    const res = await code.catchUp(w, api, cfg(), { deep, now: () => clock * 1000, log: () => {} })
    fresh = new Set([...fresh].filter(k => !before.has(k)))
    count(res.complete ? deep ? 'deep passes' : 'passes, not deep' : 'passes cut short')
  }
  // Each place is heard from once, and read, before anything is lost in it: where reading starts is not what is tried here.
  for (const c of [TAGS, ALL, DM, NAMED, GONE]) post(c, undefined, false, true)
  await pass(true)
  const goneAt = Math.floor(r() * 90)
  for (let i = 0; i < 70; i++) {
    if (i === goneAt) { await pass(true); gone = true; count('channels taken out') }   // what was lost there before is found first
    const x = r()
    if (x < 0.7) {
      const channel = pick([TAGS, TAGS, ALL, ALL, DM, QUIET, NAMED, GONE])
      const roots = slack.filter(m => m.channel === channel && !m.thread_ts && channel !== DM)
      const root = roots.length && r() < 0.6 ? pick(roots.slice(-6)).ts : undefined
      post(channel, root, channel !== QUIET && r() < 0.25, r() < 0.65)
    } else if (x < 0.74) {
      const free = slack.filter(m => m.channel === QUIET && !m.thread_ts && !opened.has(`${QUIET}:${m.ts}`))
      if (!free.length) continue
      const at = pick(free); clock += 15
      w.bind(QUIET, at.ts, 'helper', 'tool'); opened.set(`${QUIET}:${at.ts}`, slack.length); count('binds')
      clock += 15
    } else if (x < 0.86) { budget = r() < 0.35 ? Math.floor(r() * 6) : Infinity; await pass(r() < 0.7, r() < 0.5 ? Math.floor(r() * 10) : 0); budget = Infinity }
    else if (x < 0.92) { down = r() < 0.4; await w.flush(); down = false; count('deliveries') }
    else if (x < 0.96) { await w.flush(); w.close(); w = make(); count('restarts') }
    else if (x < 0.98) { nameKnown = false; count('names not known') }
    else { clock += 600 }
  }
  for (let i = 0; i < 3; i++) { await w.flush(); await pass(true) }
  await w.flush(); w.close()
  const times = new Map<string, number>()
  for (const n of sent) times.set(n, (times.get(n) ?? 0) + 1)
  const wrong: string[] = []
  for (const m of slack) {
    const n = String(m.n), got = times.get(n) ?? 0, want = should.has(n) ? 1 : 0
    if (got !== want) { const kind = `${m.live ? 'live' : 'lost'}, ${want ? got ? 'delivered twice or more' : 'never delivered' : 'delivered though no one should hear it'}`; count(`WRONG: ${kind}`); wrong.push(`seed ${seed}: #${n} ${m.channel} ${m.thread_ts ? `in ${m.thread_ts}` : 'top level'} ${m.tagged ? 'tagged ' : ''}(${kind})`) }
  }
  return wrong
}

test(`${RUNS} generated runs: each message that should be heard is delivered once, whether the live stream lost it or not`, async () => {
  const code = { ...await import(OTHER ? join(OTHER, 'watch.js') : '../watch.js'), ...await import(OTHER ? join(OTHER, 'catchup.js') : '../catchup.js') }
  const dir = mkdtempSync(join(tmpdir(), 'slack-lost-fuzz-')), counts: Record<string, number> = {}, wrong: string[] = []
  try { for (let seed = 1; seed <= RUNS; seed++) wrong.push(...await run(seed, dir, code, counts)) } finally { rmSync(dir, { recursive: true, force: true }) }
  process.stdout.write(`lost-messages fuzz${OTHER ? ' (other build)' : ''}: ${JSON.stringify(counts)}\n`)
  expect(wrong.slice(0, 10)).toEqual([])
}, 120_000)
