// `[experiments]`: `legibility_gate`, the opt-in two-layer legibility gate on outgoing chat messages (off unless true), and
// `writing_rules_page`, the page a session is shown before its first Slack draft of the day (off unless set).
import { describe, test, expect } from 'bun:test'
import { loadHydraConfig } from '../load.js'
import { summarizeChange } from '../change-summary.js'
import { testLoadEnv } from './load-env.js'

const env = testLoadEnv()
const load = (text: string) => loadHydraConfig(text, env)
const errorsOf = (text: string): string[] => {
  const r = load(text)
  if (r.ok) throw new Error('expected the load to fail')
  return r.errors.map(e => `${e.path}: ${e.message}`)
}

describe('[experiments] legibility_gate', () => {
  test('true loads', () => {
    const r = load('[experiments]\nlegibility_gate = true\n')
    if (!r.ok) throw new Error(r.errors.map(e => `${e.path}: ${e.message}`).join('\n'))
    expect(r.config.experiments).toEqual({ legibilityGate: true })
    expect(r.warnings).toEqual([])
  })

  test('absent, false, or an empty table: off', () => {
    for (const text of ['', '[experiments]\n', '[experiments]\nlegibility_gate = false\n']) {
      const r = load(text)
      expect(r.ok && r.config.experiments).toBeUndefined()
    }
  })

  test('needs no operator: it says how sessions write, not who reaches what', () => {
    expect(load('[experiments]\nlegibility_gate = true\n').ok).toBe(true)
  })

  test('a value that is not a boolean is an error that names the key', () => {
    expect(errorsOf('[experiments]\nlegibility_gate = "yes"\n')).toEqual([expect.stringContaining('experiments.legibility_gate')])
  })

  test('an unknown key stays an error', () => {
    expect(errorsOf('[experiments]\nlegibility_gat = true\n')).toEqual(['experiments.legibility_gat: unknown key "legibility_gat"'])
  })

  test('turning legibility_gate on or off is classified loud in change summaries', () => {
    const before = load('')
    const after = load('[experiments]\nlegibility_gate = true\n')
    if (!before.ok || !after.ok) throw new Error('expected both configs to load')
    const s = summarizeChange(before, after)
    expect(s.loud).toEqual(['`experiments.legibilityGate`: `none` → `true`'])
    expect(s.plain).toEqual([])
  })
})

describe('[experiments] writing_rules_page', () => {
  const experimentsOf = (text: string) => {
    const r = load(text)
    if (!r.ok) throw new Error(r.errors.map(e => `${e.path}: ${e.message}`).join('\n'))
    return r.config.experiments
  }

  test('a path turns it on, by itself or beside the legibility gate; ~ is the home folder', () => {
    expect(experimentsOf('[experiments]\nwriting_rules_page = "/v/plain-words.md"\n')).toEqual({ writingRulesPage: '/v/plain-words.md' })
    expect(experimentsOf('[experiments]\nlegibility_gate = true\nwriting_rules_page = "~/plain-words.md"\n')).toEqual({ legibilityGate: true, writingRulesPage: `${env.home}/plain-words.md` })
  })

  test('a value that is no absolute path is an error that names the key', () => {
    for (const v of ['true', '""', '"rules/plain-words.md"']) {
      expect(errorsOf(`[experiments]\nwriting_rules_page = ${v}\n`)).toEqual([expect.stringContaining('experiments.writing_rules_page')])
    }
  })

  test('setting it is loud in change summaries', () => {
    const before = load(''), after = load('[experiments]\nwriting_rules_page = "/v/plain-words.md"\n')
    if (!before.ok || !after.ok) throw new Error('expected both configs to load')
    expect(summarizeChange(before, after).loud.join()).toContain('experiments.writingRulesPage')
  })
})
