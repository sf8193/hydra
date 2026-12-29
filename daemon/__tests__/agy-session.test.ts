import { afterAll, beforeEach, expect, setSystemTime, test } from 'bun:test'
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { agyContextTokens, agyError, agyOtherModel, agyState, agyStateDir, agyStateFile, agyTurn } from '../../engines/agy-session.js'

// A transcript as agy writes it (the shape of a real one: a user input, a tool call, its result, the answer).
const at = (s: number) => new Date(Date.UTC(2026, 10, 21, 4, 55, s)).toISOString().replace('.000Z', 'Z')
const ask = (i: number, s: number) => ({ step_index: i, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: at(s), content: '<USER_REQUEST>\nrun it\n</USER_REQUEST>' })
const call = (i: number, s: number) => ({ step_index: i, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: at(s), model: 'gemini-4-neon-high', input_tokens: 9676, cache_read_tokens: 0, output_tokens: 230, tool_calls: [{ name: 'run_command', args: {} }] })
const result = (i: number, s: number) => ({ step_index: i, source: 'MODEL', type: 'GENERIC', status: 'DONE', created_at: at(s), content: 'Command exited with code 0.' })
const answer = (i: number, s: number, text = 'done') => ({ step_index: i, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: at(s), model: 'gemini-4-neon-high', input_tokens: 2358, cache_read_tokens: 7635, output_tokens: 171, content: text, thinking: 'Done.' })
const lines = (...steps: object[]) => steps.map(s => JSON.stringify(s)).join('\n') + '\n'

const dir = mkdtempSync(join(tmpdir(), 'hydra-agy-session-'))
afterAll(() => rmSync(dir, { recursive: true, force: true }))
let n = 0
// A session whose hook said `live`, with the transcript `body`; returns its id and transcript path.
function session(body: string, state: Partial<{ live: string; backgroundWork: boolean }> = {}) {
  const id = `s${++n}`, transcriptPath = join(dir, `${id}.jsonl`)
  writeFileSync(transcriptPath, body)
  mkdirSync(agyStateDir(), { recursive: true })
  writeFileSync(agyStateFile(id), JSON.stringify({ conversationId: `conv-${id}`, transcriptPath, live: 'idle', backgroundWork: false, ...state }))
  return { id, transcriptPath }
}
const since = (s: number) => Date.UTC(2026, 10, 21, 4, 55, s) + 400   // a message arriving 0.4 s into second s

beforeEach(() => rmSync(agyStateDir(), { recursive: true, force: true }))

test('a turn is over when agy has stopped and the transcript ends in an answer to a message from at or after the delivery', () => {
  const { id } = session(lines(ask(0, 17), call(1, 17), result(2, 20), answer(3, 20, 'all done')))
  expect(agyTurn(id, since(17))).toEqual({ complete: true, text: 'all done' })   // the delivery's own second counts
  expect(agyTurn(id, since(16))).toEqual({ complete: true, text: 'all done' })
})

test('the answer of an earlier turn is not the answer of a message delivered after it', () => {
  const { id } = session(lines(ask(0, 17), answer(1, 18)))
  expect(agyTurn(id, since(30))).toEqual({ complete: false, text: null })
})

test('a turn is not over while agy works, while a command it started runs, or while the last step is a tool call', () => {
  const done = lines(ask(0, 17), answer(1, 18))
  expect(agyTurn(session(done, { live: 'working' }).id, since(17)).complete).toBe(false)
  expect(agyTurn(session(done, { backgroundWork: true }).id, since(17)).complete).toBe(false)
  expect(agyTurn(session(lines(ask(0, 17), call(1, 18))).id, since(17)).complete).toBe(false)
  expect(agyTurn('no-such-session', 0)).toEqual({ complete: false, text: null })
})

test('a transcript line agy is still writing is skipped, not an error', () => {
  const { id } = session(lines(ask(0, 17), answer(1, 18, 'ok')) + '{"step_index":2,"type":"PLAN')
  expect(agyTurn(id, since(17))).toEqual({ complete: true, text: 'ok' })
})

test('only the last user input counts: an answer to an earlier message is not the answer to a later one', () => {
  const { id } = session(lines(ask(0, 10), answer(1, 11, 'first'), ask(2, 30), answer(3, 31, 'second')))
  expect(agyTurn(id, since(30))).toEqual({ complete: true, text: 'second' })
  expect(agyTurn(id, since(40)).complete).toBe(false)   // nothing came after a message delivered later than the last input
})

test('a user input with no readable time is not taken as the message\'s turn', () => {
  const { id } = session(lines({ ...ask(0, 17), created_at: undefined }, answer(1, 18)))
  expect(agyTurn(id, since(17)).complete).toBe(false)
})

test('a tool call that also carries text is not the answer', () => {
  const { id } = session(lines(ask(0, 17), { ...call(1, 18), content: 'let me run that' }))
  expect(agyTurn(id, since(17)).complete).toBe(false)
})

test('a turn whose tool output is far larger than the first read still finds its user input', () => {
  const big = { ...result(2, 19), content: 'x'.repeat(1_200_000) }   // the whole file is far over the 256 KB tail
  const { id } = session(lines(ask(0, 17), call(1, 18), big, answer(3, 20, 'found it')))
  expect(agyTurn(id, since(17))).toEqual({ complete: true, text: 'found it' })
})

test('a user input further back than the read cap is not searched for: the turn reads as not over', () => {
  const big = { ...result(2, 19), content: 'x'.repeat(17_000_000) }
  const { id } = session(lines(ask(0, 17), call(1, 18), big, answer(3, 20, 'too far')))
  expect(agyTurn(id, since(17)).complete).toBe(false)
})

test('context is the last model call\'s input plus what came from cache', () => {
  expect(agyContextTokens(session(lines(ask(0, 17), call(1, 17), result(2, 18), answer(3, 19))).id)).toBe(2358 + 7635)
  expect(agyContextTokens('no-such-session')).toBeNull()
})

test('a model call added to a transcript already read changes the context', () => {
  const { id, transcriptPath } = session(lines(ask(0, 17), call(1, 17)))
  setSystemTime(new Date(Date.now() + 60_000))   // long unchanged, so what was read is remembered
  try {
    expect(agyContextTokens(id)).toBe(9676)
    appendFileSync(transcriptPath, lines(answer(3, 19)))
    expect(agyContextTokens(id)).toBe(2358 + 7635)
  } finally { setSystemTime() }
})

test('no word from agy yet reads as no state', () => {
  expect(agyState('nobody')).toBeNull()
})

// Guards: a wrong date for the quota's return, or another error called a usage limit. The text is agy's, from its log.
test('reads the quota error\'s time left from when it came, and quotes any other error', () => {
  const at = Date.parse('2026-12-26T15:44:36Z')
  expect(agyError('RESOURCE_EXHAUSTED (code 429): Individual quota reached. Resets in 158h3m14s.', at)).toEqual({ usageOf: 'Antigravity', resetsAt: '2027-01-02T05:47:50.000Z' })
  expect(agyError('Individual quota reached.', at)).toEqual({ usageOf: 'Antigravity' })
  expect(agyError('model not found\nstack', at)).toEqual({ words: 'model not found' })
})

// Guards: a session on another model than asked with no word of it, or a warning on a helium under its key-mode name,
// which is what agy 1.6.4's Stop hook reported for a launch with the flag.
test('says which model runs only when it is not the one asked for', () => {
  expect(agyOtherModel('gemini-helium-high', 'gemini-4-neon-high')).toEqual({ asked: 'gemini-helium-high', running: 'gemini-4-neon-high' })
  expect(agyOtherModel('gemini-helium-high', 'gemini-api://gemini-helium')).toBeUndefined()
  expect(agyOtherModel('gemini-api://gemini-helium', 'gemini-api://gemini-helium')).toBeUndefined()
})
