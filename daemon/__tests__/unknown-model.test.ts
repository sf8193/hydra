// A model no engine can place (no engine's alias, no engine's id prefix) is refused where a person writes it down, never launched as
// Claude with `--model <unknown>`: hydra.toml's `[main] model`, a specialist's `model` and a schedule's spawn model; a template's model;
// `spawn_session`'s `model`; `hydra spawn --model` and `hydra specialist set --model`.
import { describe, test, expect, afterAll } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { loadHydraConfig } from '../../config/load.js'
import { testLoadEnv } from '../../config/__tests__/load-env.js'
import { engineOfModel, modelRefusal, unknownModelMessage, ENGINE_ALIAS_KEYS } from '../../shared/constants.js'
import { executeTool } from '../../app/bridge-dispatch.js'
import { handleCLIRequest } from '../../app/cli-handler.js'
import { loadTemplateFile } from '../../app/templates.js'
import { byteModel } from '../../cli/helpers.js'
import { withFakeTmux } from './fake-tmux.js'

process.stderr.write = (() => true) as any

const dir = mkdtempSync(join(tmpdir(), 'unknown-model-'))
afterAll(() => rmSync(dir, { recursive: true, force: true }))

const PLACEABLE = ['sonnet', 'opus', 'haiku', 'Opus', 'claude-opus-5-5', 'claude-opus-5-5[1m]', 'claude-not-yet-listed-9', 'gpt-9-future', 'astra', 'omp-sonnet', 'neon', 'gemini-9-new-high']
/** Names Claude Code takes that hydra.toml on main loaded: a Claude alias with `[1m]`, Claude Code's own aliases, and Bedrock ids. */
const CLAUDE_CODE_NAMES = ['sonnet[1m]', 'opus[1m]', 'Opus[1m]', 'opusplan', 'default', 'anthropic.claude-sonnet-4-5-20250929-v1:0', 'us.anthropic.claude-sonnet-4-5-20250929-v1:0', 'eu.anthropic.claude-opus-4-8-v1:0',
  'arn:aws:bedrock:us-east-1:123456789012:application-inference-profile/abc123', 'CLAUDE-OPUS-4-5', 'sonnet[1M]', 'OPUSPLAN']
const REFUSAL = 'Unknown model `argn`. Available: '

describe('which models hydra can place', () => {
  test('an alias of any engine, Claude\'s short names, and a full id with an engine\'s prefix', () => {
    for (const m of PLACEABLE) expect(`${m}: ${engineOfModel(m) ? 'ok' : 'unplaced'}`).toBe(`${m}: ok`)
    expect(engineOfModel('argn')).toBeUndefined()
  })
  test('the names Claude Code takes as its own are Claude\'s, from its profile', () => {
    for (const m of CLAUDE_CODE_NAMES) expect(`${m}: ${engineOfModel(m)}`).toBe(`${m}: claude`)
  })
  test('`[1m]` is Claude Code\'s suffix: another engine\'s alias with it is placed by no engine', () => {
    expect(engineOfModel('astra[1m]')).toBeUndefined()
    expect(engineOfModel('neon[1m]')).toBeUndefined()
    // `opusplan` is no alias in hydra's table, so `[1m]` does not make it Claude's.
    expect(engineOfModel('opusplan[1m]')).toBeUndefined()
  })
  test('the refusal names the aliases, and the id prefixes where a full id is taken', () => {
    expect(modelRefusal('argn')).toBe(`${REFUSAL}${ENGINE_ALIAS_KEYS.join(', ')}, or a full id starting claude-, gpt-, gemini-`)
    expect(unknownModelMessage('argn')).toBe(`${REFUSAL}${ENGINE_ALIAS_KEYS.join(', ')}`)
  })
})

const env = testLoadEnv({ home: '/home/op', isDir: p => p === dir || p === '/home/op', isCommand: () => true, sessionNames: ['spark'] })
const PEOPLE = 'operator = "op"\n[people.op]\naddresses = ["discord:100000000000000001"]\n'
const specialist = (body: string) => `${PEOPLE}[specialists.helper]\nworkdir = "${dir}"\nreachable_by = []\nhome_place = "123456789"\nkickoff = "be the helper"\n${body}\n`
const schedule = (model: string) => `${PEOPLE}[schedules.s]\ncron = "@daily"\nmessage = "go"\nspawn = { model = "${model}" }\n`
const errorsOf = (text: string): string[] => {
  const r = loadHydraConfig(text, env)
  return r.ok ? [] : r.errors.map(e => `${e.path}: ${e.message}`)
}

describe('hydra.toml', () => {
  test('a model no engine places is an error: [main], a specialist\'s, a schedule\'s spawn', () => {
    expect(errorsOf('[main]\nmodel = "argn"\n')).toEqual([`main.model: ${modelRefusal('argn')}`])
    expect(errorsOf(specialist('model = "argn"'))).toEqual([`specialists.helper.model: ${modelRefusal('argn')}`])
    expect(errorsOf(schedule('argn'))).toEqual([`schedules.s.spawn.model: ${modelRefusal('argn')}`])
  })
  test('a specialist with engine = "claude" gets the same check: an unknown model would launch as Claude', () => {
    expect(errorsOf(specialist('engine = "claude"\nmodel = "mystery-1"'))).toEqual([`specialists.helper.model: ${modelRefusal('mystery-1')}`])
  })
  test('an unlisted Claude id loads, as do the models a live config names and the names Claude Code takes', () => {
    for (const m of ['claude-not-yet-listed-9', 'sonnet', 'claude-opus-5-5[1m]', ...CLAUDE_CODE_NAMES]) {
      expect(errorsOf(`[main]\nmodel = "${m}"\n`)).toEqual([])
      expect(errorsOf(specialist(`model = "${m}"`))).toEqual([])
      expect(errorsOf(schedule(m))).toEqual([])
    }
  })
  test('an explicit engine places an id hydra does not know: it launches on that engine, not as Claude', () => {
    expect(errorsOf(specialist('engine = "codex"\nmodel = "some-new-codex-id"'))).toEqual([])
  })
})

describe('main, when hydra.toml does not load', () => {
  test('its [main] model is used only if it is a Claude model; else the spawn default, and why', () => {
    const stateDir = mkdtempSync(join(dir, 'state-'))
    writeFileSync(join(stateDir, 'hydra.toml'), '[main]\nmodel = "argn"\n')
    const r = byteModel({ stateDir, platform: 'discord', configDir: join(stateDir, 'claude') })
    expect(r.model).not.toBe('argn')
    expect(r.from).not.toBe('[main] model in hydra.toml')
    expect(r.problem).toContain('main.model: Unknown model `argn`')
  })
  test('a model of another engine in [main] is not used either: main runs on Claude', () => {
    for (const [model, engine] of [['gpt-9-future', 'codex'], ['neon', 'agy']]) {
      const stateDir = mkdtempSync(join(dir, 'state-'))
      writeFileSync(join(stateDir, 'hydra.toml'), `[main]\nmodel = "${model}"\n`)
      const r = byteModel({ stateDir, platform: 'discord', configDir: join(stateDir, 'claude') })
      expect(r.model).not.toBe(model)
      expect(r.problem).toContain(`"${model}" is a ${engine} model`)
    }
  })
})

describe('a template', () => {
  test('a model no engine places is ignored, as its unknown action and label are', () => {
    const path = join(dir, 'templates.local.json')
    writeFileSync(path, JSON.stringify({ t1: { prompt: 'p', model: 'argn' }, t2: { prompt: 'p', model: 'claude-not-yet-listed-9' } }))
    const { templates } = loadTemplateFile(path, null, 'templates.local.json')
    expect(templates.t1.model).toBeUndefined()
    expect(templates.t2.model).toBe('claude-not-yet-listed-9')
  })
})

describe('the spawn paths', () => {
  const refusal = modelRefusal('argn')!
  test('spawn_session refuses a model no engine places, before anything spawns', async () => {
    const tmux = withFakeTmux()
    try {
      const r = await executeTool('spawn_session', { topic: 't', chat_id: 'c1', model: 'argn' })
      expect(r.isError).toBe(true)
      expect(r.content[0].text).toContain(refusal)
      expect(tmux.calls().filter(c => c.startsWith('new-session'))).toEqual([])
    } finally { tmux.restore() }
  })
  test('hydra spawn --model refuses it', async () => {
    const res = await handleCLIRequest({ type: 'cli', command: 'spawn', id: 'u1', params: { prompt: 'p', initiator: 'i', idempotencyKey: `unknown-model-${Date.now()}`, model: 'argn' } } as any)
    expect(res.ok).toBe(false)
    expect(res.error).toBe(refusal)
  })
  test('hydra specialist set --model refuses it', async () => {
    const res = await handleCLIRequest({ type: 'cli', command: 'specialist', id: 'u2', params: { action: 'set', name: 'ops', channel: 'c1', model: 'argn' } } as any)
    expect(res.ok).toBe(false)
    expect(res.error).toBe(refusal)
  })
})
