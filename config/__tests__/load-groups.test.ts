// `[groups.<id>]`: file order is the drawn order, and every member names something declared, once.
import { describe, expect, test } from 'bun:test'
import { loadHydraConfig } from '../load.js'
import { summarizeChange } from '../change-summary.js'
import { testLoadEnv } from './load-env.js'

const BASE = `operator = "op"
[people.op]
addresses = ["slack:U0OP"]
[slack.apps.default]
bot_token_env = "A_BOT_TOKEN"
[specialists.desk]
workdir = "/h/desk"
`
const load = (text: string) => loadHydraConfig(text, testLoadEnv())
const errorsOf = (groups: string): string[] => {
  const r = load(BASE + groups)
  if (r.ok) throw new Error('expected the load to fail')
  return r.errors.map(e => `${e.path}: ${e.message}`)
}
const G = (id: string, more = '') => `[groups.${id}]\nlabel = "L"\n${more}`

describe('[groups.<id>]', () => {
  test('groups keep file order; paths are absolute, `~` from the given home, no trailing slash', () => {
    const r = load(BASE + `[groups.zeta]\nlabel = " Trading "\ndescription = "desk"\nspecialists = ["desk"]\nslack_apps = ["default"]\npaths = ["~/trading/", "/a/b/../c", "/"]\n` + G('alpha'))
    if (!r.ok) throw new Error(JSON.stringify(r.errors))
    const home = testLoadEnv().home
    expect(r.config.groups).toEqual([
      { id: 'zeta', label: 'Trading', description: 'desk', specialists: ['desk'], slackApps: ['default'], paths: [`${home}/trading`, '/a/c', '/'] },
      { id: 'alpha', label: 'L' },
    ])
  })

  test('a file of only groups needs no operator', () => {
    expect(load(G('a')).ok).toBe(true)
  })

  test('an unknown key, a bad id and a missing or long label are refused', () => {
    expect(errorsOf(G('a', 'color = "red"\n'))).toEqual(['groups.a.color: unknown key "color"'])
    for (const id of ['A', '-a', 'a'.repeat(36), '"slack:x"', '42']) expect(errorsOf(G(id))[0]).toContain('is not a valid group id')
    expect(errorsOf(G('other'))[0]).toContain('"other" is where chats in no group go')
    expect(errorsOf('[groups.a]\n')).toEqual(['groups.a.label: is required'])
    expect(errorsOf(`[groups.a]\nlabel = "${'x'.repeat(33)}"\n`)).toEqual(['groups.a.label: must be at most 32 characters'])
    expect(errorsOf(G('a', `description = "${'x'.repeat(201)}"\n`))).toEqual(['groups.a.description: must be at most 200 characters'])
  })

  test('"none" is not a group: it is how no group is written', () => {
    expect(errorsOf(G('none'))[0]).toContain('"none" means no group')
  })

  test('a specialist or Slack app is declared and belongs to one group, once', () => {
    expect(errorsOf(G('a', 'specialists = ["nobody"]\n'))[0]).toContain('no [specialists.nobody]')
    expect(errorsOf(G('a', 'specialists = ["toString"]\n'))[0]).toContain('no [specialists.toString]')
    expect(errorsOf(G('a', 'slack_apps = ["toString"]\n'))[0]).toContain('no [slack.apps.toString]')
    expect(errorsOf(G('a', 'specialists = ["desk", "desk"]\n'))).toEqual(['groups.a.specialists[1]: "desk" is already in [groups.a]'])
    expect(errorsOf(G('a', 'slack_apps = ["default"]\n') + G('b', 'slack_apps = ["default"]\n'))).toEqual(['groups.b.slack_apps[0]: "default" is already in [groups.a]'])
  })

  test('an empty member list reads as none written, so it is no change', () => {
    const r = load(BASE + G('a', 'specialists = []\nslack_apps = []\npaths = []\n'))
    expect(r.ok && r.config.groups).toEqual([{ id: 'a', label: 'L' }])
    expect(r.ok && Object.keys(r.config.groups![0]!)).toEqual(['id', 'label'])
  })

  test('a relative path is refused, not resolved against the daemon\'s folder', () => {
    expect(errorsOf(G('a', 'paths = ["trading"]\n'))).toEqual(['groups.a.paths[0]: "trading" must be an absolute path or start with ~'])
  })

  test('a reorder is a change the operator is told of', () => {
    const ok = (groups: string) => { const r = load(BASE + groups); if (!r.ok) throw new Error(JSON.stringify(r.errors)); return r }
    const s = summarizeChange(ok(G('a') + G('b')), ok(G('b') + G('a')), { stateDir: '/state', size: () => undefined, lines: () => undefined })
    expect(s.plain[0]).toContain('`groups`: the same members in a new order')
  })
})
