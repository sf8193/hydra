import { describe, test, expect } from 'bun:test'
import { resolveModifier, resolveModifiers, listModifierKeys, partitionFlagModifiers, partitionSpawnModifiers, validateModifier, reservedRunParams, listFlagModifiers } from '../../protocols/modifiers.js'

describe('modifier registry', () => {
  test('security modifier resolves by name', () => {
    const mod = resolveModifier('security')
    expect(mod).toBeDefined()
    expect(mod!.type).toBe('seed')
    expect(mod!.name).toBe('security')
    if (mod?.type !== 'seed') throw new Error('unreachable: asserted seed above')
    expect(mod.target).toBe('critic')
    expect(mod.instructions).toContain('attack surface')
  })

  test('security modifier resolves by alias', () => {
    const mod = resolveModifier('s')
    expect(mod).toBeDefined()
    expect(mod!.name).toBe('security')
  })

  test('unknown modifier returns undefined', () => {
    expect(resolveModifier('nonexistent')).toBeUndefined()
  })

  test('resolveModifiers deduplicates aliases and splits unknown', () => {
    const { resolved, unknown } = resolveModifiers(['s', 'security', 'curate'])
    expect(resolved).toHaveLength(1)
    expect(resolved[0].name).toBe('security')
    expect(unknown).toEqual(['curate'])
  })

  test('listModifierKeys includes names and aliases', () => {
    const keys = listModifierKeys()
    expect(keys).toContain('security')
    expect(keys).toContain('s')
  })
})

describe('flag modifiers', () => {
  test('review flags resolve, by name and alias, to the params they set', () => {
    for (const [names, param] of [
      [['subagent', 'sa'], 'directSubagent'],
      [['no-fallback', 'nf'], 'noFallback'],
      [['no-lenses', 'nl'], 'noAutoLenses'],
      [['no-ponytail', 'np'], 'noPonytail'],
      [['owner-prompted', 'op'], 'ownerPrompted'],
      [['owner-prompted!', 'op!'], 'ownerPrompted'],
    ] as const) {
      for (const name of names) {
        const mod = resolveModifier(name)
        expect(mod).toBeDefined()
        expect(mod!.type).toBe('flag')
        expect((mod as { param: string }).param).toBe(param)
      }
    }
  })

  test('flag names reach listModifierKeys — that is what the router regex is built from', () => {
    const keys = listModifierKeys()
    for (const key of ['subagent', 'sa', 'no-fallback', 'nf', 'no-lenses', 'nl', 'no-ponytail', 'np', 'owner-prompted', 'op', 'owner-prompted!', 'op!']) expect(keys).toContain(key)
  })

  test('`+op` sets ownerPrompted to true and `+op!` sets the same param to approved; given together the bang wins, in either order', () => {
    const params = (names: string[]) => partitionFlagModifiers(resolveModifiers(names).resolved).params
    expect(params(['op'])).toEqual({ ownerPrompted: true })
    expect(params(['op!'])).toEqual({ ownerPrompted: 'approved' })
    expect(params(['op', 'op!'])).toEqual({ ownerPrompted: 'approved' })
    expect(params(['op!', 'owner-prompted'])).toEqual({ ownerPrompted: 'approved' })
  })

  test('partitionFlagModifiers turns flags into params and leaves lens modifiers alone', () => {
    const { resolved } = resolveModifiers(['subagent', 'security', 'no-fallback', 'no-ponytail'])
    const { params, rest } = partitionFlagModifiers(resolved)

    expect(params).toEqual({ directSubagent: true, noFallback: true, noPonytail: true })
    expect(rest).toHaveLength(1)
    expect(rest[0].name).toBe('security')
  })

  test('a run with no flags gets an empty param set, not undefined', () => {
    const { resolved } = resolveModifiers(['security'])
    const { params, rest } = partitionFlagModifiers(resolved)
    expect(params).toEqual({})
    expect(rest).toEqual(resolved)
  })

  test('a flag is not a spawn template — spawn ignores it and says so', () => {
    const { template, ignored } = partitionSpawnModifiers(['subagent'])
    expect(template).toBeUndefined()
    expect(ignored).toEqual(['subagent'])
  })
})

describe('flag modifier registration discipline', () => {
  test('a flag naming a reserved run param is refused, not left to shadow it silently', () => {
    // partitionFlagModifiers spreads flags last, so such a flag would win over
    // the caller's value. The registry refuses it the way protocol() refuses a
    // half-declared fallback — at registration, not at runtime.
    for (const param of reservedRunParams()) {
      expect(() => validateModifier({ type: 'flag', name: `shadow-${param}`, aliases: [], param, means: 'x' }))
        .toThrow(/reserved run param/)
    }
  })

  test('a flag with no param at all is refused', () => {
    expect(() => validateModifier({ type: 'flag', name: 'paramless', aliases: [], param: '', means: 'x' })).toThrow(/must name the run param/)
  })

  test('a flag naming an unreserved param registers fine', () => {
    expect(() => validateModifier({ type: 'flag', name: 'harmless-test-flag', aliases: [], param: 'someOwnParam', means: 'does a harmless thing' })).not.toThrow()
  })

  test('a flag that does not say what it means is refused: the run header shows each flag with its meaning', () => {
    expect(() => validateModifier({ type: 'flag', name: 'mute', aliases: [], param: 'mute', means: '' })).toThrow(/must say what it means/)
  })

  test('every registered flag, each once, says what it means', () => {
    const flags = listFlagModifiers()
    expect(flags.map(f => f.name)).toEqual(['subagent', 'no-fallback', 'no-lenses', 'no-ponytail', 'owner-prompted', 'owner-prompted!'])
    for (const f of flags) expect(f.means.length).toBeGreaterThan(0)
  })

  test('the reserved list covers every param startProtocolRun reads for run shape', () => {
    // If a new run param joins that set, it belongs here too — otherwise a
    // future flag can quietly overwrite it.
    expect(reservedRunParams().sort()).toEqual(['model', 'modifiers', 'rounds', 'strike', 'topic'])
  })
})
