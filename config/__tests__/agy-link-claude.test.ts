import { describe, test, expect } from 'bun:test'
import { loadHydraConfig } from '../load.js'
import { testLoadEnv } from './load-env.js'

const load = (text: string) => loadHydraConfig(text, testLoadEnv())
const errorsOf = (text: string): string[] => {
  const r = load(text)
  if (r.ok) throw new Error('expected the load to fail')
  return r.errors.map(e => `${e.path}: ${e.message}`)
}

describe('[agy] link_claude', () => {
  test('true loads', () => {
    const r = load('[agy]\nlink_claude = true\n')
    if (!r.ok) throw new Error(r.errors.map(e => `${e.path}: ${e.message}`).join('\n'))
    expect(r.config.agyLinkClaude).toBe(true)
    expect(r.warnings).toEqual([])
  })
  test('absent, false, or an empty table: off', () => {
    for (const text of ['', '[agy]\n', '[agy]\nlink_claude = false\n']) {
      const r = load(text)
      expect(r.ok && r.config.agyLinkClaude).toBeUndefined()
    }
  })
  test('needs no operator: it says what a launch may do, not who reaches what', () => {
    expect(load('[agy]\nlink_claude = true\n').ok).toBe(true)
  })
  test('a value that is not a boolean is an error that names the key', () => {
    expect(errorsOf('[agy]\nlink_claude = "yes"\n')).toEqual([expect.stringContaining('agy.link_claude')])
  })
  test('an unknown key stays an error', () => {
    expect(errorsOf('[agy]\nlink_cloude = true\n')).toEqual(['agy.link_cloude: unknown key "link_cloude"'])
  })
})
