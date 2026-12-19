import { describe, test, expect, afterEach } from 'bun:test'
import type { EngineName } from '../engines/index.js'
import { ENGINE_PROFILES } from '../engines/index.js'
import { UNIVERSAL_TOOLS } from '../tool-definitions.js'
import { AGY_MODEL_ALIASES, ALL_ENGINE_ALIAS_PATTERN, ENGINE_ALIAS_ENTRIES, ENGINE_ALIAS_KEYS, engineAliasPattern, resolveAgyModelAlias, resolveAnyEngineAlias, engineOfModel, resolveLaunchSelection, ompProvider, OMP_MODEL_ALIASES, resolveOmpModelAlias, SESSION_LABELS, isSessionLabel, parseSessionLabel, resolveModelAlias, resolveCodexModelAlias, isKnownModel, contextWindowOf, withContextSuffix, canonicalModel, byteTmuxName, MODEL_ALIASES, MODEL_ALIAS_PATTERN, CODEX_MODEL_ALIASES, CODEX_MODEL_ALIAS_PATTERN, KNOWN_MODELS, normalizeReviewRounds, parseIdleTtl, MAX_IDLE_TTL_MS } from '../constants.js'

test('review rounds have a twenty-round default and hard cap', () => {
  expect(normalizeReviewRounds()).toBe(20)
  expect(normalizeReviewRounds(3)).toBe(3)
  expect(normalizeReviewRounds(20)).toBe(20)
  expect(normalizeReviewRounds(21)).toBe(20)
  expect(normalizeReviewRounds(50)).toBe(20)
  expect(normalizeReviewRounds(99)).toBe(20)
  expect(normalizeReviewRounds(0)).toBe(1)
})

describe('resolveModelAlias', () => {
  test('resolves short aliases', () => {
    expect(resolveModelAlias('sonnet')).toBe('claude-sonnet-5-5[1m]')
    expect(resolveModelAlias('haiku')).toBe('claude-haiku-4-5-20251001')
    expect(resolveModelAlias('opus')).toBe('claude-opus-5-5[1m]')
    expect(resolveModelAlias('fable')).toBe('claude-fable-5-2[1m]')
    expect(resolveModelAlias('fable-5-2')).toBe('claude-fable-5-2[1m]')
    expect(resolveModelAlias('fable-5-1')).toBe('claude-fable-5-1[1m]')
  })

  test('resolves hyphenated aliases', () => {
    expect(resolveModelAlias('opus-4-7')).toBe('claude-opus-4-7[1m]')
    expect(resolveModelAlias('opus-4-8')).toBe('claude-opus-4-8[1m]')
    expect(resolveModelAlias('sonnet-5')).toBe('claude-sonnet-5[1m]')
  })

  test('is case-insensitive', () => {
    expect(resolveModelAlias('Sonnet')).toBe('claude-sonnet-5-5[1m]')
    expect(resolveModelAlias('HAIKU')).toBe('claude-haiku-4-5-20251001')
  })

  test('returns undefined for unknown aliases', () => {
    expect(resolveModelAlias('gpt-4')).toBeUndefined()
    expect(resolveModelAlias('wt')).toBeUndefined()
    expect(resolveModelAlias('')).toBeUndefined()
  })

  test('returns undefined for full model IDs (not an alias lookup)', () => {
    expect(resolveModelAlias('claude-opus-4-6')).toBeUndefined()
    expect(resolveModelAlias('claude-sonnet-5[1m]')).toBeUndefined()
  })
})

describe('resolveCodexModelAlias', () => {
  test('resolves Codex aliases case-insensitively', () => {
    expect(resolveCodexModelAlias('astra')).toBe('gpt-6-astra')
    expect(resolveCodexModelAlias('sol')).toBe('gpt-6.1-sol')
    expect(resolveCodexModelAlias('Terra')).toBe('gpt-5.6-terra')
    expect(resolveCodexModelAlias('LUNA')).toBe('gpt-5.6-luna')
  })

  test('does not treat Claude or unknown aliases as Codex models', () => {
    expect(resolveCodexModelAlias('opus')).toBeUndefined()
    expect(resolveCodexModelAlias('spark')).toBeUndefined()
  })
})

describe('fable versions', () => {
  test('bare ids get the same 1M suffix as their alias', () => {
    expect(withContextSuffix('claude-fable-5-1')).toBe('claude-fable-5-1[1m]')
    expect(withContextSuffix('claude-fable-5-2')).toBe('claude-fable-5-2[1m]')
  })
  test('omp aliases follow the Claude ones', () => {
    expect(resolveOmpModelAlias('omp-fable')).toBe('claude-fable-5-2[1m]')
    expect(resolveOmpModelAlias('omp-fable-5-1')).toBe('claude-fable-5-1[1m]')
  })
  test('the alias pattern takes the longest alias, not the `fable` prefix', () => {
    const m = 'fable-5-1: x'.match(new RegExp(`^(${MODEL_ALIAS_PATTERN}):`, 'i'))
    expect(m?.[1]).toBe('fable-5-1')
  })
})

describe('contextWindowOf fable', () => {
  test('claude-fable-5-2[1m] is a 1M window; bare is 200k', () => {
    expect(contextWindowOf('claude-fable-5-2[1m]')).toBe(1_000_000)
    expect(contextWindowOf('claude-fable-5-2')).toBe(200_000)
  })
})

describe('isKnownModel', () => {
  test('recognizes bare model IDs', () => {
    expect(isKnownModel('claude-opus-4-6')).toBe(true)
    expect(isKnownModel('claude-sonnet-5')).toBe(true)
    expect(isKnownModel('claude-haiku-4-5-20251001')).toBe(true)
    expect(isKnownModel('claude-fable-5-2')).toBe(true)
    expect(isKnownModel('claude-fable-5-2[1m]')).toBe(true)
  })

  test('recognizes [1m] suffixed model IDs', () => {
    expect(isKnownModel('claude-opus-4-6[1m]')).toBe(true)
    expect(isKnownModel('claude-sonnet-5[1m]')).toBe(true)
  })

  test('rejects unknown models', () => {
    expect(isKnownModel('gpt-4')).toBe(false)
    expect(isKnownModel('claude-nonexistent')).toBe(false)
    expect(isKnownModel('')).toBe(false)
  })

  test('rejects non-[1m] bracket suffixes', () => {
    expect(isKnownModel('claude-opus-4-6[garbage]')).toBe(false)
    expect(isKnownModel('claude-opus-4-6[99m]')).toBe(false)
    expect(isKnownModel('claude-opus-4-6[beta]')).toBe(false)
  })
})

describe('MODEL_ALIAS_PATTERN', () => {
  test('matches all alias keys', () => {
    const re = new RegExp(`^(${MODEL_ALIAS_PATTERN})$`, 'i')
    for (const key of Object.keys(MODEL_ALIASES)) {
      expect(re.test(key)).toBe(true)
    }
  })

  test('does not match non-aliases', () => {
    const re = new RegExp(`^(${MODEL_ALIAS_PATTERN})$`, 'i')
    expect(re.test('wt')).toBe(false)
    expect(re.test('gpt')).toBe(false)
  })
})

describe('spawn command regex integration', () => {
  const spawnModelRe = new RegExp(`^(?:new session|spawn)\\s+(${MODEL_ALIAS_PATTERN}):\\s*([\\s\\S]+)`, 'i')

  test('matches spawn with alias', () => {
    const m = 'spawn sonnet: investigate thing'.match(spawnModelRe)
    expect(m).not.toBeNull()
    expect(m![1]).toBe('sonnet')
    expect(m![2]).toBe('investigate thing')
  })

  test('matches new session with alias', () => {
    const m = 'new session haiku: quick check'.match(spawnModelRe)
    expect(m).not.toBeNull()
    expect(m![1]).toBe('haiku')
    expect(m![2]).toBe('quick check')
  })

  test('matches hyphenated aliases', () => {
    const m = 'spawn opus-4-7: deep research'.match(spawnModelRe)
    expect(m).not.toBeNull()
    expect(m![1]).toBe('opus-4-7')
  })

  test('does not match non-alias words', () => {
    expect('spawn wt: options_bot fix'.match(spawnModelRe)).toBeNull()
    expect('spawn unknown: topic'.match(spawnModelRe)).toBeNull()
  })

  test('does not match plain spawn:', () => {
    expect('spawn: normal topic'.match(spawnModelRe)).toBeNull()
  })
})

describe('Codex spawn command regex integration', () => {
  const spawnCodexModelRe = new RegExp(`^(?:new session|spawn)\\s+(${CODEX_MODEL_ALIAS_PATTERN}):\\s*([\\s\\S]+)`, 'i')

  test('matches every Codex model alias', () => {
    for (const alias of Object.keys(CODEX_MODEL_ALIASES)) {
      const match = `spawn ${alias}: investigate thing`.match(spawnCodexModelRe)
      expect(match?.[1]).toBe(alias)
      expect(match?.[2]).toBe('investigate thing')
    }
  })

  test('does not capture Claude or unknown aliases', () => {
    expect('spawn opus: topic'.match(spawnCodexModelRe)).toBeNull()
    expect('spawn spark: topic'.match(spawnCodexModelRe)).toBeNull()
  })
})

describe('omp model aliases', () => {
  test('omp-sonnet names a known Claude model with the 1M window, case-insensitively', () => {
    expect(resolveOmpModelAlias('omp-sonnet')).toBe('claude-sonnet-5-5[1m]')
    expect(resolveOmpModelAlias('OMP-Sonnet')).toBe('claude-sonnet-5-5[1m]')
    expect(isKnownModel(resolveOmpModelAlias('omp-sonnet')!)).toBe(true)
  })

  test('an omp alias is no Claude or Codex alias, so it selects only the omp engine', () => {
    for (const alias of Object.keys(OMP_MODEL_ALIASES)) {
      expect(resolveModelAlias(alias)).toBeUndefined()
      expect(resolveCodexModelAlias(alias)).toBeUndefined()
    }
    for (const alias of [...Object.keys(MODEL_ALIASES), ...Object.keys(CODEX_MODEL_ALIASES)]) expect(resolveOmpModelAlias(alias)).toBeUndefined()
  })

  test('every Claude and Codex alias has an omp twin on the same model', () => {
    for (const [alias, id] of Object.entries({ ...MODEL_ALIASES, ...CODEX_MODEL_ALIASES })) expect(resolveOmpModelAlias(`omp-${alias}`)).toBe(id)
  })

  test('Codex models go to the openai-codex provider, Claude models to anthropic', () => {
    expect(ompProvider(resolveOmpModelAlias('omp-sol')!)).toBe('openai-codex')
    expect(ompProvider(resolveOmpModelAlias('omp-opus')!)).toBe('anthropic')
  })

  test('the pattern lists every alias', () => {
    expect(engineAliasPattern('omp').split('|').sort()).toEqual(Object.keys(OMP_MODEL_ALIASES).sort())
  })
})

describe('prototype-key safety', () => {
  // Plain object literals inherit from Object.prototype, so a bare index
  // returns the constructor for 'constructor'. These feed an egress allowlist.
  test.each(['constructor', '__proto__', 'toString', 'valueOf', 'hasOwnProperty'])(
    '%p is not a model', (key) => {
      expect(isKnownModel(key)).toBe(false)
      expect(resolveCodexModelAlias(key)).toBeUndefined()
      expect(resolveOmpModelAlias(key)).toBeUndefined()
      expect(resolveModelAlias(key)).toBeUndefined()
      expect(canonicalModel(key)).toBeUndefined()
    })
})

describe('canonicalModel', () => {
  // Case-insensitive on the codex arm only; known Claude models are an exact
  // Set lookup, so a mis-cased one is dropped rather than corrected.
    test('passes known claude models through unchanged', () => {
    expect(canonicalModel('claude-opus-5[1m]')).toBe('claude-opus-5[1m]')
    expect(canonicalModel('claude-fable-5')).toBe('claude-fable-5')
  })

  test('rejects anything uncatalogued', () => {
    expect(canonicalModel('SSN 123-45-6789')).toBeUndefined()
    expect(canonicalModel('claude-opus-5[1m][1m]')).toBeUndefined()
    expect(canonicalModel('CLAUDE-OPUS-5')).toBeUndefined()
    expect(canonicalModel('claude-opus-5[1M]')).toBeUndefined()
  })
})

describe('parseSessionLabel', () => {
  test.each([...SESSION_LABELS])('--%s is lifted off the topic', (label) => {
    expect(parseSessionLabel(`fix the thing --${label}`)).toEqual({ label, topic: 'fix the thing' })
  })

  // The topic becomes the prompt, so stray whitespace around a stripped flag
  // is user-visible.
  test.each([
    [' --review fix the bug', 'fix the bug'],
    ['a  --review', 'a'],
    ['  --build   ship it  ', 'ship it'],
  ])('%p leaves no stray whitespace in %p', (input, topic) => {
    expect(parseSessionLabel(input).topic).toBe(topic)
  })

  test('an unlabelled topic is returned untouched', () => {
    expect(parseSessionLabel('fix the thing')).toEqual({ topic: 'fix the thing' })
  })

  // A hyphen is a word boundary, so --build once matched inside --build-tools
  // and swallowed the space in front of it.
  // The leading anchor needs its own boundary: without it "--build-tools now"
  // became label=build with topic "-tools now", and the topic is the prompt.
  test.each([
    '--build-tools now',
    '--reviewer notes',
    '--investigate-later x',
    'ship it--build',
  ])('a lookalike at the edges of %p is not a label', (topic) => {
    expect(parseSessionLabel(topic)).toEqual({ topic })
  })

  test.each([
    'read --reviewer notes',
    'ship it --build-tools now',
    'x --build/y',
    'see --investigate-later',
    'path/--review/notes',
  ])('a lookalike %p is not a label and leaves the topic intact', (topic) => {
    expect(parseSessionLabel(topic)).toEqual({ topic })
  })

  // Two flags is not a supported form; what matters is that neither survives
  // into the prompt. Which one wins depends on the end they sit at — leading
  // flags resolve left-to-right, trailing ones right-to-left.
  test('with two flags one is chosen and both are stripped', () => {
    expect(parseSessionLabel('--build --review foo')).toEqual({ label: 'build', topic: 'foo' })
    expect(parseSessionLabel('--review --build foo')).toEqual({ label: 'review', topic: 'foo' })
    // Trailing flags are consumed right-to-left, so the rightmost is chosen.
    expect(parseSessionLabel('foo --review --build')).toEqual({ label: 'build', topic: 'foo' })
  })

  // The topic is the prompt the session is given, so a flag only counts where
  // a flag is actually typed. Matching mid-sentence deleted words from prompts.
  test.each([
    'run the linter with --build and report',
    'compare --review and --build modes',
    'a --investigate b --build c',
    'explain --review to me',
  ])('a flag inside prose in %p is left alone', (topic) => {
    expect(parseSessionLabel(topic)).toEqual({ topic })
  })

  test('no label flag survives into the spawned prompt', () => {
    for (const l of ['review', 'build', 'investigate']) {
      expect(parseSessionLabel('--build --review --investigate x').topic).not.toContain(`--${l}`)
    }
  })

  test.each([
    ['--review thing', 'thing'],
    ['a b --build', 'a b'],
    ['fix --investigate', 'fix'],
  ])('a real flag in %p yields topic %p', (input, topic) => {
    expect(parseSessionLabel(input).topic).toBe(topic)
  })
})

describe('byteTmuxName', () => {
  const saved = process.env.BYTE_SESSION_NAME
  afterEach(() => {
    if (saved === undefined) delete process.env.BYTE_SESSION_NAME
    else process.env.BYTE_SESSION_NAME = saved
  })

  test('an explicit name wins', () => {
    process.env.BYTE_SESSION_NAME = 'custom-byte'
    expect(byteTmuxName('slack')).toBe('custom-byte')
  })

  // `||` not `??`: a blank value in .env must fall through, or the daemon
  // targets tmux session "" while the shell scripts target <platform>-byte.
  test('a blank value falls through to the platform default', () => {
    process.env.BYTE_SESSION_NAME = ''
    expect(byteTmuxName('slack')).toBe('slack-byte')
  })

  test('unset falls through too', () => {
    delete process.env.BYTE_SESSION_NAME
    expect(byteTmuxName('discord')).toBe('discord-byte')
  })
})

test('canonicalModel resolves a Claude chat alias, not only a codex one', () => {
  expect(canonicalModel('opus')).toBe(MODEL_ALIASES['opus'])
  expect(canonicalModel('sol')).toBe(CODEX_MODEL_ALIASES['sol'])
})

describe('SESSION_LABELS', () => {
  // A wire contract: any template named after one is auto-labelled. Adding a member changes it.
  test('is exactly the three buckets', () => {
    expect([...SESSION_LABELS]).toEqual(['review', 'build', 'investigate'])
  })

  test('isSessionLabel admits exactly those and nothing else', () => {
    for (const l of SESSION_LABELS) expect(isSessionLabel(l)).toBe(true)
    for (const n of ['fix', 'factory', 'Review', 'design', '', 'constructor']) expect(isSessionLabel(n)).toBe(false)
  })
})

test('idle TTL parses m/h/d up to a 7-day cap', () => {
  expect(parseIdleTtl('90m')).toBe(90 * 60_000)
  expect(parseIdleTtl('12h')).toBe(12 * 3_600_000)
  expect(parseIdleTtl('4d')).toBe(4 * 86_400_000)
  expect(parseIdleTtl('7d')).toBe(MAX_IDLE_TTL_MS)
  for (const bad of ['8d', '0m', '30s', '4', 'a while', '']) expect(parseIdleTtl(bad)).toBeNull()
})

describe('agy model aliases', () => {
  test('each alias is an agy model id (Google\'s id plus a thinking level), looked up case-insensitively', () => {
    expect(AGY_MODEL_ALIASES).toEqual({
      neon: 'gemini-4-neon-high', carbon: 'gemini-4-carbon-high', hydrogen: 'gemini-4-hydrogen-high',
      argon: 'gemini-4-argon-high', flash: 'gemini-3.8-flash-high',
    })
    expect(resolveAgyModelAlias('Neon')).toBe('gemini-4-neon-high')
  })

  test('an agy alias selects only the agy engine, and no other alias selects it', () => {
    for (const alias of Object.keys(AGY_MODEL_ALIASES)) {
      expect(resolveModelAlias(alias)).toBeUndefined()
      expect(resolveCodexModelAlias(alias)).toBeUndefined()
      expect(resolveOmpModelAlias(alias)).toBeUndefined()
      expect(engineOfModel(alias)).toBe('agy')
      expect(resolveLaunchSelection(alias)).toEqual({ model: AGY_MODEL_ALIASES[alias], engine: 'agy' })
    }
    for (const alias of [...Object.keys(MODEL_ALIASES), ...Object.keys(CODEX_MODEL_ALIASES), ...Object.keys(OMP_MODEL_ALIASES)]) expect(resolveAgyModelAlias(alias)).toBeUndefined()
  })

  test('any gemini- id is agy\'s, as any gpt- id is Codex\'s', () => {
    expect(engineOfModel('gemini-4-carbon-low')).toBe('agy')
    expect(engineOfModel('gemini-3.7-flash-medium')).toBe('agy')
  })

  test('a full id passes through when the thread already runs on agy', () => {
    expect(resolveLaunchSelection('gemini-4-carbon-low', 'agy')).toEqual({ model: 'gemini-4-carbon-low', engine: 'agy' })
  })

  test('the pattern lists every alias', () => {
    expect(engineAliasPattern('agy').split('|').sort()).toEqual(Object.keys(AGY_MODEL_ALIASES).sort())
  })
})

describe('the engine alias tables', () => {
  const tables = { claude: MODEL_ALIASES, codex: CODEX_MODEL_ALIASES, omp: OMP_MODEL_ALIASES, agy: AGY_MODEL_ALIASES, opencode: ENGINE_PROFILES.opencode.aliases } as const
  test('every alias belongs to the one engine whose table holds it, and resolves to that table\'s id', () => {
    for (const [engine, table] of Object.entries(tables) as Array<[EngineName, Record<string, string>]>) {
      for (const [alias, id] of Object.entries(table)) {
        expect(engineOfModel(alias)).toBe(engine)
        expect(resolveLaunchSelection(alias)).toEqual({ model: id, engine })
        expect(resolveAnyEngineAlias(alias)).toEqual({ model: id, engine })
        expect(resolveAnyEngineAlias(alias.toUpperCase())).toEqual({ model: id, engine })
      }
    }
    expect(resolveAnyEngineAlias('not-a-model')).toBeUndefined()
  })
  test('no alias is in two tables, so the lookup order never decides an engine', () => {
    const keys = Object.values(tables).flatMap(t => Object.keys(t))
    expect(new Set(keys).size).toBe(keys.length)
    expect(ENGINE_ALIAS_KEYS).toEqual(keys)
    expect(ENGINE_ALIAS_ENTRIES.map(e => e.alias)).toEqual(keys)
    expect(ALL_ENGINE_ALIAS_PATTERN.split('|').sort()).toEqual([...keys].sort())
    const modelDesc = (UNIVERSAL_TOOLS.find(t => t.name === 'spawn_session')!.inputSchema.properties as any).model.description as string
    for (const alias of keys) expect(modelDesc).toContain(alias)
  })
})
