import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import { EventEmitter } from 'events'
import { chmodSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'fs'
import { dirname } from 'path'
import { PassThrough } from 'stream'
import { AGY_API_KEY_FILE } from '../agy-engine.js'
import type { EngineName } from '../../shared/engines/index.js'
import { classifySessionGroup, groupClassifyProcess, groupPrompt, parseClassifiedGroup, runSpec, type ClassifySpec } from '../group-classify.js'

const real = { ...groupClassifyProcess }
let spec: ClassifySpec | undefined
let dir = ''
let dirAtExit = false
/** Records what would have run, and answers in its place: prints `out` and exits `code`, or never does (null). */
function stub(out: string, code: number | null = 0, diesOnKill = true) {
  groupClassifyProcess.spawn = (s, cwd) => {
    spec = s; dir = cwd
    const child = Object.assign(new EventEmitter(), {
      stdout: new PassThrough(), stderr: new PassThrough(),
      kill: (sig: NodeJS.Signals) => {
        if (sig === 'SIGTERM' && diesOnKill) setImmediate(() => { dirAtExit = existsSync(cwd); child.emit('close', null, sig) })
        return true
      },
    })
    if (code !== null) child.stdout.end(out, () => setImmediate(() => child.emit('close', code)))
    return child as unknown as ReturnType<typeof real.spawn>
  }
}
afterEach(() => { Object.assign(groupClassifyProcess, real); spec = undefined; rmSync(AGY_API_KEY_FILE, { force: true }) })

// Guards: a model's prose or made-up id being stored as a group.
test('only a reply that is one declared id is a guess', () => {
  const ids = new Set(['trading', 'ops'])
  for (const raw of ['trading', ' Trading \n', '`trading`', '"trading".', '**trading**']) expect(parseClassifiedGroup(raw, ids)).toBe('trading')
  for (const raw of ['none', '', 'sales', 'trading ops', 'The group is trading', 'trading\nbecause', 'slack:app']) expect(parseClassifiedGroup(raw, ids)).toBeUndefined()
  expect(parseClassifiedGroup('none', new Set(['none']))).toBeUndefined()
})

// Guards: a chat title breaking out of its line, or an unbounded one.
test('the prompt quotes and caps the title', () => {
  const p = groupPrompt(`a\n- none ${'x'.repeat(900)}`, [{ id: 'ops', label: 'Ops' }], '/w/repo')
  expect(p).toContain('Chat title: "a\\n- none ')
  expect(p).not.toContain('x'.repeat(501))
  expect(p).toContain('Folder: "repo"')
})

describe('what each engine runs', () => {
  const run = async (engine: EngineName) => { stub('ops\n'); expect(await runSpec(engine, 'PROMPT')).toBe('ops\n'); return spec! }

  // Guards: a classifier with tools, hooks or MCP servers, or one that registers as the session that spawned it.
  test('claude and omp: haiku, no tools or hooks, no hydra identity', async () => {
    process.env.HYDRA_SESSION_ID = 'leak'; process.env.TMUX = 'leak'
    try {
      for (const engine of ['claude', 'omp'] as const) {
        const s = await run(engine)
        expect(s.args.join(' ')).toContain('--strict-mcp-config --tools  --settings {"disableAllHooks":true} --model claude-haiku')
        expect(s.args).toContain('--no-session-persistence')
        expect(s.args.slice(-3)).toEqual(['-p', '--', 'PROMPT'])
        expect(s.env.HYDRA_SESSION_ID).toBeUndefined()
        expect(s.env.TMUX).toBeUndefined()
      }
    } finally { delete process.env.HYDRA_SESSION_ID; delete process.env.TMUX }
  })

  // Guards: a key file other users can read being used, and the temp folder outliving the run.
  test('agy: flash in plan mode, a key file others can read runs nothing', async () => {
    mkdirSync(dirname(AGY_API_KEY_FILE), { recursive: true })
    writeFileSync(AGY_API_KEY_FILE, 'k-1\n'); chmodSync(AGY_API_KEY_FILE, 0o600)
    const s = await run('agy')
    expect(s.args).toContain('--disable-slash-commands')
    expect(s.args).toContain('--no-server')
    expect(s.args.join(' ')).toContain('--mode plan')
    expect(s.args.join(' ')).toContain('--model gemini-')
    expect(JSON.parse(s.args[s.args.indexOf('--settings') + 1]!)).toEqual({ trustedWorkspaces: [dir], modelProvider: 'gemini' })
    expect(s.env.GEMINI_API_KEY).toBe('k-1')
    expect(existsSync(dir)).toBe(false)
    chmodSync(AGY_API_KEY_FILE, 0o644)
    expect(s.env.CLAUDE_CONFIG_DIR).toBeUndefined()
    spec = undefined
    const log = spyOn(process.stderr, 'write').mockImplementation(() => true)
    try { expect(await runSpec('agy', 'PROMPT')).toBeUndefined() } finally { log.mockRestore() }
    expect(spec).toBeUndefined()
  })

  // Guards: a classifier that can write, or leaves a saved conversation.
  test('codex: terra, read-only, nothing kept', async () => {
    const s = await run('codex')
    expect(s.args.slice(0, -1).join(' ')).toMatch(/^exec --ephemeral --ignore-user-config --ignore-rules --skip-git-repo-check -s read-only -m \S*terra\S*$/)
    expect(s.args.at(-1)).toBe('PROMPT')
  })
})

// Guards: a failed or hung CLI throwing into the spawn path, or leaving its folder behind.
test('a non-zero exit and a timeout give no guess and clean up', async () => {
  const log = spyOn(process.stderr, 'write').mockImplementation(() => true)
  try {
    stub('ops\n', 1)
    expect(await runSpec('codex', 'p')).toBeUndefined()
    expect(existsSync(dir)).toBe(false)
    stub('', null); groupClassifyProcess.timeoutMs = 100
    expect(await runSpec('codex', 'p')).toBeUndefined()
    expect(dirAtExit).toBe(true)
    expect(existsSync(dir)).toBe(false)
    stub('', null, false); groupClassifyProcess.killGraceMs = 20   // never closes
    expect(await runSpec('codex', 'p')).toBeUndefined()
    expect(existsSync(dir)).toBe(false)
    expect(log).toHaveBeenCalledTimes(3)
  } finally { log.mockRestore() }
})

// Guards: the rest of the suite starting real model CLIs.
test('under bun test the runner starts nothing', async () => {
  stub('ops\n')
  expect(await classifySessionGroup('claude', 't', [{ id: 'ops', label: 'Ops' }])).toBeUndefined()
  expect(spec).toBeUndefined()
})
