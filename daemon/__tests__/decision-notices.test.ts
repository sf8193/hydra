// A notice for a thread with no session is held, and told once to the next session that registers there. The first leg runs the real
// `toThread`, which refuses a thread it has no record of before anything is queued.
import { afterEach, expect, spyOn, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { DECISION_NOTICES, bindDecisionNotices, deliverHeld, tellThread } from '../../app/decision-notices.js'
import { expireDue } from '../../app/decisions.js'
import * as targets from '../../app/targets.js'
import { DECISIONS_LOG } from '../../infra/decision-log.js'
import { STATE_DIR, gateway } from '../../infra/config.js'
import { registry, threadRegistry } from '../../sessions/registry.js'
import { emit } from '../../infra/event-bus.js'
import { NOW, asked } from './decision-fixtures.js'

const dirs: string[] = []
const tmp = () => { const d = mkdtempSync(join(tmpdir(), 'notices-')); dirs.push(d); return d }
const orig = { send: gateway.send, edit: gateway.edit, isThreadId: gateway.isThreadId, isConnected: gateway.isConnected }
afterEach(() => { Object.assign(gateway, orig); for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }) })

test('a notice the real toThread refuses (no session record for the thread) is held, not lost', async () => {
  const dir = tmp()
  const r = await tellThread('t-none', 'the operator chose (b)', dir)
  expect(r).toMatchObject({ ok: false, exit: 3, reason: expect.stringContaining('not found') })
  expect(JSON.parse(readFileSync(join(dir, DECISION_NOTICES), 'utf8'))).toEqual({ 't-none': ['the operator chose (b)'] })
})

test('an expiry in a thread with no session is held, and the session that next registers there hears it exactly once', async () => {
  const dir = tmp()
  const due = { ...asked, thread: 't-none', expiresAt: '2026-12-13T00:10:00Z' }
  writeFileSync(join(dir, DECISIONS_LOG), '\n' + JSON.stringify(due))
  ;(gateway as any).edit = async (_c: string, id: string) => id
  ;(gateway as any).isThreadId = () => true
  ;(gateway as any).send = async (c: string) => ({ id: 'w', channelId: c })
  expireDue(dir, NOW)
  await new Promise(r => setTimeout(r, 20))
  expect(Object.keys(JSON.parse(readFileSync(join(dir, DECISION_NOTICES), 'utf8')))).toEqual(['t-none'])
  // A session registers in the thread: the notice goes to it, queued, and is no longer held.
  const told: Array<[string, string, unknown]> = []
  const spy = spyOn(targets, 'toThread').mockImplementation(async (t: string, text: string, o: unknown) => { told.push([t, text, o]); return { ok: true } as any })
  await deliverHeld('t-none', dir)
  await deliverHeld('t-none', dir)
  spy.mockRestore()
  expect(told).toHaveLength(1)
  expect(told[0][1]).toContain(`Decision ${due.id}`)
  expect(told[0][2]).toMatchObject({ queue: true })
  expect(JSON.parse(readFileSync(join(dir, DECISION_NOTICES), 'utf8'))).toEqual({})
})

test('a held notice that still cannot be delivered stays held', async () => {
  const dir = tmp()
  await tellThread('t-none', 'first', dir)
  const spy = spyOn(targets, 'toThread').mockImplementation(async () => ({ ok: false, exit: 5, reason: 'stuck' }) as any)
  await deliverHeld('t-none', dir)
  spy.mockRestore()
  expect(JSON.parse(readFileSync(join(dir, DECISION_NOTICES), 'utf8'))).toEqual({ 't-none': ['first'] })
  expect(existsSync(join(dir, DECISION_NOTICES))).toBe(true)
})

test('a session registering in the thread delivers what is held for it, once, whatever the number of registrations', async () => {
  await tellThread('t-reg', 'hold me')
  const told: string[] = []
  const spy = spyOn(targets, 'toThread').mockImplementation(async (_t: string, text: string) => { told.push(text); return { ok: true } as any })
  const off = bindDecisionNotices()
  try {
    emit('session:bridge-registered', { sessionId: 's9', threadId: 't-other' })
    emit('session:bridge-registered', { sessionId: 's9', threadId: 't-reg' })
    emit('session:bridge-registered', { sessionId: 's9', threadId: 't-reg' })
    await new Promise(r => setTimeout(r, 20))
  } finally { off(); spy.mockRestore(); rmSync(join(STATE_DIR, DECISION_NOTICES), { force: true }) }
  expect(told).toEqual(['hold me'])
})

test('a notice that was delivered leaves nothing held', async () => {
  const dir = tmp()
  const spy = spyOn(targets, 'toThread').mockImplementation(async () => ({ ok: true }) as any)
  const r = await tellThread('t-live', 'told once', dir)
  spy.mockRestore()
  expect(r.ok).toBe(true)
  expect(existsSync(join(dir, DECISION_NOTICES))).toBe(false)
})

test('a thread whose record is there but whose session is dead refuses with "session is gone", and the notice is held', async () => {
  const dir = tmp()
  threadRegistry.set('t-dead', { threadId: 't-dead', sessionHistory: [] } as any)
  try {
    const r = await tellThread('t-dead', 'for the next one', dir)
    expect(r).toMatchObject({ ok: false, exit: 3, reason: expect.stringContaining('session is gone') })
    expect(JSON.parse(readFileSync(join(dir, DECISION_NOTICES), 'utf8'))).toEqual({ 't-dead': ['for the next one'] })
  } finally { threadRegistry.delete('t-dead') }
})

test('taking the thread delivers what the registration before it had to hold', async () => {
  await tellThread('t-claim', 'for the owner')
  expect(JSON.parse(readFileSync(join(STATE_DIR, DECISION_NOTICES), 'utf8'))).toEqual({ 't-claim': ['for the owner'] })
  const told: string[] = []
  const off = bindDecisionNotices()
  try {
    emit('session:bridge-registered', { sessionId: 's-c', threadId: 't-claim' })   // real toThread: no occupant yet, so it is held again
    await new Promise(r => setTimeout(r, 20))
    expect(JSON.parse(readFileSync(join(STATE_DIR, DECISION_NOTICES), 'utf8'))).toEqual({ 't-claim': ['for the owner'] })
    const spy = spyOn(targets, 'toThread').mockImplementation(async (_t: string, text: string) => { told.push(text); return { ok: true } as any })
    emit('thread:claimed', { threadId: 't-claim', sessionId: 's-c' })
    await new Promise(r => setTimeout(r, 20))
    spy.mockRestore()
  } finally { off(); rmSync(join(STATE_DIR, DECISION_NOTICES), { force: true }) }
  expect(told).toEqual(['for the owner'])
})

test('a destroyed thread drops its held notices', async () => {
  await tellThread('t-gone', 'nobody will hear this')
  await tellThread('t-kept', 'still waiting')
  const off = bindDecisionNotices()
  try {
    emit('thread:destroyed', { threadId: 't-gone' })
    expect(JSON.parse(readFileSync(join(STATE_DIR, DECISION_NOTICES), 'utf8'))).toEqual({ 't-kept': ['still waiting'] })
  } finally { off(); rmSync(join(STATE_DIR, DECISION_NOTICES), { force: true }) }
})

test('a thread still mapped to a dead session record refuses before anything is queued, and the notice is held', async () => {
  const dir = tmp()
  registry.set('s-dead', { sessionId: 's-dead', tmuxName: 'gone', topic: 't', threadId: 't-mapped', createdAt: 1, lastActive: 1, listening: false, engine: 'claude', sessionType: 'thread_owner', deadAt: 2, adapter: { isAlive: () => false, isConnected: () => false } } as any)
  registry.setThread('t-mapped', 's-dead')
  try {
    const r = await tellThread('t-mapped', 'for the next one', dir)
    expect(r).toMatchObject({ ok: false, exit: 3, reason: expect.stringContaining('gone is gone') })
    expect(JSON.parse(readFileSync(join(dir, DECISION_NOTICES), 'utf8'))).toEqual({ 't-mapped': ['for the next one'] })
  } finally { registry.delete('s-dead'); registry.deleteThread('t-mapped') }
})
