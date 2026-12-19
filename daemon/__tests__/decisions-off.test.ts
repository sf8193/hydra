// `[decisions] enabled` unset (off) is hydra as it was before decisions: nothing is offered, answered, swept, delivered or written. The wiring is run
// as the daemon runs it (bindDecisions, bindDecisionNotices, bootDecisions), then the switch is turned on and off again.
import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import { existsSync } from 'fs'
import { join } from 'path'
import { bindDecisions, bootDecisions, decisionClick } from '../../app/decisions.js'
import { bindDecisionNotices, DECISION_NOTICES } from '../../app/decision-notices.js'
import { spawnToolNames } from '../../app/session-lifecycle.js'
import { decisionsAsked } from '../../app/commands/decisions.js'
import { codexStaticTools } from '../../engines/bridge-tools.js'
import { engines } from '../../sessions/engine-instances.js'
import * as targets from '../../app/targets.js'
import * as declog from '../../infra/decision-log.js'
import { DECISIONS_LOG } from '../../infra/decision-log.js'
import { STATE_DIR, gateway } from '../../infra/config.js'
import { emit } from '../../infra/event-bus.js'
import { _setHydraConfigForTesting } from '../../infra/hydra-config.js'
import { EMPTY_CONFIG } from '../../config/load.js'
import { DECISION_TOOL_NAMES } from '../../shared/constants.js'
import { isToolAllowed } from '../../sessions/tool-surface.js'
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
