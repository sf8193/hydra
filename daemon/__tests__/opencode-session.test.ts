import { afterAll, beforeEach, expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { OpencodeEngine } from '../../engines/opencode-engine.js'
import { opencodeIdOf, recordOpencodeId } from '../../engines/opencode-session.js'

// OpenCode's store, as OpenCode 2.6 writes it (columns and row data copied from a real `opencode run` turn that called two tools):
// session_message holds user, assistant (one per model request, with tokens) and idle rows; session_part holds the assistant's text.
const dir = mkdtempSync(join(tmpdir(), 'hydra-opencode-db-'))
const saved = process.env.OPENCODE_DB
process.env.OPENCODE_DB = join(dir, 'opencode.db')
const db = new Database(process.env.OPENCODE_DB)
db.run('create table session_message (id text primary key, session_id text, type text, seq integer, time_created integer, time_updated integer, data text)')
db.run('create table session_part (message_id text, session_id text, ordinal integer, type text, call_id text, time_created integer, time_updated integer, data text)')
afterAll(() => { db.close(); rmSync(dir, { recursive: true, force: true }); if (saved === undefined) delete process.env.OPENCODE_DB; else process.env.OPENCODE_DB = saved })

const OC = 'ses_hydra_t1'
const IDLE_AT = 1797643926587
const engine = new OpencodeEngine({} as any)
const info = { sessionId: 'oc-session-t1', tmuxName: 'oc-session-t1', sessionMetadata: { model: 'claude-sonnet-5-5[1m]' } } as any
let seq = 0
const row = (id: string, type: string, data: object) => db.run('insert into session_message values (?, ?, ?, ?, 0, 0, ?)', [id, OC, type, ++seq, JSON.stringify(data)])
const part = (messageId: string, ordinal: number, type: string, data: object) => db.run('insert into session_part values (?, ?, ?, ?, null, 0, 0, ?)', [messageId, OC, ordinal, type, JSON.stringify(data)])

function fullTurn() {
  row('msg_u', 'user', { time: { created: IDLE_AT - 2400 }, text: 'call both tools' })
  row('msg_a1', 'assistant', { time: { created: IDLE_AT - 2300 }, finish: 'tool-calls', tokens: { input: 3, output: 81, cache: { read: 0, write: 10329 } } })
  part('msg_a1', 0, 'text', { type: 'text', text: 'Calling them.' })
  part('msg_a1', 1, 'tool', { type: 'tool', id: 'toolu_1' })
  row('msg_a2', 'assistant', { time: { created: IDLE_AT - 800 }, finish: 'stop', tokens: { input: 5, output: 51, cache: { read: 10382, write: 163 } } })
  part('msg_a2', 0, 'text', { type: 'text', text: 'Both said ' })
  part('msg_a2', 1, 'text', { type: 'text', text: 'ECHO.' })
  row('msg_i', 'idle', { time: { created: IDLE_AT }, outcome: 'succeeded' })
}

beforeEach(() => {
  db.run('delete from session_message'); db.run('delete from session_part'); seq = 0
  recordOpencodeId(info.sessionId, OC)
})

test('an idle row at or after the pending message is a complete turn, answered by the last assistant row\'s text', () => {
  fullTurn()
  expect(engine.turn(info, IDLE_AT).confirmedComplete).toBe(true)
  expect(engine.turn(info, IDLE_AT).answer()).toBe('Both said ECHO.')
})

test('an idle row from before the pending message is not complete and is never relayed', () => {
  fullTurn()
  expect(engine.turn(info, IDLE_AT + 1).confirmedComplete).toBe(false)
  expect(engine.turn(info, IDLE_AT + 1).answer()).toBeNull()
})

test('while the turn runs (no idle row yet) it is not complete', () => {
  row('msg_u', 'user', { time: { created: 1 }, text: 'hi' })
  row('msg_a1', 'assistant', { time: { created: 2 }, tokens: { input: 1, cache: { read: 10, write: 0 } } })
  expect(engine.turn(info, 0).confirmedComplete).toBe(false)
})

test('a new user message after the idle row starts a new turn', () => {
  fullTurn()
  row('msg_u2', 'user', { time: { created: IDLE_AT + 5 }, text: 'again' })
  expect(engine.turn(info, 0).confirmedComplete).toBe(false)
})

test('context size is the last request\'s input plus both cache counters', () => {
  fullTurn()
  expect(engine.usage(info)).toEqual({ usedTokens: 5 + 10382 + 163, contextWindow: 1_000_000, percent: 1 })
})

test('a session with no OpenCode id recorded, or no rows yet, is not complete and has no context size', () => {
  const fresh = { ...info, sessionId: 'oc-never-launched' }
  expect(opencodeIdOf(fresh.sessionId)).toBeNull()
  expect(engine.turn(fresh, 0).confirmedComplete).toBe(false)
  expect(engine.usage(fresh)).toBeNull()
  expect(engine.turn(info, 0).confirmedComplete).toBe(false)
  expect(engine.usage(info)).toBeNull()
})
