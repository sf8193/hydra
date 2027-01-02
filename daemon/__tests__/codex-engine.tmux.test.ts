import { expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'fs'
import { createServer } from 'net'
import { tmpdir } from 'os'
import { join } from 'path'
import { BridgeTransport } from '../../sessions/bridge-transport.js'
import { ClaudeEngine } from '../../engines/claude-engine.js'
import { CODEX_MCP_SERVER, CodexEngineAdapter, codexHomeDir, writeCodexHooks } from '../../engines/codex-engine-adapter.js'
import { codexState } from '../../engines/codex-session.js'
import { CodexPiggyback } from '../../sessions/codex-piggyback.js'
import { registry } from '../../sessions/registry.js'
import { SOCK_PATH } from '../../infra/config.js'
import { codexRoot } from '../../shared/constants.js'
import { LOCAL_HOST } from '../../shared/host-protocol.js'

// Real Codex CLI in tmux against a stub daemon socket, on the suite's private tmux server.
// Calls the real model (a few cheap turns), so it runs only with HYDRA_CODEX_E2E=1 and an existing ~/.codex/auth.json.
const realAuth = join(process.env.HOME ?? '', '.codex', 'auth.json')
const run = process.env.HYDRA_CODEX_E2E === '1'
  && Bun.spawnSync(['tmux', '-V']).exitCode === 0
  && existsSync(realAuth)
const MODEL = process.env.HYDRA_CODEX_E2E_MODEL ?? 'gpt-5.6-luna'
const until = async (cond: () => boolean, ms: number) => {
  const end = Date.now() + ms
  while (!cond() && Date.now() < end) await Bun.sleep(100)
  return cond()
}
let pane: () => Promise<string> = async () => ''
const must = async (cond: () => boolean, ms: number) => {
  if (!(await until(cond, ms))) throw new Error(`timed out waiting for condition\n--- codex pane ---\n${await pane()}`)
}

function makeRealAdapter(dir: string) {
  const pb = new CodexPiggyback(join(dir, 'pb.json'))
  const installer = {
    install(homeDir: string, sessionId: string) {
      mkdirSync(homeDir, { recursive: true, mode: 0o700 })
      const authPath = join(homeDir, 'auth.json')
      rmSync(authPath, { force: true })
      symlinkSync(realAuth, authPath)
      writeFileSync(join(homeDir, 'config.toml'), [
        '[mcp_servers.hydra]',
        'command = "bun"',
        `args = [${JSON.stringify(CODEX_MCP_SERVER)}]`,
        '',
        '[mcp_servers.hydra.env]',
        `DAEMON_SOCK = ${JSON.stringify(SOCK_PATH)}`,
        `HYDRA_SESSION_ID = ${JSON.stringify(sessionId)}`,
        '',
      ].join('\n'), { mode: 0o600 })
      writeCodexHooks(homeDir)
    },
  }
  return new CodexEngineAdapter(new ClaudeEngine(new BridgeTransport()), pb, registry, installer, { historyOf: () => undefined })
}

function startStubDaemon() {
  const toolCalls: Array<{ name: string; args: any }> = []
  const registers: any[] = []
  try { unlinkSync(SOCK_PATH) } catch {}
  const server = createServer(s => {
    let buf = ''
    s.on('data', d => {
      buf += d.toString()
      let i
      while ((i = buf.indexOf('\n')) !== -1) {
        const m = JSON.parse(buf.slice(0, i))
        buf = buf.slice(i + 1)
        if (m.type === 'register') registers.push(m)
        if (m.type === 'tool_call') {
          toolCalls.push({ name: m.name, args: m.args })
          s.write(JSON.stringify({ type: 'tool_result', id: m.id, content: [{ type: 'text', text: 'sent' }] }) + '\n')
        }
      }
    })
  }).listen(SOCK_PATH)
  const replies = () => toolCalls.filter(c => c.name === 'reply').map(c => String(c.args?.text ?? ''))
  return { server, registers, replies }
}

test.skipIf(!run)('codex session: launch with MCP + forwarded token, short/long paste, plain-text answer from rollout, and usage', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'hydra-codex-e2e-'))
  const engine = makeRealAdapter(cwd)
  const { server, registers, replies } = startStubDaemon()
  const token = 't'.repeat(48)
  const info = { sessionId: 'codex-e2e-1', tmuxName: 'codex-e2e-1', createdAt: Date.now() } as any
  pane = () => engine.peek(info, 60)
  try {
    mkdirSync(codexRoot(), { recursive: true, mode: 0o700 })
    await engine.launch({
      host: LOCAL_HOST, sessionId: info.sessionId, tmuxName: info.tmuxName,
      cwd, originalCwd: cwd, model: MODEL, sessionToken: token,
      prompt: 'Call the hydra reply tool with chat_id "1" and text "boot", then stop.',
    })
    await must(() => replies().includes('boot'), 90_000)
    expect(registers.some(r => r.sessionId === info.sessionId && r.sessionToken === token)).toBe(true)
    expect(engine.isConnected(info)).toBe(true)

    const filler = 'This sentence is filler and carries no instruction. '.repeat(40)
    expect(await engine.deliver(info, {
      type: 'notification',
      content: `${filler}\nNow call the hydra reply tool with chat_id "1" and text "LONGOK".`,
      meta: { chat_id: '1', message_id: '2', user: 'sam' },
    })).toEqual({ status: 'accepted', via: 'tmux-paste' })
    await must(() => replies().some(t => /longok/i.test(t)), 90_000)

    const since = Date.now()
    await engine.deliver(info, {
      type: 'notification',
      content: 'Reply in plain text with the single word PINEAPPLE. Do not use any tool.',
      meta: { chat_id: '1', message_id: '3', user: 'sam' },
    })
    await must(() => engine.turn(info, since).confirmedComplete, 90_000)
    expect(engine.turn(info, since).answer()).toContain('PINEAPPLE')
    expect(engine.turn(info, since).live).toBe('idle')
    expect(engine.usage(info)?.percent).toBeGreaterThan(0)
  } finally {
    await engine.stop(info)
    server.close()
    rmSync(codexHomeDir(info.tmuxName), { recursive: true, force: true })
    rmSync(cwd, { recursive: true, force: true })
  }
}, 300_000)

test.skipIf(!run)('a resumed codex session continues the dead session\'s thread in its original CODEX_HOME', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'hydra-codex-res-'))
  const engine = makeRealAdapter(cwd)
  const { server, replies } = startStubDaemon()
  const first = { sessionId: 'codex-res-1', tmuxName: 'codex-res-1', createdAt: Date.now() } as any
  const second = { sessionId: 'codex-res-2', tmuxName: 'codex-res-2', createdAt: Date.now() } as any
  pane = async () => `${await engine.peek(first, 40)}\n=====\n${await engine.peek(second, 40)}`
  try {
    mkdirSync(codexRoot(), { recursive: true, mode: 0o700 })
    await engine.launch({
      host: LOCAL_HOST, sessionId: first.sessionId, tmuxName: first.tmuxName,
      cwd, originalCwd: cwd, model: MODEL,
      prompt: 'The secret word is MANGO. Call the hydra reply tool with chat_id "1" and text "noted", then stop.',
    })
    await must(() => replies().includes('noted'), 90_000)
    await must(() => engine.turn(first, 0).live === 'idle', 60_000)
    const threadId = codexState(first.sessionId)?.threadId
    expect(threadId).toBeTruthy()
    await engine.stop(first)

    await engine.launch({
      host: LOCAL_HOST, sessionId: second.sessionId, tmuxName: second.tmuxName,
      cwd, originalCwd: cwd, model: MODEL,
      continuation: { kind: 'resume-session', fromSessionId: first.sessionId },
      prompt: 'What was the secret word? Call the hydra reply tool with chat_id "1" and just that word as text.',
    })
    await must(() => replies().some(t => t.toUpperCase().includes('MANGO')), 90_000)
  } finally {
    await engine.stop(first)
    await engine.stop(second)
    server.close()
    rmSync(codexHomeDir(first.tmuxName), { recursive: true, force: true })
    rmSync(cwd, { recursive: true, force: true })
  }
}, 300_000)
