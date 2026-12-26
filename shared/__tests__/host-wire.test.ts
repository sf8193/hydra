import { expect, test } from 'bun:test'
import { WIRE_SENTINEL, WIRE_VERSION, decodeRequest, decodeResponse, encodeRequest, encodeResponse, isWireOp } from '../host-wire.js'

// Regression: files cross as base64, so every byte value (a PNG, a null, a high bit) must come back as it went, in a put request and in a pull answer.
const everyByte = new Uint8Array(256).map((_, i) => i)

test('bytes round trip through a put request and a pull answer', () => {
  const decoded = decodeRequest(encodeRequest('put', { kind: 'inbox_batch', target: { mode: 'shared' }, files: [{ name: 'a.bin', data: everyByte }] }))
  if (!decoded.ok || decoded.request.op !== 'put' || decoded.request.args.kind !== 'inbox_batch') throw new Error('not decoded')
  expect(decoded.request.args.files[0]!.data).toEqual(everyByte)

  const answer = decodeResponse('pull', encodeResponse('pull', { ok: true, files: [{ name: '0-a.bin', data: everyByte }] }), 'confined')
  if (!answer.ok || !answer.value.ok) throw new Error('not decoded')
  expect(answer.value.files[0]!.data).toEqual(everyByte)
})

// Regression: a login banner or motd before the answer must not read as a protocol failure, and the answer is the last sentinel line.
test('the answer is the last sentinel line; text around it is ignored; no sentinel is no answer', () => {
  const line = encodeResponse('screen', 'pane text')
  expect(decodeResponse('screen', `Welcome to host\n${line}\n`)).toEqual({ ok: true, value: 'pane text' })
  expect(decodeResponse('screen', `${encodeResponse('screen', 'old')}\n${line}\n`)).toEqual({ ok: true, value: 'pane text' })
  expect(decodeResponse('screen', `Welcome\n${WIRE_SENTINEL.slice(0, 5)}\n`).ok).toBe(false)
  expect(decodeResponse('screen', `${WIRE_SENTINEL}{nope`).ok).toBe(false)
  expect(decodeResponse('screen', line.replace('"v":1', '"v":2')).ok).toBe(false)
})

// Regression: a request a handler would throw on, or whose kind is outside the closed set, is refused at the entry: exit 2 and nothing ran, not a raw TypeError or a tmux call on `undefined`.
test('a request with missing fields or a kind outside the set is refused', () => {
  const req = (op: string, args: unknown) => JSON.stringify({ v: WIRE_VERSION, op, args })
  const bad: [string, unknown][] = [
    ['start', { command: 'sleep 100' }], ['start', {}], ['stop', {}], ['screen', { target: {}, opts: {} }], ['screen', { opts: {} }],
    ['interact', { target: { tmuxName: 's' }, action: { kind: 'rm' } }], ['interact', { target: {}, action: { kind: 'interrupt' } }],
    ['interact', { target: { tmuxName: 's' }, action: { kind: 'literal' } }], ['interact', { target: { tmuxName: 's' }, action: { kind: 'toString' } }],
    ['worktree', { kind: 'rm' }], ['worktree', { kind: 'adopt' }], ['put', { kind: 'nope' }], ['pull', { kind: 'confined' }],
    ['task', { kind: 'shell', cwd: '/' }], ['task', { kind: 'pre_handoff', subject: {} }],
  ]
  for (const [op, args] of bad) expect(decodeRequest(req(op, args)).ok).toBe(false)
  expect(decodeRequest(req('start', { tmuxName: 's', command: 'sleep 1' })).ok).toBe(true)
  expect(decodeRequest(req('interact', { target: { tmuxName: 's' }, action: { kind: 'interrupt' } })).ok).toBe(true)
  // The web page's reads and writes name the exact session; a host that refused the field would have no terminal.
  const target = { tmuxName: 's', exact: true }
  expect([decodeRequest(req('screen', { target, opts: {} })).ok, decodeRequest(req('interact', { target, action: { kind: 'interrupt' } })).ok]).toEqual([true, true])
})

// Regression: names on every object (`toString`, `__proto__`, `constructor`) are not ops.
test('an op name inherited from Object is not an op', () => {
  for (const name of ['toString', '__proto__', 'constructor', 'hasOwnProperty']) {
    expect(isWireOp(name)).toBe(false)
    expect(decodeRequest(JSON.stringify({ v: WIRE_VERSION, op: name, args: {} })).ok).toBe(false)
  }
})

// Regression: an answer that is not what its op returns must come back as a refusal (SshHost: HostProtocolError), never as a null a caller then reads a field of.
test('an answer of the wrong shape is a refusal, not a value', () => {
  const answer = (value: unknown) => `${WIRE_SENTINEL}${JSON.stringify({ v: WIRE_VERSION, ok: true, value })}`
  expect(decodeResponse('snapshot', answer(null)).ok).toBe(false)
  expect(decodeResponse('snapshot', answer({ pressure: { load1: 0, cores: 1 }, roots: 'x' })).ok).toBe(false)
  expect(decodeResponse('start', answer('maybe')).ok).toBe(false)
  expect(decodeResponse('stop', answer('toString')).ok).toBe(false)
  expect(decodeResponse('screen', answer(4)).ok).toBe(false)
  expect(decodeResponse('pull', answer({ ok: true })).ok).toBe(false)
  expect(decodeResponse('task', answer(null)).ok).toBe(false)
  expect(decodeResponse('start', answer('dead')).ok).toBe(true)
  expect(decodeResponse('stop', answer('still running')).ok).toBe(true)
})

// Regression: LocalHost typed the text and then failed on a key of the wrong type; an optional field of the wrong type, or a key no kind names (`pinned` cannot cross a host), is refused at the entry.
test('a request with a wrong-typed optional field or a key the kind does not name is refused', () => {
  const req = (op: string, args: unknown) => JSON.stringify({ v: WIRE_VERSION, op, args })
  const t = { tmuxName: 's' }
  const bad: [string, unknown][] = [
    ['interact', { target: t, action: { kind: 'literal', text: 'hi', trailingKey: 5 } }],
    ['interact', { target: t, action: { kind: 'literal', text: 'hi', pinned: {} } }],
    ['interact', { target: t, action: { kind: 'keys', keys: ['a', 5] } }],
    ['interact', { target: t, action: { kind: 'interrupt', extra: 1 } }],
    ['interact', { target: { tmuxName: 's', window: 3 }, action: { kind: 'interrupt' } }],
    ['screen', { target: t, opts: { lines: '20' } }], ['screen', { target: t, opts: { ansi: 1 } }], ['screen', { target: t, opts: { joinWrapped: 'y' } }],
    ['screen', { target: t, opts: { tail: 3 } }],
    ['start', { tmuxName: 's', command: 'x', env: {} }],
    ['task', { kind: 'ask_fork', claudeSessionId: 'c', cwd: '/', question: 'q', timeoutMs: 1, model: 4 }],
    ['task', { kind: 'pre_handoff', subject: { tmuxName: 's', sessionId: 'i', threadId: 1 }, letter: 'x' }],
    ['task', { kind: 'pre_handoff', subject: { tmuxName: 's', sessionId: 'i' }, letter: 7 }],
  ]
  for (const [op, args] of bad) expect(decodeRequest(req(op, args)).ok).toBe(false)
  expect(decodeRequest(req('interact', { target: t, action: { kind: 'literal', text: 'hi', trailingKey: 'C-m' } })).ok).toBe(true)
  expect(decodeRequest(req('screen', { target: { tmuxName: 's', window: 'w' }, opts: { lines: 20, ansi: true, joinWrapped: false } })).ok).toBe(true)
})

// Regression: an answer that says `ok` but lacks what the caller reads gave the caller `undefined`; it is a protocol failure, per kind of request.
test('an answer missing a field its request kind reads is refused', () => {
  const line = (value: unknown) => `${WIRE_SENTINEL}${JSON.stringify({ v: WIRE_VERSION, ok: true, value })}`
  const bad: [Parameters<typeof decodeResponse>[0], string, unknown][] = [
    ['put', 'inbox_batch', { ok: true }], ['put', 'inbox_batch', { ok: true, paths: [1] }], ['put', 'text_file', { ok: true, paths: [] }], ['put', 'inbox_batch', { ok: false }],
    ['pull', 'confined', { ok: true }], ['pull', 'confined', { ok: true, files: [{ name: 1, data: 'x' }] }],
    ['task', 'ask_fork', { ok: true }], ['task', 'detect_pr', { ok: true }], ['task', 'pre_handoff', { ok: true }], ['task', 'pre_handoff', { ok: false, kind: 'hook' }],
    ['worktree', 'reattach', 'gone'], ['worktree', 'adopt', { ok: true }], ['worktree', 'unpushed', '3'], ['worktree', 'audit', [1]],
  ]
  for (const [op, kind, value] of bad) expect(decodeResponse(op, line(value), kind).ok).toBe(false)
  const good: [Parameters<typeof decodeResponse>[0], string, unknown][] = [
    ['put', 'inbox_batch', { ok: true, paths: ['/a'] }], ['put', 'text_file', { ok: true, text: 't' }], ['put', 'text_file', { ok: false, reason: 'full' }],
    ['task', 'pre_handoff', { ok: false, kind: 'letter' }], ['task', 'detect_pr', { ok: false, reason: 'none' }], ['worktree', 'audit', ['x', null]], ['worktree', 'unpushed', -1],
  ]
  for (const [op, kind, value] of good) expect(decodeResponse(op, line(value), kind).ok).toBe(true)
})
