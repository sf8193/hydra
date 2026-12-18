import { describe, expect, test } from 'bun:test'
import { execFileSync } from 'child_process'
import { readFileSync } from 'fs'
import { join } from 'path'
import { RESERVED_SESSION_NAMES, SESSION_CATALOG, SESSION_NAMES } from '../../shared/session-catalog.js'
import { ENGINE_ALIAS_KEYS } from '../../shared/constants.js'
import { ENGINES } from '../../shared/engines/index.js'
import { emojiProblem } from '../../shared/emoji.js'
import { RESERVED } from '../../app/templates.js'
import { loadHydraConfig } from '../../config/load.js'
import { testLoadEnv } from '../../config/__tests__/load-env.js'
import { hydraLoadEnv } from '../../infra/hydra-config.js'
import { invalidSpecialistName } from '../../sessions/specialists.js'
import { SessionRegistry } from '../../sessions/registry.js'
import { loadedRegistry } from './loaded-registry.js'

// The catalog's names are typed (`kill <name>`, `tmux attach -t <name>`) and its emoji lead every thread name.
// A name must never read as a command or a model, and an emoji must never read as one of hydra's own marks.
//
// Hydra's marks (reactions, thread-state glyphs, protocol and status-line emoji, the fallback session emoji) are written
// in MARK_SOURCES. A new mark goes in one of those files, or its file is added to the list, so the catalog test sees it.
// An emoji in a log line, a tip or a comment is not a mark and is not checked.

const ROOT = join(import.meta.dir, '..', '..')

/** The frozen first catalog: the names no specialist may take, kept even for names since taken out of the catalog. */
const ORIGINAL_32 = [
  'spark', 'pixel', 'nova', 'drift', 'flint', 'ember', 'bloom', 'atlas', 'qubit', 'prism', 'orbit', 'comet', 'patch', 'glyph', 'pulse', 'scout',
  'cedar', 'dusk', 'fern', 'haze', 'jade', 'lark', 'moss', 'pine', 'reef', 'sage', 'tide', 'vale', 'wren', 'zinc', 'bolt', 'crisp',
]

/** Words a name must not be, beyond the template-reserved commands and the model aliases: chat commands, addresses and hydra's own words. */
const NOT_A_NAME = [
  'build', 'review', 'spike', 'status', 'history', 'peek', 'join', 'design', 'fix', 'investigate', 'delegate', 'new', 'list',
  'main', 'parent', 'byte', 'session', 'bridge', 'anchor', 'daemon', 'shell',
]

/** Where hydra writes its marks: the files whose emoji mean something. */
const MARK_SOURCES = [
  'gateways/discord.ts', 'gateways/slack.ts',   // thread-state marks (formatThreadName): killed, crashed, paused
  'gateways/gateway.ts',                         // the count emoji
  'sessions/anchor-state.ts',                    // design-phase badges and the protocol state line
  'sessions/registry.ts',                        // the fallback emoji for a name not in the catalog
  'shared/constants.ts',                         // the delete reaction and the approval reactions
  'protocols/',                                  // each protocol's emoji
  'app/commands/',                               // the reaction each command answers with
  // The other reactions and line markers hydra posts:
  'app/lifecycle/handoff.ts', 'app/lifecycle/revive.ts', 'app/main-handoff.ts', 'app/pane-probe.ts', 'app/recovery.ts', 'app/router.ts',
  'app/session-health.ts', 'app/auto-handoff.ts', 'app/bridge-dispatch.ts', 'app/bridge-server.ts', 'app/permission.ts', 'app/protocol/transitions.ts',
  'infra/util.ts', 'infra/quiet-send.ts', 'infra/artifacts.ts', 'infra/host-health.ts', 'infra/cpu-spin.ts',
  'sessions/observability.ts', 'shared/slack-lines.ts', 'shared/prompts/review-summary.ts', 'routing/route.ts',
  'connectors/slack/watch.ts', 'connectors/slack/app.ts', 'connectors/slack/listener.ts', 'connectors/github/pr-watch.ts',
]

const bare = (emoji: string) => emoji.replace(/\u{FE0F}/gu, '')

/** Whether two names are one letter apart: one changed, added or dropped (dusk and duck, sail and snail). */
function oneApart(a: string, b: string): boolean {
  if (a === b || Math.abs(a.length - b.length) > 1) return false
  const [s, l] = a.length <= b.length ? [a, b] : [b, a]
  let i = 0
  while (i < s.length && s[i] === l[i]) i++
  return s.length === l.length ? s.slice(i + 1) === l.slice(i + 1) : s.slice(i) === l.slice(i + 1)
}

/** The code (comment lines dropped) of every non-test .ts file under MARK_SOURCES. */
function markCode(): string {
  const files = execFileSync('git', ['ls-files', '--', ...MARK_SOURCES], { cwd: ROOT, encoding: 'utf8' }).split('\n')
    .filter(p => p.endsWith('.ts') && !p.endsWith('.test.ts') && !p.includes('__tests__/'))
  return files.map(p => readFileSync(join(ROOT, p), 'utf8').split('\n').filter(l => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n')).join('\n')
}

describe('SESSION_CATALOG', () => {
  test('the names no specialist may take are exactly the original 32', () => {
    expect([...RESERVED_SESSION_NAMES]).toEqual(ORIGINAL_32)
  })

  // spark and shark: spark is an original name the operator keeps. This list only shrinks.
  const KNOWN_ONE_APART = ['spark/shark']

  test('no two names are one letter apart', () => {
    expect(SESSION_NAMES.flatMap((a, i) => SESSION_NAMES.slice(i + 1).filter(b => oneApart(a, b)).map(b => `${a}/${b}`)))
      .toEqual(KNOWN_ONE_APART)
  })

  test('names are unique, 3 to 6 lowercase letters, and none is a prefix of another', () => {
    expect(new Set(SESSION_NAMES).size).toBe(SESSION_NAMES.length)
    expect(SESSION_NAMES.filter(n => !/^[a-z]{3,6}$/.test(n))).toEqual([])
    const prefixes = SESSION_NAMES.flatMap(a => SESSION_NAMES.filter(b => a !== b && b.startsWith(a)).map(b => `${a} < ${b}`))
    expect(prefixes).toEqual([])
  })

  test('no name is, or starts like, a model alias or an engine', () => {
    const models = [...ENGINE_ALIAS_KEYS, ...ENGINES]
    expect(SESSION_NAMES.filter(n => models.some(m => m === n || m.startsWith(n) || n.startsWith(m)))).toEqual([])
  })

  test('no name is a command or a reserved word', () => {
    expect(SESSION_NAMES.filter(n => RESERVED.has(n) || NOT_A_NAME.includes(n))).toEqual([])
  })

  test('each emoji is one plain emoji, unique in the catalog', () => {
    const emoji = SESSION_CATALOG.map(s => s.emoji)
    expect(SESSION_CATALOG.filter(s => emojiProblem(s.emoji) !== undefined).map(s => s.name)).toEqual([])
    // No joined sequence, skin tone, flag or keycap: each renders the same everywhere a thread name shows.
    expect(emoji.filter(e => /[\u{200D}\u{1F3FB}-\u{1F3FF}\u{1F1E6}-\u{1F1FF}\u{20E3}]/u.test(e))).toEqual([])
    const dupes = emoji.filter((e, i) => emoji.findIndex(x => bare(x) === bare(e)) !== i)
    expect(dupes).toEqual([])
  })

  // Original names the operator keeps although their emoji double as a mark (he chose to overload them). This list only shrinks.
  const KNOWN_MARK_OVERLAP = ['spark ⚡', 'nova 💥', 'ember 🔥']

  test('no emoji is one of hydra\'s marks', () => {
    const code = markCode()
    expect(code).toContain('🔹')  // the scan reads the fallback's file
    expect(SESSION_CATALOG.filter(s => code.includes(bare(s.emoji))).map(s => `${s.name} ${s.emoji}`)).toEqual(KNOWN_MARK_OVERLAP)
  })
})

describe('a specialist named after a catalog name', () => {
  const BASE = `operator = "op"\n[people.op]\naddresses = ["slack:U0OP"]\n`
  const later = SESSION_NAMES.find(n => !RESERVED_SESSION_NAMES.includes(n))!

  test('the daemon and the CLI load hydra.toml refusing only the original 32', () => {
    expect([...hydraLoadEnv().sessionNames]).toEqual(ORIGINAL_32)
  })

  test('a later catalog name loads; an original one is still refused, even one no longer in the catalog', () => {
    const env = testLoadEnv({ sessionNames: hydraLoadEnv().sessionNames })
    const r = loadHydraConfig(`${BASE}[specialists.${later}]\nworkdir = "~/agents"\n`, env)
    expect(r.ok ? [] : r.errors.map(e => e.message)).toEqual([])
    expect(loadHydraConfig(`${BASE}[specialists.nova]\nworkdir = "~/agents"\n`, env).ok).toBe(false)
    expect(invalidSpecialistName(later)).toBeUndefined()
    expect(invalidSpecialistName('nova')).toBeDefined()
  })

  test('pickSessionName never hands out a declared specialist id', async () => {
    const reg = await loadedRegistry()
    expect(reg.pickSessionName(undefined, new Map())).toBe(SESSION_NAMES[0])
    expect(reg.pickSessionName(undefined, new Map(), [SESSION_NAMES[0], later])).toBe(SESSION_NAMES[1])
  })

  test('a recovered session\'s old name is not given back once a specialist declares it', async () => {
    const reg = await loadedRegistry()
    reg.set('sid-dead', { sessionId: 'sid-dead', tmuxName: later, deadAt: 1 } as never)
    expect(reg.pickSessionName({ name: later, replacing: 'sid-dead' }, new Map())).toBe(later)
    expect(reg.pickSessionName({ name: later, replacing: 'sid-dead' }, new Map(), [later])).toBe(SESSION_NAMES[0])
  })
})
