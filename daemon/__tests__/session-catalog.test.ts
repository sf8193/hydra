import { describe, expect, test } from 'bun:test'
import { execFileSync } from 'child_process'
import { readFileSync } from 'fs'
import { join } from 'path'
import { SESSION_CATALOG, SESSION_NAMES } from '../../shared/session-catalog.js'
import { ENGINE_ALIAS_KEYS } from '../../shared/constants.js'
import { ENGINES } from '../../shared/engines/index.js'
import { emojiProblem } from '../../shared/emoji.js'
import { RESERVED } from '../../app/templates.js'

// The catalog's names are typed (`kill <name>`, `tmux attach -t <name>`) and its emoji lead every thread name.
// A name must never read as a command or a model, and an emoji must never read as one of hydra's own marks.

const ROOT = join(import.meta.dir, '..', '..')

/** The first names, in order. Live sessions, kept branches (`wt/<name>`) and thread history hold them: never rename or reorder. */
const FIRST_NAMES = [
  'spark', 'pixel', 'nova', 'drift', 'flint', 'ember', 'bloom', 'atlas', 'qubit', 'prism', 'orbit', 'comet', 'patch', 'glyph', 'pulse', 'scout',
  'cedar', 'dusk', 'fern', 'haze', 'jade', 'lark', 'moss', 'pine', 'reef', 'sage', 'tide', 'vale', 'wren', 'zinc', 'bolt', 'crisp',
]

/** Words a name must not be, beyond the template-reserved commands and the model aliases: chat commands, addresses and hydra's own words. */
const NOT_A_NAME = [
  'build', 'review', 'spike', 'status', 'history', 'peek', 'join', 'design', 'fix', 'investigate', 'delegate', 'new', 'list',
  'main', 'parent', 'byte', 'session', 'bridge', 'anchor', 'daemon', 'shell',
]

/**
 * Emoji of the first names that production code also uses with a meaning of its own. Kept because those names are in use;
 * this list only shrinks. 💥 is also the crashed-session mark in a thread name (gateways/discord.ts formatThreadName), so a
 * live nova and a crashed session lead with the same glyph.
 */
const KNOWN_OVERLAPS = new Set(['⚡', '🟦', '💥', '🔥', '🔣'])

const bare = (emoji: string) => emoji.replace(/\u{FE0F}/gu, '')

/** Every production .ts file except the catalog itself: where hydra's reactions, thread-state marks and fallback emoji are written. */
function productionCode(): string {
  const files = execFileSync('git', ['ls-files', '*.ts'], { cwd: ROOT, encoding: 'utf8' }).split('\n')
    .filter(p => p && !p.endsWith('.test.ts') && !/(^|\/)(__tests__|node_modules)\//.test(p) && p !== 'shared/session-catalog.ts')
  return files.map(p => readFileSync(join(ROOT, p), 'utf8')).join('\n')
}

describe('SESSION_CATALOG', () => {
  test('the first names are unchanged and in order', () => {
    expect(SESSION_NAMES.slice(0, FIRST_NAMES.length)).toEqual(FIRST_NAMES)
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

  test('no emoji is one hydra uses with a meaning (reactions, thread-state marks, the fallback)', () => {
    const code = productionCode()
    const clashes = SESSION_CATALOG.filter(s => !KNOWN_OVERLAPS.has(s.emoji) && code.includes(bare(s.emoji))).map(s => `${s.name} ${s.emoji}`)
    expect(clashes).toEqual([])
  })

  test('every known overlap is still a catalog emoji used in code', () => {
    const code = productionCode()
    const catalog = new Set(SESSION_CATALOG.map(s => s.emoji))
    expect([...KNOWN_OVERLAPS].filter(e => !catalog.has(e) || !code.includes(bare(e)))).toEqual([])
  })
})
