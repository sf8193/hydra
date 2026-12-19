import { expect, test } from 'bun:test'
import { WIRE_SENTINEL, WIRE_VERSION, decodeRequest, decodeResponse, encodeRequest, encodeResponse, isWireOp } from '../host-wire.js'

// Regression: files cross as base64, so every byte value (a PNG, a null, a high bit) must come back as it went, in a put request and in a pull answer.
const everyByte = new Uint8Array(256).map((_, i) => i)

test('bytes round trip through a put request and a pull answer', () => {
  const decoded = decodeRequest(encodeRequest('put', { kind: 'inbox_batch', target: { mode: 'shared' }, files: [{ name: 'a.bin', data: everyByte }] }))
  if (!decoded.ok || decoded.request.op !== 'put' || decoded.request.args.kind !== 'inbox_batch') throw new Error('not decoded')
  expect(decoded.request.args.files[0]!.data).toEqual(everyByte)

  const answer = decodeResponse('pull', encodeResponse('pull', { ok: true, files: [{ name: '0-a.bin', data: everyByte }] }))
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
