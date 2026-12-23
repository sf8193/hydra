// `[home.<surface>]` and a specialist's `home_layout`: a layout picks and orders modules from a closed list. Everything a layout may NOT do is a load
// error, with the reason (docs/home-board-language.md): draw raw text, group by anything but holder, drop On you, hide a need, a session in trouble,
// a wait past a day, or the count of what was cut.
import { describe, expect, test } from 'bun:test'
import { loadHydraConfig } from '../load.js'
import type { HydraConfig, LoadEnv, LoadResult } from '../types.js'
import { REFUSED_LAYOUT_KEYS } from '../../shared/home-layout.js'
import { testLoadEnv } from './load-env.js'

const env: LoadEnv = testLoadEnv({ home: '/home/op', isDir: p => ['/home/op', '/home/op/agents/ops'].includes(p) })
const BASE = `operator = "op"\n[people.op]\naddresses = ["slack:U0OP"]\n`
const ok = (text: string): HydraConfig => {
  const r = loadHydraConfig(`${BASE}${text}`, env)
  if (!r.ok) throw new Error(r.errors.map(e => `${e.path}: ${e.message}`).join('\n'))
  return r.config
}
const errorsOf = (text: string): string[] => {
  const r: LoadResult = loadHydraConfig(`${BASE}${text}`, env)
  if (r.ok) throw new Error('expected the load to fail')
  return r.errors.map(e => `${e.path}: ${e.message}`)
}

describe('the keys absent, both surfaces draw their defaults', () => {
  test('no [home] table: the config has no home', () => {
    expect(ok('').home).toBeUndefined()
  })
  test('an empty surface table sets nothing', () => {
    expect(ok('[home.slack]\n').home).toBeUndefined()
  })
})

describe('what a layout may do', () => {
  test('pick and order modules, root the tree at one session, drop idle and recent', () => {
    const { home } = ok(`[home.slack]\nlayout = ["on_you", "on_me", "on_others", "tree"]\ntree_root = "lead"\n[home.discord]\nlayout = ["on_you", "on_others", "on_me"]\n`)
    expect(home).toEqual({ slack: { modules: ['on_you', 'on_me', 'on_others', 'tree'], treeRoot: 'lead' }, discord: { modules: ['on_you', 'on_others', 'on_me'] } })
  })
  test('a specialist sets the order of its three holder groups', () => {
    const c = ok(`[specialists.ops]\nworkdir = "~/agents/ops"\nhome_layout = ["on_you", "on_others", "on_me"]\n`)
    expect(c.specialists.ops!.homeLayout).toEqual(['on_you', 'on_others', 'on_me'])
    expect(ok(`[specialists.ops]\nworkdir = "~/agents/ops"\n`).specialists.ops!.homeLayout).toBeUndefined()
  })
})

describe('what a layout may not do is a load error', () => {
  test('it may not leave out On you', () => {
    expect(errorsOf('[home.slack]\nlayout = ["tree", "idle"]\n')).toEqual([expect.stringContaining('home.slack.layout: ')])
    expect(errorsOf('[home.slack]\nlayout = ["tree"]\n')[0]).toContain('"on_you"')
    expect(errorsOf(`[specialists.ops]\nworkdir = "~/agents/ops"\nhome_layout = ["on_me"]\n`)[0]).toContain('"on_you"')
  })
  test('it may not leave out On me or On others either: every held item stays in a board-wide group, whatever happens to its row', () => {
    expect(errorsOf('[home.discord]\nlayout = ["on_you", "on_others"]\n')[0]).toContain('"on_me"')
    expect(errorsOf('[home.discord]\nlayout = ["on_you", "on_me", "tree"]\n')[0]).toContain('"on_others"')
    expect(errorsOf('[home.slack]\nlayout = ["on_you", "tree"]\n')[0]).toContain('"on_me", "on_others"')
    // The holder groups required, idle and recent may go (their sessions are counted), and the order is the config's.
    expect(ok('[home.slack]\nlayout = ["on_you", "on_others", "tree", "on_me"]\n').home).toEqual({ slack: { modules: ['on_you', 'on_others', 'tree', 'on_me'] } })
  })
  test('a specialist\'s home_layout sets the order of all three holder groups: leaving one out would hide its items', () => {
    expect(errorsOf(`[specialists.ops]\nworkdir = "~/agents/ops"\nhome_layout = ["on_you", "on_others"]\n`)[0]).toContain('"on_me"')
  })
  // Guards: a layout that puts On you later, where a page cut takes it first and the operator's needs are the first thing lost (pattern 14).
  test('On you comes first: a layout or a specialist\'s home_layout that puts it later is refused', () => {
    expect(errorsOf('[home.discord]\nlayout = ["on_me", "on_you", "on_others"]\n')[0]).toContain('"on_you" first')
    expect(errorsOf('[home.slack]\nlayout = ["tree", "on_you", "on_me", "on_others"]\n')[0]).toContain('"on_you" first')
    expect(errorsOf(`[specialists.ops]\nworkdir = "~/agents/ops"\nhome_layout = ["on_others", "on_you", "on_me"]\n`)[0]).toContain('"on_you" first')
    expect(ok('[home.slack]\nlayout = ["on_you", "tree", "on_me", "on_others"]\n').home).toEqual({ slack: { modules: ['on_you', 'tree', 'on_me', 'on_others'] } })
  })
  test('it may not name a module that is not on the closed list, nor one twice, nor a non-list', () => {
    expect(errorsOf('[home.slack]\nlayout = ["on_you", "banner"]\n')[0]).toContain('banner')
    expect(errorsOf('[home.slack]\nlayout = ["on_you", "on_you"]\n')[0]).toContain('on_you')
    expect(errorsOf('[home.slack]\nlayout = "on_you"\n')[0]).toContain('home.slack.layout')
    // A specialist's overview draws holder groups only: the tree is not one.
    expect(errorsOf(`[specialists.ops]\nworkdir = "~/agents/ops"\nhome_layout = ["on_you", "tree"]\n`)[0]).toContain('tree')
  })
  test('it may not set a key that draws raw text, groups by something but holder, or hides a need, a session in trouble, an old wait or a cut count', () => {
    for (const [key, reason] of Object.entries(REFUSED_LAYOUT_KEYS)) {
      const errs = errorsOf(`[home.discord]\nlayout = ["on_you", "on_me", "on_others"]\n${key} = "x"\n`)
      expect(errs, key).toEqual([`home.discord.${key}: ${reason}`])
    }
    expect(Object.keys(REFUSED_LAYOUT_KEYS)).toEqual(expect.arrayContaining(['text', 'group_by', 'hide_needs', 'hide_trouble', 'hide_old', 'hide_counts']))
  })
  test('tree_root needs a layout that draws the tree', () => {
    expect(errorsOf('[home.slack]\nlayout = ["on_you", "on_me", "on_others"]\ntree_root = "lead"\n')[0]).toContain('home.slack.tree_root')
    expect(errorsOf('[home.slack]\ntree_root = "lead"\n')[0]).toContain('home.slack.tree_root')
  })
  test('an unknown surface or key is refused', () => {
    expect(errorsOf('[home.teams]\nlayout = ["on_you", "tree"]\n')[0]).toContain('teams')
    expect(errorsOf('[home.slack]\nlayuot = ["on_you", "tree"]\n')[0]).toContain('layuot')
  })
  test('home_layout is a specialist\'s own: it cannot be a default', () => {
    expect(errorsOf(`[defaults.specialist]\nhome_layout = ["on_you", "on_me", "on_others"]\n`)[0]).toContain('defaults.specialist.home_layout')
  })
})

describe('[tickets]: where a ticket key opens', () => {
  test('absent: no key is linked', () => {
    expect(ok('').tickets).toBeUndefined()
  })
  test('a url with {key} links keys of the default shape; key replaces the shape', () => {
    expect(ok('[tickets]\nurl = "https://linear.app/acme/issue/{key}"\n').tickets).toEqual({ url: 'https://linear.app/acme/issue/{key}', key: '[A-Z][A-Z0-9]+-\\d+' })
    expect(ok('[tickets]\nurl = "https://x.test/t/{key}"\nkey = "ENG-\\\\d+"\n').tickets).toEqual({ url: 'https://x.test/t/{key}', key: 'ENG-\\d+' })
  })
  test('a bad value is refused by its key, with the reason', () => {
    expect(errorsOf('[tickets]\nurl = "linear.app/{key}"\n')[0]).toBe('tickets.url: must be an http(s) URL with no space, "<" or ">"')
    expect(errorsOf('[tickets]\nurl = "https://x.test/t"\n')[0]).toContain('tickets.url: must hold {key} exactly once')
    expect(errorsOf('[tickets]\nurl = "https://x.test/{key}/{key}"\n')[0]).toContain('tickets.url')
    expect(errorsOf('[tickets]\nurl = "https://x.test/{key}"\nkey = "(["\n')[0]).toContain('tickets.key: is not a regular expression')
    expect(errorsOf('[tickets]\nurl = "https://x.test/{key}"\nkey = "A*"\n')[0]).toBe('tickets.key: must not match the empty string')
  })
  test('key alone links nothing, and an unknown key is refused', () => {
    expect(errorsOf('[tickets]\nkey = "ENG-\\\\d+"\n')[0]).toContain('tickets.key')
    expect(errorsOf('[tickets]\nurls = "https://x.test/{key}"\n')[0]).toContain('tickets.urls')
  })
})

describe('[home.<surface>] line and the module tables', () => {
  const FIELDS = '["move", "since", "key", "name", "label", "holder", "builder", "links"]'
  test('a surface line and a module line are read', () => {
    const h = ok(`[home.discord]\nlayout = ["on_you", "on_me", "on_others", "tree"]\nline = ${FIELDS}\n[home.discord.on_you]\nline = ["key", "name", "label", "holder", "move", "since", "builder", "links"]\n`).home!.discord!
    expect(h.line![0]).toBe('move')
    expect(h.lines!.on_you![0]).toBe('key')
  })
  test('a line naming a field no item has is refused by key', () => {
    const e = errorsOf('[home.discord]\nline = ["key", "colour"]\n').join('\n')
    expect(e).toContain('home.discord.line')
    expect(e).toContain('"colour"')
  })
  test('a module table refuses any key but line, and a module that draws no item lines', () => {
    expect(errorsOf('[home.slack.on_you]\nlayout = []\n').join('\n')).toContain('home.slack.on_you')
    expect(errorsOf(`[home.slack.recent]\nline = ${FIELDS}\n`).join('\n')).toContain('home.slack.recent')
  })
  test('a line that leaves out a field the board never hides is refused', () => {
    expect(errorsOf('[home.slack.tree]\nline = ["key", "name"]\n').join('\n')).toContain('home.slack.tree.line')
  })
  test('a line with only the name is a line', () => {
    expect(ok('[home.slack.tree]\nline = ["name", "holder", "move", "since", "builder"]\n').home!.slack!.lines!.tree![0]).toBe('name')
  })
  test('on Slack a line with no layout is warned about: the tab is the classic board and draws nothing from it', () => {
    const r = loadHydraConfig(`${BASE}[home.slack]\nline = ${FIELDS}\n`, env)
    expect(r.warnings.map(w => `${w.path}: ${w.message}`).join('\n')).toContain('home.slack: sets a `line` and no `layout`')
    const withLayout = loadHydraConfig(`${BASE}[home.slack]\nlayout = ["on_you", "on_me", "on_others"]\nline = ${FIELDS}\n`, env)
    expect(withLayout.warnings).toEqual([])
    const discord = loadHydraConfig(`${BASE}[home.discord]\nline = ${FIELDS}\n`, env)
    expect(discord.warnings).toEqual([])
  })
})

describe('[home] link_icons: the icon a kind of link draws with, on the board and in every feed', () => {
  test('absent: no setting, so each kind draws its default; set: the kinds it names', () => {
    expect(ok('').linkIcons).toBeUndefined()
    expect(ok('[home]\nlink_icons = { slack = "💬" }\n').linkIcons).toEqual({ slack: '💬' })
    expect(ok('[home]\nlink_icons = { slack = "💬", task = "🛠️" }\n').linkIcons).toEqual({ slack: '💬', task: '🛠️' })
  })
  test('a kind it does not know, markup, spaces or a custom emoji is refused', () => {
    expect(errorsOf('[home]\nlink_icons = { github = "🐙" }\n')[0]).toContain('home.link_icons.github')
    expect(errorsOf('[home]\nlink_icons = { slack = "<:slack:1573046423145152623>" }\n')[0]).toMatch(/home\.link_icons\.slack: .*custom emoji/)
    expect(errorsOf('[home]\nlink_icons = { task = "[x](y)" }\n')[0]).toContain('home.link_icons.task')
    expect(errorsOf('[home]\nlink_icons = { task = "a b" }\n')[0]).toContain('home.link_icons.task')
  })
})

describe('size: how big /action_items draws its holder groups', () => {
  test('[home.discord] size = "small" is read; "normal" is the default, so it sets nothing', () => {
    expect(ok('[home.discord]\nsize = "small"\n').home).toEqual({ discord: { size: 'small' } })
    expect(ok('[home.discord]\nsize = "normal"\n').home).toBeUndefined()
  })
  test('a size the feeds do not have is refused, and so is a size on Slack, whose Home tab keeps its own layout', () => {
    expect(errorsOf('[home.discord]\nsize = "tiny"\n').join('\n')).toMatch(/home\.discord\.size/)
    expect(errorsOf('[home.slack]\nsize = "small"\n')).toEqual(['home.slack.size: draws only on [home.discord]: this surface keeps its own layout'])
  })
})
