// `[feeds.<id>]`: where changes of sessions' state are posted. Absent is off, and anything unclear refuses the file.
import { describe, expect, test } from 'bun:test'
import { loadHydraConfig } from '../load.js'
import { testLoadEnv } from './load-env.js'

const env = testLoadEnv({ home: '/home/op', isDir: p => ['/home/op', '/home/op/agents/ops'].includes(p) })
const BASE = 'operator = "op"\n[people.op]\naddresses = ["discord:1"]\n[specialists.ops]\nworkdir = "/home/op/agents/ops"\n'
const load = (text: string) => loadHydraConfig(BASE + text, env)
const ok = (text: string) => { const r = load(text); if (!r.ok) throw new Error(JSON.stringify(r.errors)); return r.config }
const errorsOf = (text: string) => { const r = load(text); if (r.ok) throw new Error('expected the load to fail'); return r.errors.map(e => `${e.path}: ${e.message}`) }
const feed = (place: string, scope = 'all') => `[feeds.f]\nplace = "${place}"\nscope = "${scope}"\n`
const ID = '200000000000000001'
const CHANGES = { kind: 'changes' } as const

describe('[feeds.<id>]', () => {
  test('absent: no feed', () => expect(ok('').feeds).toBeUndefined())
  test('a bare id, a Slack thread, and a channel as a place, which names its platform', () => {
    expect({ ...ok(feed(ID)).feeds }).toEqual({ f: { id: 'f', place: { kind: 'channel', channel: ID }, scope: 'all', style: CHANGES } })
    expect(ok(feed('C0ABC:1793732224.093059')).feeds!.f!.place).toEqual({ kind: 'channel', channel: 'C0ABC:1793732224.093059' })
    expect(ok(feed(`discord:${ID}`, 'specialist:ops')).feeds!.f).toEqual({ id: 'f', place: { kind: 'channel', channel: ID, platform: 'discord' }, scope: { specialist: 'ops' }, style: CHANGES })
  })
  test('"own": each session\'s own thread, a place of its own kind, with no [places] warning', () => {
    const r = load(feed('own', 'specialist:ops'))
    if (!r.ok) throw new Error(JSON.stringify(r.errors))
    expect(r.config.feeds!.f).toEqual({ id: 'f', place: { kind: 'own' }, scope: { specialist: 'ops' }, style: CHANGES })
    expect(r.warnings.filter(w => w.path === 'feeds.f.place')).toEqual([])
  })
  test.each(['#ops', 'discord:#ops', 'discord:1', 'discord:app-dm:*', 'github:acme/app', 'nowhere', 'Own', 'discord:own'])('the place %s is refused', place => {
    expect(errorsOf(feed(place)).join()).toContain('feeds.f.place')
  })
  test('a scope that is neither all nor a declared specialist is refused', () => {
    expect(errorsOf(feed(ID, 'specialist:ghost'))[0]).toBe('feeds.f.scope: "ghost" is not a specialist: declare [specialists.ghost]')
    expect(errorsOf(feed(ID, 'under:ghost'))[0]).toBe('feeds.f.scope: "ghost" is not a specialist: declare [specialists.ghost]')
    for (const s of ['some', 'specialist:', 'under:', 'ops', 'Under:ops']) expect(errorsOf(feed(ID, s))[0]).toContain('must be "all", "specialist:<name>" or "under:<name>"')
  })
  test('"under:<name>": only the sessions under a specialist, a scope of its own kind', () => {
    expect(ok(feed('own', 'under:ops')).feeds!.f).toEqual({ id: 'f', place: { kind: 'own' }, scope: { under: 'ops' }, style: CHANGES })
  })
  test('a place that is no channel under [places] loads with a warning; one that is, or a thread of one, has none', () => {
    const warned = (text: string) => { const r = load(text); if (!r.ok) throw new Error(JSON.stringify(r.errors)); return r.warnings.filter(w => w.path === 'feeds.f.place').length }
    const access = (id: string) => `[places."${id}".access]\nallow = ["anyone"]\n`
    expect(warned(feed(ID))).toBe(1)
    expect(warned(feed(`discord:${ID}`) + access('discord:200000000000000002'))).toBe(1)
    expect(warned(feed(ID) + access(`discord:${ID}`))).toBe(0)
    expect(warned(feed(`discord:${ID}`) + `[places."discord:${ID}"]\nfiles = true\n`)).toBe(0)
    expect(warned(feed('C0ABC:1793732224.093059') + access('slack:C0ABC'))).toBe(0)
  })
  test('style: "changes" when absent; "handoffs" numbers steps with circles unless numbers says keycaps, and is normal size unless size says small', () => {
    expect(ok(feed(ID)).feeds!.f!.style).toEqual(CHANGES)
    expect(ok(`${feed(ID)}style = "changes"\n`).feeds!.f!.style).toEqual(CHANGES)
    expect(ok(`${feed('own', 'under:ops')}style = "handoffs"\n`).feeds!.f!.style).toEqual({ kind: 'handoffs', numbers: 'circles', size: 'normal' })
    expect(ok(`${feed(ID)}style = "handoffs"\nnumbers = "keycaps"\n`).feeds!.f!.style).toEqual({ kind: 'handoffs', numbers: 'keycaps', size: 'normal' })
    expect(ok(`${feed(ID)}style = "handoffs"\nsize = "small"\n`).feeds!.f!.style).toEqual({ kind: 'handoffs', numbers: 'circles', size: 'small' })
  })
  test('a style, numbers or size it does not know is refused, naming those it does; numbers or size without hand-offs is refused', () => {
    expect(errorsOf(`${feed(ID)}style = "tree"\n`)).toEqual(['feeds.f.style: must be one of "changes", "handoffs"'])
    expect(errorsOf(`${feed(ID)}style = "handoffs"\nnumbers = "roman"\n`)).toEqual(['feeds.f.numbers: must be one of "circles", "keycaps"'])
    expect(errorsOf(`${feed(ID)}numbers = "keycaps"\n`)).toEqual(['feeds.f.numbers: numbers a holder\'s steps, which only style = "handoffs" draws'])
    expect(errorsOf(`${feed(ID)}style = "handoffs"\nsize = "tiny"\n`)).toEqual(['feeds.f.size: must be one of "normal", "small"'])
    expect(errorsOf(`${feed(ID)}size = "small"\n`)).toEqual(['feeds.f.size: says how big a hand-off\'s cases are drawn, which only style = "handoffs" draws'])
    expect(errorsOf(`${feed(ID)}style = "changes"\nsize = "small"\n`)).toHaveLength(1)
  })
  test('place and scope are required, and no other key is known', () => {
    expect(errorsOf('[feeds.f]\n').join('\n')).toMatch(/feeds\.f\.place: is required[\s\S]*feeds\.f\.scope: is required/)
    expect(errorsOf(`${feed(ID)}every = 1\n`)[0]).toContain('feeds.f.every')
  })
})
