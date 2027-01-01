// End-to-end Step 6 verification over localhost WSS (`WsHostHub` + `connectHost`), zero subprocess spawns:
// 1. Multi-file >36 MiB total upload (two 20 MiB files) via `putFilesToHost` succeeds one-file-per-RPC without closing WSS.
// 2. Start-box upload (`runHomeSpawnAction` -> `doSpawnSession` with `opts.attachments`) stages onto the remote host chosen by `hostForSpawn`, not `hosts.local`.
// 3. `WsHost.pull({ kind: 'file' })` pulls regular far files cleanly and refuses `/dev/null`, directories, direct `<farStateDir>` files, symlinks into `<farStateDir>`, relative paths, and oversized files.
// 4. `executeTool('reply', { files })` for an unconfined remote session pulls via `WsHost.pull({ kind: 'file' })`, stages locally (avoiding duplicate basename collisions), passes temp paths to `gateway.send`, and cleans up afterwards.
// 5. Slack `placeFileForRecipient` stages downloaded files onto the remote host for thread-bound and per-conversation sessions.
// 6. `foldersOf` preserves remote folders verbatim while filtering missing local folders; `citedReader` degrades gracefully when a remote host is offline without caching a negative hit.

import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { basename, join } from 'path'
import { putFilesToHost } from '../../app/attachment-target.js'
import { executeTool } from '../../app/bridge-dispatch.js'
import * as postable from '../../app/postable.js'
import { runHomeSpawnAction } from '../../app/home-actions.js'
import * as lifecycle from '../../app/session-lifecycle.js'
import { citedReader } from '../../app/web-cited.js'
import { foldersOf } from '../../app/web-sessions.js'
import { connectHost, type HostConnectHandle } from '../../cli/host-connect.js'
import { placeFileForRecipient } from '../../connectors/slack/file-staging.js'
import { gateway } from '../../infra/config.js'
import { HostProtocolError } from '../../infra/host/errors.js'
import { LocalHost } from '../../infra/host/local-host.js'
import { hosts } from '../../infra/host/pool.js'
import { WsHost, WsHostHub } from '../../infra/host/ws-host.js'
import { saveWaiting } from '../../infra/web-files.js'
import { registry, threadRegistry, type SessionInfo } from '../../sessions/registry.js'
import { claudeEngine } from '../../sessions/engine-instances.js'
import type { ChatMessage } from '../../shared/chat-entry.js'
import { nowMs } from '../../shared/clock.js'
import { MAX_ATTACHMENT_BYTES } from '../../shared/constants.js'
import { LOCAL_HOST, MAX_CITED_BYTES, type HostName } from '../../shared/host-protocol.js'
import './arm-gate.js'

const REMOTE = 'mini-files' as HostName
const TOKEN = 'files-test-secret-token'
const TOKEN_ENV = 'HYDRA_HOST_TOKEN_MINI_FILES'
const DAEMON_ID = 'files-daemon-1'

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

async function setupPair() {
  const daemonState = tmpDir('files-daemon-')
  const farState = tmpDir('files-far-')
  mkdirSync(farState, { recursive: true, mode: 0o700 })
  const connected = deferred()
  const disconnected = deferred()
  const wsHost = new WsHost({ config: { name: REMOTE, tokenEnv: TOKEN_ENV }, daemonId: DAEMON_ID })
  const hub = new WsHostHub({
    server: { port: 0, hostname: '127.0.0.1' },
    hosts: [wsHost],
    stateDir: daemonState,
    daemonId: DAEMON_ID,
    resolveToken: env => (env === TOKEN_ENV ? TOKEN : undefined),
    onBridgeOpen: () => {},
    onHostConnected: () => connected.resolve(),
    onHostDisconnected: () => disconnected.resolve(),
    log: () => {},
  })
  hubs.push(hub)
  const localHost = new LocalHost({ stateDir: farState })
  const worker = connectHost({
    url: `ws://127.0.0.1:${hub.port}/ws`,
    host: REMOTE,
    stateDir: farState,
    tokenEnv: TOKEN_ENV,
    env: { [TOKEN_ENV]: TOKEN, PATH: process.env.PATH },
    localHost,
    statusTickMs: 60_000,
    log: () => {},
  })
  workers.push(worker)
  await connected.promise
  hosts.configure([wsHost])
  return { wsHost, hub, worker, farState, daemonState, disconnected: disconnected.promise }
}

function makeRemoteSession(threadId: string, overrides: Partial<SessionInfo> = {}): SessionInfo {
  const sessionId = `sess-${Math.random().toString(36).slice(2, 10)}`
  sids.push(sessionId)
  tids.push(threadId)
  const info: SessionInfo = {
    sessionId,
    tmuxName: `s-${sessionId.slice(-4)}`,
    host: REMOTE,
    threadId,
    topic: 'test',
    createdAt: nowMs(),
    lastActive: nowMs(),
    engine: 'claude',
    adapter: claudeEngine,
    listening: true,
    sessionType: 'thread_owner',
    sessionMetadata: { role: 'worker', tools: [], model: 'claude-sonnet-5-6[1m]', cwd: '/far/work', platform: 'discord' },
    ...overrides,
  }
  registry.set(sessionId, info)
  registry.setThread(threadId, sessionId)
  return info
}

afterEach(() => {
  hosts.configure([])
  for (const w of workers.splice(0)) w.stop()
  for (const h of hubs.splice(0)) h.stop()
  for (const sid of sids.splice(0)) registry.delete(sid)
  for (const tid of tids.splice(0)) {
    registry.deleteThread(tid)
    threadRegistry.delete(tid)
  }
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

describe('Step 6: per-file attachments, pull file, and remote cited preview', () => {
  // Guards: multi-file uploads totaling >36 MiB exceeding MAX_WS_PAYLOAD_BYTES and closing the WSS link.
  test('putFilesToHost transfers two 20 MiB files one-per-RPC without closing WSS', async () => {
    const { wsHost, farState } = await setupPair()
    let putCalls = 0
    const origPut = wsHost.put.bind(wsHost)
    wsHost.put = (req => {
      putCalls++
      if (req.kind === 'inbox_batch') expect(req.files.length).toBe(1)
      return origPut(req)
    }) as typeof wsHost.put

    const twentyMb = 20 * 1024 * 1024
    const a = new Uint8Array(twentyMb).fill(0x41)
    const b = new Uint8Array(twentyMb).fill(0x42)
    const paths = await putFilesToHost(wsHost, { mode: 'shared' }, [
      { name: 'one.bin', data: a },
      { name: 'two.bin', data: b },
    ])

    expect(putCalls).toBe(2)
    expect(wsHost.connected).toBe(true)
    expect(paths).toHaveLength(2)
    expect(paths[0]!.startsWith(join(farState, 'inbox') + '/')).toBe(true)
    expect(readFileSync(paths[0]!).length).toBe(twentyMb)
    expect(readFileSync(paths[1]!).length).toBe(twentyMb)
  })

  // Guards: Start-box uploads landing on hosts.local before hostForSpawn picks a remote host.
  test('Start-box spawn passes opts.attachments and stages onto the remote host chosen by placement', async () => {
    const { wsHost, farState } = await setupPair()
    const uploadId = saveWaiting('brief.txt', Buffer.from('hello remote'))
    let capturedPrompt = ''
    const launchSpy = spyOn(claudeEngine, 'launch').mockImplementation((async opts => {
      capturedPrompt = opts.prompt
      return {
        model: 'claude-sonnet-5-6[1m]',
        identity: { claudeSessionId: 'c-remote-1' },
      }
    }) as typeof claudeEngine.launch)
    const threadSpy = spyOn(gateway, 'createThread').mockImplementation((async () => ({ id: 'web-start-remote-1' })) as unknown as typeof gateway.createThread)
    const isThreadSpy = spyOn(gateway, 'isThreadId').mockReturnValue(true)
    const urlSpy = spyOn(gateway, 'getThreadUrl').mockResolvedValue('')
    const sendSpy = spyOn(gateway, 'send').mockResolvedValue({ id: 'm-1', channelId: 'web-start-remote-1' })
    const localPutSpy = spyOn(hosts.local, 'put')
    const localReadSpy = spyOn(hosts.local, 'reading').mockReturnValue({ freeRamMB: 100 })
    const remoteReadSpy = spyOn(wsHost, 'reading').mockReturnValue({ freeRamMB: 50_000 })
    try {
      const res = await runHomeSpawnAction('remote task', 'op-user', undefined, [uploadId])
      expect('threadId' in res).toBe(true)
      if ('threadId' in res) {
        tids.push(res.threadId)
        const sid = registry.getByThread(res.threadId)
        if (sid) sids.push(sid)
      }
      expect(localPutSpy).not.toHaveBeenCalled()
      expect(capturedPrompt).toContain(`[attachments: ${join(farState, 'inbox')}/`)
      expect(wsHost.connected).toBe(true)
    } finally {
      launchSpy.mockRestore()
      threadSpy.mockRestore()
      isThreadSpy.mockRestore()
      urlSpy.mockRestore()
      sendSpy.mockRestore()
      localPutSpy.mockRestore()
      localReadSpy.mockRestore()
      remoteReadSpy.mockRestore()
    }
  })

  // Guards: Start-box action itself never calls attachmentStore(undefined) before doSpawnSession.
  test('runHomeSpawnAction forwards waiting files via opts.attachments without local staging', async () => {
    const uploadId = saveWaiting('spec.md', Buffer.from('spec'))
    let gotOpts: Record<string, unknown> | undefined
    const spawnSpy = spyOn(lifecycle, 'doSpawnSession').mockImplementation((async (_t, _c, _m, opts) => {
      gotOpts = opts as Record<string, unknown>
      throw new Error('stop')
    }) as typeof lifecycle.doSpawnSession)
    const localPutSpy = spyOn(hosts.local, 'put')
    try {
      await runHomeSpawnAction('do work', 'op', undefined, [uploadId])
      expect(localPutSpy).not.toHaveBeenCalled()
      const atts = gotOpts?.attachments as Array<{ name: string; data: Uint8Array }> | undefined
      expect(atts).toHaveLength(1)
      expect(atts![0]!.name).toBe('spec.md')
      expect(Buffer.from(atts![0]!.data).toString('utf8')).toBe('spec')
    } finally {
      spawnSpy.mockRestore()
      localPutSpy.mockRestore()
    }
  })

  // Guards: pull({ kind: 'file' }) exposing <farStateDir>, following symlinks into state, hanging on non-files, or bypassing maxBytes.
  test('WsHost.pull file returns regular far files and refuses /dev/null, dirs, stateDir, symlinks to stateDir, relative paths, and oversized files', async () => {
    const { wsHost, farState } = await setupPair()
    const farWork = tmpDir('files-work-')
    const goodPath = join(farWork, 'report.txt')
    writeFileSync(goodPath, 'far-data')
    const bigPath = join(farWork, 'big.bin')
    writeFileSync(bigPath, Buffer.alloc(200))
    const secretPath = join(farState, '.env')
    writeFileSync(secretPath, 'TOKEN=secret')
    const linkToState = join(farWork, 'sneaky.env')
    symlinkSync(secretPath, linkToState)
    // Hardlink a separate file in farState so `secretPath` keeps nlink === 1 and exercises stateDir denial.
    const hardTarget = join(farState, 'hl-target.txt')
    writeFileSync(hardTarget, 'HL=1')
    const hardlinkToState = join(farWork, 'hardlink.txt')
    linkSync(hardTarget, hardlinkToState)

    const ok = await wsHost.pull({ kind: 'file', path: goodPath, maxBytes: 1024 })
    expect(ok.ok).toBe(true)
    if (ok.ok) {
      expect(ok.file.name).toBe('report.txt')
      expect(Buffer.from(ok.file.data).toString('utf8')).toBe('far-data')
    }

    for (const [label, path, maxBytes] of [
      ['dev-null', '/dev/null', 1024],
      ['dir', farWork, 1024],
      ['state-direct', secretPath, 1024],
      ['state-symlink', linkToState, 1024],
      ['state-hardlink', hardlinkToState, 1024],
      ['relative', 'report.txt', 1024],
      ['oversized', bigPath, 100],
    ] as const) {
      const res = await wsHost.pull({ kind: 'file', path, maxBytes })
      expect(res.ok, label).toBe(false)
      if ((label === 'state-direct' || label === 'state-symlink') && !res.ok) expect(res.reason).toContain('channel state')
      if (label === 'state-hardlink' && !res.ok) expect(res.reason).toContain('hardlinked')
    }
  })

  // Guards: unconfined remote session reply(files) trying to read far paths locally or leaking temp files after send.
  test('executeTool reply pulls unconfined remote files, deduplicates names, passes temp paths to gateway.send, and cleans up', async () => {
    await setupPair()
    const farA = tmpDir('far-a-')
    const farB = tmpDir('far-b-')
    const p1 = join(farA, 'report.txt')
    const p2 = join(farB, 'report.txt')
    writeFileSync(p1, 'from-a')
    writeFileSync(p2, 'from-b')
    const session = makeRemoteSession('web-reply-remote-1')

    const seenPaths: string[] = []
    const sendSpy = spyOn(gateway, 'send').mockImplementation((async (_chat, _text, opts) => {
      for (const f of opts?.files ?? []) {
        seenPaths.push(f)
        expect(f).not.toBe(p1)
        expect(f).not.toBe(p2)
      }
      expect(readFileSync(opts!.files![0]!, 'utf8')).toBe('from-a')
      expect(readFileSync(opts!.files![1]!, 'utf8')).toBe('from-b')
      return { id: 'msg-1', channelId: session.threadId }
    }) as typeof gateway.send)
    const isThreadSpy = spyOn(gateway, 'isThreadId').mockReturnValue(true)
    const existsSpy = spyOn(gateway, 'threadExists').mockResolvedValue(true)
    const postableSpy = spyOn(postable, 'assertPostable').mockResolvedValue(undefined)
    try {
      const out = await executeTool('reply', {
        chat_id: session.threadId,
        text: 'here are the files',
        files: [p1, p2],
        progress: null,
      }, session.sessionId)
      expect(out.isError, JSON.stringify(out)).toBeUndefined()
      expect(seenPaths).toHaveLength(2)
      expect(basename(seenPaths[0]!)).toBe('0-report.txt')
      expect(basename(seenPaths[1]!)).toBe('1-report.txt')
      for (const p of seenPaths) expect(existsSync(p)).toBe(false)

      // Empty path returns a clean data refusal instead of crossing WSS into HostProtocolError.
      const emptyErr = await executeTool('reply', {
        chat_id: session.threadId,
        text: 'bad',
        files: [''],
        progress: null,
      }, session.sessionId)
      expect(emptyErr.isError).toBe(true)
      expect(emptyErr.content[0]!.text).toContain('not an absolute path')
    } finally {
      sendSpy.mockRestore()
      isThreadSpy.mockRestore()
      existsSpy.mockRestore()
      postableSpy.mockRestore()
    }
  })

  // Guards: Slack downloaded files staying on daemon disk instead of staging to remote session's host inbox.
  test('placeFileForRecipient stages Slack files onto remote host for thread-bound and per-conversation sessions', async () => {
    const { wsHost, farState } = await setupPair()
    const viewSpy = spyOn(wsHost, 'view').mockReturnValue({ liveness: name => (name === 's-dead-conv' ? 'dead' : 'alive') })
    const dlDir = tmpDir('slack-dl-')
    const src = join(dlDir, 'F1-notes.txt')
    writeFileSync(src, 'slack-payload')
    try {
      const threadSess = makeRemoteSession('1234567890')
      const remotePath = await placeFileForRecipient(threadSess.threadId, undefined, src, 'notes.txt')
      expect(remotePath).toBeDefined()
      expect(remotePath!.startsWith(join(farState, 'inbox') + '/')).toBe(true)
      expect(readFileSync(remotePath!, 'utf8')).toBe('slack-payload')

      const convSess = makeRemoteSession('thread-slack-conv-1', { conversation: { specialist: 'ops', id: 'slack:C1:123.456' } })
      const convPath = await placeFileForRecipient('ops', undefined, src, 'notes.txt', convSess.conversation!.id)
      expect(convPath).toBeDefined()
      expect(convPath!.startsWith(join(farState, 'inbox') + '/')).toBe(true)
      expect(readFileSync(convPath!, 'utf8')).toBe('slack-payload')

      const localTid = '1234567891'
      tids.push(localTid)
      const localSid = 'sess-local-1'
      sids.push(localSid)
      registry.set(localSid, { ...threadSess, sessionId: localSid, threadId: localTid, host: LOCAL_HOST })
      registry.setThread(localTid, localSid)
      expect(await placeFileForRecipient(localTid, undefined, src, 'notes.txt')).toBeUndefined()

      // Dead predecessor record on remote host (distinct tmuxName so name-collision guard is not what hides it) must not hijack staging.
      const deadSid = 'sess-dead-conv'
      sids.push(deadSid)
      registry.set(deadSid, { ...threadSess, sessionId: deadSid, tmuxName: 's-dead-conv', threadId: '1234567892', host: REMOTE, deadAt: 1, conversation: { specialist: 'ops', id: 'slack:C1:999.000' } })
      expect(await placeFileForRecipient('ops', undefined, src, 'notes.txt', 'slack:C1:999.000')).toBeUndefined()
    } finally {
      viewSpy.mockRestore()
    }
  })

  // Guards: partial remote shared failure hiding already-saved files, or Start-box upload failure leaking a newly created thread.
  test('putFilesToHost reports partial saves and failed Start-box upload discards the created thread', async () => {
    const partialHost = {
      put: (() => {
        let n = 0
        return async () => (++n === 1 ? { ok: true as const, paths: ['/far/inbox/1.txt'] } : { ok: false as const, reason: 'disk full' })
      })(),
    } as unknown as WsHost
    await expect(putFilesToHost(partialHost, { mode: 'shared' }, [
      { name: '1.txt', data: new Uint8Array([1]) },
      { name: '2.txt', data: new Uint8Array([2]) },
    ])).rejects.toThrow('1 of 2 already saved: /far/inbox/1.txt')

    const { wsHost } = await setupPair()
    const uploadId = saveWaiting('fail.txt', Buffer.from('x'))
    const deleted: string[] = []
    const threadSpy = spyOn(gateway, 'createThread').mockImplementation((async () => ({ id: 'web-start-fail-1' })) as unknown as typeof gateway.createThread)
    const delThreadSpy = spyOn(gateway, 'deleteThread').mockImplementation(async id => { deleted.push(id) })
    const isThreadSpy = spyOn(gateway, 'isThreadId').mockReturnValue(true)
    const sendSpy = spyOn(gateway, 'send').mockResolvedValue({ id: 'm-f', channelId: 'web-start-fail-1' })
    const localReadSpy = spyOn(hosts.local, 'reading').mockReturnValue({ freeRamMB: 100 })
    const remoteReadSpy = spyOn(wsHost, 'reading').mockReturnValue({ freeRamMB: 50_000 })
    const putSpy = spyOn(wsHost, 'put').mockResolvedValue({ ok: false, reason: 'upload failed' })
    const worktreeSpy = spyOn(wsHost, 'worktree')
    try {
      const res = await runHomeSpawnAction('worktree:hydra fail task', 'op-user', undefined, [uploadId])
      expect('error' in res).toBe(true)
      expect(deleted).toEqual(['web-start-fail-1'])
      expect(worktreeSpy).not.toHaveBeenCalled()
    } finally {
      threadSpy.mockRestore()
      delThreadSpy.mockRestore()
      isThreadSpy.mockRestore()
      sendSpy.mockRestore()
      localReadSpy.mockRestore()
      remoteReadSpy.mockRestore()
      putSpy.mockRestore()
      worktreeSpy.mockRestore()
    }
  })

  // Guards: short/mismatched cited_resolve array turning undefined !== null into a cached openable citation.
  test('WsHost.pull throws HostProtocolError when cited_resolve length mismatches request paths', async () => {
    const { wsHost } = await setupPair()
    const callSpy = spyOn(wsHost as unknown as { call: () => Promise<unknown> }, 'call').mockResolvedValue({ ok: true, resolved: [] })
    try {
      await expect(wsHost.pull({ kind: 'cited_resolve', folders: { worktrees: ['/w'], launches: [] }, paths: ['a.ts'] }))
        .rejects.toBeInstanceOf(HostProtocolError)
    } finally {
      callSpy.mockRestore()
    }
  })

  // Guards: a host answering with more bytes than were asked for, or than Preview shows.
  test('WsHost.pull refuses a file or a cited text over its byte cap', async () => {
    const { wsHost } = await setupPair()
    const callSpy = spyOn(wsHost as unknown as { call: () => Promise<unknown> }, 'call')
    const file = (bytes: number, maxBytes: number) => {
      callSpy.mockResolvedValue({ ok: true, file: { name: 'a', data: new Uint8Array(bytes) } })
      return wsHost.pull({ kind: 'file', path: '/a', maxBytes }).catch(e => e)
    }
    const cited = (text: string) => {
      callSpy.mockResolvedValue({ ok: true, name: 'a', text, path: '/a' })
      return wsHost.pull({ kind: 'cited_read', folders: { worktrees: ['/w'], launches: [] }, path: 'a' }).catch(e => e)
    }
    try {
      expect(await file(10, 10)).toMatchObject({ ok: true })
      expect(await file(11, 10)).toBeInstanceOf(HostProtocolError)
      expect(await file(MAX_ATTACHMENT_BYTES + 1, MAX_ATTACHMENT_BYTES * 2)).toBeInstanceOf(HostProtocolError)
      expect(await cited('x'.repeat(MAX_CITED_BYTES))).toMatchObject({ ok: true })
      expect(await cited('é'.repeat(MAX_CITED_BYTES / 2 + 1))).toBeInstanceOf(HostProtocolError)   // bytes, not characters
    } finally { callSpy.mockRestore() }
  })

  // Guards: a file a session received being refused when it sends it on, and the staged copies of another session's send leaving the host.
  test('a received inbox file can be pulled; a staged send and the rest of the state dir cannot', async () => {
    const state = tmpDir('files-inbox-')
    const pull = (path: string) => new LocalHost({ stateDir: state }).pull({ kind: 'file', path: join(state, path), maxBytes: 1024 })
    for (const path of ['inbox/received.txt', 'inbox/confined-send-notes', 'inbox/confined-send-123/x.txt', 'inbox/sub/confined-send-123/x.txt', '.env', 'hydra.toml', 'handoffs/letter.md', 'inbox-2/x.txt']) {
      mkdirSync(join(state, path, '..'), { recursive: true })
      writeFileSync(join(state, path), 'x')
      expect([path, (await pull(path)).ok]).toEqual([path, path === 'inbox/received.txt' || path === 'inbox/confined-send-notes'])
    }
    symlinkSync(join(state, '.env'), join(state, 'inbox', 'link.txt'))
    expect((await pull('inbox/link.txt')).ok).toBe(false)
  })

  // Guards: foldersOf dropping remote folders or checking remote paths with local existsSync, and citedReader caching offline failures.
  test('foldersOf preserves remote folders verbatim and citedReader heals after an unreachable host reconnects', async () => {
    const { wsHost, worker, disconnected } = await setupPair()
    const existingLocal = tmpDir('local-exists-')
    const missingLocal = join(existingLocal, 'does-not-exist')
    const remotePath = '/nonexistent/on/daemon/remote-repo'

    const tid = 'web-folders-mix'
    makeRemoteSession(tid, {
      worktree: { repo: '/r', path: remotePath, branch: 'wt/a' },
      launchCwd: '/also/remote',
    })
    const localSid = 'sess-mix-local'
    sids.push(localSid)
    registry.set(localSid, {
      sessionId: localSid,
      tmuxName: 'mix-l',
      host: LOCAL_HOST,
      threadId: tid,
      topic: 'local',
      createdAt: 1,
      lastActive: 1,
      engine: 'claude',
      adapter: claudeEngine,
      listening: true,
      sessionType: 'thread_owner',
      worktree: { repo: '/r', path: existingLocal, branch: 'wt/l' },
      launchCwd: missingLocal,
    })

    const groups = foldersOf(tid)
    expect(groups).toEqual([
      { host: REMOTE, folders: { worktrees: [remotePath], launches: ['/also/remote'] } },
      { host: LOCAL_HOST, folders: { worktrees: [existingLocal], launches: [] } },
    ])

    // Disconnect remote host: citedReader.list must not throw or cache a negative result.
    const farWork = tmpDir('far-cited-off-')
    const citedFolders = { worktrees: [farWork], launches: [] }
    const msg: ChatMessage = { id: 'm1', at: '2026-01-01T00:00:00Z', from: { who: 'session' }, text: 'See `a.ts`', files: [] }
    let activeHost = wsHost
    const reader = citedReader({
      messages: () => [msg],
      folders: () => [{ host: REMOTE, folders: citedFolders }],
      hostFor: () => activeHost,
      localHostName: LOCAL_HOST,
    })
    worker.stop()
    await disconnected
    expect(await reader.list(tid, 1_000)).toEqual({ open: { m1: [] } })
    expect(await reader.file(tid, 'm1', 0, true)).toEqual({ refused: 'host is unreachable' })

    // Re-running on the same reader within KEPT_MS proves the earlier offline miss was not cached.
    let calledAfterReconnect = 0
    activeHost = {
      ...wsHost,
      pull: async (req: Parameters<typeof wsHost.pull>[0]) => {
        if (req.kind === 'cited_resolve') {
          calledAfterReconnect++
          return { ok: true as const, resolved: [join(farWork, 'a.ts')] }
        }
        return { ok: true as const, name: 'repo/a.ts', text: 'ok', path: join(farWork, 'a.ts') }
      },
    } as typeof wsHost
    expect(await reader.list(tid, 1_500)).toEqual({ open: { m1: ['a.ts'] } })
    expect(calledAfterReconnect).toBe(1)
  })
})
