// A notice for a thread with no session is held, and told once to the next session that registers there. The first leg runs the real
// `toThread`, which refuses a thread it has no record of before anything is queued.
import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { DECISION_NOTICES, NOTICE_MAX_AGE_MS, bindDecisionNotices, deliverAllHeld, deliverHeld, notTold, tellThread } from '../../app/decision-notices.js'
import { expireDue, startDecisionExpiry } from '../../app/decisions.js'
import * as targets from '../../app/targets.js'
import { DECISIONS_LOG, closedLine, readLog } from '../../infra/decision-log.js'
import { STATE_DIR, gateway } from '../../infra/config.js'
import { registry, threadRegistry } from '../../sessions/registry.js'
import { emit } from '../../infra/event-bus.js'
import { _setHydraConfigForTesting } from '../../infra/hydra-config.js'
import { NOW, asked, operatorConfig } from './decision-fixtures.js'

const dirs: string[] = []
const tmp = () => { const d = mkdtempSync(join(tmpdir(), 'notices-')); dirs.push(d); return d }
/** What is held, by thread, as its texts. */
const heldTexts = (dir: string) => Object.fromEntries(Object.entries(JSON.parse(readFileSync(join(dir, DECISION_NOTICES), 'utf8')) as Record<string, Array<{ text: string }>>).map(([t, ns]) => [t, ns.map(n => n.text)]))
const orig = { send: gateway.send, edit: gateway.edit, isThreadId: gateway.isThreadId, isConnected: gateway.isConnected }
beforeEach(() => { operatorConfig() })   // decisions are on: [decisions] enabled
afterEach(() => { _setHydraConfigForTesting(undefined); Object.assign(gateway, orig); for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }) })

test('a notice the real toThread refuses (no session record for the thread) is held, not lost', async () => {
  const dir = tmp()
  const r = await tellThread('t-none', 'the operator chose (b)', dir)
  expect(r).toMatchObject({ ok: false, reason: expect.stringContaining('not found') })
  expect(heldTexts(dir)).toEqual({ 't-none': ['the operator chose (b)'] })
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
  expect(Object.keys(heldTexts(dir))).toEqual(['t-none'])
  // A session registers in the thread: the notice goes to it, queued, and is no longer held.
  const told: Array<[string, string, unknown]> = []
  const spy = spyOn(targets, 'toThread').mockImplementation(async (t: string, text: string, o: unknown) => { told.push([t, text, o]); return { ok: true } as any })
  await deliverHeld('t-none', dir)
  await deliverHeld('t-none', dir)
  spy.mockRestore()
  expect(told).toHaveLength(1)
  expect(told[0][1]).toContain(`Decision ${due.id}`)
  expect(told[0][2]).toMatchObject({ queue: true })
  expect(heldTexts(dir)).toEqual({})
})

test('a held notice that still cannot be delivered stays held', async () => {
  const dir = tmp()
  await tellThread('t-none', 'first', dir)
  const spy = spyOn(targets, 'toThread').mockImplementation(async () => ({ ok: false, failure: { kind: 'deferred', reason: 'stuck' } }))
  await deliverHeld('t-none', dir)
  spy.mockRestore()
  expect(heldTexts(dir)).toEqual({ 't-none': ['first'] })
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
  expect(heldTexts(dir)).toEqual({})
})

test('a thread whose record is there but whose session is dead refuses with "session is gone", and the notice is held', async () => {
  const dir = tmp()
  threadRegistry.set('t-dead', { threadId: 't-dead', sessionHistory: [] } as any)
  try {
    const r = await tellThread('t-dead', 'for the next one', dir)
    expect(r).toMatchObject({ ok: false, reason: expect.stringContaining('session is gone') })
    expect(heldTexts(dir)).toEqual({ 't-dead': ['for the next one'] })
  } finally { threadRegistry.delete('t-dead') }
})

test('taking the thread delivers what the registration before it had to hold', async () => {
  await tellThread('t-claim', 'for the owner')
  expect(heldTexts(STATE_DIR)).toEqual({ 't-claim': ['for the owner'] })
  const told: string[] = []
  const off = bindDecisionNotices()
  try {
    emit('session:bridge-registered', { sessionId: 's-c', threadId: 't-claim' })   // real toThread: no occupant yet, so it is held again
    await new Promise(r => setTimeout(r, 20))
    expect(heldTexts(STATE_DIR)).toEqual({ 't-claim': ['for the owner'] })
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
    expect(heldTexts(STATE_DIR)).toEqual({ 't-kept': ['still waiting'] })
  } finally { off(); rmSync(join(STATE_DIR, DECISION_NOTICES), { force: true }) }
})

test('a thread still mapped to a dead session record refuses before anything is queued, and the notice is held', async () => {
  const dir = tmp()
  registry.set('s-dead', { sessionId: 's-dead', tmuxName: 'gone', topic: 't', threadId: 't-mapped', createdAt: 1, lastActive: 1, listening: false, engine: 'claude', sessionType: 'thread_owner', deadAt: 2, adapter: { liveness: () => 'dead' as const, isConnected: () => false } } as any)
  registry.setThread('t-mapped', 's-dead')
  try {
    const r = await tellThread('t-mapped', 'for the next one', dir)
    expect(r).toMatchObject({ ok: false, reason: expect.stringContaining('gone is gone') })
    expect(heldTexts(dir)).toEqual({ 't-mapped': ['for the next one'] })
  } finally { registry.delete('s-dead'); registry.deleteThread('t-mapped') }
})

test('a send that is stuck holds the notice, and a later sweep delivers it, once', async () => {
  const dir = tmp()
  const told: string[] = []
  let stuck = true
  const spy = spyOn(targets, 'toThread').mockImplementation(async (_t: string, text: string) => stuck ? ({ ok: false, failure: { kind: 'deferred', reason: 'stuck: permission dialog' } }) : (told.push(text), { ok: true } as any))
  try {
    const first = await tellThread('t-live', 'chose (b)', dir)
    expect(first).toEqual({ ok: false, held: true, reason: 'stuck: permission dialog' })
    expect(heldTexts(dir)).toEqual({ 't-live': ['chose (b)'] })
    await deliverAllHeld(dir)   // still stuck: still held
    expect(heldTexts(dir)).toEqual({ 't-live': ['chose (b)'] })
    stuck = false
    await deliverAllHeld(dir)
    await deliverAllHeld(dir)
  } finally { spy.mockRestore() }
  expect(told).toEqual(['chose (b)'])
  expect(heldTexts(dir)).toEqual({})
})

test('the notice is on disk before the send starts: a restart in the send loses nothing, and the next boot delivers it', async () => {
  const dir = tmp()
  let during: Record<string, string[]> | undefined
  const crash = spyOn(targets, 'toThread').mockImplementation(async () => { during = heldTexts(dir); throw new Error('daemon went down') })
  try { await tellThread('t-live', 'chose (b)', dir) } finally { crash.mockRestore() }
  expect(during).toEqual({ 't-live': ['chose (b)'] })
  // The process "restarts": a new run reads the file and delivers.
  const told: string[] = []
  const boot = spyOn(targets, 'toThread').mockImplementation(async (_t: string, text: string) => (told.push(text), { ok: true } as any))
  try { await deliverAllHeld(dir) } finally { boot.mockRestore() }
  expect(told).toEqual(['chose (b)'])
  expect(heldTexts(dir)).toEqual({})
})

test('the expiry sweep delivers what is held', async () => {
  const dir = tmp()
  await tellThread('t-none', 'held for a session', dir)
  ;(gateway as any).isConnected = () => true
  const told: string[] = []
  const spy = spyOn(targets, 'toThread').mockImplementation(async (_t: string, text: string) => (told.push(text), { ok: true } as any))
  const stop = startDecisionExpiry(dir)
  try { await new Promise(r => setTimeout(r, 30)) } finally { stop(); spy.mockRestore() }
  expect(told).toEqual(['held for a session'])
})

test('a notice held for more than a day is dropped with a log line, and never reaches a session', async () => {
  const dir = tmp()
  await tellThread('t-none', 'old news', dir, NOW)
  const told: string[] = []
  const spy = spyOn(targets, 'toThread').mockImplementation(async (_t: string, text: string) => (told.push(text), { ok: true } as any))
  const err: string[] = []
  const w = process.stderr.write
  process.stderr.write = ((t: string) => { err.push(String(t)); return true }) as typeof process.stderr.write
  try {
    await deliverHeld('t-none', dir, NOW + NOTICE_MAX_AGE_MS - 1)   // a millisecond short of a day: still delivered
  } finally { process.stderr.write = w; spy.mockRestore() }
  expect(told).toEqual(['old news'])
  await tellThread('t-none', 'older news', dir, NOW)
  const spy2 = spyOn(targets, 'toThread').mockImplementation(async (_t: string, text: string) => (told.push(text), { ok: true } as any))
  process.stderr.write = ((t: string) => { err.push(String(t)); return true }) as typeof process.stderr.write
  try { await deliverHeld('t-none', dir, NOW + 25 * 3_600_000) } finally { process.stderr.write = w; spy2.mockRestore() }
  expect(told).toEqual(['old news'])
  expect(err.join('')).toContain('dropped 1 held for more than 24 h')
  expect(heldTexts(dir)).toEqual({})
})

test('a notice dropped for its age is said to the operator in its thread, with the notice, so the session was never told is not silent', async () => {
  const dir = tmp()
  await tellThread('t-none', `The operator chose (b) on decision ${asked.id} ("Q?") at 2026-12-13T00:00:00Z: ship it`, dir, NOW)
  const posted: Array<[string, string]> = []
  ;(gateway as any).isThreadId = () => true
  ;(gateway as any).send = async (c: string, t: string) => { posted.push([c, t]); return { id: 'w', channelId: c } }
  const err = spyOn(process.stderr, 'write').mockImplementation((() => true) as any)
  try { await deliverHeld('t-none', dir, NOW + 25 * 3_600_000) } finally { err.mockRestore() }
  expect(posted).toHaveLength(1)
  expect(posted[0][0]).toBe('t-none')
  expect(posted[0][1]).toContain(`decision ${asked.id}`)
  expect(posted[0][1]).toContain('ship it')
  expect(posted[0][1]).toContain('never told')
})

test('a release that fails after a session took the notice is logged, and the notice is still told as delivered', async () => {
  const dir = tmp()
  const spy = spyOn(targets, 'toThread').mockImplementation(async () => {
    rmSync(join(dir, DECISION_NOTICES)); mkdirSync(join(dir, DECISION_NOTICES))   // what release reads next cannot be read: it throws
    return { ok: true } as any
  })
  const err: string[] = []
  const w = spyOn(process.stderr, 'write').mockImplementation(((t: string) => (err.push(String(t)), true)) as any)
  try {
    expect(await tellThread('t1', 'x', dir)).toEqual({ ok: true })
  } finally { w.mockRestore(); spy.mockRestore() }
  expect(err.join('')).toContain('was delivered but could not be released')
})

test('a held-notices file that cannot be read is not written over; one that is not JSON holds nothing', async () => {
  const dir = tmp()
  writeFileSync(join(dir, DECISION_NOTICES), JSON.stringify({ other: [{ id: 'keep', text: 'kept', at: NOW }] }))
  await tellThread('t-none', 'mine', dir, NOW)
  expect(Object.keys(heldTexts(dir)).sort()).toEqual(['other', 't-none'])   // a read keeps every other thread's notices
  const bad = tmp()
  mkdirSync(join(bad, DECISION_NOTICES))   // a read error, not a parse error
  expect(await tellThread('t-none', 'x', bad)).toMatchObject({ ok: false, held: false })
  const junk = tmp()
  writeFileSync(join(junk, DECISION_NOTICES), 'not json')
  expect(await tellThread('t-none', 'y', junk)).toMatchObject({ ok: false, held: true })
  expect(heldTexts(junk)).toEqual({ 't-none': ['y'] })
})

// A spawn emits its registration and its claim together, and the sweep can overlap either: two deliveries over the same held notices.
test('two deliveries at once send each held notice once', async () => {
  const dir = tmp()
  const told: string[] = []
  let stuck = true
  const spy = spyOn(targets, 'toThread').mockImplementation(async (_t: string, text: string) => stuck ? ({ ok: false, failure: { kind: 'deferred', reason: 'stuck' } }) : (await new Promise(r => setTimeout(r, 5)), told.push(text), { ok: true } as any))
  try {
    await tellThread('t-live', 'n1', dir)
    await tellThread('t-live', 'n2', dir)
    stuck = false
    await Promise.all([deliverHeld('t-live', dir), deliverHeld('t-live', dir)])
  } finally { spy.mockRestore() }
  expect(told.sort()).toEqual(['n1', 'n2'])
  expect(existsSync(join(dir, DECISION_NOTICES)) ? heldTexts(dir) : {}).toEqual({})
})

// The notice file cannot be written (here its path is a folder): telling is a notice not told, never a throw that skips the caller's own step.
test('a notice that cannot be written down is reported, not thrown, and an expiry sweep still closes every due decision', async () => {
  const dir = tmp()
  mkdirSync(join(dir, DECISION_NOTICES))
  const err = spyOn(process.stderr, 'write').mockImplementation((() => true) as any)
  try {
    expect(await tellThread('t1', 'x', dir)).toMatchObject({ ok: false, reason: expect.stringContaining('could not be written down') })
    const due = (id: string) => ({ ...asked, id, thread: 't1', expiresAt: '2026-12-13T00:10:00Z' })
    writeFileSync(join(dir, DECISIONS_LOG), [due('a000000001'), due('a000000002')].map(e => '\n' + JSON.stringify(e)).join(''))
    ;(gateway as any).edit = async (_c: string, id: string) => id
    const posted: string[] = []
    ;(gateway as any).isThreadId = () => true
    ;(gateway as any).send = async (c: string, t: string) => { posted.push(t); return { id: 'w', channelId: c } }
    expireDue(dir, NOW)
    for (let i = 0; i < 200 && posted.length < 2; i++) await new Promise(r => setTimeout(r, 5))
    expect(['a000000001', 'a000000002'].map(id => closedLine(readLog(dir), id)?.how)).toEqual(['expired', 'expired'])
    // Nothing is held, so the warning does not say it is: it says it was not kept, in a phrase with no error text and no path.
    expect(posted).toHaveLength(2)
    for (const t of posted) {
      expect(t).toContain('It was not kept: tell the session again.')
      expect(t).not.toContain('held and delivered')
      expect(t).not.toContain(dir)
      expect(t).not.toContain('EISDIR')
    }
  } finally { err.mockRestore() }
})

// A notice that is held but could not be taken is the other wording: it will be delivered.
test('a notice held but not taken is warned as held and delivered later', () => {
  expect(notTold({ ok: false, held: true, reason: 'gone' })).toBe('gone. It is held and delivered when a session in this thread can take it.')
  expect(notTold({ ok: false, held: false, reason: 'it could not be written down to hold' })).toBe('it could not be written down to hold. It was not kept: tell the session again.')
})
