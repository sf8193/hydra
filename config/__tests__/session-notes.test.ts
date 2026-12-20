// `[threads] session_notes`: what a thread shows of the sends between sessions. Rolling unless it says otherwise.
import { describe, test, expect } from 'bun:test'
import { loadHydraConfig } from '../load.js'
import { testLoadEnv } from './load-env.js'

const load = (text: string) => loadHydraConfig(text, testLoadEnv())

describe('[threads] session_notes', () => {
  test('"lines" and "off" load', () => {
    for (const m of ['lines', 'off']) {
      const r = load(`[threads]\nsession_notes = "${m}"\n`)
      expect(r.ok && r.config.sessionNotes).toBe(m as 'lines' | 'off')
    }
  })
  test('absent, or "rolling", is the default and is not stored', () => {
    for (const text of ['', '[threads]\n', '[threads]\nsession_notes = "rolling"\n']) {
      const r = load(text)
      expect(r.ok && r.config.sessionNotes).toBeUndefined()
    }
  })
  test('another word is refused, naming the key and the choices', () => {
    const r = load('[threads]\nsession_notes = "loud"\n')
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.errors.map(e => `${e.path}: ${e.message}`).join('\n')).toMatch(/threads\.session_notes.*rolling.*lines.*off/s)
  })
  test('it sits beside allow_destroy without disturbing it', () => {
    const r = load('[threads]\nallow_destroy = true\nsession_notes = "off"\n')
    expect(r.ok && [r.config.allowThreadDestroy, r.config.sessionNotes]).toEqual([true, 'off'])
  })
})
