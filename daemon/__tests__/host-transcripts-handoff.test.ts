// End-to-end Step 7 verification over localhost WSS (`WsHostHub` + `connectHost`):
// 1. Unit & wire invariants for `infra/remote-transcripts.ts`, `pull({ kind: 'transcript' })`, and `task({ kind: 'stat' })`.
// 2. Live far `.jsonl` mirroring into `<STATE_DIR>/remote-transcripts/<host>/<id>.jsonl`, `transcriptPathFor(id, undefined, host)`,
//    `grownLogs()` detection, `chatOf()` live reading, and `buildAutopsy`/`logCorrelation` remote mirror access.
// 3. `/clear` session-ID switch mirroring both conversations and keeping `host` on `sessionsOf()`.
// 4. Truncation and inode-rotation (`renameSync` with larger file) resetting the mirror cleanly (`reset: true`).
// 5. Gap push triggering single-flight `Host.pull({ kind: 'transcript' })` catch-up, plus disconnect/reconnect catch-up.
// 6. Full chat history readable after far host disconnects permanently.
// 7. `Host.stop` flushing final turn bytes before returning.
// 8. Remote handoff: `<farStateDir>/handoffs/` creation, `requestHandoff`, remote `sameLetter`, `handoffSpawnOpts`,
//    `handOff` skipping local `engineProgramRefusal`, and `Host.runTask({ kind: 'stat' })`.

import { afterAll, afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { serveBridgeConnection } from '../../app/bridge-server.js'
import { handOff, handoffIO, HandoffNotStarted, handoffNoteFate, handoffSpawnOpts, requestHandoff } from '../../app/lifecycle/handoff.js'
import { successorEligibilityRefusal } from '../../app/placement.js'
import { handoffArrival } from '../../app/lifecycle/channel.js'
import { chatOf } from '../../app/web-chat.js'
import { grownLogs, logTargets, sessionsOf } from '../../app/web-sessions.js'
import { connectHost, type HostConnectHandle } from '../../cli/host-connect.js'
import { readClaudeStatus } from '../../engines/claude-status.js'
import { engineProgramRefusal, paneEnv } from '../../engines/engine-program.js'
import { claude } from '../../shared/engines/claude.js'
import { STATE_DIR } from '../../infra/config.js'
import { BRIDGE_MCP_SERVER_KEY } from '../../infra/plugin-manifest.js'
import { LocalHost } from '../../infra/host/local-host.js'
import { hosts } from '../../infra/host/pool.js'
import { WsHost, WsHostHub } from '../../infra/host/ws-host.js'
import { applyTranscriptChunk, createTranscriptCatchup, remoteTranscriptCursorsFor, remoteTranscriptOffset, remoteTranscriptPath, remoteTranscriptPathFor, remoteTranscriptState } from '../../infra/remote-transcripts.js'
import { conversationsOf } from '../../infra/conversations.js'
import { TranscriptMirror } from '../../infra/host/transcript-mirror.js'
import { projectDirName, sessionTranscriptPath, transcriptPathFor } from '../../infra/usage.js'
import { claudeEngine, resolveEngine } from '../../sessions/engine-instances.js'
import { buildAutopsy } from '../../sessions/observability.js'
import { registry, threadRegistry, type SessionInfo, type SpawnOpts } from '../../sessions/registry.js'
import { nowMs } from '../../shared/clock.js'
import { LOCAL_HOST, type Host, type HostName } from '../../shared/host-protocol.js'
import { decodeRpcRequest, decodeRpcValue, encodeBytes, encodeRpcValue, MAX_TRANSCRIPT_B64_CHARS, MAX_TRANSCRIPT_CHUNK_BYTES, parseDaemonFrame, parseHostFrame, WIRE_VERSION } from '../../shared/host-wire.js'
import { plantTranscript, uniqueClaudeId } from './projects-fixture.js'
import './arm-gate.js'

const MINI = 'mini-tx' as HostName
const TOKEN = 'tx-secret-token'
const TOKEN_ENV = 'HYDRA_HOST_TOKEN_MINI_TX'
const DAEMON_ID = 'tx-daemon-1'

const origStderr = process.stderr.write
process.stderr.write = (() => true) as typeof process.stderr.write
afterAll(() => { process.stderr.write = origStderr })

const dirs: string[] = []
const hubs: WsHostHub[] = []
const workers: HostConnectHandle[] = []
const sids: string[] = []
const tids: string[] = []

function tmpDir(prefix: string): string {
  const d = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  dirs.push(d)
  return d
}

function deferred<T = void>() {
  let resolve!: (v: T) => void
  const promise = new Promise<T>(res => { resolve = res })
  return { promise, resolve }
}

async function waitFor(check: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = nowMs() + timeoutMs
  while (!check()) {
    if (nowMs() > deadline) throw new Error('timed out waiting for condition')
    await Bun.sleep(10)
  }
}

/** Formats minimal Claude transcript lines (assistant tool_use + matching user tool_result) that `readChat` recognizes as a reply. */
function replyLine(chatId: string, text: string, ts: string, id = `msg-${Math.random().toString(36).slice(2, 10)}`): string {
  const toolName = `mcp__${BRIDGE_MCP_SERVER_KEY.replaceAll(':', '_')}__reply`
  const tuId = `tu-${id}`
  const use = JSON.stringify({
    type: 'assistant',
    uuid: id,
    timestamp: ts,
    message: { role: 'assistant', model: 'claude-sonnet-5-6', content: [{ type: 'tool_use', id: tuId, name: toolName, input: { chat_id: chatId, text } }] },
  })
  const res = JSON.stringify({
    type: 'user',
    uuid: `${id}-r`,
    timestamp: ts,
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: tuId, content: `sent (id: ${id})` }] },
  })
  return `${use}\n${res}\n`
}

function setupPair(opts: { farState?: string; farConfig?: string; transcriptDebounceMs?: number; transcriptPollMs?: number; trackedIds?: () => Iterable<string>; isAllowed?: (host: HostName, id: string, tmuxName?: string) => boolean; onAttributed?: (host: HostName, tmuxName: string, id: string) => void } = {}) {
  const farState = opts.farState ?? tmpDir('tx-far-')
  const farConfig = opts.farConfig ?? tmpDir('tx-cc-')
  mkdirSync(join(farState, 'spawn-logs'), { recursive: true, mode: 0o700 })
  mkdirSync(join(farConfig, 'sessions'), { recursive: true, mode: 0o700 })
  mkdirSync(join(farConfig, 'projects'), { recursive: true, mode: 0o700 })

  const trackedIds = opts.trackedIds ?? (() => [])
  const catchup = createTranscriptCatchup({ stateDir: STATE_DIR, isAllowed: opts.isAllowed, onAttributed: opts.onAttributed, log: () => {} })
  const connected = deferred()
  const workerReady = deferred()
  const wsHost = new WsHost({ config: { name: MINI, tokenEnv: TOKEN_ENV }, daemonId: DAEMON_ID })
  const hub = new WsHostHub({
    server: { port: 0, hostname: '127.0.0.1' },
    hosts: [wsHost],
    stateDir: STATE_DIR,
    daemonId: DAEMON_ID,
    resolveToken: env => (env === TOKEN_ENV ? TOKEN : undefined),
    transcriptOffsetsFor: name => remoteTranscriptCursorsFor(name, trackedIds(), STATE_DIR),
    onPushTranscript: (name, frame) => catchup.handlePush(name, wsHost, frame),
    onPushStatus: name => catchup.onStatusUpdated(name, wsHost),
    onBridgeOpen: (h, sock) => serveBridgeConnection(sock, h),
    onHostConnected: () => connected.resolve(),
    onHostDisconnected: name => catchup.cancelHost(name),
    log: () => {},
  })
  hubs.push(hub)
  const localHost = new LocalHost({ stateDir: farState, claudeConfigDir: () => farConfig })
  const worker = connectHost({
    url: `ws://127.0.0.1:${hub.port}/ws`,
    host: MINI,
    stateDir: farState,
    claudeConfigDir: farConfig,
    tokenEnv: TOKEN_ENV,
    env: { [TOKEN_ENV]: TOKEN, PATH: process.env.PATH },
    localHost,
    statusDebounceMs: 60_000,
    statusTickMs: 60_000,
    transcriptDebounceMs: opts.transcriptDebounceMs ?? 10,
    transcriptPollMs: opts.transcriptPollMs ?? 20,
    onStateChange: state => { if (state === 'connected') workerReady.resolve() },
    log: () => {},
  })
  workers.push(worker)
  hosts.configure([wsHost])
  return { wsHost, hub, localHost, catchup, worker, farState, farConfig, connected: Promise.all([connected.promise, workerReady.promise]) }
}

function makeWorker(farState: string, farConfig: string, port: number, transcriptDebounceMs = 10, transcriptPollMs = 20): { handle: HostConnectHandle; localHost: LocalHost; ready: Promise<void> } {
  const ready = deferred()
  const localHost = new LocalHost({ stateDir: farState, claudeConfigDir: () => farConfig })
  const handle = connectHost({
    url: `ws://127.0.0.1:${port}/ws`,
    host: MINI,
    stateDir: farState,
    claudeConfigDir: farConfig,
    tokenEnv: TOKEN_ENV,
    env: { [TOKEN_ENV]: TOKEN, PATH: process.env.PATH },
    localHost,
    statusDebounceMs: 60_000,
    statusTickMs: 60_000,
    transcriptDebounceMs,
    transcriptPollMs,
    onStateChange: state => { if (state === 'connected') ready.resolve() },
    log: () => {},
  })
  workers.push(handle)
  return { handle, localHost, ready: ready.promise }
}

function registerSession(overrides: Partial<SessionInfo> & { sessionId: string; tmuxName: string; threadId: string; claudeSessionId?: string }): SessionInfo {
  const now = nowMs()
  const info = {
    host: MINI,
    engine: 'claude' as const,
    adapter: claudeEngine,
    topic: 'remote transcript test',
    createdAt: now - 10_000,
    lastActive: now - 1_000,
    sessionMetadata: { role: 'worker', tools: [], model: 'claude-sonnet-5-6', cwd: '/far/only/repo', platform: 'discord' as const },
    ...overrides,
  } as SessionInfo
  registry.set(info.sessionId, info)
  registry.threadToSession.set(info.threadId, info.sessionId)
  sids.push(info.sessionId)
  threadRegistry.set(info.threadId, {
    threadId: info.threadId,
    topic: info.topic,
    respawnCount: 0,
    createdAt: now - 10_000,
    lastActive: now - 1_000,
    totalMessages: 0,
    sessionHistory: [{
      sessionId: info.sessionId,
      tmuxName: info.tmuxName,
      originType: 'spawn',
      startedAt: now - 10_000,
      messageCount: 0,
      engine: 'claude',
      host: MINI,
      ...(info.claudeSessionId && { claudeSessionId: info.claudeSessionId }),
    }],
  })
  tids.push(info.threadId)
  return info
}

function writeFarSessionFile(farConfig: string, tmuxName: string, sessionId: string, cwd: string): void {
  writeFileSync(
    join(farConfig, 'sessions', `${process.pid}.json`),
    JSON.stringify({ pid: process.pid, tmux: `${tmuxName}:@0.%1`, sessionId, status: 'idle', statusUpdatedAt: nowMs(), cwd }),
  )
}

afterEach(() => {
  while (workers.length) workers.pop()!.stop()
  while (hubs.length) hubs.pop()!.stop()
  hosts.configure([])
  while (sids.length) {
    const id = sids.pop()!
    const info = registry.get(id)
    if (info) registry.threadToSession.delete(info.threadId)
    registry.delete(id)
  }
  while (tids.length) threadRegistry.delete(tids.pop()!)
  rmSync(join(STATE_DIR, 'remote-transcripts', MINI), { recursive: true, force: true })
  rmSync(join(STATE_DIR, 'host-identities.json'), { force: true })
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true })
})

describe('Step 7: remote transcripts cache, wire checks, and stat task', () => {
  test('applyTranscriptChunk validates keys, handles overlap/gap/reset/symlink/writable/oversize', () => {
    const dir = tmpDir('tx-unit-')
    const id = uniqueClaudeId('unit')
    const enc = (s: string) => new Uint8Array(Buffer.from(s, 'utf8'))

    // Fails closed for local host and path traversal.
    expect(() => remoteTranscriptPath(LOCAL_HOST, id, dir)).toThrow(/invalid remote transcript host/)
    expect(() => remoteTranscriptPath('../bad' as HostName, id, dir)).toThrow(/invalid remote transcript host/)
    expect(() => remoteTranscriptPath(MINI, '../evil', dir)).toThrow(/invalid transcript session id/)
    expect(() => remoteTranscriptPath(MINI, 'a/b', dir)).toThrow(/invalid transcript session id/)

    // writable: false is a safe no-op.
    expect(applyTranscriptChunk(MINI, { claudeSessionId: id, offset: 0, bytes: enc('abc') }, { stateDir: dir, writable: false })).toEqual({ ok: true, nextOffset: 0 })
    expect(remoteTranscriptOffset(MINI, id, dir)).toBe(0)

    // Oversized chunk refused.
    expect(applyTranscriptChunk(MINI, { claudeSessionId: id, offset: 0, bytes: new Uint8Array(MAX_TRANSCRIPT_CHUNK_BYTES + 1) }, { stateDir: dir })).toEqual({ ok: false, expectedOffset: 0, needCatchup: false })

    // Append, full overlap (idempotent), partial overlap, gap (no corruption), generation mismatch (no splice).
    expect(applyTranscriptChunk(MINI, { claudeSessionId: id, offset: 0, bytes: enc('hello '), gen: '1:10' }, { stateDir: dir })).toEqual({ ok: true, nextOffset: 6 })
    expect(applyTranscriptChunk(MINI, { claudeSessionId: id, offset: 0, bytes: enc('hello '), gen: '1:10' }, { stateDir: dir })).toEqual({ ok: true, nextOffset: 6 })
    expect(applyTranscriptChunk(MINI, { claudeSessionId: id, offset: 3, bytes: enc('lo world'), gen: '1:10' }, { stateDir: dir })).toEqual({ ok: true, nextOffset: 11 })
    expect(applyTranscriptChunk(MINI, { claudeSessionId: id, offset: 20, bytes: enc('gap'), gen: '1:10' }, { stateDir: dir })).toEqual({ ok: false, expectedOffset: 11, needCatchup: true })
    expect(applyTranscriptChunk(MINI, { claudeSessionId: id, offset: 0, bytes: enc('DIFFERENT-LONGER-FILE'), gen: '1:99' }, { stateDir: dir })).toEqual({ ok: false, expectedOffset: 0, needCatchup: true })
    expect(readFileSync(remoteTranscriptPath(MINI, id, dir), 'utf8')).toBe('hello world')
    expect(remoteTranscriptState(MINI, id, dir)).toEqual({ offset: 11, gen: '1:10' })

    // Reset requires offset 0 and updates the generation sidecar.
    expect(applyTranscriptChunk(MINI, { claudeSessionId: id, offset: 5, bytes: enc('x'), gen: '1:99', reset: true }, { stateDir: dir })).toEqual({ ok: false, expectedOffset: 0, needCatchup: true })
    expect(applyTranscriptChunk(MINI, { claudeSessionId: id, offset: 0, bytes: enc('fresh'), gen: '1:99', reset: true }, { stateDir: dir })).toEqual({ ok: true, nextOffset: 5 })
    expect(readFileSync(remoteTranscriptPath(MINI, id, dir), 'utf8')).toBe('fresh')
    expect(remoteTranscriptState(MINI, id, dir)).toEqual({ offset: 5, gen: '1:99' })

    // Symlink target refused without writing outside root.
    const symId = uniqueClaudeId('sym')
    const outside = join(dir, 'outside.jsonl')
    writeFileSync(outside, 'secret')
    symlinkSync(outside, remoteTranscriptPath(MINI, symId, dir))
    expect(applyTranscriptChunk(MINI, { claudeSessionId: symId, offset: 0, bytes: enc('pwn') }, { stateDir: dir })).toEqual({ ok: false, expectedOffset: 0, needCatchup: false })
    expect(readFileSync(outside, 'utf8')).toBe('secret')

    // Symlinked parent directory (<stateDir>/remote-transcripts/<host>) refused by both writer and reader.
    const parentHost = 'mini-symp' as HostName
    const outsideDir = tmpDir('tx-outside-dir-')
    mkdirSync(join(dir, 'remote-transcripts'), { recursive: true, mode: 0o700 })
    symlinkSync(outsideDir, join(dir, 'remote-transcripts', parentHost))
    const pId = uniqueClaudeId('psym')
    expect(applyTranscriptChunk(parentHost, { claudeSessionId: pId, offset: 0, bytes: enc('nope') }, { stateDir: dir })).toEqual({ ok: false, expectedOffset: 0, needCatchup: false })
    writeFileSync(join(outsideDir, `${pId}.jsonl`), 'outside')
    expect(remoteTranscriptPathFor(parentHost, pId, dir)).toBeUndefined()

    // Malformed base64 refused before decodeBytes.
    const badB64 = parseHostFrame(JSON.stringify({ v: WIRE_VERSION, type: 'push_transcript', claudeSessionId: id, offset: 0, bytesB64: 'SGVsbG8=!!!' }))
    expect(badB64.ok).toBe(false)
    expect(parseHostFrame(JSON.stringify({ v: WIRE_VERSION, type: 'push_transcript', claudeSessionId: id, offset: 0, bytesB64: '!!!not-b64!!!' })).ok).toBe(false)
  })

  test('TranscriptMirror retries reset: true if send() fails on reset frame', () => {
    const farConfig = tmpDir('tx-retry-cc-')
    const proj = join(farConfig, 'projects', '-far')
    mkdirSync(join(farConfig, 'sessions'), { recursive: true, mode: 0o700 })
    mkdirSync(proj, { recursive: true, mode: 0o700 })
    const id = uniqueClaudeId('retry-rst')
    const file = join(proj, `${id}.jsonl`)
    writeFileSync(join(farConfig, 'sessions', `${process.pid}.json`), JSON.stringify({ pid: process.pid, tmux: 'otter:@0.%1', sessionId: id, status: 'idle', statusUpdatedAt: nowMs(), cwd: '/far' }))
    writeFileSync(file, '1234567890')
    const sent: Array<{ offset: number; reset?: boolean; bytesB64: string }> = []
    let failNext = false
    const mirror = new TranscriptMirror({
      claudeConfigDir: farConfig,
      tmuxNames: () => ['otter'],
      send: p => { if (failNext) return false; sent.push(p); return true },
    })
    mirror.flushAll()
    expect(sent).toHaveLength(1)

    // Truncate and fail the reset send; next flush must still send reset: true.
    writeFileSync(file, 'hi')
    failNext = true
    mirror.flushAll()
    failNext = false
    mirror.flushAll()
    expect(sent.at(-1)?.reset).toBe(true)
    expect(sent.at(-1)?.offset).toBe(0)
    mirror.stop()
  })

  test('pullLoop discards stale in-flight pull after handlePush reset and cancelHost clears inFlight immediately', async () => {
    const dir = tmpDir('tx-race-')
    const id = uniqueClaudeId('race')
    const enc = (s: string) => new Uint8Array(Buffer.from(s, 'utf8'))
    applyTranscriptChunk(MINI, { claudeSessionId: id, offset: 0, bytes: enc('old-bytes-0123456789'), gen: '1:1' }, { stateDir: dir })

    const seenExpectedGen: Array<string | undefined> = []
    let resolvePull!: (v: unknown) => void
    let pullCalls = 0
    const fakeHost = {
      pull: (req: { kind: string; expectedGen?: string }) => {
        pullCalls++
        seenExpectedGen.push(req.expectedGen)
        if (pullCalls === 1) return new Promise(res => { resolvePull = res })
        return Promise.resolve({ ok: true, offset: 0, nextOffset: 5, bytes: enc('NEW!!'), gen: '1:1', reset: true, eof: true })
      },
    } as unknown as Host

    const catchup = createTranscriptCatchup({ stateDir: dir, log: () => {} })
    const p1 = catchup.run(MINI, fakeHost, id)
    // In-place truncation reset arrives while pull #1 is still awaiting.
    catchup.handlePush(MINI, fakeHost, { v: WIRE_VERSION, type: 'push_transcript', claudeSessionId: id, offset: 0, bytesB64: encodeBytes(enc('NEW!!')), gen: '1:1', reset: true })
    resolvePull({ ok: true, offset: 0, nextOffset: 20, bytes: enc('old-bytes-0123456789'), gen: '1:1', eof: true })
    await p1
    expect(pullCalls).toBe(2)
    expect(seenExpectedGen[0]).toBe('1:1')
    expect(readFileSync(remoteTranscriptPath(MINI, id, dir), 'utf8')).toBe('NEW!!')

    // cancelHost drops stale inFlight so reconnect starts a fresh pull immediately without waiting on old epoch.
    const staleHost = {
      pull: () => new Promise(() => {}),
    } as unknown as Host
    void catchup.run(MINI, staleHost, id)
    catchup.cancelHost(MINI)
    let freshCalled = false
    const freshHost = {
      pull: async () => { freshCalled = true; return { ok: true, offset: 5, nextOffset: 5, bytes: new Uint8Array(0), gen: '1:1', eof: true } },
    } as unknown as Host
    await catchup.run(MINI, freshHost, id)
    expect(freshCalled).toBe(true)
    catchup.stop()
  })

  // Guards: every id of the last 24 h asked about again each second, each time reading the whole sessions folder.
  test('a seeded id hydra does not own is checked once, all in one read of the folder', () => {
    const farConfig = tmpDir('tx-seed-'), sessions = join(farConfig, 'sessions')
    mkdirSync(sessions, { recursive: true }); mkdirSync(join(farConfig, 'projects'))
    const asked: string[] = [], seen: unknown[] = []
    const mirror = new TranscriptMirror({
      claudeConfigDir: farConfig, tmuxNames: () => [], send: () => true, pollMs: 60_000, debounceMs: 60_000,
      ownsTranscriptId: id => {
        asked.push(id)
        seen.push(readClaudeStatus('otter', sessions))
        writeFarSessionFile(farConfig, 'otter', 'later', '/far')   // a second read of the folder would find it
        return false
      },
    })
    mirror.start({ 'ended-1': { offset: 5 }, 'ended-2': { offset: 5 } })
    mirror.flushAll()
    mirror.stop()
    expect(asked).toEqual(['ended-1', 'ended-2'])
    expect(seen).toEqual([null, null])
  })

  // Guards: a refused push still recording its conversation as the session's.
  test('a push is attributed only when it was written or is being caught up', () => {
    const dir = tmpDir('tx-attr-'), told: string[] = []
    const host = { pull: () => new Promise(() => {}) } as unknown as Host
    const catchup = (writable: boolean) => createTranscriptCatchup({ stateDir: dir, writable, onAttributed: (_h, _t, id) => { told.push(id) }, log: () => {} })
    const push = (c: ReturnType<typeof catchup>, claudeSessionId: string, offset = 0) =>
      c.handlePush(MINI, host, { v: WIRE_VERSION, type: 'push_transcript', claudeSessionId, offset, bytesB64: 'aGk=', gen: '1:1', tmuxName: 'otter' })
    const live = catchup(true)
    push(live, 'written')
    push(live, 'gap', 50)
    symlinkSync(join(dir, 'elsewhere'), remoteTranscriptPath(MINI, 'linked', dir))
    push(live, 'linked')
    push(catchup(false), 'read-only')
    expect(told).toEqual(['written', 'gap'])
    live.stop()
  })

  // Guards: bytes added to a mirror whose file is unknown, and a catch-up that could never get past that.
  test('a mirror with no generation on record is read again from the start', async () => {
    const dir = tmpDir('tx-nogen-'), id = uniqueClaudeId('nogen'), far = Buffer.from('the far file, whole')
    const path = remoteTranscriptPath(MINI, id, dir)
    applyTranscriptChunk(MINI, { claudeSessionId: id, offset: 0, bytes: Buffer.from('other') }, { stateDir: dir })
    expect(applyTranscriptChunk(MINI, { claudeSessionId: id, offset: 5, bytes: Buffer.from('x'), gen: '1:1' }, { stateDir: dir })).toEqual({ ok: false, expectedOffset: 0, needCatchup: true })
    expect(readFileSync(path, 'utf8')).toBe('other')
    const host = { pull: async ({ offset }: { offset: number }) => {
      const bytes = new Uint8Array(far.subarray(offset, offset + 8))
      return { ok: true, offset, nextOffset: offset + bytes.length, bytes, gen: '1:1', eof: offset + bytes.length >= far.length }
    } } as unknown as Host
    const catchup = createTranscriptCatchup({ stateDir: dir, writable: true, log: () => {} })
    await catchup.run(MINI, host, id)
    expect(readFileSync(path, 'utf8')).toBe(far.toString())
    expect(remoteTranscriptState(MINI, id, dir)).toEqual({ offset: far.length, gen: '1:1' })
    catchup.stop()
  })

  // Guards: a stop naming a Claude a person started in their own tmux making it, and its transcript, hydra's.
  test('a stop does not take on a tmux session hydra does not own', async () => {
    const { wsHost, localHost, farConfig, connected } = setupPair()
    await connected
    writeFarSessionFile(farConfig, 'mine', 'my-own-chat', '/far')
    localHost.stop = async () => 'still running'
    expect(await wsHost.stop('mine')).toBe('still running')
    expect(localHost.hydraTmuxNames().has('mine')).toBe(false)
    expect(localHost.ownsTranscriptId('my-own-chat')).toBe(false)
  })

  test('sessionTranscriptPath isolates remote hosts from local ~/.claude/projects/', () => {
    const id = uniqueClaudeId('iso-remote')
    const planted = plantTranscript(id, '{"local":true}\n')
    try {
      expect(transcriptPathFor(id)).toBe(planted.path)
      expect(sessionTranscriptPath(id, MINI)).toBeUndefined()
      applyTranscriptChunk(MINI, { claudeSessionId: id, offset: 0, bytes: new Uint8Array(Buffer.from('{"remote":true}\n')) })
      const mirror = sessionTranscriptPath(id, MINI)
      expect(mirror).toBe(remoteTranscriptPath(MINI, id))
      expect(readFileSync(mirror!, 'utf8')).toBe('{"remote":true}\n')
    } finally {
      planted.cleanup()
    }
  })

  test('wire rejects traversal, dots, oversized chunks on push_transcript / pull transcript and validates hello_ack/stat', () => {
    expect(parseHostFrame(JSON.stringify({ v: WIRE_VERSION, type: 'push_transcript', claudeSessionId: '../x', offset: 0, bytesB64: '' })).ok).toBe(false)
    expect(parseHostFrame(JSON.stringify({ v: WIRE_VERSION, type: 'push_transcript', claudeSessionId: 'has.dot', offset: 0, bytesB64: '' })).ok).toBe(false)
    expect(parseHostFrame(JSON.stringify({ v: WIRE_VERSION, type: 'push_transcript', claudeSessionId: 'abc', offset: -1, bytesB64: '' })).ok).toBe(false)
    expect(parseHostFrame(JSON.stringify({ v: WIRE_VERSION, type: 'push_transcript', claudeSessionId: 'abc', offset: 0, bytesB64: '', tmuxName: '../bad' })).ok).toBe(false)
    expect(parseHostFrame(JSON.stringify({ v: WIRE_VERSION, type: 'push_transcript', claudeSessionId: 'abc', offset: 0, bytesB64: '', tmuxName: 'otter' })).ok).toBe(true)
    expect(parseHostFrame(JSON.stringify({ v: WIRE_VERSION, type: 'push_transcript', claudeSessionId: 'abc', offset: 0, bytesB64: 'A'.repeat(MAX_TRANSCRIPT_B64_CHARS + 1) })).ok).toBe(false)
    expect(decodeRpcRequest('pull', { kind: 'transcript', claudeSessionId: '../x', offset: 0 }).ok).toBe(false)
    expect(decodeRpcRequest('pull', { kind: 'transcript', claudeSessionId: 'abc', offset: 0, maxBytes: 0 }).ok).toBe(false)
    expect(decodeRpcRequest('pull', { kind: 'transcript', claudeSessionId: 'abc', offset: 0, maxBytes: MAX_TRANSCRIPT_CHUNK_BYTES + 1 }).ok).toBe(false)
    expect(parseDaemonFrame(JSON.stringify({ v: WIRE_VERSION, type: 'hello_ack', daemonId: DAEMON_ID, transcriptOffsets: { 'has.dot': { offset: 0 } } })).ok).toBe(false)
    expect(parseDaemonFrame(JSON.stringify({ v: WIRE_VERSION, type: 'hello_ack', daemonId: DAEMON_ID, transcriptOffsets: { abc: { offset: 5, gen: '1:2' } } })).ok).toBe(true)

    const enc = encodeRpcValue('pull', { ok: true, offset: 0, nextOffset: 3, bytes: new Uint8Array([1, 2, 3]), gen: '1:2', reset: true, eof: true }, 'transcript')
    const dec = decodeRpcValue('pull', enc, 'transcript')
    expect(dec.ok).toBe(true)
    if (dec.ok) {
      const v = dec.value as { ok: true; bytes: Uint8Array; gen?: string; reset?: boolean; eof: boolean }
      expect([...v.bytes]).toEqual([1, 2, 3])
      expect(v.gen).toBe('1:2')
      expect(v.reset).toBe(true)
      expect(v.eof).toBe(true)
    }

    expect(decodeRpcRequest('task', { kind: 'stat', path: '/a/b' }).ok).toBe(true)
    expect(decodeRpcValue('task', { ok: true, exists: true, size: 12, isFile: true }, 'stat').ok).toBe(true)
    expect(decodeRpcValue('task', { ok: true, exists: 'yes', size: 12, isFile: true }, 'stat').ok).toBe(false)
  })
})

describe('Step 7: end-to-end WSS transcript mirror & remote handoff', () => {
  test('live mirror -> grownLogs -> chatOf, /clear switch, truncation & inode rotation, offline history, and stop flush', async () => {
    const pair = setupPair({ onAttributed: (_h, tmux, id) => { if (tmux === 'otter') conversationsOf('tx-sess-1', id) } })
    await pair.connected

    // Startup creates <farStateDir>/handoffs with mode 0o700.
    const handoffsDir = join(pair.farState, 'handoffs')
    expect(existsSync(handoffsDir)).toBe(true)
    expect(statSync(handoffsDir).mode & 0o777).toBe(0o700)

    const farCwd = '/far/repo'
    const projDir = join(pair.farConfig, 'projects', projectDirName(farCwd))
    mkdirSync(projDir, { recursive: true, mode: 0o700 })

    const threadId = 'thread-tx-1'
    const cid1 = uniqueClaudeId('conv1')
    const cid2 = uniqueClaudeId('conv2')
    const file1 = join(projDir, `${cid1}.jsonl`)
    const file2 = join(projDir, `${cid2}.jsonl`)
    const info = registerSession({ sessionId: 'tx-sess-1', tmuxName: 'otter', threadId, claudeSessionId: cid1 })

    // Register 'otter' as Hydra-owned on the real LocalHost ownership tracker (no test-only tmuxNames seam).
    pair.localHost.recordHydraSession('otter')

    // Non-Hydra session sharing <claudeConfigDir> (not in hydraSessions) must NOT be mirrored or pulled.
    const personalId = uniqueClaudeId('personal')
    writeFileSync(join(projDir, `${personalId}.jsonl`), replyLine('personal-thread', 'private', '2026-10-01T00:00:00.000Z', 'p1'))
    writeFileSync(join(pair.farConfig, 'sessions', '999999.json'), JSON.stringify({ pid: process.pid, tmux: 'personal:@0.%9', sessionId: personalId, status: 'idle', statusUpdatedAt: nowMs(), cwd: farCwd }))

    writeFarSessionFile(pair.farConfig, 'otter', cid1, farCwd)
    const line1 = replyLine(threadId, 'first remote turn', '2026-10-01T00:00:01.000Z', 'u1')
    writeFileSync(file1, line1)

    const mirror1 = remoteTranscriptPath(MINI, cid1)
    await waitFor(() => existsSync(mirror1) && readFileSync(mirror1, 'utf8') === line1)
    expect(existsSync(remoteTranscriptPath(MINI, personalId))).toBe(false)
    // LocalHost.pull also refuses non-Hydra session IDs.
    expect((await pair.wsHost.pull({ kind: 'transcript', claudeSessionId: personalId, offset: 0 })).ok).toBe(false)

    // `grownLogs` seeds on first sight, then detects growth on the second turn (drives Web SSE).
    const seen = new Map<string, number>()
    expect(logTargets().some(t => t.key === info.sessionId && t.path === mirror1)).toBe(true)
    expect(grownLogs(seen)).toEqual([])

    const line2 = replyLine(threadId, 'second remote turn', '2026-10-01T00:00:02.000Z', 'u2')
    writeFileSync(file1, line1 + line2)
    await waitFor(() => existsSync(mirror1) && readFileSync(mirror1, 'utf8') === line1 + line2)
    expect(grownLogs(seen)).toContain(threadId)

    // `chatOf` and `buildAutopsy` both read the mirrored remote transcript.
    const liveChat = chatOf(threadId, sessionsOf(threadId), resolveEngine)
    expect(liveChat.messages.map(m => m.text)).toEqual(['first remote turn', 'second remote turn'])
    expect(buildAutopsy(info, 'test', [], nowMs(), undefined)).toContain(mirror1)

    // `/clear` session-ID switch: far writes new session file pointing at cid2; pre-`/clear` cid1 stays pullable.
    writeFarSessionFile(pair.farConfig, 'otter', cid2, farCwd)
    const clearLine = replyLine(threadId, 'after clear turn', '2026-10-01T00:00:03.000Z', 'u3')
    writeFileSync(file2, clearLine)
    const mirror2 = remoteTranscriptPath(MINI, cid2)
    await waitFor(() => existsSync(mirror2) && readFileSync(mirror2, 'utf8') === clearLine)
    expect((await pair.wsHost.pull({ kind: 'transcript', claudeSessionId: cid1, offset: 0 })).ok).toBe(true)

    // Truncation resets the mirror cleanly without trailing bytes.
    const truncated = replyLine(threadId, 'short', '2026-10-01T00:00:04.000Z', 'u4')
    writeFileSync(file1, truncated)
    await waitFor(() => readFileSync(mirror1, 'utf8') === truncated)

    // Inode rotation (renameSync with LARGER content) also resets cleanly.
    const rotated = replyLine(threadId, 'rotated first line', '2026-10-01T00:00:05.000Z', 'u5')
      + replyLine(threadId, 'rotated second line that is longer than before', '2026-10-01T00:00:06.000Z', 'u6')
    const tmpRotated = join(projDir, `${cid1}.tmp`)
    writeFileSync(tmpRotated, rotated)
    renameSync(tmpRotated, file1)
    await waitFor(() => readFileSync(mirror1, 'utf8') === rotated)

    // Stop flushes final turn bytes before returning, does not resurrect ownership, and keeps IDs in pull-grace.
    const finalLine = replyLine(threadId, 'final turn on stop', '2026-10-01T00:00:07.000Z', 'u7')
    writeFileSync(file2, clearLine + finalLine)
    await pair.wsHost.stop('otter')
    await waitFor(() => readFileSync(mirror2, 'utf8') === clearLine + finalLine)
    expect(pair.localHost.hydraTmuxNames().has('otter')).toBe(false)
    expect(pair.localHost.ownsTranscriptId(cid2)).toBe(true)

    // Permanently disconnect far host: chatOf still returns full mirrored history.
    pair.worker.stop()
    await waitFor(() => !pair.wsHost.connected)
    expect(hosts.of(info).cachedSnapshot()).toBeUndefined()
    const offlineChat = chatOf(threadId, sessionsOf(threadId), resolveEngine)
    expect(offlineChat.messages.map(m => m.text)).toEqual([
      'after clear turn',
      'rotated first line',
      'rotated second line that is longer than before',
      'final turn on stop',
    ])
  })

  test('gap catch-up, deferred unknown /clear recovery, and reconnect cursor sync recover appends/truncation/rotation', async () => {
    const cid = uniqueClaudeId('gap')
    const allowed = new Set<string>()
    const pair = setupPair({ transcriptDebounceMs: 25, transcriptPollMs: 500, trackedIds: () => [cid], isAllowed: (_h, id) => allowed.has(id) })
    await pair.connected
    pair.localHost.recordHydraSession('otter', cid)

    const farCwd = '/far/repo-gap'
    const projDir = join(pair.farConfig, 'projects', projectDirName(farCwd))
    mkdirSync(projDir, { recursive: true, mode: 0o700 })
    const file = join(projDir, `${cid}.jsonl`)
    writeFarSessionFile(pair.farConfig, 'otter', cid, farCwd)
    const part1 = '{"part":1}\n'
    const part2 = '{"part":2,"missed":true}\n'
    writeFileSync(file, part1 + part2)

    // Push arriving before push_status confirms ownership is deferred (not dropped or written prematurely).
    const mirror = remoteTranscriptPath(MINI, cid)
    pair.catchup.handlePush(MINI, pair.wsHost, {
      v: WIRE_VERSION,
      type: 'push_transcript',
      claudeSessionId: cid,
      offset: Buffer.byteLength(part1),
      bytesB64: encodeBytes(Buffer.from(part2)),
    })
    expect(existsSync(mirror)).toBe(false)

    // Once ownership is confirmed by status update, onStatusUpdated pulls from offset 0 cleanly.
    allowed.add(cid)
    pair.catchup.onStatusUpdated(MINI, pair.wsHost)
    await waitFor(() => existsSync(mirror) && readFileSync(mirror, 'utf8') === part1 + part2)

    // Direct gap push (offset > cur) triggers pull catch-up too.
    const part2b = '{"part":2.5}\n'
    writeFileSync(file, part1 + part2 + part2b)
    pair.catchup.handlePush(MINI, pair.wsHost, {
      v: WIRE_VERSION,
      type: 'push_transcript',
      claudeSessionId: cid,
      offset: Buffer.byteLength(part1 + part2) + 100,
      bytesB64: encodeBytes(Buffer.from('later')),
    })
    await waitFor(() => readFileSync(mirror, 'utf8') === part1 + part2 + part2b)

    // Disconnect worker, append part3 while offline, reconnect: hello_ack cursor resumes cleanly (persisted hydra-sessions.json).
    pair.worker.stop()
    await waitFor(() => !pair.wsHost.connected)
    const part3 = '{"part":3,"afterReconnect":true}\n'
    writeFileSync(file, part1 + part2 + part2b + part3)
    const r1 = makeWorker(pair.farState, pair.farConfig, pair.hub.port, 25, 500)
    await r1.ready
    await waitFor(() => readFileSync(mirror, 'utf8') === part1 + part2 + part2b + part3)

    // Disconnect, replace with a LARGER new inode while offline, reconnect: generation mismatch resets cleanly (no splice).
    r1.handle.stop()
    await waitFor(() => !pair.wsHost.connected)
    const replaced = '{"replaced":true,"line":1,"padding":"xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx"}\n'
      + '{"replaced":true,"line":2,"padding":"yyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyy"}\n'
    const tmp = join(projDir, `${cid}.rot`)
    writeFileSync(tmp, replaced)
    renameSync(tmp, file)
    const r2 = makeWorker(pair.farState, pair.farConfig, pair.hub.port, 25, 500)
    await r2.ready
    await waitFor(() => readFileSync(mirror, 'utf8') === replaced)

    // Disconnect, truncate in place while offline, reconnect: shorter size triggers reset: true.
    r2.handle.stop()
    await waitFor(() => !pair.wsHost.connected)
    const short = '{"truncated":true}\n'
    writeFileSync(file, short)
    const r3 = makeWorker(pair.farState, pair.farConfig, pair.hub.port, 25, 500)
    await r3.ready
    await waitFor(() => readFileSync(mirror, 'utf8') === short)

    // Disconnect, append to cid AND /clear-rotate sessions/<pid>.json to another ID while offline:
    // seeded pre-/clear cid is still flushed once on reconnect because LocalHost owns it.
    r3.handle.stop()
    await waitFor(() => !pair.wsHost.connected)
    const preClearTail = '{"afterOfflineAppend":true}\n'
    writeFileSync(file, short + preClearTail)
    writeFarSessionFile(pair.farConfig, 'otter', uniqueClaudeId('post-clear'), farCwd)
    const r4 = makeWorker(pair.farState, pair.farConfig, pair.hub.port, 25, 500)
    await r4.ready
    await waitFor(() => readFileSync(mirror, 'utf8') === short + preClearTail)
  })

  test('remote handoff creates letter under <farStateDir>/handoffs, stats remotely, and skips local checks', async () => {
    const pair = setupPair()
    await pair.connected

    const farLaunchCwd = '/definitely/not/local/far-repo'
    expect(existsSync(farLaunchCwd)).toBe(false)
    const info = registerSession({
      sessionId: 'ho-sess-1',
      tmuxName: 'falcon',
      threadId: 'thread-ho-1',
      launchCwd: farLaunchCwd,
    })

    // requestHandoff uses farStateDir, never local STATE_DIR, and does not mkdir locally.
    const letter = requestHandoff(info, { channelId: info.threadId, threadId: info.threadId, requester: 'sam' })
    expect(letter.startsWith(join(pair.farState, 'handoffs', 'falcon-'))).toBe(true)
    expect(existsSync(letter)).toBe(false)

    // Remote sameLetter matches normalized POSIX absolute paths and rejects relative paths.
    info.handoffNote = { artifact: letter.replace('/handoffs/', '//handoffs/'), text: 'keep going' }
    expect(handoffNoteFate(info, letter)).toEqual({ kind: 'carried', text: 'keep going' })
    info.handoffNote = { artifact: 'relative/letter.md', text: 'nope' }
    expect(handoffNoteFate(info, 'relative/letter.md').kind).toBe('dropped')

    // Remote stat task enforces handoffs containment and refuses symlinks & relative paths.
    expect(await pair.wsHost.runTask({ kind: 'stat', path: 'relative/path.md' })).toEqual({ ok: false, reason: 'path must be absolute' })
    expect(await pair.wsHost.runTask({ kind: 'stat', path: '/etc/passwd' })).toEqual({ ok: false, reason: 'path must be inside handoffs directory' })
    expect(await pair.wsHost.runTask({ kind: 'stat', path: join(pair.farState, 'handoffs', '..', 'escape.md') })).toEqual({ ok: false, reason: 'path must be inside handoffs directory' })
    expect(await pair.wsHost.runTask({ kind: 'stat', path: letter })).toEqual({ ok: true, exists: false, size: 0, isFile: false })
    writeFileSync(letter, '# Handoff\nNext action: ship step 7.\n')
    expect(await pair.wsHost.runTask({ kind: 'stat', path: letter })).toEqual({ ok: true, exists: true, size: Buffer.byteLength('# Handoff\nNext action: ship step 7.\n'), isFile: true })
    const symLetter = join(pair.farState, 'handoffs', 'sym.md')
    symlinkSync(letter, symLetter)
    expect(await pair.wsHost.runTask({ kind: 'stat', path: symLetter })).toEqual({ ok: false, reason: 'symlinks are not allowed' })

    // handoffSpawnOpts preserves remote host and far launchCwd even though it doesn't exist locally.
    const spawnOpts = handoffSpawnOpts(info, letter)
    expect(spawnOpts.host).toBe(MINI)
    expect(spawnOpts.cwd).toBe(farLaunchCwd)

    // handOff skips local engineProgramRefusal for remote Claude (even if the engine profile declares a missing local program).
    const origPath = process.env.PATH
    const origPanePath = paneEnv.path
    const origProgram = claude.program
    const origKill = handoffIO.killSession
    const origSpawn = handoffIO.doSpawnSession
    let spawnedOpts: SpawnOpts | undefined
    process.env.PATH = ''
    paneEnv.path = () => undefined
    ;(claude as { program?: typeof claude.program }).program = { bin: 'claude-missing-for-test', runsIn: 'pane' }
    handoffIO.killSession = async () => ({ withdrawnItems: [] })
    handoffIO.doSpawnSession = async (_t, _c, _m, o) => {
      spawnedOpts = o
      return { sessionId: 'ho-sess-2', name: 'falcon-2', threadId: info.threadId, url: '' }
    }
    try {
      expect(engineProgramRefusal('claude', 'claude-sonnet-5-6')).toBeTruthy()
      expect(successorEligibilityRefusal(MINI, 'claude', 'claude-sonnet-5-6')).toBeUndefined()
      expect(successorEligibilityRefusal(MINI, 'codex', 'gpt-5')).toContain('runs only on local')
      const res = await handOff(info, letter)
      expect(res.name).toBe('falcon-2')
      expect(spawnedOpts?.host).toBe(MINI)
      expect(spawnedOpts?.cwd).toBe(farLaunchCwd)
    } finally {
      handoffIO.killSession = origKill
      handoffIO.doSpawnSession = origSpawn
      paneEnv.path = origPanePath
      ;(claude as { program?: typeof claude.program }).program = origProgram
      if (origPath === undefined) delete process.env.PATH
      else process.env.PATH = origPath
    }

    // handOff refuses a local-only successor engine on a remote host BEFORE killing the live session.
    let killedForLocalOnly = false
    const origKillCheck = handoffIO.killSession
    handoffIO.killSession = async () => { killedForLocalOnly = true; return { withdrawnItems: [] } }
    info.handoffSelection = { model: 'gpt-5', engine: 'codex' }
    try {
      await expect(handOff(info, letter)).rejects.toBeInstanceOf(HandoffNotStarted)
      expect(killedForLocalOnly).toBe(false)
    } finally {
      info.handoffSelection = undefined
      handoffIO.killSession = origKillCheck
    }

    // handoffArrival must never pass a daemon-side mirror path as {{from_transcript}} to a remote successor
    // (even when a local transcript with the same ID exists on the daemon).
    const hoCid = uniqueClaudeId('ho-arr')
    const plantedLocal = plantTranscript(hoCid, '{}\n')
    applyTranscriptChunk(MINI, { claudeSessionId: hoCid, offset: 0, bytes: new Uint8Array(Buffer.from('{}\n')) })
    const arrivalDir = join(STATE_DIR, 'actions', 'handoff')
    mkdirSync(arrivalDir, { recursive: true })
    const arrivalTpl = join(arrivalDir, 'arriving.md')
    writeFileSync(arrivalTpl, 'tx={{from_transcript}}')
    try {
      expect(handoffArrival({ host: MINI, handoffFromClaudeSessionId: hoCid, artifact: letter }, { from: 'falcon', session: 'falcon-2', cwd: farLaunchCwd, worktree: '', branch: '' })).toBe('tx=')
      expect(handoffArrival({ handoffFromClaudeSessionId: hoCid, artifact: letter }, { from: 'falcon', session: 'falcon-2', cwd: farLaunchCwd, worktree: '', branch: '' })).toBe(`tx=${plantedLocal.path}`)
    } finally {
      plantedLocal.cleanup()
      rmSync(arrivalTpl, { force: true })
    }

    // requestHandoff refuses cleanly when a remote host has no known stateDir yet.
    const unknownHost = 'ghost' as HostName
    const ghostInfo = { ...info, host: unknownHost, sessionId: 'ho-ghost', tmuxName: 'ghost-1' } as SessionInfo
    expect(() => requestHandoff(ghostInfo, { channelId: info.threadId, threadId: info.threadId })).toThrow(/no known state dir/)
  })
})
