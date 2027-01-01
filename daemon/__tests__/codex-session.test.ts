import { describe, expect, test, afterEach, setSystemTime } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { codexHookState, codexState, codexStateDir, codexStateFile, codexTurn } from '../../engines/codex-session.js'
import { codexContextUsageAtPath } from '../../engines/codex-rollout.js'

const HOOK = join(import.meta.dir, '..', '..', 'engines', 'codex-hook.ts')
const temps: string[] = []
const stateIds: string[] = []
function tempDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'codex-session-test-'))
  temps.push(d)
  return d
}
afterEach(() => {
  setSystemTime()
  while (temps.length) rmSync(temps.pop()!, { recursive: true, force: true })
  while (stateIds.length) rmSync(codexStateFile(stateIds.pop()!), { force: true })
})

function runHook(stateFile: string, event: string, stdin: string, homeName?: string): string {
  const r = Bun.spawnSync(['bun', HOOK, event], {
    stdin: Buffer.from(stdin),
    stdout: 'pipe',
    stderr: 'pipe',
    env: { ...process.env, HYDRA_CODEX_STATE: stateFile, ...(homeName ? { HYDRA_CODEX_HOME_NAME: homeName } : {}) },
  })
  expect(r.exitCode).toBe(0)
  return r.stdout.toString()
}

describe('codex-hook.ts', () => {
  test('answers {} first even on invalid JSON or missing fields and writes nothing', () => {
    const dir = tempDir()
    const file = join(dir, 's1.json')
    expect(runHook(file, 'Stop', 'not-json')).toBe('{}')
    expect(runHook(file, 'Stop', JSON.stringify({ session_id: 'th-1' }))).toBe('{}')
    expect(() => readFileSync(file, 'utf8')).toThrow()
  })

  test('tracks working/idle for one owner process, ignores PostToolUse and unknown events, and drops child pids', () => {
    const dir = tempDir()
    const file = join(dir, 'owner.json')
    const base = { session_id: 'th-1', transcript_path: join(dir, 'rollout.jsonl'), model: 'gpt-5.6-luna' }
    // SessionStart must start idle, record homeName, and omit non-string/empty model.
    expect(runHook(file, 'SessionStart', JSON.stringify({ ...base, model: '' }), 'cx-home-1')).toBe('{}')
    const afterStart = JSON.parse(readFileSync(file, 'utf8'))
    expect(afterStart.live).toBe('idle')
    expect(afterStart.homeName).toBe('cx-home-1')
    expect(afterStart.model).toBeUndefined()
    rmSync(file, { force: true })

    const driver = `
      const hook = process.argv[1], file = process.argv[2], base = JSON.parse(process.argv[3]);
      const run = (ev, extra = {}) => Bun.spawn(['bun', hook, ev], { stdin: Buffer.from(JSON.stringify({ ...base, ...extra })), env: { ...process.env, HYDRA_CODEX_STATE: file }, stdout: 'pipe' }).exited;
      await run('SessionStart');
      await run('UserPromptSubmit');
      await run('SessionStart', { source: 'compact' });
      await run('Stop', { last_assistant_message: 'IGNORED-BY-HOOK' });
      await run('PostToolUse');
      await run('UnknownEvent');
      await run('UserPromptSubmit');
      await run('SessionStart', { source: 'compact' });
    `
    expect(Bun.spawnSync(['bun', '-e', driver, HOOK, file, JSON.stringify(base)]).exitCode).toBe(0)
    const saved = JSON.parse(readFileSync(file, 'utf8'))
    expect(saved.threadId).toBe('th-1')
    expect(saved.transcriptPath).toBe(base.transcript_path)
    // Mid-turn compaction SessionStart must leave live as 'working'.
    expect(saved.live).toBe('working')
    expect(saved.model).toBe('gpt-5.6-luna')
    // Rollout owns answers and timestamps; hook stores neither.
    expect(saved.lastAssistantMessage).toBeUndefined()
    expect(saved.endedAt).toBeUndefined()

    // A separate process (different ppid, simulating child `codex exec`) cannot overwrite owner state.
    expect(runHook(file, 'UserPromptSubmit', JSON.stringify({ session_id: 'child-thread', transcript_path: '/tmp/child.jsonl' }))).toBe('{}')
    expect(JSON.parse(readFileSync(file, 'utf8')).threadId).toBe('th-1')

    // PostToolUse never touches the file mtime.
    const beforePost = statSync(file).mtimeMs
    expect(runHook(file, 'PostToolUse', JSON.stringify(base))).toBe('{}')
    expect(statSync(file).mtimeMs).toBe(beforePost)

    // Subagent events carrying agent_id (same ppid) must not overwrite parent state.
    expect(runHook(file, 'Stop', JSON.stringify({ ...base, agent_id: 'sub-1', transcript_path: '/tmp/sub.jsonl' }))).toBe('{}')
    expect(JSON.parse(readFileSync(file, 'utf8')).transcriptPath).toBe(base.transcript_path)
  })
})

describe('codex-session.ts', () => {
  const writeState = (sid: string, state: Record<string, unknown>, mtimeMs: number) => {
    stateIds.push(sid)
    mkdirSync(codexStateDir(), { recursive: true })
    const file = codexStateFile(sid)
    writeFileSync(file, JSON.stringify(state))
    utimesSync(file, mtimeMs / 1000, mtimeMs / 1000)
  }

  test('codexState returns null before first event and flips working -> idle only on newer rollout close', () => {
    expect(codexState('never-seen-codex')).toBeNull()
    const dir = tempDir()
    const rollout = join(dir, 'r1.jsonl')
    const t0 = Date.parse('2027-01-01T12:00:00.000Z')
    const tAbort = Date.parse('2027-01-01T12:00:05.000Z')
    writeFileSync(rollout, [
      JSON.stringify({ timestamp: new Date(t0).toISOString(), type: 'event_msg', payload: { type: 'task_started' } }),
      JSON.stringify({ timestamp: new Date(tAbort).toISOString(), type: 'event_msg', payload: { type: 'turn_aborted', reason: 'interrupted' } }),
    ].join('\n') + '\n')

    writeState('esc-newer', { threadId: 'th-1', transcriptPath: rollout, live: 'working', model: 'gpt-5.6-luna' }, t0 + 1000)
    expect(codexState('esc-newer')).toMatchObject({ live: 'idle', endedAt: tAbort })

    // Hook updated after the old abort: still working.
    writeState('esc-older', { threadId: 'th-1', transcriptPath: rollout, live: 'working' }, tAbort + 5000)
    expect(codexState('esc-older')?.live).toBe('working')
  })

  test('codexTurn requires idle state, a closed rollout boundary at or after sinceMs, and turn start or steered user msg at or after sinceMs', () => {
    const dir = tempDir()
    const rollout = join(dir, 'r2.jsonl')
    const tAsk = Date.parse('2027-01-01T12:00:00.000Z')
    const tUnsent = Date.parse('2027-01-01T12:00:01.000Z')
    const tDone = Date.parse('2027-01-01T12:00:03.000Z')
    writeFileSync(rollout, [
      JSON.stringify({ timestamp: new Date(tAsk).toISOString(), type: 'event_msg', payload: { type: 'task_started' } }),
      JSON.stringify({ timestamp: new Date(tDone).toISOString(), type: 'event_msg', payload: { type: 'task_complete', last_agent_message: 'from-rollout' } }),
    ].join('\n') + '\n')

    // When idle and rollout has a closed boundary, endedAt comes from the rollout timestamp, not the file mtime.
    writeState('turn-ok', { threadId: 'th-2', transcriptPath: rollout, live: 'idle' }, tDone + 5000)
    expect(codexState('turn-ok')?.endedAt).toBe(tDone)
    expect(codexTurn('turn-ok', tAsk)).toMatchObject({ state: { live: 'idle', endedAt: tDone }, complete: true, text: 'from-rollout' })
    // Unsent message B arriving between turn A's start and close must NOT be credited with A's answer.
    expect(codexTurn('turn-ok', tUnsent)).toMatchObject({ state: { live: 'idle', endedAt: tDone }, complete: false, text: null })
    expect(codexTurn('turn-ok', tDone + 1000)).toMatchObject({ state: { live: 'idle', endedAt: tDone }, complete: false, text: null })

    // A steered UserMessage recorded as event_msg item_completed inside turn A after sinceMs DOES count as answering sinceMs.
    const steered = join(dir, 'r2-steered.jsonl')
    const tSteer = Date.parse('2027-01-01T12:00:02.000Z')
    writeFileSync(steered, [
      JSON.stringify({ timestamp: new Date(tAsk).toISOString(), type: 'event_msg', payload: { type: 'task_started' } }),
      JSON.stringify({ timestamp: new Date(tSteer).toISOString(), type: 'event_msg', payload: { type: 'item_completed', item: { type: 'UserMessage', id: 'u-1', content: [{ text: 'steer' }] } } }),
      JSON.stringify({ timestamp: new Date(tDone).toISOString(), type: 'event_msg', payload: { type: 'task_complete', last_agent_message: 'steered-answer' } }),
    ].join('\n') + '\n')
    writeState('turn-steered', { threadId: 'th-2', transcriptPath: steered, live: 'idle' }, tDone + 1000)
    expect(codexTurn('turn-steered', tSteer)).toMatchObject({ complete: true, text: 'steered-answer' })

    // A non-UserMessage item_completed (e.g. AgentMessage) inside turn A must NOT count as a user message.
    const nonUserItem = join(dir, 'r2-non-user-item.jsonl')
    writeFileSync(nonUserItem, [
      JSON.stringify({ timestamp: new Date(tAsk).toISOString(), type: 'event_msg', payload: { type: 'task_started' } }),
      JSON.stringify({ timestamp: new Date(tSteer).toISOString(), type: 'event_msg', payload: { type: 'item_completed', item: { type: 'AgentMessage', id: 'a-1', content: [{ text: 'thinking' }] } } }),
      JSON.stringify({ timestamp: new Date(tDone).toISOString(), type: 'event_msg', payload: { type: 'task_complete', last_agent_message: 'answer-to-a' } }),
    ].join('\n') + '\n')
    writeState('turn-non-user', { threadId: 'th-2', transcriptPath: nonUserItem, live: 'idle' }, tDone + 1000)
    expect(codexTurn('turn-non-user', tSteer)).toMatchObject({ complete: false, text: null })

    // A turn larger than 64 KB still finds task_started by widening the read.
    const big = join(dir, 'r2-big.jsonl')
    writeFileSync(big, [
      JSON.stringify({ timestamp: new Date(tAsk).toISOString(), type: 'event_msg', payload: { type: 'task_started' } }),
      JSON.stringify({ timestamp: new Date(tAsk + 500).toISOString(), type: 'response_item', payload: { type: 'tool_output', pad: 'x'.repeat(120 * 1024) } }),
      JSON.stringify({ timestamp: new Date(tDone).toISOString(), type: 'event_msg', payload: { type: 'task_complete', last_agent_message: 'big-answer' } }),
    ].join('\n') + '\n')
    writeState('turn-big', { threadId: 'th-2', transcriptPath: big, live: 'idle' }, tDone + 1000)
    expect(codexTurn('turn-big', tAsk)).toMatchObject({ complete: true, text: 'big-answer' })
    // Codex rollout timestamps are millisecond-precision: an unsent message 700 ms later in the same second must NOT be credited with turn A's answer.
    expect(codexTurn('turn-big', tAsk + 700)).toMatchObject({ complete: false, text: null })

    // Model-facing response_item role="user" lines (whether <subagent_notification>, <turn_aborted>, or <environment_context>) are ignored.
    const tSub = Date.parse('2027-01-01T12:00:02.000Z')
    for (const [name, text] of [
      ['turn-inj', '<subagent_notification>done</subagent_notification>'],
      ['turn-inj-abort', '<turn_aborted>interrupted</turn_aborted>'],
      ['turn-inj-env', '<environment_context>cwd</environment_context>'],
    ] as const) {
      const p = join(dir, `r2-${name}.jsonl`)
      writeFileSync(p, [
        JSON.stringify({ timestamp: new Date(tAsk).toISOString(), type: 'event_msg', payload: { type: 'task_started' } }),
        JSON.stringify({ timestamp: new Date(tSub).toISOString(), type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] } }),
        JSON.stringify({ timestamp: new Date(tDone).toISOString(), type: 'event_msg', payload: { type: 'task_complete', last_agent_message: 'answer-to-a' } }),
      ].join('\n') + '\n')
      writeState(name, { threadId: 'th-2', transcriptPath: p, live: 'idle' }, tDone + 1000)
      expect(codexTurn(name, tSub)).toMatchObject({ complete: false, text: null })
    }

    // Still working (even with an older closed rollout boundary): not complete.
    writeState('turn-working', { threadId: 'th-2', transcriptPath: rollout, live: 'working' }, tDone + 2000)
    expect(codexTurn('turn-working', tAsk)).toMatchObject({ state: { live: 'working' }, complete: false, text: null })
    // codexHookState returns raw hook state without checking the rollout tail.
    expect(codexHookState('turn-working')).toMatchObject({ threadId: 'th-2', live: 'working' })
  })
})

describe('codexContextUsageAtPath', () => {
  test('parses latest valid token_count, rejects negative/zero values, caches unchanged files, and refreshes on change', () => {
    const dir = tempDir()
    const rollout = join(dir, 'tok.jsonl')
    const ev = (used: number, win: number) => JSON.stringify({
      type: 'event_msg',
      payload: { type: 'token_count', info: { last_token_usage: { total_tokens: used }, model_context_window: win } },
    })
    writeFileSync(rollout, [ev(50000, 200000), ev(-50, 200000), ev(100, 0)].join('\n') + '\n')
    const settled = Math.ceil(statSync(rollout).ctimeMs) + 2_000
    setSystemTime(settled)
    const first = codexContextUsageAtPath(rollout)
    expect(first).toEqual({ usedTokens: 50000, contextWindow: 200000, percent: 25 })
    expect(codexContextUsageAtPath(rollout)).toBe(first)

    writeFileSync(rollout, [ev(50000, 200000), ev(250000, 200000)].join('\n') + '\n')
    expect(codexContextUsageAtPath(rollout)).toEqual({ usedTokens: 250000, contextWindow: 200000, percent: 100 })
  })
})
