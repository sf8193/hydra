// `[decisions] enabled`: whether sessions may put a choice to the operator as a card. Off unless it says true.
import { describe, test, expect } from 'bun:test'
import { loadHydraConfig } from '../load.js'
import { testLoadEnv } from './load-env.js'

const load = (text: string) => loadHydraConfig(text, testLoadEnv())
const errorsOf = (text: string): string[] => {
  const r = load(text)
  if (r.ok) throw new Error('expected the load to fail')
  return r.errors.map(e => `${e.path}: ${e.message}`)
}

describe('[decisions] enabled', () => {
  test('true loads', () => {
    const r = load('[decisions]\nenabled = true\n')
    if (!r.ok) throw new Error(r.errors.map(e => `${e.path}: ${e.message}`).join('\n'))
    expect(r.config.decisions).toEqual({ enabled: true })
    expect(r.warnings).toEqual([])
  })
  test('absent, false, or an empty table: off', () => {
    for (const text of ['', '[decisions]\n', '[decisions]\nenabled = false\n']) {
      const r = load(text)
      expect(r.ok && r.config.decisions).toBeUndefined()
    }
  })
  test('needs no operator: it says what sessions may do, not who reaches what', () => {
    expect(load('[decisions]\nenabled = true\n').ok).toBe(true)
  })
  test('a value that is not a boolean is an error that names the key', () => {
    expect(errorsOf('[decisions]\nenabled = "yes"\n')).toEqual([expect.stringContaining('decisions.enabled')])
  })
  test('an unknown key stays an error', () => {
    expect(errorsOf('[decisions]\nenabld = true\n')).toEqual(['decisions.enabld: unknown key "enabld"'])
  })
})
