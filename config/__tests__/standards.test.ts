// `[standards.<name>]`: a file and the tools it applies to. No table is off.
import { expect, test } from 'bun:test'
import { loadHydraConfig } from '../load.js'
import { summarizeChange } from '../change-summary.js'
import { testLoadEnv } from './load-env.js'

const env = testLoadEnv()
const loaded = (text: string) => {
  const r = loadHydraConfig(text, env)
  if (!r.ok) throw new Error(r.errors.map(e => `${e.path}: ${e.message}`).join('\n'))
  return r
}
const errorPaths = (text: string): string[] => {
  const r = loadHydraConfig(text, env)
  if (r.ok) throw new Error('expected the load to fail')
  return r.errors.map(e => e.path)
}
const one = (body: string) => `[standards.tone]\n${body}\n`

test('standards keep the file\'s order; ~ is the home folder; no table is none', () => {
  expect(loaded('').config.standards).toBeUndefined()
  expect(loaded('[standards.zeta]\nfile = "~/z.md"\napplies_to = ["reply", "Bash"]\n[standards.alpha]\nfile = "/p/a.md"\napplies_to = ["create_draft"]\n').config.standards).toEqual([
    { name: 'zeta', file: `${env.home}/z.md`, appliesTo: ['reply', 'Bash'] },
    { name: 'alpha', file: '/p/a.md', appliesTo: ['create_draft'] },
  ])
})

test('a file that is missing or no absolute path is refused', () => {
  for (const file of ['', 'file = ""', 'file = "rules/a.md"', 'file = true']) expect(errorPaths(one(`${file}\napplies_to = ["reply"]`)), file).toEqual(['standards.tone.file'])
})

test('a standard that applies to no tool is refused', () => {
  for (const list of ['', 'applies_to = []', 'applies_to = "reply"']) expect(errorPaths(one(`file = "/a.md"\n${list}`)), list).toEqual(['standards.tone.applies_to'])
})

test('an entry no tool name can match (blank, a space, a "*") is refused', () => {
  for (const entry of ['', ' ', ' reply', 'reply ', 'create draft', 'reply\\t', '*', 'mcp__x__*']) expect(errorPaths(one(`file = "/a.md"\napplies_to = ["reply", "${entry}"]`)), JSON.stringify(entry)).toEqual(['standards.tone.applies_to[1]'])
})

test('no standard applies to the tool that serves them, by either name', () => {
  for (const tool of ['take_standards', 'mcp__plugin_discord_discord__take_standards']) expect(errorPaths(one(`file = "/a.md"\napplies_to = ["reply", "${tool}"]`)), tool).toEqual(['standards.tone.applies_to[1]'])
})

test('an unknown key and a name the file order cannot hold are refused', () => {
  expect(errorPaths(one('file = "/a.md"\napplies_to = ["reply"]\nafter = ["reply"]'))).toEqual(['standards.tone.after'])
  for (const name of ['7', 'Tone', '"a b"']) expect(errorPaths(`[standards.${name}]\nfile = "/a.md"\napplies_to = ["reply"]\n`)).toHaveLength(1)
})

test('a new standard is loud in a change summary', () => {
  expect(summarizeChange(loaded(''), loaded(one('file = "/a.md"\napplies_to = ["reply"]'))).loud.join()).toContain('tone')
})
