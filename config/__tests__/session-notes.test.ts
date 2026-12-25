// `[threads] session_notes`: what a thread shows of the sends between sessions. Lines unless it says otherwise.
import { describe, test, expect } from 'bun:test'
import { loadHydraConfig } from '../load.js'
import { testLoadEnv } from './load-env.js'

const load = (text: string) => loadHydraConfig(text, testLoadEnv())

describe('[threads] session_notes', () => {
  test('"off" and "rolling" load', () => {
    for (const m of ['off', 'rolling']) {
      const r = load(`[threads]\nsession_notes = "${m}"\n`)
      expect(r.ok && r.config.sessionNotes).toBe(m as 'off' | 'rolling')
    }
  })
  test('absent, or "lines", is the default and is not stored', () => {
    for (const text of ['', '[threads]\n', '[threads]\nsession_notes = "lines"\n']) {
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
    const r = load('[threads]\nallow_destroy = true\nsession_notes = "rolling"\n')
    expect(r.ok && [r.config.allowThreadDestroy, r.config.sessionNotes]).toEqual([true, 'rolling'])
  })
  // Guards: terminal text posted by a setup that never turned it on, or the on switch dropped on the way from the file.
  test('latest_status = true loads; absent is off', () => {
    const on = load('[threads]\nlatest_status = true\n'), absent = load('')
    expect([on.ok, absent.ok]).toEqual([true, true])
    expect([on.ok && on.config.latestStatus, absent.ok && absent.config.latestStatus]).toEqual([true, undefined])
    expect(load('[threads]\nlatest_status = "false"\n').ok).toBe(false)   // a word is refused, never read as a switch
  })
  // Guards: the channel opt-in dropped on the way from the file.
  test('a channel\'s latest_status = true loads', () => {
    const r = load('operator = "op"\n[people.op]\naddresses = ["discord:100"]\n[places."discord:123456789012345678"]\nlatest_status = true\n[places."discord:123456789012345678".access]\nmention = true\nallow = ["anyone"]\n')
    expect(r.ok && r.config.channels?.['discord:123456789012345678']?.latestStatus).toBe(true)
  })
})
