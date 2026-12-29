// The daemon's own loop watch: each request entry point charges its work to its own name, and the parts inside it that
// are known to block (a sync tmux call, a context % read) to theirs. Read from what the beat would read, so no stall
// has to be waited for.
import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import { appendFileSync, mkdirSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import { OWN_CODE, __test as watch } from '../../shared/loop-watch.js'
import { handleCLIRequest } from '../../app/cli-handler.js'
import { __test as bridgeServer } from '../../app/bridge-server.js'
import { _setTmuxForTesting, tmuxCreateSession, tmuxSync } from '../../infra/tmux.js'
import { timed } from '../../shared/loop-watch.js'
import { endOnDone } from '../../app/ephemeral-done.js'
import { transport } from '../../sessions/bridge-transport.js'
import { registry } from '../../sessions/registry.js'
import { engines } from '../../sessions/engine-instances.js'
import { formatContextPercent, type EngineAdapter } from '../../engines/engine-adapter.js'
import { gateway } from '../../infra/config.js'
import { agyStateDir, agyStateFile } from '../../engines/agy-session.js'
import { ompSessionDir } from '../../engines/omp-session.js'
import { projectDirName, projectsRoot } from '../../infra/usage.js'
import { withFakeTmux } from './fake-tmux.js'
import { liveDeps, startWebServer } from '../../app/web-server.js'
import { WebGateway } from '../../gateways/web.js'
import './arm-gate.js'

process.stderr.write = (() => true) as any

const HOLD_MS = 5
const spin = (ms: number) => { const end = performance.now() + ms; while (performance.now() < end) { /* hold the loop */ } }
/** An engine whose context read holds the loop, as a slow `tmux capture-pane` does. */
const slowUsage = (): EngineAdapter => Object.assign(Object.create(engines.claude), { usage: () => { spin(HOLD_MS); return { usedTokens: 0, contextWindow: 0, percent: 10 } } })
/** Each owner charged since the last read, with its parts' names and runs, and whether it was charged at least the hold. */
const takeCharged = () => watch!.takeCharged()
const charged = () => Object.fromEntries(takeCharged().map(o => [o.name, { held: o.ms >= HOLD_MS, parts: Object.fromEntries(o.parts.map(p => [p.name, p.runs])) }]))

beforeEach(() => { takeCharged() })
afterEach(() => _setTmuxForTesting())

test('`hydra list` is charged to list, its context reads after the await included', async () => {
  const ids = [1, 2, 3].map(i => `loop-list-${i}-${Date.now()}`)
  for (const sid of ids) registry.set(sid, { sessionId: sid, tmuxName: sid, threadId: `t-${sid}`, createdAt: Date.now(), lastActive: Date.now(), adapter: slowUsage() } as any)
  try {
    const res = await handleCLIRequest({ type: 'cli', command: 'list', id: 'loop-list', params: {} })
    expect(res.ok).toBe(true)
    expect(charged()['cli list']).toMatchObject({ held: true, parts: { 'context %': 3 } })
  } finally { for (const sid of ids) registry.delete(sid) }
})

test('the file reads behind a context % are charged by name, apart from it', () => {
  const tmux = withFakeTmux(), dir = join(agyStateDir(), 'loop-parts')
  const parts = (engine: 'claude' | 'agy' | 'omp', info: object) => {
    takeCharged()
    timed('cli list', () => formatContextPercent(engines[engine], info as any))
    return Object.fromEntries(takeCharged().find(o => o.name === 'cli list')!.parts.map(p => [p.name, p.runs]))
  }
  try {
    tmux.seedClaudeSession('1', 'loop-parts-claude')
    appendFileSync(join(projectsRoot(), projectDirName('/tmp/hydra-t3-project'), 'loop-parts-claude.jsonl'), JSON.stringify({ message: { model: 'claude-sonnet-5', usage: { input_tokens: 50_000 } } }) + '\n')
    expect(parts('claude', { sessionId: 'loop-c', tmuxName: 'loop-c', claudeSessionId: 'loop-parts-claude', sessionMetadata: { model: 'claude-sonnet-5' } }))
      .toMatchObject({ 'context %': 1, 'claude status files': 1, 'transcript path': 1, 'transcript tail': 1 })
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 't.jsonl'), JSON.stringify({ type: 'PLANNER_RESPONSE', input_tokens: 10 }) + '\n')
    writeFileSync(agyStateFile('loop-a'), JSON.stringify({ conversationId: 'c', transcriptPath: join(dir, 't.jsonl'), live: 'idle', backgroundWork: false }))
    expect(parts('agy', { sessionId: 'loop-a', tmuxName: 'loop-a', sessionMetadata: { model: 'gemini-4-neon-high' } }))
      .toMatchObject({ 'context %': 1, 'agy state file': 1, 'agy transcript tail': 1 })
    mkdirSync(ompSessionDir('loop-o'), { recursive: true })
    writeFileSync(join(ompSessionDir('loop-o'), 's.jsonl'), JSON.stringify({ type: 'message', message: { role: 'assistant', usage: { input: 10 } } }) + '\n')
    expect(parts('omp', { sessionId: 'loop-o', tmuxName: 'loop-o', sessionMetadata: { model: 'claude-sonnet-5' } })).toMatchObject({ 'context %': 1, 'omp transcript tail': 1 })
  } finally { tmux.restore(); rmSync(dir, { recursive: true, force: true }); rmSync(agyStateFile('loop-a'), { force: true }); rmSync(ompSessionDir('loop-o'), { recursive: true, force: true }) }
})

test('a sync tmux call is charged by its subcommand', () => {
  _setTmuxForTesting({ exec: (() => { spin(HOLD_MS); return '' }) as any })
  tmuxSync(['capture-pane', '-t', 'x', '-p'])
  tmuxSync(['capture-pane', '-t', 'y', '-p'])
  expect(charged()).toEqual({ 'tmux capture-pane': { held: true, parts: { 'tmux capture-pane': 2 } } })
})

test('a bridge message is charged by its type', () => {
  // An unregistered socket's message closes it; a close that holds the loop is that message's own work.
  const conn = { sessionId: '', buf: '', sourceHost: 'local', socket: { destroy: () => spin(HOLD_MS) } }
  bridgeServer!.handleBridgeMessage(conn as any, JSON.stringify({ type: 'pong', seq: 1 }))
  expect(charged()).toEqual({ 'bridge pong': { held: true, parts: { [OWN_CODE]: 1 } } })
})

test('a web request is charged by its method, never its path', async () => {
  const web = Object.assign(new WebGateway('/unused'), { operators: () => ['sam'] })
  web.onMessage(async () => {})
  const info = { sessionId: 's', tmuxName: 's' } as any
  const server = startWebServer(web.page, 0, '<!doctype html><meta name="hydra-page" content="abc">', { ...liveDeps, board: async () => { formatContextPercent(slowUsage(), info); return {} as never } })
  try {
    expect((await fetch(`http://127.0.0.1:${server.port}/api/board`)).status).toBe(200)
    const got = charged()
    expect(got['web GET']).toMatchObject({ held: true, parts: { 'context %': 1 } })
    expect(Object.keys(got).filter(name => name.includes('/'))).toEqual([])
  } finally { server.stop() }
})

test('an inbound chat message is charged as one', async () => {
  let onMessage: (m: any) => Promise<unknown> = async () => {}
  const spy = spyOn(gateway, 'onMessage').mockImplementation(((cb: any) => { onMessage = cb }) as any)
  try {
    ;(await import('../../app/router.js')).bindRouter()
    // The router reads `isBot` first; a read that holds the loop is the inbound message's own work.
    await onMessage({ get isBot() { spin(HOLD_MS); return true }, id: 'm', channelId: 'c', authorId: 'a', content: '' }).catch(() => {})
    expect(charged()['inbound message']).toMatchObject({ held: true })
  } finally { spy.mockRestore() }
})

test('a new tmux session is charged to the work that made it, its env sweep and new-session each by name', async () => {
  _setTmuxForTesting({ exec: (() => { spin(HOLD_MS); return '' }) as any })
  await timed('cli spawn', async () => { await Promise.resolve(); tmuxCreateSession('loop-new', ['true']) })
  expect(charged()['cli spawn']).toMatchObject({ held: true, parts: { 'tmux set-environment': 1, 'tmux new-session': 1 } })
})

/** Runs the one interval `start` sets, as its timer would, outside any request. */
const firstInterval = (start: () => void): void => {
  let tick: (() => void) | undefined
  const spy = spyOn(globalThis, 'setInterval').mockImplementation(((fn: () => void) => { tick ??= fn; return { unref() {} } }) as any)
  try { start() } finally { spy.mockRestore() }
  takeCharged()
  tick!()
}

test('the poll of a session ending after [done] is timed as done-poll', () => {
  firstInterval(() => endOnDone(`loop-done-${Date.now()}`))
  expect(Object.keys(charged())).toEqual(['done-poll'])
})

test('a new bridge waiting for its session to settle is timed as bridge-settle', () => {
  let polls = 0
  firstInterval(() => transport.settleThenFlush(`loop-settle-${Date.now()}`, () => { if (polls++) spin(HOLD_MS); return false }))
  expect(charged()).toEqual({ 'bridge-settle': { held: true, parts: { [OWN_CODE]: 1 } } })
})
