import { afterEach, beforeEach, describe, expect, setSystemTime, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { _resetRolloutMemoForTesting, codexLastTurn, codexLastTurnAtPath, findRollout } from '../../engines/codex-rollout.js'

let dir: string
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'codex-rollout-')) })
afterEach(() => { setSystemTime(); _resetRolloutMemoForTesting(); rmSync(dir, { recursive: true, force: true }) })

const ev = (type: string, extra: Record<string, unknown> = {}) => JSON.stringify({ type: 'event_msg', payload: { type, ...extra } })
const put = (thread: string, lines: string[], day = '2026/09/28') => {
  mkdirSync(join(dir, 'sessions', day), { recursive: true })
  writeFileSync(join(dir, 'sessions', day, `rollout-2026-09-28T07-00-00-${thread}.jsonl`), lines.join('\n') + '\n')
}

describe('codexLastTurn: boundary parsing', () => {
  test('the latest boundary wins: started is open; complete and aborted are closed', () => {
    put('t-open', [ev('task_started'), ev('task_complete'), ev('task_started')])
    put('t-done', [ev('task_started'), ev('token_count'), ev('task_complete', { last_agent_message: 'x' })])
    put('t-abort', [ev('task_started'), ev('turn_aborted')])
    expect([(codexLastTurn(dir, 't-open')?.boundary ?? null), (codexLastTurn(dir, 't-done')?.boundary ?? null), (codexLastTurn(dir, 't-abort')?.boundary ?? null)]).toEqual(['open', 'closed', 'closed'])
  })
  test('unknown: no file, wrong thread, no boundary in view, missing dir', () => {
    put('t-none', [ev('token_count'), JSON.stringify({ type: 'response_item', payload: { type: 'message' } })])
    expect([(codexLastTurn(dir, 't-none')?.boundary ?? null), (codexLastTurn(dir, 't-other')?.boundary ?? null), (codexLastTurn(join(dir, 'nope'), 't-none')?.boundary ?? null)]).toEqual([null, null, null])
  })
  test('only event_msg records are boundaries: mentions in text, or the same payload type in another record kind, are not', () => {
    put('t-noise', [ev('task_started'),
      JSON.stringify({ type: 'response_item', payload: { type: 'message', content: 'event_msg task_complete "type":"task_complete"' } }),
      JSON.stringify({ type: 'response_item', payload: { type: 'task_complete' }, note: 'event_msg' })]) // right payload type, wrong record type
    expect((codexLastTurn(dir, 't-noise')?.boundary ?? null)).toBe('open')
  })
  test('decoys are skipped: a non-numeric sibling of the year dirs, and a file that is not a rollout', () => {
    mkdirSync(join(dir, 'sessions', 'zzz-tmp'), { recursive: true })
    writeFileSync(join(dir, 'sessions', 'zzz-tmp', 'x'), '')
    mkdirSync(join(dir, 'sessions', '2026', '09', '28'), { recursive: true })
    writeFileSync(join(dir, 'sessions', '2026', '09', '28', 'notrollout-2026-t-decoy.jsonl'), ev('task_complete') + '\n')
    expect((codexLastTurn(dir, 't-decoy')?.boundary ?? null)).toBeNull()
  })
  test('junk and a partial first line in the tail are skipped', () => {
    put('t-junk', ['{"type":"event_msg","payload":{"ty', ev('task_complete'), 'not json at all'])
    expect((codexLastTurn(dir, 't-junk')?.boundary ?? null)).toBe('closed')
  })
  test('a boundary older than the 64KB tail is unknown, not guessed', () => {
    put('t-big', [ev('task_complete'), JSON.stringify({ type: 'response_item', pad: 'x'.repeat(70 * 1024) })])
    expect((codexLastTurn(dir, 't-big')?.boundary ?? null)).toBeNull()
    expect(codexLastTurnAtPath(findRollout(dir, 't-big')!, { includeStart: true })).toBeNull()
  })
  test('tail and includeStart caches stay separate and reuse settled entries', () => {
    const tAsk = '2026-09-28T14:00:00.000Z'
    const tDone = '2026-09-28T14:01:00.000Z'
    put('t-cache', [
      JSON.stringify({ timestamp: tAsk, type: 'event_msg', payload: { type: 'task_started' } }),
      JSON.stringify({ timestamp: tAsk, type: 'response_item', pad: 'x'.repeat(80 * 1024) }),
      JSON.stringify({ timestamp: tDone, type: 'event_msg', payload: { type: 'task_complete', last_agent_message: 'ok' } }),
    ])
    const p = findRollout(dir, 't-cache')!
    setSystemTime(Math.ceil(statSync(p).ctimeMs) + 2_000)
    const tail = codexLastTurnAtPath(p)
    const widened = codexLastTurnAtPath(p, { includeStart: true })
    expect(tail?.startedAt).toBeUndefined()
    expect(widened?.startedAt).toBe(Date.parse(tAsk))
    expect(codexLastTurnAtPath(p)).toBe(tail)
    expect(codexLastTurnAtPath(p, { includeStart: true })).toBe(widened)
  })
  test('widening stops at an earlier closed turn and handles empty, exact 64KB, and split UTF-8 tails', () => {
    const tPrev = '2026-09-28T13:00:00.000Z'
    const tDone = '2026-09-28T14:01:00.000Z'
    put('t-prev-closed', [
      JSON.stringify({ timestamp: tPrev, type: 'event_msg', payload: { type: 'task_started' } }),
      JSON.stringify({ timestamp: tPrev, type: 'event_msg', payload: { type: 'task_complete' } }),
      JSON.stringify({ timestamp: tPrev, type: 'response_item', pad: 'x'.repeat(80 * 1024) }),
      JSON.stringify({ timestamp: tDone, type: 'event_msg', payload: { type: 'task_complete', last_agent_message: 'two' } }),
    ])
    expect(codexLastTurnAtPath(findRollout(dir, 't-prev-closed')!, { includeStart: true })?.startedAt).toBeUndefined()

    const empty = join(dir, 'empty.jsonl')
    writeFileSync(empty, '')
    expect(codexLastTurnAtPath(empty)).toBeNull()

    const line = ev('task_complete', { last_agent_message: 'edge' }) + '\n'
    const exact = join(dir, 'exact64k.jsonl')
    writeFileSync(exact, line + ' '.repeat(64 * 1024 - Buffer.byteLength(line)))
    expect(codexLastTurnAtPath(exact)?.answer).toBe('edge')

    const splitUtf8 = join(dir, 'utf8.jsonl')
    writeFileSync(splitUtf8, '😀'.repeat(25_000) + '\n' + line)
    expect(codexLastTurnAtPath(splitUtf8)?.answer).toBe('edge')
  })
  test('the newest day directory wins when a thread has files on several days', () => {
    put('t-days', [ev('task_started')], '2026/09/27')
    put('t-days', [ev('task_complete')], '2026/09/28')
    expect((codexLastTurn(dir, 't-days')?.boundary ?? null)).toBe('closed')
  })
})

describe('codexLastTurn', () => {
  const stamped = (type: string, timestamp: string, payload: Record<string, unknown> = {}) => JSON.stringify({ timestamp, type: 'event_msg', payload: { type, ...payload } })
  test('a finished turn carries its answer and time; an open or aborted one carries no answer', () => {
    put('t-done', [stamped('task_started', '2026-09-28T14:00:00.000Z'), stamped('task_complete', '2026-09-28T14:01:00.500Z', { last_agent_message: 'the answer' })])
    put('t-open', [stamped('task_started', '2026-09-28T14:00:00.000Z')])
    put('t-abort', [stamped('task_started', '2026-09-28T14:00:00.000Z'), stamped('turn_aborted', '2026-09-28T14:00:30.000Z')])
    expect(codexLastTurn(dir, 't-done')).toEqual({ boundary: 'closed', answer: 'the answer', at: Date.parse('2026-09-28T14:01:00.500Z'), startedAt: Date.parse('2026-09-28T14:00:00.000Z') })
    expect(codexLastTurn(dir, 't-open')).toEqual({ boundary: 'open', answer: null, at: Date.parse('2026-09-28T14:00:00.000Z') })
    expect(codexLastTurn(dir, 't-abort')).toEqual({ boundary: 'closed', answer: null, at: Date.parse('2026-09-28T14:00:30.000Z'), startedAt: Date.parse('2026-09-28T14:00:00.000Z') })
  })
  test('blank or missing answer and a bad timestamp read as null, not as text', () => {
    put('t-blank', [stamped('task_complete', 'not a date', { last_agent_message: '  ' })])
    put('t-none', [stamped('task_complete', '2026-09-28T14:00:00.000Z')])
    expect(codexLastTurn(dir, 't-blank')).toEqual({ boundary: 'closed', answer: null, at: null })
    expect(codexLastTurn(dir, 't-none')?.answer).toBeNull()
  })
})

test('the rollout is found by its thread-id suffix, not another thread\'s file', () => {
  put('other-thread', [ev('task_started')], '2026/09/27')
  put('t1', [ev('task_started')])
  // Decoys that contain the suffix but don't end with it; both sort ahead of the real file.
  writeFileSync(join(dir, 'sessions/2026/09/28', 'rollout-x-t1extra.jsonl'), ev('task_started') + '\n')
  writeFileSync(join(dir, 'sessions/2026/09/28', 'rollout-x-t1.jsonl.tmp'), ev('task_started') + '\n')
  expect(findRollout(dir, 't1')).toBe(join(dir, 'sessions/2026/09/28', 'rollout-2026-09-28T07-00-00-t1.jsonl'))
  expect(findRollout(dir, 'missing')).toBeUndefined()
})
