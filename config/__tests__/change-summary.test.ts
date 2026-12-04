// What a hydra.toml change means is read from the two loads, not the text: each kind of change is named, and the ones about access or confinement are loud.
import { expect, test } from 'bun:test'
import { loadHydraConfig } from '../load.js'
import { summarizeChange } from '../change-summary.js'
import { testLoadEnv } from './load-env.js'

const BASE = 'operator = "op"\n[people.op]\naddresses = ["discord:100"]\n[people.guest]\naddresses = ["discord:300"]\nroles = ["guests"]\n' +
  '[specialists.ops]\nworkdir = "/h/ops"\nrestricted = true\nreachable_by = ["role:guests"]\n[[rules]]\nplace = "discord:#ops"\ntarget = "specialist:ops"\n'
const summary = (after: string, before = BASE) => {
  const env = testLoadEnv({ home: '/h' })
  const a = loadHydraConfig(before, env), b = loadHydraConfig(after, env)
  if (!a.ok || !b.ok) throw new Error(JSON.stringify(a.ok ? (b as any).errors : a.errors))
  return summarizeChange(a, b)
}

test('a rule added, a role widened and a model changed: the rule and the reach are loud, the model plain', () => {
  const s = summary(BASE.replace('reachable_by = ["role:guests"]', 'reachable_by = ["role:guests", "role:people"]\nmodel = "opus"') + '[[rules]]\nplace = "discord:#help"\ntarget = "specialist:ops"\n')
  expect(s.loud).toContain('adds rule `discord:#help` → `specialist:ops`')
  expect(s.loud).toContain('who may reach specialist `ops`: `role:guests` → `role:guests`, `role:people`')
  expect(s.plain).toContain('specialist `ops`\'s model: `default` → `opus`')
})

test('a restricted specialist made write-confined is a removal of confinement', () => {
  const s = summary(BASE.replace('restricted = true', 'can_only_write_to = "workdir"'))
  expect(s.loud[0]).toStartWith('confinement removed from specialist `ops`: restricted (tools `Read`, `Grep`, `Glob`; servers none; sends to none) → write-confined to its workdir')
})

test('the operator changed, and a role given to a person, are loud', () => {
  const s = summary(BASE.replace('operator = "op"', 'operator = "guest"').replace('roles = ["guests"]', 'roles = ["guests", "admins"]'))
  expect(s.loud).toContain('the operator changes from `op` to `guest`: the operator approves these proposals and reaches every specialist')
  expect(s.loud).toContain("person `guest`'s roles: `guests` → `guests`, `admins` (roles decide who may reach which specialist)")
})

test('rules written in a new order are named; comments and key order alone change nothing', () => {
  const two = BASE + '[[rules]]\nplace = "discord:#help"\ntarget = "specialist:ops"\n'
  const swapped = BASE.replace('place = "discord:#ops"', 'place = "discord:#help"') + '[[rules]]\nplace = "discord:#ops"\ntarget = "specialist:ops"\n'
  expect(summary(swapped, two).loud).toEqual(['reorders the rules (the first rule that matches a message takes it)'])
  expect(summary('# hello\n' + BASE.replace('workdir = "/h/ops"\nrestricted = true', 'restricted = true\nworkdir = "/h/ops"'))).toEqual({ loud: [], plain: [], newWarnings: [] })
})
