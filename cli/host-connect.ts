// `hydra host connect`: far-side worker connecting outbound to the daemon's WSS hub (`WsHostHub`, infra/host/ws-host.ts).
// Must NOT import infra/config.ts so it runs on remote machines without Discord/Slack gateway tokens.
// Takes the host bearer token, and every other hydra token variable, out of `process.env` before instantiating `LocalHost` or accepting local bridge sockets.

import { chmodSync, existsSync, lstatSync, mkdirSync, unlinkSync, watch, type FSWatcher } from 'fs'
import { createServer, type Server, type Socket } from 'net'
import { homedir, hostname } from 'os'
import { join } from 'path'
import { hasOwnClaudeAuth, hasOwnClaudeFallback } from '../infra/claude-signin.js'
import { sourceEnvFiles } from '../infra/env-files.js'
import { LocalHost } from '../infra/host/local-host.js'
import { readWindowActivities } from '../infra/host/remote-claude-status.js'
import { TranscriptMirror } from '../infra/host/transcript-mirror.js'
import { trimSpawnLogsInDir } from '../infra/log-trim.js'
import { syncMods } from '../infra/mods.js'
import { handoffsDirOf } from '../infra/state-dir.js'
import { claudeConfigDir } from '../shared/constants.js'
import { HOST_NAME_RE, LOCAL_HOST } from '../shared/host-protocol.js'
import {
  MAX_RPC_REASSEMBLED_BYTES, RpcChunkAssembler, WIRE_VERSION, WS_CLOSE_CODE, decodeRpcRequest, encodeFrame, encodeRpcFrames, encodeRpcValue, parseDaemonFrame, snapshotToWire,
  type DaemonToHostFrame, type HostIdentity, type HostToDaemonFrame, type TranscriptCursor, type WireArgs, type WireOp, type WireValue,
} from '../shared/host-wire.js'
import { captureSpawnVars, defaultHostTokenEnv, ENV_NAME_RE, registerSpawnVars, spawnVarRefusal } from '../shared/spawn-env.js'

const INITIAL_BACKOFF_MS = 1_000
const MAX_BACKOFF_MS = 30_000
/** How long a connection must last before the next reconnect starts from the initial backoff again. */
const STABLE_RESET_MS = 30_000
const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(['127.0.0.1', 'localhost', '::1', '[::1]'])
const STATUS_DEBOUNCE_MS = 500
const ACTIVITY_TICK_MS = 15_000
const STATUS_TICK_MS = 60_000
const TRIM_TICK_MS = 5 * 60_000
const TERMINAL_CLOSE_CODES: ReadonlySet<number> = new Set([WS_CLOSE_CODE.UNAUTHORIZED, WS_CLOSE_CODE.IDENTITY_MISMATCH])

export type HostConnectOptions = {
  url: string
  host: string
  stateDir: string
  tokenEnv: string
  /** Allow plaintext `ws://` to a host other than this machine: the bearer token and every session's traffic cross the network unencrypted. */
  allowInsecureWs?: boolean
  spawnCwd?: string
  claudeConfigDir?: string
  env?: NodeJS.ProcessEnv
  localHost?: LocalHost
  log?: (line: string) => void
  onFatal?: (code: number) => void
  onStateChange?: (state: 'connected' | 'disconnected' | 'terminal', detail?: string) => void
  initialBackoffMs?: number
  maxBackoffMs?: number
  stableResetMs?: number
  statusDebounceMs?: number
  activityTickMs?: number
  statusTickMs?: number
  trimTickMs?: number
  transcriptDebounceMs?: number
  transcriptPollMs?: number
}

export type HostConnectHandle = {
  stop: () => void
  readonly localBridgeSock: string | undefined
}

type RpcHandlers = { [K in WireOp]: (args: WireArgs[K]) => Promise<WireValue[K]> }

const vitalsToWire = (snap: Parameters<typeof snapshotToWire>[0], identity: HostIdentity) =>
  snapshotToWire({ ...snap, claudeStatus: undefined }, identity)

/** Counts what makes a status read already under way out of date: see `superseding`. */
type StatusEpoch = { n: number }

/**
 * Runs an op whose answer tells the daemon more than a status read that began before the op ended. Counted on both sides of it, so a
 * read that began before or during the op is dropped rather than pushed after the answer.
 */
async function superseding<T>(epoch: StatusEpoch, act: () => Promise<T>): Promise<T> {
  epoch.n++
  try { return await act() } finally { epoch.n++ }
}

function makeHandlers(host: LocalHost, identity: HostIdentity, mirrorRef: { current: TranscriptMirror | undefined }, epoch: StatusEpoch): RpcHandlers {
  return {
    // Vitals-only RPC: never echo LocalHost's carried-over claudeStatus onto the wire (receiver merges its own cache).
    snapshot: () => superseding(epoch, async () => vitalsToWire(await host.snapshot(), identity)),
    start: args => superseding(epoch, () => host.start(args)),
    launch: async args => {
      const res = await superseding(epoch, () => host.launch(args))
      return res.ok ? res : { ...res, reason: redactSecrets(res.reason, secretsForLaunch(args)) }
    },
    stop: async args => {
      mirrorRef.current?.flushForTmux(args.tmuxName, { record: false })
      const outcome = await superseding(epoch, () => host.stop(args.tmuxName))
      mirrorRef.current?.flushForTmux(args.tmuxName, { record: false })
      if (outcome === 'stopped') mirrorRef.current?.forgetTmux(args.tmuxName)
      return outcome
    },
    clean_launch_files: async args => { await host.cleanLaunchFiles(args); return null },
    screen: args => host.screen(args.target, args.opts),
    interact: async args => { await host.interact(args.target, args.action); return null },
    worktree: args => host.worktree(args),
    put: args => host.put(args),
    pull: args => host.pull(args),
    task: args => host.runTask(args),
  }
}

function ensureStateDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  chmodSync(dir, 0o700)
}

function redactSecrets(text: string, secrets: ReadonlyArray<{ value: string | undefined; label: string }>): string {
  let out = text
  for (const s of secrets) {
    if (s.value) out = out.split(s.value).join(s.label)
  }
  return out
}

const MIN_PROMPT_REDACT_LEN = 16

/** Long prompt first so a prompt containing a token is redacted whole instead of leaving surrounding words. */
function secretsForLaunch(args: WireArgs['launch']): Array<{ value: string | undefined; label: string }> {
  const prompt = args.mode.kind === 'resume' ? undefined : args.mode.prompt
  return [
    { value: prompt && prompt.length >= MIN_PROMPT_REDACT_LEN ? prompt : undefined, label: '<redacted>' },
    { value: args.sessionToken, label: '<redacted>' },
    { value: args.fallbackOAuthToken, label: '<redacted>' },
  ]
}

function secretsForRequest(request: Extract<ReturnType<typeof decodeRpcRequest>, { ok: true }>['request']): Array<{ value: string | undefined; label: string }> {
  if (request.op === 'start') return [{ value: request.args.command, label: '<launch command>' }]
  if (request.op === 'launch') return secretsForLaunch(request.args)
  return []
}

/** Owns the far host's `0700` Unix bridge socket listener and inode-guarded teardown. */
export class LocalBridgeMux {
  private server: Server | undefined
  private sockPath: string | undefined
  private sockIno: number | undefined
  private nextConnId = 1
  private readonly sockets = new Map<number, Socket>()

  constructor(private readonly stateDir: string, private readonly log: (line: string) => void) {}

  get path(): string | undefined { return this.sockPath }

  listen(
    daemonId: string,
    active: () => boolean,
    sendFrame: (frame: HostToDaemonFrame) => boolean,
    onListening: () => void,
    onListenError: (err: Error) => void,
  ): void {
    this.teardown()
    ensureStateDir(this.stateDir)
    const sockPath = join(this.stateDir, `bridge-${daemonId}.sock`)
    try { unlinkSync(sockPath) } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
    }
    const server = createServer((socket: Socket) => {
      if (!active()) { try { socket.destroy() } catch {} return }
      const connId = this.nextConnId++
      this.sockets.set(connId, socket)
      sendFrame({ v: WIRE_VERSION, type: 'bridge_open', connId })
      let buf = ''
      let closed = false
      const closeOnce = (reason?: string) => {
        if (closed) return
        closed = true
        if (this.sockets.get(connId) === socket) this.sockets.delete(connId)
        sendFrame({ v: WIRE_VERSION, type: 'bridge_close', connId, ...(reason !== undefined && { reason }) })
      }
      socket.setEncoding('utf8')
      socket.on('data', (chunk: string | Buffer) => {
        buf += chunk.toString()
        let nl: number
        while ((nl = buf.indexOf('\n')) !== -1) {
          const line = buf.slice(0, nl).replace(/\r$/, '')
          buf = buf.slice(nl + 1)
          if (line.length > 0) sendFrame({ v: WIRE_VERSION, type: 'bridge_msg', connId, line })
        }
      })
      socket.on('end', () => closeOnce('end'))
      socket.on('error', err => closeOnce(err.message))
      socket.on('close', () => closeOnce('close'))
    })
    server.on('error', err => {
      this.log(`hydra host connect: bridge listener error: ${err.message}\n`)
      onListenError(err)
    })
    server.listen(sockPath, () => {
      if (this.server !== server) return
      try {
        this.sockIno = lstatSync(sockPath).ino
        chmodSync(sockPath, 0o700)
      } catch (err) {
        this.teardown()   // now, not when the link's close comes round: it may be listening with open permissions
        onListenError(err instanceof Error ? err : new Error(String(err)))
        return
      }
      onListening()
    })
    this.server = server
    this.sockPath = sockPath
  }

  write(connId: number, line: string): void {
    const local = this.sockets.get(connId)
    if (local && !local.destroyed && !local.writableEnded) local.write(line + '\n')
  }

  close(connId: number): void {
    const local = this.sockets.get(connId)
    if (!local) return
    this.sockets.delete(connId)
    try { local.destroy() } catch {}
  }

  teardown(): void {
    for (const sock of [...this.sockets.values()]) {
      try { sock.destroy() } catch {}
    }
    this.sockets.clear()
    if (this.server) {
      try { this.server.close() } catch {}
      this.server = undefined
    }
    if (this.sockPath) {
      try {
        if (this.sockIno !== undefined && lstatSync(this.sockPath).ino === this.sockIno) unlinkSync(this.sockPath)
      } catch {}
      this.sockPath = undefined
      this.sockIno = undefined
    }
  }
}

async function runRpcFrame(
  handlers: RpcHandlers,
  id: string,
  op: WireOp,
  args: unknown,
  sendRaw: (encoded: string) => boolean,
): Promise<void> {
  const decoded = decodeRpcRequest(op, args)
  if (!decoded.ok) {
    sendRaw(encodeFrame({ v: WIRE_VERSION, type: 'rpc_res', id, ok: false, error: decoded.reason, kind: 'protocol' }))
    return
  }
  const { request } = decoded
  const secrets = secretsForRequest(request)
  try {
    const value = await (handlers[op] as (a: typeof request.args) => Promise<WireValue[WireOp]>)(request.args)
    const requestKind = (request.args as { kind?: string }).kind
    const encoded = encodeFrame({ v: WIRE_VERSION, type: 'rpc_res', id, ok: true, value: encodeRpcValue(op, value, requestKind) })
    const bytes = Buffer.byteLength(encoded, 'utf8')
    if (bytes > MAX_RPC_REASSEMBLED_BYTES) {
      sendRaw(encodeFrame({ v: WIRE_VERSION, type: 'rpc_res', id, ok: false, error: `response payload (${bytes} bytes) exceeds ${MAX_RPC_REASSEMBLED_BYTES}-byte limit`, kind: 'protocol' }))
      return
    }
    for (const f of encodeRpcFrames(id, encoded)) {
      if (!sendRaw(f)) break
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    sendRaw(encodeFrame({ v: WIRE_VERSION, type: 'rpc_res', id, ok: false, error: redactSecrets(msg, secrets), kind: 'protocol' }))
  }
}

type DispatchContext = {
  mux: LocalBridgeMux
  chunks: RpcChunkAssembler
  handlers: RpcHandlers
  isActive: () => boolean
  sendRaw: (encoded: string) => boolean
  onConnected: (daemonId: string, transcriptOffsets?: Record<string, TranscriptCursor>) => void
  closeProtocol: (reason: string) => void
  log: (line: string) => void
}

function dispatchDaemonFrame(frame: DaemonToHostFrame, ctx: DispatchContext): void {
  switch (frame.type) {
    case 'hello_ack':
      try {
        ctx.mux.listen(
          frame.daemonId,
          ctx.isActive,
          f => ctx.sendRaw(encodeFrame(f)),
          () => ctx.onConnected(frame.daemonId, frame.transcriptOffsets),
          () => ctx.closeProtocol('bridge socket failed'),
        )
      } catch (err) {
        ctx.log(`hydra host connect: failed to open local bridge socket: ${err instanceof Error ? err.message : String(err)}\n`)
        ctx.closeProtocol('bridge socket failed')
      }
      break
    case 'rpc_req':
      void runRpcFrame(ctx.handlers, frame.id, frame.op, frame.args, ctx.sendRaw)
      break
    case 'rpc_chunk': {
      const pushed = ctx.chunks.push(frame)
      if (!pushed.ok) { ctx.log(`hydra host connect: invalid chunk (${pushed.reason})\n`); ctx.closeProtocol(pushed.reason.slice(0, 120)); break }
      if (pushed.raw === undefined) break
      const parsed = parseDaemonFrame(pushed.raw)
      if (!parsed.ok || parsed.frame.type !== 'rpc_req') {
        const why = parsed.ok ? `chunked frame type ${parsed.frame.type} is not rpc_req` : parsed.reason
        ctx.log(`hydra host connect: ${why}\n`); ctx.closeProtocol(why.slice(0, 120)); break
      }
      void runRpcFrame(ctx.handlers, parsed.frame.id, parsed.frame.op, parsed.frame.args, ctx.sendRaw)
      break
    }
    case 'bridge_msg': ctx.mux.write(frame.connId, frame.line); break
    case 'bridge_close': ctx.mux.close(frame.connId); break
    case 'ping': ctx.sendRaw(encodeFrame({ v: WIRE_VERSION, type: 'pong', seq: frame.seq })); break
    case 'pong': break
  }
}

/** Takes the bearer token, and every other hydra token variable, out of `env`. */
function takeToken(tokenEnv: string, env: NodeJS.ProcessEnv): string | undefined {
  const token = env[tokenEnv]
  // Registered, not just deleted: tmuxNewSession() then also sweeps the name from a tmux server that was already running.
  registerSpawnVars([tokenEnv], env)
  captureSpawnVars(env)
  return token
}

function validateConnectOpts(opts: HostConnectOptions, token: string | undefined): void {
  const unfit = spawnVarRefusal(opts.tokenEnv)
  if (unfit) throw new Error(`host token env ${opts.tokenEnv} ${unfit}`)
  if (!token || token.trim() === '') throw new Error(`host token env ${opts.tokenEnv} is missing or empty`)
  if (!HOST_NAME_RE.test(opts.host) || opts.host === LOCAL_HOST) throw new Error(`invalid remote host name "${opts.host}"`)
  let parsedUrl: URL
  try { parsedUrl = new URL(opts.url) } catch { throw new Error(`invalid WebSocket URL "${opts.url}"`) }
  if (parsedUrl.protocol !== 'wss:' && parsedUrl.protocol !== 'ws:') {
    throw new Error(`WebSocket URL must use wss:// or ws://, got "${parsedUrl.protocol}"`)
  }
  if (parsedUrl.protocol === 'ws:' && !LOOPBACK_HOSTS.has(parsedUrl.hostname) && !opts.allowInsecureWs) {
    throw new Error(`refusing plaintext ws:// to ${parsedUrl.hostname}: it would send the host token unencrypted. Use wss://, or pass --allow-insecure-ws on a network you trust`)
  }
}

/**
 * Starts the outbound WSS worker loop against `opts.url`.
 * With no `opts.env` (the CLI), fills variables `process.env` leaves unset or blank from `<stateDir>/.env` first, so this machine's tokens and API key can live there.
 * Throws synchronously, with no token taken out of the environment, if an option is refused or `opts.tokenEnv` is missing/empty (fails closed).
 * Takes every token variable out of the environment BEFORE creating `LocalHost` or listeners (`takeToken`).
 */
export function connectHost(opts: HostConnectOptions): HostConnectHandle {
  if (!opts.env) sourceEnvFiles([join(opts.stateDir, '.env')])
  const env = opts.env ?? process.env
  validateConnectOpts(opts, env[opts.tokenEnv])
  const token = takeToken(opts.tokenEnv, env)

  ensureStateDir(opts.stateDir)
  ensureStateDir(handoffsDirOf(opts.stateDir))
  // Set HYDRA_STATE_DIR only after the bearer token has been removed from env, for child processes spawned on the far host.
  env.HYDRA_STATE_DIR = opts.stateDir
  const log = opts.log ?? (line => process.stderr.write(line))
  const hydraDir = join(import.meta.dir, '..')
  try {
    if (existsSync(join(hydraDir, 'mod'))) syncMods(hydraDir, opts.stateDir)
  } catch (err) {
    log(`hydra host connect: mods sync skipped (non-fatal): ${err instanceof Error ? err.message : String(err)}\n`)
  }
  const configDir = opts.claudeConfigDir ?? claudeConfigDir()
  const mux = new LocalBridgeMux(opts.stateDir, log)
  const localHost = opts.localHost ?? new LocalHost({
    stateDir: opts.stateDir,
    spawnCwd: opts.spawnCwd,
    claudeConfigDir: () => configDir,
    bridgeEndpoint: () => mux.path,
    writable: true,
  })
  const identity: HostIdentity = {
    hostname: hostname(),
    stateDir: opts.stateDir,
    ...(opts.spawnCwd && { spawnCwd: opts.spawnCwd }),
    claudeConfigDir: configDir,
    platform: process.platform,
    hasOwnAuth: hasOwnClaudeAuth(env),
    hasOwnFallback: hasOwnClaudeFallback(),
  }
  const mirrorRef: { current: TranscriptMirror | undefined } = { current: undefined }
  const statusEpoch: StatusEpoch = { n: 0 }
  const handlers = makeHandlers(localHost, identity, mirrorRef, statusEpoch)
  const initialBackoff = opts.initialBackoffMs ?? INITIAL_BACKOFF_MS
  const maxBackoff = opts.maxBackoffMs ?? MAX_BACKOFF_MS
  const stableResetMs = opts.stableResetMs ?? STABLE_RESET_MS
  const statusDebounceMs = opts.statusDebounceMs ?? STATUS_DEBOUNCE_MS
  const activityTickMs = opts.activityTickMs ?? ACTIVITY_TICK_MS
  const statusTickMs = opts.statusTickMs ?? STATUS_TICK_MS
  const trimTickMs = opts.trimTickMs ?? TRIM_TICK_MS
  const transcriptDebounceMs = opts.transcriptDebounceMs
  const transcriptPollMs = opts.transcriptPollMs
  const spawnLogsDir = join(opts.stateDir, 'spawn-logs')
  const sessionsDir = join(configDir, 'sessions')

  let stopped = false
  let backoff = initialBackoff
  let reconnectTimer: ReturnType<typeof setTimeout> | undefined
  let stableTimer: ReturnType<typeof setTimeout> | undefined
  let ws: WebSocket | undefined
  let cleanupStatusPush: (() => void) | undefined

  const sendRaw = (sock: WebSocket, encoded: string): boolean => {
    if (sock.readyState !== WebSocket.OPEN) return false
    try {
      sock.send(encoded)
      return true
    } catch (err) {
      log(`hydra host connect: send failed: ${err instanceof Error ? err.message : String(err)}\n`)
      try { sock.close(WS_CLOSE_CODE.PROTOCOL_ERROR, 'send failed') } catch {}
      return false
    }
  }

  const scheduleReconnect = (): void => {
    if (stopped) return
    const wait = backoff
    backoff = Math.min(backoff * 2, maxBackoff)
    reconnectTimer = setTimeout(() => { reconnectTimer = undefined; dial() }, wait)
    reconnectTimer.unref()
  }

  // Backoff resets only once a connection lasts: two workers with one host name supersede each other (4009) right after each hello_ack, and a
  // reset on the ack would have them trade places every second.
  const noteConnected = (): void => {
    clearTimeout(stableTimer)
    stableTimer = setTimeout(() => { backoff = initialBackoff }, stableResetMs)
    stableTimer.unref()
  }

  const dial = (): void => {
    if (stopped) return
    // Bun's WebSocket accepts custom upgrade headers via the second argument.
    const socket = new WebSocket(opts.url, {
      headers: { 'X-Hydra-Host': opts.host, Authorization: `Bearer ${token}` },
    } as unknown as string[])
    ws = socket
    const isActive = () => ws === socket && socket.readyState === WebSocket.OPEN && !stopped
    const send = (encoded: string) => sendRaw(socket, encoded)
    const chunks = new RpcChunkAssembler()

    socket.addEventListener('open', () => {
      if (ws !== socket || stopped) { try { socket.close() } catch {} return }
      void localHost.snapshot().then(
        snap => {
          if (ws !== socket || stopped) return
          // Initial hello sends pure machine vitals; startStatusPush immediately sends collected claudeStatus.
          send(encodeFrame({ v: WIRE_VERSION, type: 'hello', identity, snapshot: vitalsToWire(snap, identity) }))
        },
        err => {
          log(`hydra host connect: initial snapshot failed: ${err instanceof Error ? err.message : String(err)}\n`)
          try { socket.close(WS_CLOSE_CODE.PROTOCOL_ERROR, 'snapshot failed') } catch {}
        },
      )
    })

    const startStatusPush = (initialTranscriptOffsets?: Record<string, TranscriptCursor>): void => {
      cleanupStatusPush?.()
      let running = false
      let needStatus = false
      let needActivity = false
      let activitySeq = 0
      let lastPushedRoots = new Set<string>()
      const lastActivities = new Map<string, number>()
      let debounceTimer: ReturnType<typeof setTimeout> | undefined
      let watcher: FSWatcher | undefined

      const runStatus = async (): Promise<boolean> => {
        try {
          const epoch = statusEpoch.n
          const snap = await localHost.statusSnapshot(lastActivities)
          if (!isActive()) return false
          if (epoch !== statusEpoch.n) { needStatus = true; return false }
          if (snap.roots) {
            lastPushedRoots = new Set(snap.roots.keys())
            lastActivities.clear()
            if (snap.claudeStatus) {
              for (const [name, st] of Object.entries(snap.claudeStatus)) {
                if (lastPushedRoots.has(name) && st.windowActivitySec !== undefined) lastActivities.set(name, st.windowActivitySec)
              }
            }
            mirror.flushAll()
            localHost.pruneAbsentHydraSessions(lastPushedRoots)
          }
          send(encodeFrame({ v: WIRE_VERSION, type: 'push_status', snapshot: snapshotToWire(snap, identity) }))
          return snap.roots !== undefined
        } catch (err) {
          log(`hydra host connect: push_status failed: ${err instanceof Error ? err.message : String(err)}\n`)
          return false
        }
      }

      const runActivity = async (): Promise<void> => {
        try {
          const activities = await readWindowActivities()
          if (!activities || !isActive()) return
          const delta: Record<string, number> = {}
          for (const [name, sec] of activities) {
            if (!lastPushedRoots.has(name)) continue
            if (lastActivities.get(name) !== sec) {
              delta[name] = sec
              lastActivities.set(name, sec)
            }
          }
          if (Object.keys(delta).length > 0) {
            send(encodeFrame({ v: WIRE_VERSION, type: 'push_activity', seq: ++activitySeq, activities: delta }))
          }
        } catch {}
      }

      // Single-flight coalesced pump: statusSnapshot supersedes activity; prevents queue pile-up during tmux stalls.
      const pump = (): void => {
        if (running || !isActive()) return
        running = true
        const doStatus = needStatus
        needStatus = false
        if (!doStatus) needActivity = false
        void (doStatus ? runStatus() : runActivity().then(() => false)).then(statusOk => {
          if (doStatus && statusOk) needActivity = false
        }).finally(() => {
          running = false
          if (isActive() && (needStatus || needActivity)) pump()
        })
      }

      const requestStatus = (): void => { needStatus = true; pump() }
      const requestActivity = (): void => { needActivity = true; pump() }

      const scheduleDebouncedPush = (): void => {
        if (debounceTimer !== undefined) clearTimeout(debounceTimer)
        debounceTimer = setTimeout(() => { debounceTimer = undefined; requestStatus() }, statusDebounceMs)
        debounceTimer.unref()
      }

      const ensureWatcher = (): void => {
        if (watcher) return
        try {
          if (existsSync(sessionsDir)) {
            watcher = watch(sessionsDir, () => scheduleDebouncedPush())
            watcher.on('error', () => { try { watcher?.close() } catch {}; watcher = undefined })
          }
        } catch {}
      }

      ensureWatcher()
      requestStatus()

      const activityTimer = setInterval(requestActivity, activityTickMs)
      activityTimer.unref()

      const tickTimer = setInterval(() => {
        ensureWatcher()
        requestStatus()
      }, statusTickMs)
      tickTimer.unref()

      const trimTimer = setInterval(() => {
        trimSpawnLogsInDir(spawnLogsDir)
      }, trimTickMs)
      trimTimer.unref()

      const mirror = new TranscriptMirror({
        claudeConfigDir: configDir,
        tmuxNames: () => localHost.hydraTmuxNames(),
        ownsTranscriptId: id => localHost.ownsTranscriptId(id),
        onConversation: (tmuxName, id) => localHost.recordHydraSession(tmuxName, id),
        send: payload => send(encodeFrame({ v: WIRE_VERSION, type: 'push_transcript', ...payload })),
        ...(transcriptDebounceMs !== undefined && { debounceMs: transcriptDebounceMs }),
        ...(transcriptPollMs !== undefined && { pollMs: transcriptPollMs }),
        log,
      })
      mirrorRef.current = mirror
      mirror.start(initialTranscriptOffsets)

      cleanupStatusPush = () => {
        if (mirrorRef.current === mirror) mirrorRef.current = undefined
        mirror.stop()
        if (debounceTimer !== undefined) { clearTimeout(debounceTimer); debounceTimer = undefined }
        clearInterval(activityTimer)
        clearInterval(tickTimer)
        clearInterval(trimTimer)
        if (watcher) { try { watcher.close() } catch {}; watcher = undefined }
      }
    }

    socket.addEventListener('message', event => {
      if (ws !== socket || stopped) return
      if (typeof event.data !== 'string') {
        try { socket.close(WS_CLOSE_CODE.PROTOCOL_ERROR, 'binary frame refused') } catch {}
        return
      }
      const parsed = parseDaemonFrame(event.data)
      if (!parsed.ok) {
        log(`hydra host connect: invalid daemon frame (${parsed.reason})\n`)
        try { socket.close(WS_CLOSE_CODE.PROTOCOL_ERROR, parsed.reason.slice(0, 120)) } catch {}
        return
      }
      dispatchDaemonFrame(parsed.frame, {
        mux, chunks, handlers, isActive, sendRaw: send,
        onConnected: (daemonId, transcriptOffsets) => { noteConnected(); startStatusPush(transcriptOffsets); opts.onStateChange?.('connected', daemonId) },
        closeProtocol: reason => { try { socket.close(WS_CLOSE_CODE.PROTOCOL_ERROR, reason) } catch {} },
        log,
      })
    })

    socket.addEventListener('error', () => { if (ws === socket) { cleanupStatusPush?.(); cleanupStatusPush = undefined; chunks.clear(); mux.teardown() } })
    socket.addEventListener('close', event => {
      if (ws !== socket) return
      ws = undefined
      clearTimeout(stableTimer)
      cleanupStatusPush?.()
      cleanupStatusPush = undefined
      chunks.clear()
      mux.teardown()
      if (TERMINAL_CLOSE_CODES.has(event.code)) {
        stopped = true
        log(`hydra host connect: refused by daemon (code ${event.code}: ${event.reason || 'unauthorized or identity mismatch'}); stopping\n`)
        opts.onStateChange?.('terminal', `${event.code}:${event.reason}`)
        opts.onFatal?.(1)
        return
      }
      opts.onStateChange?.('disconnected', `${event.code}:${event.reason}`)
      if (!stopped) scheduleReconnect()
    })
  }

  dial()
  return {
    stop: () => {
      stopped = true
      clearTimeout(stableTimer)
      if (reconnectTimer !== undefined) { clearTimeout(reconnectTimer); reconnectTimer = undefined }
      cleanupStatusPush?.()
      cleanupStatusPush = undefined
      mux.teardown()
      if (ws) {
        const current = ws
        ws = undefined
        try { current.close(1000, 'stopped') } catch {}
      }
    },
    get localBridgeSock() { return mux.path },
  }
}

const USAGE = 'usage: hydra [--state-dir <dir>] host connect <wss-url> --host <name> [--spawn-cwd <dir>] [--token-env <VAR>] [--allow-insecure-ws]'

export function parseConnectArgs(
  argv: string[],
  stateDir?: string,
): { ok: true; opts: Omit<HostConnectOptions, 'env' | 'localHost' | 'log' | 'onFatal' | 'onStateChange'> } | { ok: false; error: string } {
  if (argv[0] !== 'connect') return { ok: false, error: USAGE }
  const url = argv[1]
  if (!url || url.startsWith('-')) return { ok: false, error: USAGE }
  let host: string | undefined
  let spawnCwd: string | undefined
  let tokenEnv: string | undefined
  let allowInsecureWs = false
  for (let i = 2; i < argv.length; i++) {
    const flag = argv[i]
    if (flag === '--allow-insecure-ws') { allowInsecureWs = true; continue }
    const val = argv[++i]
    if (val === undefined) return { ok: false, error: `missing value for ${flag}\n${USAGE}` }
    if (flag === '--host') host = val
    else if (flag === '--spawn-cwd') spawnCwd = val
    else if (flag === '--token-env') tokenEnv = val
    else return { ok: false, error: `unknown flag ${flag}\n${USAGE}` }
  }
  if (!host) return { ok: false, error: `--host is required\n${USAGE}` }
  if (!HOST_NAME_RE.test(host) || host === LOCAL_HOST) return { ok: false, error: `invalid host name "${host}"` }
  const resolvedTokenEnv = tokenEnv ?? defaultHostTokenEnv(host)
  if (!ENV_NAME_RE.test(resolvedTokenEnv)) return { ok: false, error: `invalid token env var "${resolvedTokenEnv}"` }
  return {
    ok: true,
    opts: {
      url,
      host,
      stateDir: stateDir ?? join(homedir(), '.hydra', 'host', host),
      tokenEnv: resolvedTokenEnv,
      ...(spawnCwd && { spawnCwd }),
      ...(allowInsecureWs && { allowInsecureWs }),
    },
  }
}

export async function hostCommand(argv: string[], stateDir?: string): Promise<number> {
  const parsed = parseConnectArgs(argv, stateDir)
  if (!parsed.ok) {
    process.stderr.write(`hydra host: ${parsed.error}\n`)
    return 2
  }
  let handle: HostConnectHandle
  return new Promise<number>(resolve => {
    const finish = (code: number) => {
      process.off('SIGINT', onSignal)
      process.off('SIGTERM', onSignal)
      resolve(code)
    }
    const onSignal = () => { handle.stop(); finish(0) }
    try {
      handle = connectHost({ ...parsed.opts, onFatal: code => finish(code) })
    } catch (err) {
      process.stderr.write(`hydra host: ${err instanceof Error ? err.message : String(err)}\n`)
      finish(2)
      return
    }
    process.on('SIGINT', onSignal)
    process.on('SIGTERM', onSignal)
  })
}
