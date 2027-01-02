// `[decisions] enabled` unset (off) is hydra as it was before decisions: nothing is offered, answered, swept, delivered or written. The wiring is run
// as the daemon runs it (bindDecisions, bindDecisionNotices, bootDecisions), then the switch is turned on and off again.
import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { bindDecisionWithdrawals, bindDecisions, bootDecisions, decisionClick, killWithDecisions } from '../../app/decisions.js'
import { onThreadDeleted } from '../../app/destroy.js'
import * as lifecycle from '../../app/session-lifecycle.js'
import { bindDecisionNotices, DECISION_NOTICES } from '../../app/decision-notices.js'
import { spawnToolNames } from '../../app/session-lifecycle.js'
import { listedStatuses } from '../../app/dashboard.js'
import { decisionsAsked } from '../../app/commands/decisions.js'
import { codexStaticTools } from '../../engines/bridge-tools.js'
import { engines } from '../../sessions/engine-instances.js'
import * as targets from '../../app/targets.js'
import * as declog from '../../infra/decision-log.js'
import { DECISIONS_LOG, closedLine, readLog } from '../../infra/decision-log.js'
import { STATE_DIR, gateway } from '../../infra/config.js'
import { emit, on } from '../../infra/event-bus.js'
import { _setHydraConfigForTesting } from '../../infra/hydra-config.js'
import { EMPTY_CONFIG } from '../../config/load.js'
import { DECISION_TOOL_NAMES } from '../../shared/constants.js'
import { getToolsForSession, isToolAllowed } from '../../sessions/tool-surface.js'
import { registry, threadRegistry } from '../../sessions/registry.js'
import { asked, operatorConfig } from './decision-fixtures.js'
import type { ButtonClick } from '../../gateways/gateway.js'

const offs: Array<() => void> = []
const timers: number[] = []
let intervals: ReturnType<typeof spyOn>
let cleared: ReturnType<typeof spyOn>
const connected = gateway.isConnected
beforeEach(() => {
  _setHydraConfigForTesting(EMPTY_CONFIG)
  ;(gateway as any).isConnected = () => false   // a sweep that starts does nothing: this spec counts the timers, not the sweeps
  intervals = spyOn(globalThis, 'setInterval').mockImplementation(((..._a: any[]) => { timers.push(timers.length + 1); return { unref() {} } }) as any)
  cleared = spyOn(globalThis, 'clearInterval').mockImplementation((() => {}) as any)
  offs.push(bindDecisions(), bindDecisionNotices())
})
afterEach(() => { for (const off of offs.splice(0)) off(); intervals.mockRestore(); cleared.mockRestore(); timers.length = 0; (gateway as any).isConnected = connected; _setHydraConfigForTesting(undefined) })

test('off, the decision tools are neither offered nor allowed, to any session kind or engine', () => {
  for (const name of DECISION_TOOL_NAMES) for (const id of ['main', 'unregistered-id']) expect(isToolAllowed(id, name)).toBe(false)
  expect(spawnToolNames(engines.claude, 'thread_owner').filter(n => DECISION_TOOL_NAMES.has(n))).toEqual([])
  expect(codexStaticTools().filter(t => DECISION_TOOL_NAMES.has(t.name))).toEqual([])
  expect(codexStaticTools(true).filter(t => DECISION_TOOL_NAMES.has(t.name)).length).toBe(DECISION_TOOL_NAMES.size)
})

test('off, the gateway coming up starts no sweep, and the daemon writes and reads nothing of decisions', () => {
  bootDecisions()
  expect(intervals).not.toHaveBeenCalled()
  expect(existsSync(join(STATE_DIR, DECISIONS_LOG))).toBe(false)
  expect(existsSync(join(STATE_DIR, DECISION_NOTICES))).toBe(false)
})

test('off, a session registering or taking a thread, or a thread destroyed, delivers nothing', async () => {
  const toThread = spyOn(targets, 'toThread').mockImplementation((async () => ({ ok: true })) as any)
  try {
    emit('session:bridge-registered', { sessionId: 's', threadId: 't' })
    emit('thread:claimed', { threadId: 't', sessionId: 's' })
    emit('thread:destroyed', { threadId: 't' })
    await new Promise(r => setTimeout(r, 5))
    expect(toThread).not.toHaveBeenCalled()
  } finally { toThread.mockRestore() }
})

test('off, a tap on a decision card from before is told so, records nothing, and reads no log', async () => {
  const seen: string[] = []
  const read = spyOn(declog, 'readLog')
  await decisionClick({ userId: '100', customId: 'decision:0123456789:a', messageContent: 'card', edited: async () => false, respond: async (t: string) => { seen.push(t) }, clearButtons: async () => { seen.push('cleared') } } as unknown as ButtonClick)
  expect(seen).toEqual([expect.stringContaining('turned off')])
  expect(read).not.toHaveBeenCalled()
  read.mockRestore()
  expect(existsSync(join(STATE_DIR, DECISIONS_LOG))).toBe(false)
})

test('the decisions command is a command only for the word alone (and the router asks the switch first)', () => {
  expect(decisionsAsked('decisions') && decisionsAsked('/Decisions')).toBe(true)
})

test('the sweep starts when decisions are turned on once the gateway is up, and stops when they are turned off', () => {
  bootDecisions()
  expect(intervals).not.toHaveBeenCalled()
  _setHydraConfigForTesting({ ...EMPTY_CONFIG, decisions: { enabled: true } })
  expect(intervals).toHaveBeenCalledTimes(1)
  _setHydraConfigForTesting({ ...EMPTY_CONFIG, decisions: { enabled: true }, operator: undefined })   // another change while on: still one sweep
  expect(intervals).toHaveBeenCalledTimes(1)
  _setHydraConfigForTesting(EMPTY_CONFIG)
  expect(cleared).toHaveBeenCalledTimes(1)
  _setHydraConfigForTesting({ ...EMPTY_CONFIG, decisions: { enabled: true } })
  expect(intervals).toHaveBeenCalledTimes(2)
})

test('off, a kill is as it always was: no log is read, the reply is the kill\'s own, a destroy is never held', async () => {
  const read = spyOn(declog, 'readLog')
  const info = { sessionId: 'k', tmuxName: 'k', threadId: 'tk', sessionType: 'thread_owner' } as any
  expect(await killWithDecisions(info, true, false, async () => 'done')).toEqual({ result: 'done', withdrew: undefined, reply: expect.any(Function) })
  const r = await killWithDecisions(info, true, false, async () => 'done')
  expect('reply' in r && r.reply('killed k')).toBe('killed k')
  expect(read).not.toHaveBeenCalled()
  read.mockRestore()
})

test('off, a session ending or a thread destroyed withdraws nothing, and kill_session is offered as it was before decisions', () => {
  const dir = mkdtempSync(join(tmpdir(), 'decisions-off-'))
  try {
    writeFileSync(join(dir, DECISIONS_LOG), '\n' + JSON.stringify(asked))
    const off = bindDecisionWithdrawals(dir)
    emit('session:death', { deliberate: true, sessionId: 's', threadId: asked.thread, wasOwner: true, tmuxName: 'sloth' })
    emit('thread:destroyed', { threadId: asked.thread })
    off()
    expect(closedLine(readLog(dir), asked.id)).toBeUndefined()
  } finally { rmSync(dir, { recursive: true, force: true }) }
  registry.set('ko', { sessionId: 'ko', tmuxName: 'ko', topic: 't', threadId: 'th-ko', createdAt: 1, lastActive: 1, listening: false, engine: 'claude', adapter: { stop: async () => {} }, sessionType: 'thread_owner' } as any)
  try {
    const kill = () => getToolsForSession('ko').find(t => t.name === 'kill_session')!
    expect(kill().description).not.toContain('decisions')
    expect(JSON.stringify(kill().inputSchema)).not.toContain('drop_decisions')
    _setHydraConfigForTesting({ ...EMPTY_CONFIG, decisions: { enabled: true } })
    expect(kill().description).toContain('drop_decisions')
    expect(JSON.stringify(kill().inputSchema)).toContain('drop_decisions')
  } finally { registry.delete('ko') }
})

test('off, a thread deleted in the chat app ends its session as it always did, and says nothing of destroying the thread', () => {
  const info = { sessionId: 'dd', tmuxName: 'dd', topic: 't', threadId: 'th-dd', createdAt: 1, lastActive: 1, listening: false, engine: 'claude', adapter: { stop: async () => {} }, sessionType: 'thread_owner' } as any
  registry.set('dd', info); registry.setThread('th-dd', 'dd')
  const kill = spyOn(lifecycle, 'killSession').mockImplementation(async () => ({ withdrawnItems: [] }))
  const heard: string[] = []
  const unsub = on('thread:destroyed', ({ threadId }) => { heard.push(threadId) }, 'test')
  try {
    onThreadDeleted('th-dd')
    expect(kill).toHaveBeenCalledWith(info, 'thread deleted', { ended: 'killed & destroyed' })
    expect(heard).toEqual([])
  } finally { unsub(); kill.mockRestore(); registry.delete('dd'); registry.deleteThread('th-dd'); threadRegistry.delete('th-dd') }
})

test('turning decisions off withdraws what is open: the card loses its buttons, the thread and its session are told', () => {
  const dir = mkdtempSync(join(tmpdir(), 'decisions-off-'))
  const edits: string[] = []
  const told: string[] = []
  const edit = gateway.edit
  ;(gateway as any).edit = async (_c: string, id: string, text: string) => { edits.push(`${id}: ${text}`); return id }
  const toThread = spyOn(targets, 'toThread').mockImplementation((async (_t: string, text: string) => { told.push(text); return { ok: true } }) as any)
  try {
    writeFileSync(join(dir, DECISIONS_LOG), '\n' + JSON.stringify({ ...asked, expiresAt: '2099-01-01T00:00:00Z' }))
    operatorConfig()
    // The sweep reads the state dir it was given; the withdrawal reads the daemon's own: put the card there.
    writeFileSync(join(STATE_DIR, DECISIONS_LOG), readFileSync(join(dir, DECISIONS_LOG)))
    bootDecisions()
    _setHydraConfigForTesting(EMPTY_CONFIG)
    expect(closedLine(readLog(STATE_DIR), asked.id)).toMatchObject({ how: 'withdrawn' })
    expect(edits.some(e => e.includes('decisions were turned off'))).toBe(true)
    expect(told.some(t => t.includes('Withdrawn, decisions are turned off') && t.includes('prose'))).toBe(true)
  } finally { (gateway as any).edit = edit; toThread.mockRestore(); rmSync(dir, { recursive: true, force: true }); rmSync(join(STATE_DIR, DECISIONS_LOG), { force: true }) }
})

test('off, the board and list_sessions read no decision log, so no card is drawn', async () => {
  const read = spyOn(declog, 'openCards')
  try {
    expect(await listedStatuses([])).toEqual([])
    await listedStatuses([{ sessionId: 's', threadId: 't' } as any])
    expect(read).not.toHaveBeenCalled()
  } finally { read.mockRestore() }
})
