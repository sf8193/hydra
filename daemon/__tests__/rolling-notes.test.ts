// `[threads] session_notes = "rolling"`: one message per thread the sends between sessions rewrite in place, a line per session.
import { afterEach, beforeEach, expect, test } from 'bun:test'
import { noteDeps, noteOperatorPost, postNote, _resetRollingNotes, _rollingSettled } from '../../app/rolling-notes.js'
import { gateway } from '../../infra/config.js'
import { linesNote, quietSend, type Note } from '../../infra/quiet-send.js'
import { foldPeer, noteWhere, ROLLING_MAX_PEERS, SESSION_NOTES } from '../../shared/rolling-notes.js'
import type { SendType } from '../../shared/tool-definitions.js'

type Call = { op: 'send' | 'edit'; threadId: string; id?: string; text: string }
let calls: Call[]
let clock: number
let editFails: false | string
let logs: string[]
const real = { ...noteDeps }
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))
/** Posts a note and waits for what it queued. */
const post = async (threadId: string, n: Note) => { await postNote(threadId, n); await _rollingSettled() }

beforeEach(() => {
  _resetRollingNotes()
  calls = []; logs = []; clock = 1_000_000; editFails = false
  noteDeps.now = () => clock
  noteDeps.gapMs = 30
  noteDeps.time = at => `t${(at - 1_000_000) / 1000}`
  noteDeps.log = m => logs.push(m)
  noteDeps.lost = err => ['Unknown Message', 'Thread is archived'].includes((err as Error).message)
  noteDeps.send = async (threadId, text) => { calls.push({ op: 'send', threadId, text }); return `m${calls.filter(c => c.op === 'send').length}` }
  noteDeps.edit = async (threadId, id, text) => { if (editFails) throw new Error(editFails); calls.push({ op: 'edit', threadId, id, text }) }
})
afterEach(() => { Object.assign(noteDeps, real); _resetRollingNotes() })

const note = (peer: string, type: SendType = 'result', headline = `${peer} done`, at = clock, url?: string): Note => ({
  where: noteWhere('rolling', type) as 'line' | 'fold',
  line: `📨 from ⚡ ${peer} → ${headline}`,
  entry: { peer: { key: peer, name: peer, emoji: '⚡', ...(url && { url }) }, type, headline, at },
})

test('the first result posts the rolling message: the name linking the peer\'s thread, a count, the time, the kind and the headline', async () => {
  await post('T1', note('vale', 'result', 'PR up', clock, 'https://chat.example/vale'))
  expect(calls).toEqual([{ op: 'send', threadId: 'T1', text: '🔁 ⚡ [vale](<https://chat.example/vale>) · 1 msg · t0 ✅ PR up' }])
})

test('a later send edits that message in place instead of posting another', async () => {
  await post('T1', note('vale', 'result', 'first'))
  clock += 60_000
  await post('T1', note('vale', 'result', 'second', clock))
  expect(calls.map(c => c.op)).toEqual(['send', 'edit'])
  expect(calls[1]).toMatchObject({ id: 'm1', text: '🔁 ⚡ vale · 2 msgs · t60 ✅ second' })
})

test('a burst inside the edit gap is one edit, made when the gap is over, showing all of it', async () => {
  await post('T1', note('vale', 'result', 'a'))
  for (const h of ['b', 'c', 'd']) await post('T1', note('vale', 'result', h))
  expect(calls.map(c => c.op)).toEqual(['send'])
  clock += 30
  await sleep(80)
  expect(calls.map(c => c.op)).toEqual(['send', 'edit'])
  expect(calls[1]!.text).toContain('4 msgs')
  expect(calls[1]!.text).toContain('d')
})

test('each session the thread talks with has its own line in the same message', async () => {
  await post('T1', note('vale', 'result', 'one'))
  clock += 100
  await post('T1', note('plume', 'result', 'two'))
  expect(calls[1]!.text.split('\n')).toEqual(['🔁 ⚡ vale · 1 msg · t0 ✅ one', '🔁 ⚡ plume · 1 msg · t0.1 ✅ two'])
})

test('threads do not share a message', async () => {
  await post('T1', note('vale'))
  await post('T2', note('vale'))
  expect(calls.map(c => `${c.op}:${c.threadId}`)).toEqual(['send:T1', 'send:T2'])
})

test('after the operator writes in the thread, the next send starts a new message with fresh counts', async () => {
  await post('T1', note('vale', 'result', 'before'))
  noteOperatorPost('T1')
  clock += 60_000
  await post('T1', note('vale', 'result', 'after', clock))
  expect(calls.map(c => c.op)).toEqual(['send', 'send'])
  expect(calls[1]!.text).toBe('🔁 ⚡ vale · 1 msg · t60 ✅ after')
})

test('what waited for its edit is shown when the operator writes, and no later timer edits the old message', async () => {
  await post('T1', note('vale', 'result', 'a'))
  await post('T1', note('vale', 'result', 'b'))
  noteOperatorPost('T1')
  await sleep(20)
  expect(calls.map(c => `${c.op}:${c.id ?? ''}`)).toEqual(['send:', 'edit:m1'])
  expect(calls[1]!.text).toContain('2 msgs')
  clock += 1000
  await sleep(60)
  expect(calls).toHaveLength(2)
})

test('the operator writing in a thread with no rolling message changes nothing', () => {
  noteOperatorPost('T9')
  expect(calls).toEqual([])
})

test('an edit refused because the message was deleted is posted again as a new message, which later sends edit', async () => {
  await post('T1', note('vale', 'result', 'a'))
  clock += 100
  editFails = 'Unknown Message'
  await post('T1', note('vale', 'result', 'b'))
  expect(calls.map(c => c.op)).toEqual(['send', 'send'])
  expect(calls[1]!.text).toContain('2 msgs')
  editFails = false
  clock += 100
  await post('T1', note('vale', 'result', 'c'))
  expect(calls[2]).toMatchObject({ op: 'edit', id: 'm2' })
})

test('any other failed edit keeps the message, posts no second copy, and the next send tries it again', async () => {
  await post('T1', note('vale', 'result', 'a'))
  clock += 100
  editFails = 'Missing Access'
  await post('T1', note('vale', 'result', 'b'))
  expect(calls.map(c => c.op)).toEqual(['send'])
  expect(logs.join('\n')).toContain('Missing Access')
  editFails = false
  await post('T1', note('vale', 'result', 'c'))
  expect(calls.map(c => c.op)).toEqual(['send', 'edit'])
  expect(calls[1]).toMatchObject({ id: 'm1' })
  expect(calls[1]!.text).toContain('3 msgs')
})

test('a fold never makes its send wait: it resolves while the platform has not answered', async () => {
  noteDeps.send = () => new Promise(() => {})
  const t0 = Date.now()
  await postNote('T1', note('vale'))
  expect(Date.now() - t0).toBeLessThan(50)
})

test('a note that fails to post is logged, and the send is not told', async () => {
  noteDeps.send = async () => { throw new Error('Missing Permissions') }
  await post('T1', note('vale'))
  expect(logs.join('\n')).toContain('Missing Permissions')
})

test('a question is its peer\'s rolling line, ❓ while it is the latest exchange, and the answer replaces it', async () => {
  await post('T1', note('vale', 'question', 'which branch?'))
  expect(calls).toEqual([{ op: 'send', threadId: 'T1', text: '🔁 ⚡ vale · 1 msg · t0 ❓ which branch?' }])
  clock += 100
  await post('T1', note('vale', 'result', 'main'))
  expect(calls).toHaveLength(2)
  expect(calls[1]).toMatchObject({ op: 'edit', id: 'm1', text: '🔁 ⚡ vale · 2 msgs · t0.1 ✅ main' })
})

test('"lines" posts every line, as before', async () => {
  await postNote('T1', { ...note('vale', 'result'), where: noteWhere('lines', 'result') as 'line' })
  await postNote('T1', { ...note('vale', 'result'), where: noteWhere('lines', 'result') as 'line' })
  expect(calls.map(c => c.op)).toEqual(['send', 'send'])
})

test('only the most recently heard-from sessions are shown, so the message stays short', async () => {
  for (let i = 0; i < ROLLING_MAX_PEERS + 2; i++) { clock += 100; await post('T1', note(`s${i}`, 'result', 'x', clock)); clock += 100 }
  await sleep(60)
  const last = calls.at(-1)!.text.split('\n')
  expect(last).toHaveLength(ROLLING_MAX_PEERS)
  expect(last.join('\n')).not.toContain(' s0 ')
  expect(last.join('\n')).toContain(` s${ROLLING_MAX_PEERS + 1} `)
})

test('foldPeer keeps the order sessions first appeared in', () => {
  const e = (k: string) => ({ peer: { key: k, name: k, emoji: '⚡' }, type: 'result' as const, headline: 'h', at: 1 })
  expect(foldPeer(foldPeer(foldPeer([], e('a')), e('b')), e('a')).map(p => `${p.key}${p.count}`)).toEqual(['a2', 'b1'])
})

test('noteWhere: rolling folds every question and result, "lines" posts each, progress and "off" show nothing', () => {
  expect(noteWhere('rolling', 'question')).toBe('fold')
  expect(noteWhere('rolling', 'result')).toBe('fold')
  expect(noteWhere('lines', 'result')).toBe('line')
  expect(noteWhere('lines', 'question')).toBe('line')
  for (const m of SESSION_NOTES) expect(noteWhere(m, 'progress')).toBe('none')
  for (const t of ['question', 'result'] as const) expect(noteWhere('off', t)).toBe('none')
})

test('quietSend hands each thread its note, naming the other session, and nothing at all when notes are off', async () => {
  const a = { name: 'a', emoji: '⚡' }, b = { name: 'b', emoji: '🟦', url: 'https://chat.example/b' }
  const got: Record<string, Note> = {}
  const io = { spill: async () => ({ ok: false as const, reason: 'no' }), postLine: async (n: Note) => { got.recipient = n }, postEcho: async (n: Note) => { got.sender = n }, log: () => {} }
  const out = await quietSend({ from: a, to: b, type: 'result', text: 'hello', summary: 'PR up', notes: 'rolling' }, io)
  expect(got.recipient).toMatchObject({ where: 'fold', entry: { peer: { key: 'a', name: 'a' }, headline: 'PR up', type: 'result' } })
  expect(got.sender).toMatchObject({ where: 'fold', entry: { peer: { key: 'b', name: 'b', url: 'https://chat.example/b' } } })
  expect(out.lines?.headline).toBe('PR up')
  delete got.recipient; delete got.sender
  const off = await quietSend({ from: a, to: b, type: 'result', text: 'hello', notes: 'off' }, io)
  expect(got).toEqual({})
  expect(off).toEqual({ delivered: 'hello' })
})

test('the tool result tells a sender that notes are off, not that its send was progress', () => {
  expect(linesNote(undefined, 'off')).toContain('notes are off')
  expect(linesNote(undefined, 'lines')).toContain('progress')
})

test('the time on a line is the platform\'s own, which keeps drawing as time passes', () => {
  expect(real.time(1_700_000_000_000)).toBe('<t:1700000000:R>')   // the suite runs as the discord platform
})

// The probe from review: a send that lands while a post is waiting on the platform is not shown by that post.
test('a send that lands while a post waits on the platform is shown by the next write, not lost', async () => {
  let release!: () => void
  const held = new Promise<void>(r => { release = r })
  const sendOnce = noteDeps.send
  noteDeps.send = async (t, text) => { await held; return sendOnce(t, text) }
  await postNote('T1', note('vale', 'question', 'which branch?'))
  await sleep(5)
  await postNote('T1', note('vale', 'result', 'main'))   // lands while the first post is open
  release()
  await sleep(10)
  clock += 1000
  await sleep(80)
  await _rollingSettled()
  expect(calls.at(-1)!.text).toBe('🔁 ⚡ vale · 2 msgs · t0 ✅ main')
})

test('an edit refused because the thread was archived is posted again as a new message', async () => {
  await post('T1', note('vale', 'result', 'a'))
  clock += 100
  editFails = 'Thread is archived'
  await post('T1', note('vale', 'result', 'b'))
  expect(calls.map(c => c.op)).toEqual(['send', 'send'])
})

test('a post that fails on the network is tried again', async () => {
  const sends: string[] = []
  const realSend = gateway.send
  let n = 0
  ;(gateway as any).send = async (_t: string, text: string) => { if (++n === 1) throw new Error('ECONNRESET'); sends.push(text); return { id: 'x', channelId: 'T1' } }
  try { expect(await real.send('T1', 'hello')).toBe('x') } finally { (gateway as any).send = realSend }
  expect(sends).toEqual(['hello'])
})

test('the tool result words a rolling note as queued, since it is not awaited', () => {
  const lines = { posted: true, echoed: true, headline: 'x' }
  expect(linesNote(lines, 'rolling')).toBe('; note queued in their thread and yours')
  expect(linesNote(lines, 'lines')).toBe('; one-line note in their thread and yours')
})
