import { expect, test } from 'bun:test'
import {
  MAX_RPC_REASSEMBLED_BYTES, RpcChunkAssembler, WIRE_VERSION, decodeRpcRequest, decodeRpcValue, encodeFrame,
  encodeRpcArgs, encodeRpcFrames, encodeRpcValue, isWireOp, parseDaemonFrame, parseHostFrame,
} from '../host-wire.js'

const everyByte = new Uint8Array(256).map((_, i) => i)

// Regression: binary attachments cross WSS as base64; every byte value (0..255) must survive both put args and pull values.
test('bytes round trip through rpc put args and pull value', () => {
  const argsJson = encodeRpcArgs('put', { kind: 'inbox_batch', target: { mode: 'shared' }, files: [{ name: 'a.bin', data: everyByte }] })
  const decoded = decodeRpcRequest('put', argsJson)
  if (!decoded.ok || decoded.request.op !== 'put' || decoded.request.args.kind !== 'inbox_batch') throw new Error('not decoded')
  expect(decoded.request.args.files[0]!.data).toEqual(everyByte)

  const valJson = encodeRpcValue('pull', { ok: true, files: [{ name: '0-a.bin', data: everyByte }] }, 'confined')
  const answer = decodeRpcValue('pull', valJson, 'confined')
  if (!answer.ok || !answer.value.ok || !('files' in answer.value)) throw new Error('not decoded')
  expect(answer.value.files[0]!.data).toEqual(everyByte)

  const fileValJson = encodeRpcValue('pull', { ok: true, file: { name: 'a.bin', data: everyByte } }, 'file')
  const fileAnswer = decodeRpcValue('pull', fileValJson, 'file')
  if (!fileAnswer.ok || !fileAnswer.value.ok || !('file' in fileAnswer.value)) throw new Error('not decoded')
  expect(fileAnswer.value.file.data).toEqual(everyByte)
})

// Regression: malformed JSON, wrong version, unknown types, prototype keys, and bad daemonId must never throw or pass validation.
test('parseHostFrame and parseDaemonFrame refuse malformed, wrong-version, and invalid envelopes', () => {
  expect(parseHostFrame('{bad').ok).toBe(false)
  expect(parseHostFrame(JSON.stringify({ v: 2, type: 'ping', seq: 1 })).ok).toBe(false)
  expect(parseHostFrame(JSON.stringify({ v: WIRE_VERSION, type: 'unknown' })).ok).toBe(false)
  expect(parseHostFrame(JSON.stringify({ v: WIRE_VERSION, type: 'hello', identity: { hostname: 'h' }, snapshot: {} })).ok).toBe(false)
  expect(parseHostFrame(JSON.stringify({ v: WIRE_VERSION, type: 'hello', identity: { hostname: '', stateDir: '/s' }, snapshot: { hostname: 'h', stateDir: '/s', pressure: { load1: 0, cores: 1 } } })).ok).toBe(false)
  expect(parseHostFrame(JSON.stringify({ v: WIRE_VERSION, type: 'push_status', snapshot: { hostname: 'h', stateDir: '/s', pressure: { load1: 0, cores: 1 }, roots: ['bad-tuple'] } })).ok).toBe(false)
  expect(parseHostFrame(JSON.stringify({ v: WIRE_VERSION, type: 'rpc_res', id: '1', ok: true })).ok).toBe(false)
  expect(parseHostFrame(JSON.stringify({ v: WIRE_VERSION, type: 'rpc_res', id: '1', ok: false, error: 'e', kind: 'weird' })).ok).toBe(false)
  expect(parseHostFrame(JSON.stringify({ v: WIRE_VERSION, type: 'bridge_open', connId: -1 })).ok).toBe(false)
  expect(parseHostFrame(JSON.stringify({ v: WIRE_VERSION, type: 'push_transcript', claudeSessionId: '', offset: 0, bytesB64: '' })).ok).toBe(false)

  expect(parseHostFrame(encodeFrame({
    v: WIRE_VERSION, type: 'hello',
    identity: { hostname: 'mini2', stateDir: '/s', hasOwnAuth: true },
    snapshot: { hostname: 'mini2', stateDir: '/s', pressure: { load1: 0, cores: 4 }, roots: [] },
  })).ok).toBe(true)

  expect(parseDaemonFrame(JSON.stringify({ v: WIRE_VERSION, type: 'hello_ack', daemonId: '../escape' })).ok).toBe(false)
  expect(parseDaemonFrame(JSON.stringify({ v: WIRE_VERSION, type: 'rpc_req', id: '1', op: 'toString', args: {} })).ok).toBe(false)
  expect(parseDaemonFrame(encodeFrame({ v: WIRE_VERSION, type: 'hello_ack', daemonId: 'discord-abc123' })).ok).toBe(true)
})

// Regression: requests with missing/extra/wrong-typed fields or inherited Object names are refused before handlers run.
test('decodeRpcRequest refuses invalid shapes, extra keys, and prototype ops', () => {
  for (const name of ['toString', '__proto__', 'constructor', 'hasOwnProperty']) {
    expect(isWireOp(name)).toBe(false)
    expect(decodeRpcRequest(name, {}).ok).toBe(false)
  }
  const t = { tmuxName: 's' }
  const bad: [string, unknown][] = [
    ['start', { command: 'sleep 100' }],
    ['start', { tmuxName: 's', command: 'x', env: {} }],
    ['stop', {}],
    ['screen', { target: {}, opts: {} }],
    ['screen', { target: t, opts: { lines: '20' } }],
    ['screen', { target: t, opts: { tail: 3 } }],
    ['interact', { target: t, action: { kind: 'literal', text: 'hi', pinned: {} } }],
    ['interact', { target: t, action: { kind: 'keys', keys: ['a', 5] } }],
    ['interact', { target: t, action: { kind: 'interrupt', extra: 1 } }],
    ['worktree', { kind: 'adopt' }],
    ['worktree', { kind: 'create', repoName: 'r', branchName: 'b', dirSuffix: 'd', claims: [{ sessionName: 'a', ownPath: 123 }] }],
    ['worktree', { kind: 'remove_adopted', worktree: { repo: '/r', path: '/p', branch: 'b' }, usedBy: [] }],
    ['worktree', { kind: 'clean_scratch', claudeSessionIds: [1] }],
    ['worktree', { kind: 'clean_scratch', claudeSessionIds: ['ok', '../../etc'] }],
    ['launch', { tmuxName: 's', sessionId: 'id', model: 'm', platform: 'discord; rm -rf /', mode: { kind: 'fresh', prompt: 'hi' } }],
    ['worktree', { kind: 'clean_scratch', claudeSessionIds: [], skipAdopted: [{ repo: '/r', path: '/p', branch: 'b' }] }],
    ['launch', { tmuxName: 's', sessionId: 'id', model: 'm' }],
    ['launch', { tmuxName: 's', sessionId: 'id', model: 'm', platform: 'discord', mode: { kind: 'fresh', prompt: 'hi' }, command: 'rm -rf /' }],
    ['launch', { tmuxName: '../escape', sessionId: 'id', model: 'm', platform: 'discord', mode: { kind: 'fresh', prompt: 'hi' } }],
    ['launch', { tmuxName: 's', sessionId: 'a/b', model: 'm', platform: 'discord', mode: { kind: 'fresh', prompt: 'hi' } }],
    ['launch', { tmuxName: 's', sessionId: 'id', model: 'm', platform: 'discord', mode: { kind: 'resume', resumeClaudeSessionId: 'c1', prompt: 'no' } }],
    ['launch', { tmuxName: 's', sessionId: 'id', model: 'm', platform: 'discord', mode: { kind: 'fork', prompt: 'hi' } }],
    ['stop', { tmuxName: 's', sessionId: 'id-1' }],
    ['clean_launch_files', { tmuxName: '../x', sessionId: 'id' }],
    ['clean_launch_files', { tmuxName: 's', sessionId: 'a/b' }],
    ['put', { kind: 'nope' }],
    ['pull', { kind: 'confined' }],
    ['pull', { kind: 'file', path: '', maxBytes: 10 }],
    ['pull', { kind: 'file', path: '/a', maxBytes: 0 }],
    ['pull', { kind: 'cited_resolve', folders: { worktrees: [], launches: [] }, paths: Array(201).fill('a.ts') }],
    ['pull', { kind: 'cited_resolve', folders: { worktrees: [1], launches: [] }, paths: [] }],
    ['pull', { kind: 'cited_read', folders: { worktrees: [] }, path: 'a.ts' }],
    ['task', { kind: 'shell', cwd: '/' }],
    ['task', { kind: 'pre_handoff', subject: {} }],
    ['task', { kind: 'claude_auth', action: 'token' }],
  ]
  for (const [op, args] of bad) expect(decodeRpcRequest(op, args).ok, `${op}: ${JSON.stringify(args)}`).toBe(false)
  expect(decodeRpcRequest('screen', { target: { tmuxName: 's', exact: true }, opts: { lines: 20 } }).ok).toBe(true)
  expect(decodeRpcRequest('interact', { target: t, action: { kind: 'literal', text: 'hi', trailingKey: 'C-m' } }).ok).toBe(true)
  expect(decodeRpcRequest('stop', { tmuxName: 's' }).ok).toBe(true)
  expect(decodeRpcRequest('clean_launch_files', { tmuxName: 's', sessionId: 'id-1' }).ok).toBe(true)
  expect(decodeRpcRequest('pull', { kind: 'file', path: '/tmp/a.txt', maxBytes: 1024 }).ok).toBe(true)
  expect(decodeRpcRequest('pull', { kind: 'cited_resolve', folders: { worktrees: ['/w'], launches: ['/l'] }, paths: ['a.ts'] }).ok).toBe(true)
  expect(decodeRpcRequest('pull', { kind: 'cited_read', folders: { worktrees: ['/w'], launches: ['/l'] }, path: 'a.ts' }).ok).toBe(true)
  expect(decodeRpcRequest('worktree', { kind: 'create', repoName: 'repo', branchName: 'wt/a', dirSuffix: 'repo-a', claims: [{ sessionName: 'x', ownPath: '/wt' }] }).ok).toBe(true)
  expect(decodeRpcRequest('worktree', { kind: 'destroy', repo: '/r', path: '/p', branch: 'b', force: true, keepBranch: false }).ok).toBe(true)
  expect(decodeRpcRequest('worktree', { kind: 'remove_adopted', worktree: { repo: '/r', path: '/p', branch: 'b', birthtimeMs: 1 }, usedBy: ['a'] }).ok).toBe(true)
  expect(decodeRpcRequest('worktree', { kind: 'clean_scratch', claudeSessionIds: ['c1'], force: false, skipAdopted: [{ repo: '/r', path: '/p', branch: 'b', birthtimeMs: 1 }] }).ok).toBe(true)
  expect(decodeRpcRequest('launch', { tmuxName: 's', sessionId: 'id', model: 'claude-opus-4-1', platform: 'discord', mode: { kind: 'fresh', prompt: 'hi' } }).ok).toBe(true)
  expect(decodeRpcRequest('launch', { tmuxName: 's', sessionId: 'id', model: 'claude-opus-4-1', platform: 'discord', mode: { kind: 'fork', forkFromClaudeSessionId: 'c1', prompt: 'hi' } }).ok).toBe(true)
  expect(decodeRpcRequest('launch', { tmuxName: 's', sessionId: 'id', model: 'claude-opus-4-1', platform: 'discord', mode: { kind: 'resume', resumeClaudeSessionId: 'c1' } }).ok).toBe(true)
})

// Regression: malformed RPC answer values come back as refusals (HostProtocolError), never as undefined fields.
test('decodeRpcValue refuses wrong shapes per op and kind', () => {
  const bad: [Parameters<typeof decodeRpcValue>[0], unknown, string?][] = [
    ['snapshot', null],
    ['snapshot', { pressure: { load1: 0, cores: 1 }, roots: 'x' }],
    ['start', 'maybe'],
    ['stop', 'toString'],
    ['screen', 4],
    ['put', { ok: true }, 'inbox_batch'],
    ['put', { ok: true, paths: [1] }, 'inbox_batch'],
    ['pull', { ok: true }, 'confined'],
    ['pull', { ok: true, file: { name: 'a' } }, 'file'],
    ['pull', { ok: true, resolved: [1] }, 'cited_resolve'],
    ['pull', { ok: true, name: 'a', text: 'b' }, 'cited_read'],
    ['pull', { ok: false, reason: 'no' }, 'cited_read'],
    ['task', { ok: true }, 'ask_fork'],
    ['task', { status: 'fallback', hasOwnFallback: false }, 'claude_auth'],
    ['task', { status: 'login', hasOwnFallback: false, token: 't' }, 'claude_auth'],
    ['task', { ok: false, kind: 'hook' }, 'pre_handoff'],
    ['worktree', 'gone', 'reattach'],
    ['worktree', '3', 'unpushed'],
    ['worktree', { ok: true, worktree: { repo: '/r', path: '/p' } }, 'create'],
    ['worktree', 42, 'destroy'],
    ['worktree', 42, 'remove_adopted'],
    ['worktree', { removed: [], kept: [{ path: '/p' }] }, 'clean_scratch'],
    ['launch', { ok: true, liveness: 'bogus', launchCwd: '/', exitFilePath: 'e', stderrLogPath: 's', debugLogPath: 'd' }],
    ['launch', { ok: true, liveness: 'alive', launchCwd: '/', exitFilePath: 'e', stderrLogPath: 's', debugLogPath: 'd', signInVia: 'other' }],
  ]
  for (const [op, value, kind] of bad) expect(decodeRpcValue(op, value, kind).ok, `${op}/${kind}`).toBe(false)
  expect(decodeRpcValue('start', 'dead').ok).toBe(true)
  expect(decodeRpcValue('stop', 'still running').ok).toBe(true)
  expect(decodeRpcValue('worktree', -1, 'unpushed').ok).toBe(true)
  expect(decodeRpcValue('worktree', { ok: true, worktree: { repo: '/r', path: '/p', branch: 'b' } }, 'create').ok).toBe(true)
  expect(decodeRpcValue('worktree', null, 'destroy').ok).toBe(true)
  expect(decodeRpcValue('worktree', 'dirty', 'remove_adopted').ok).toBe(true)
  expect(decodeRpcValue('worktree', { removed: ['/a'], kept: [{ path: '/b', reason: 'dirty' }] }, 'clean_scratch').ok).toBe(true)
  expect(decodeRpcValue('launch', { ok: true, liveness: 'alive', launchCwd: '/w', exitFilePath: 'e', stderrLogPath: 's', debugLogPath: 'd', signInVia: 'api-key' }).ok).toBe(true)
  expect(decodeRpcValue('launch', { ok: false, reason: 'no claude' }).ok).toBe(true)
  expect(decodeRpcValue('pull', { ok: true, resolved: ['/a.ts', null] }, 'cited_resolve').ok).toBe(true)
  expect(decodeRpcValue('pull', { ok: true, name: 'app/a.ts', text: 'hi', path: '/r/a.ts' }, 'cited_read').ok).toBe(true)
  expect(decodeRpcValue('pull', { ok: false, reason: 'nope' }, 'file').ok).toBe(true)
})

// Regression: RPC frames exceeding MAX_WS_PAYLOAD_BYTES split into ordered rpc_chunk frames and reassemble cleanly, rejecting bad/oversized sequences.
test('encodeRpcFrames and RpcChunkAssembler round-trip multi-chunk frames and reject bad sequences', () => {
  const payload = 'hello-😀-world'.repeat(100)
  const single = encodeRpcFrames('r1', payload, Buffer.byteLength(payload, 'utf8') + 10, 50)
  expect(single).toEqual([payload])

  // An odd size over a payload of 14-unit repeats puts some boundary inside the emoji's surrogate pair; a split pair does not survive UTF-8.
  const frames = encodeRpcFrames('r2', payload, 100, 119)
  expect(frames.length).toBeGreaterThan(2)
  for (const raw of frames) expect(JSON.parse(raw).data.isWellFormed()).toBe(true)
  const asm = new RpcChunkAssembler()
  let out: string | undefined
  for (const raw of frames) {
    const parsed = parseHostFrame(raw)
    if (!parsed.ok || parsed.frame.type !== 'rpc_chunk') throw new Error('expected rpc_chunk')
    const r = asm.push(parsed.frame)
    if (!r.ok) throw new Error(r.reason)
    out = r.raw
  }
  expect(out).toBe(payload)

  // Out-of-order and mismatched total fail closed.
  expect(asm.push({ v: WIRE_VERSION, type: 'rpc_chunk', id: 'bad', seq: 1, total: 2, data: 'x' }).ok).toBe(false)
  expect(asm.push({ v: WIRE_VERSION, type: 'rpc_chunk', id: 'm', seq: 0, total: 2, data: 'a' }).ok).toBe(true)
  expect(asm.push({ v: WIRE_VERSION, type: 'rpc_chunk', id: 'm', seq: 1, total: 3, data: 'b' }).ok).toBe(false)
  // A repeated seq is refused, and the half-received RPC is dropped with it.
  expect(asm.push({ v: WIRE_VERSION, type: 'rpc_chunk', id: 'dup', seq: 0, total: 2, data: 'a' }).ok).toBe(true)
  expect(asm.push({ v: WIRE_VERSION, type: 'rpc_chunk', id: 'dup', seq: 0, total: 2, data: 'a' }).ok).toBe(false)
  expect(asm.receiving).toBe(false)
  // A single-chunk RPC completes at once.
  expect(asm.push({ v: WIRE_VERSION, type: 'rpc_chunk', id: 'one', seq: 0, total: 1, data: 'whole' })).toEqual({ ok: true, raw: 'whole' })
  // The reassembled size is capped however few the chunks are.
  const quarter = 'x'.repeat(Math.ceil(MAX_RPC_REASSEMBLED_BYTES / 4) + 1)
  for (let seq = 0; seq < 3; seq++) expect(asm.push({ v: WIRE_VERSION, type: 'rpc_chunk', id: 'over', seq, total: 4, data: quarter }).ok).toBe(true)
  expect(asm.push({ v: WIRE_VERSION, type: 'rpc_chunk', id: 'over', seq: 3, total: 4, data: quarter }).ok).toBe(false)
  // Excessively large total fails closed.
  expect(asm.push({ v: WIRE_VERSION, type: 'rpc_chunk', id: 'big', seq: 0, total: Math.ceil(MAX_RPC_REASSEMBLED_BYTES / 100) + 1000, data: 'a' }).ok).toBe(false)
  // Concurrent incomplete chunk ID cap fails closed.
  const capAsm = new RpcChunkAssembler()
  for (let i = 0; i < 8; i++) expect(capAsm.push({ v: WIRE_VERSION, type: 'rpc_chunk', id: `c${i}`, seq: 0, total: 2, data: 'a' }).ok).toBe(true)
  expect(capAsm.push({ v: WIRE_VERSION, type: 'rpc_chunk', id: 'c8', seq: 0, total: 2, data: 'a' }).ok).toBe(false)
})
