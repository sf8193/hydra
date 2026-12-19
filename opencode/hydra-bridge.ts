// OpenCode server plugin: hydra's bridge for an OpenCode session. Speaks the daemon-socket protocol bridge.ts speaks for Claude
// (register / registered / notification / tools_update / tool_call / tool_result), as omp/hydra-bridge.ts does for omp.
// OpencodeEngine loads it from hydra's own OpenCode config folder (OPENCODE_CONFIG_DIR); the session runs in tmux like Claude's.
import { connect, type Socket } from 'node:net'
import { randomUUID } from 'node:crypto'
import { formatNotification } from '../shared/constants.js'
import { buildSessionInstructions, initialToolsForBridgeEnv, parseChatPlatform } from '../shared/session-instructions.js'
import type { ChatPlatform } from '../shared/gateways/index.js'
import { parseDaemonToBridgeMessage, type BridgeToDaemonMessage, type BridgeToolContent, type BridgeToolDef } from '../shared/bridge-protocol.js'
import { SESSION_TOKEN_VAR } from '../shared/caller.js'

// The part of OpenCode's plugin context (OpenCode 2, `@opencode/plugin`) this file uses. OpenCode is not a hydra dependency, so its types are not imported.
type ToolInfo = {
  name: string
  description: string
  input: Record<string, unknown>
  execute(input: unknown): Promise<{ content: string }>
}
type Context = {
  location: unknown
  tool: { transform(edit: (editor: { add(tool: ToolInfo): void }) => void): Promise<void> }
  session: {
    create(input: { id: string; location: unknown }): Promise<unknown>
    prompt(input: { sessionID: string; text: string; delivery: 'steer' | 'queue' }): Promise<unknown>
    hook(name: 'context', handler: (e: { sessionID: string; system: Array<{ type: 'text'; text: string }> }) => unknown): Promise<void>
  }
}

const SOCK = process.env.DAEMON_SOCK
const SESSION_ID = process.env.HYDRA_SESSION_ID
const OPENCODE_SESSION = process.env.HYDRA_OPENCODE_SESSION
const SESSION_TOKEN = process.env[SESSION_TOKEN_VAR] || undefined
const RECONNECT_MS = 1000
const RETRY_MS = 500
const TOOL_TIMEOUT_MS = 60_000
// How long setup waits for the daemon's first `registered`: the spawn prompt's turn starts once setup returns, and its first call may be `reply`.
const REGISTER_WAIT_MS = 20_000

export default {
  id: 'hydra-bridge',
  async setup(ctx: Context) {
    if (!SOCK || !SESSION_ID || !OPENCODE_SESSION) return
    const sockPath = SOCK, sessionId = SESSION_ID, ocSession = OPENCODE_SESSION

    let sock: Socket | null = null
    let buf = ''
    let closed = false
    let activePlatform: ChatPlatform = parseChatPlatform(process.env.CHAT_PLATFORM)
    // Live tool set pushed by the daemon on `registered`/`tools_update`; falls back to env until the first registration.
    // OpenCode has limitsAccess: false, so sessions are never restricted or write-confined.
    let liveTools: ReadonlySet<string> = initialToolsForBridgeEnv({ sessionType: process.env.HYDRA_SESSION_TYPE })
    const added = new Set<string>()
    const pending = new Map<string, (r: { content: BridgeToolContent[]; isError?: boolean }) => void>()
    const send = (m: BridgeToDaemonMessage) => { sock?.write(JSON.stringify(m) + '\n') }
    let markRegistered: () => void = () => {}
    const registered = new Promise<void>(res => { markRegistered = res })

    async function addTools(tools: BridgeToolDef[]) {
      const fresh = tools.filter(t => !added.has(t.name))
      for (const t of fresh) added.add(t.name)
      if (!fresh.length) return
      await ctx.tool.transform(editor => {
        for (const t of fresh) editor.add({
          name: t.name, description: t.description ?? t.name,
          input: (t.inputSchema as Record<string, unknown> | undefined) ?? { type: 'object', properties: {} },
          async execute(input: unknown) {
            if (!sock) throw new Error(`${t.name} failed: not connected to daemon`)
            const id = randomUUID()
            const args = typeof input === 'object' && input !== null && !Array.isArray(input) ? input as Record<string, unknown> : {}
            const result = await new Promise<{ content: BridgeToolContent[]; isError?: boolean }>(resolve => {
              const timer = setTimeout(() => { pending.delete(id); resolve({ content: [{ type: 'text', text: `${t.name} failed: timeout waiting for daemon response` }], isError: true }) }, TOOL_TIMEOUT_MS)
              pending.set(id, r => { clearTimeout(timer); resolve(r) })
              send({ type: 'tool_call', id, name: t.name, args })
            })
            const text = result.content.map(c => c.text).join('\n')
            if (result.isError) throw new Error(text)
            return { content: text }
          },
        })
      })
    }

    // Notifications go to the session in order. The TUI creates the session when it submits the spawn prompt; a notification that comes first (or a
    // spawn with no prompt) creates it here, under the id the TUI was given, so both write the same conversation.
    const outbox: string[] = []
    let flushing = false
    async function flush() {
      if (flushing) return
      flushing = true
      try {
        while (outbox.length && !closed) {
          try {
            await ctx.session.prompt({ sessionID: ocSession, text: outbox[0], delivery: 'steer' })
            outbox.shift()
          } catch (e) {
            const why = (e as { _tag?: string; message?: string })
            if (why?._tag === 'SessionNotFoundError') await ctx.session.create({ id: ocSession, location: ctx.location }).catch(() => {})
            else process.stderr.write(`hydra-bridge: delivery failed, retrying (${why?.message ?? e})\n`)
            await new Promise(r => setTimeout(r, RETRY_MS))
          }
        }
      } finally { flushing = false }
    }

    function handle(raw: unknown) {
      const parsed = parseDaemonToBridgeMessage(raw)
      if (!parsed.ok) { process.stderr.write(`hydra-bridge: invalid daemon message (${parsed.error})\n`); return }
      const m = parsed.msg
      switch (m.type) {
        case 'registered':
          if (m.platform) activePlatform = parseChatPlatform(m.platform)
          if (m.tools) liveTools = new Set(m.tools.map(t => t.name))
          void addTools(m.tools ?? []).then(markRegistered, e => { process.stderr.write(`hydra-bridge: adding tools failed: ${e}\n`); markRegistered() })
          break
        case 'tools_update':
          if (m.tools) liveTools = new Set(m.tools.map(t => t.name))
          void addTools(m.tools ?? []).catch(e => process.stderr.write(`hydra-bridge: adding tools failed: ${e}\n`))
          break
        case 'notification': outbox.push(formatNotification(m.content, m.meta)); void flush(); break
        case 'tool_result': { const done = pending.get(m.id); if (done) { pending.delete(m.id); done({ content: m.content, isError: m.isError }) } break }
      }
    }

    function connectSocket() {
      if (closed) return
      const s = connect(sockPath)
      s.on('connect', () => { sock = s; buf = ''; send({ type: 'register', sessionId, ...(SESSION_TOKEN ? { sessionToken: SESSION_TOKEN } : {}) }) })
      s.on('data', d => {
        buf += d.toString()
        let i
        while ((i = buf.indexOf('\n')) !== -1) {
          const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1)
          if (!line) continue
          try { handle(JSON.parse(line)) } catch (e) { process.stderr.write(`hydra-bridge: bad daemon message: ${e}\n`) }
        }
      })
      s.on('error', () => {})
      s.on('close', () => { if (sock === s) sock = null; setTimeout(connectSocket, RECONNECT_MS) })
    }

    // Claude gets these rules as MCP instructions; OpenCode has no such channel, so they go in this session's system prompt on each request.
    await ctx.session.hook('context', e => {
      if (e.sessionID === ocSession) e.system.push({ type: 'text', text: buildSessionInstructions({ tools: liveTools, platform: activePlatform, engine: 'opencode' }) })
    })
    connectSocket()
    await Promise.race([registered, new Promise(r => setTimeout(r, REGISTER_WAIT_MS))])
    return () => { closed = true; sock?.destroy() }
  },
}
