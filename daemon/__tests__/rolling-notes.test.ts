// `[threads] session_notes = "rolling"`: one message per thread the sends between sessions rewrite in place, a line per session.
import { readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, expect, test } from 'bun:test'
import { bindRollingNotes, forgetNote, noteDeps, noteOperatorPost, postNote, _resetRollingNotes, _rollingSettled } from '../../app/rolling-notes.js'
import { emit } from '../../infra/event-bus.js'
import { gateway } from '../../infra/config.js'
import { linesNote, quietSend, type Note } from '../../infra/quiet-send.js'
import { foldPeer, noteWhere, ROLLING_MAX_PEERS, SESSION_NOTES, type Peer } from '../../shared/rolling-notes.js'
import type { SendType } from '../../shared/tool-definitions.js'

type Call = { op: 'send' | 'edit' | 'delete'; threadId: string; id?: string; text: string }
let calls: Call[]
let clock: number
let editFails: false | string
let logs: string[]
let last: string | undefined   // the note message the platform posted last
let opSeq: number
let removeFails: false | string
let sendFails: number
let removeGate: Promise<void> | undefined
const real = { ...noteDeps }
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))
/** Posts a note and waits for what it queued. */
const post = async (threadId: string, n: Note) => { await postNote(threadId, n); await _rollingSettled() }

beforeEach(() => {
  noteDeps.path = join(tmpdir(), `rolling-notes-test-${process.pid}.json`)
  _resetRollingNotes()   // and the file
  calls = []; logs = []; clock = 1_000_000; editFails = false; removeFails = false; removeGate = undefined; sendFails = 0; last = undefined; opSeq = 0
  noteDeps.now = () => clock
  noteDeps.gapMs = 30
  noteDeps.time = at => `t${(at - 1_000_000) / 1000}`
  noteDeps.log = m => logs.push(m)
  noteDeps.lost = err => (err as Error).message === 'Unknown Message' ? 'gone' : (err as Error).message === 'Thread is archived' ? 'closed' : undefined
  noteDeps.send = async (threadId, text, _silent) => { if (sendFails > 0) { sendFails--; throw new Error('down') }; calls.push({ op: 'send', threadId, text }); last = `100${calls.filter(c => c.op === 'send').length}`; return last }
  noteDeps.isOperator = who => who === 'op'
  noteDeps.remove = async (threadId, id) => { await removeGate; if (removeFails) throw new Error(removeFails); calls.push({ op: 'delete', threadId, id, text: '' }) }
  noteDeps.edit = async (threadId, id, text) => { if (editFails) throw new Error(editFails); calls.push({ op: 'edit', threadId, id, text }) }
})
afterEach(() => { _resetRollingNotes(); Object.assign(noteDeps, real) })

/** The operator writes in the thread: a message just after the note the platform posted last. */
const operator = (threadId = 'T1') => noteOperatorPost(threadId, `${last}.${++opSeq}`)

const note = (peer: string, type: SendType = 'result', headline = `${peer} done`, at = clock, url?: string, dir: 'sent' | 'received' = 'received'): Note => ({
  where: noteWhere('rolling', type) as 'line' | 'fold',
  line: `📨 from ⚡ ${peer} → ${headline}`,
  entry: { peer: { key: peer, name: peer, emoji: '⚡', ...(url && { url }) }, dir, type, headline, at },
})

test('the first result posts the rolling message: the name linking the peer\'s thread, a count, the time, the kind and the headline', async () => {
  await post('T1', note('vale', 'result', 'PR up', clock, 'https://chat.example/vale'))
  expect(calls).toEqual([{ op: 'send', threadId: 'T1', text: '⚡ [vale](<https://chat.example/vale>) · 📤0 📨1 · t0 · ← ✅ PR up' }])
})

test('a later send edits that message in place instead of posting another', async () => {
  await post('T1', note('vale', 'result', 'first'))
  clock += 60_000
  await post('T1', note('vale', 'result', 'second', clock))
  expect(calls.map(c => c.op)).toEqual(['send', 'edit'])
  expect(calls[1]).toMatchObject({ id: '1001', text: '⚡ vale · 📤0 📨2 · t60 · ← ✅ second' })
})

test('a burst inside the edit gap is one edit, made when the gap is over, showing all of it', async () => {
  await post('T1', note('vale', 'result', 'a'))
  for (const h of ['b', 'c', 'd']) await post('T1', note('vale', 'result', h))
  expect(calls.map(c => c.op)).toEqual(['send'])
  clock += 30
  await sleep(80)
  expect(calls.map(c => c.op)).toEqual(['send', 'edit'])
  expect(calls[1]!.text).toContain('📨4')
  expect(calls[1]!.text).toContain('d')
})

test('each session the thread talks with has its own line in the same message', async () => {
  await post('T1', note('vale', 'result', 'one'))
  clock += 100
  await post('T1', note('plume', 'result', 'two'))
  expect(calls[1]!.text.split('\n')).toEqual(['⚡ vale · 📤0 📨1 · t0 · ← ✅ one', '⚡ plume · 📤0 📨1 · t0.1 · ← ✅ two'])
})

test('threads do not share a message', async () => {
  await post('T1', note('vale'))
  await post('T2', note('vale'))
  expect(calls.map(c => `${c.op}:${c.threadId}`)).toEqual(['send:T1', 'send:T2'])
})

test('a post that fails after the delete is tried once more; if that fails too the next note posts', async () => {
  await post('T1', note('vale', 'result', 'a'))
  operator()
  clock += 100
  sendFails = 1
  await post('T1', note('vale', 'result', 'b'))
  expect(calls.map(c => c.op)).toEqual(['send', 'delete', 'send'])
  operator()
  clock += 100
  sendFails = 2
  await post('T1', note('vale', 'result', 'c'))
  expect(calls.map(c => c.op)).toEqual(['send', 'delete', 'send', 'delete'])
  expect(logs.join('\n')).toContain('trying once more')
  clock += 100
  await post('T1', note('vale', 'result', 'd'))
  expect(calls.map(c => c.op)).toEqual(['send', 'delete', 'send', 'delete', 'send'])
  expect(calls[4]!.text).toContain('📨4')
})

test('only the operator\'s messages seen mark the note for a move; anyone else\'s, a repeat and an older replay change nothing', async () => {
  const real = gateway.onMessageSeen
  let handler: ((t: string, id: string, who?: string) => void) | undefined
  ;(gateway as any).onMessageSeen = (h: typeof handler) => { handler = h }
  try { bindRollingNotes() } finally { (gateway as any).onMessageSeen = real }
  await post('T1', note('vale', 'result', 'a'))
  for (const id of ['1001.1', '1001.2', '1001.3']) handler!('T1', id, 'someone-else')
  handler!('T1', '1001.4')   // no author: a post of the daemon's own or a bot's
  clock += 100
  await post('T1', note('vale', 'result', 'b'))
  expect(calls.map(c => c.op)).toEqual(['send', 'edit'])
  handler!('T1', '1001.9', 'op'); handler!('T1', '1001.9', 'op'); handler!('T1', '1001.5', 'op')   // one, a repeat, and an older one
  expect(JSON.parse(readFileSync(noteDeps.path, 'utf8')).threads.T1.operatorAt).toBe('1001.9')
  clock += 100
  await post('T1', note('vale', 'result', 'c'))
  expect(calls.map(c => c.op)).toEqual(['send', 'edit', 'delete', 'send'])
  handler!('T1', '1001.9', 'op')   // from before the new message
  clock += 100
  await post('T1', note('vale', 'result', 'd'))
  expect(calls.at(-1)).toMatchObject({ op: 'edit', id: '1002' })
})

test('a session killed on purpose keeps its thread\'s message: a respawn or resume in the thread goes on with it, and no second one is posted', async () => {
  bindRollingNotes()
  await post('T1', note('vale', 'result', 'a'))
  emit('session:death', { sessionId: 's', threadId: 'T1', wasOwner: true, tmuxName: 't', deliberate: true })
  expect(Object.keys(JSON.parse(readFileSync(noteDeps.path, 'utf8')).threads)).toEqual(['T1'])
  operator()
  clock += 100
  await post('T1', note('vale', 'result', 'b'))
  expect(calls.map(c => `${c.op}:${c.id ?? ''}`)).toEqual(['send:', 'delete:1001', 'send:'])
  expect(calls.at(-1)!.text).toContain('📨2')
})

test('a deleted thread drops its saved message and lines', async () => {
  bindRollingNotes()
  await post('T1', note('vale', 'result', 'a'))
  await post('T2', note('vale', 'result', 'a'))
  emit('thread:destroyed', { threadId: 'T1' })
  expect(Object.keys(JSON.parse(readFileSync(noteDeps.path, 'utf8')).threads)).toEqual(['T2'])
  forgetNote('T2')
  expect(JSON.parse(readFileSync(noteDeps.path, 'utf8')).threads).toEqual({})
})

test('a thread quiet for 60 days keeps its message: the next note moves it, and no second one is posted', async () => {
  await post('T1', note('vale', 'result', 'a'))
  operator()
  restart()
  clock += 60 * 86_400_000
  await post('T1', note('plume', 'result', 'b'))
  expect(calls.map(c => `${c.op}:${c.id ?? ''}`)).toEqual(['send:', 'delete:1001', 'send:'])
})

test('the file keeps the 2000 most recently noted threads', async () => {
  const peers = [{ key: 'vale', name: 'vale', emoji: '⚡', sent: 0, received: 1, at: 0, dir: 'received', type: 'result', headline: 'x' }]
  const threads: Record<string, unknown> = {}
  for (let i = 0; i < 2_001; i++) threads[`T${i}`] = { messageId: String(2000 + i), at: i, peers: [{ ...peers[0], at: i }] }
  writeFileSync(noteDeps.path, JSON.stringify({ threads }))
  _resetRollingNotes(true)
  await post('T5000', note('vale', 'result', 'a'))
  const saved = Object.keys(JSON.parse(readFileSync(noteDeps.path, 'utf8')).threads)
  expect(saved).toHaveLength(2_000)
  expect(saved).toContain('T5000')
  expect(saved).not.toContain('T0')
  expect(saved).not.toContain('T1')
})

test('the post carries one key for every try, so a try whose answer was lost does not leave a copy', async () => {
  const keys: (string | undefined)[] = []
  const realSend = (gateway as any).send
  ;(gateway as any).send = async (_t: string, _text: string, opts: { nonce?: string }) => { keys.push(opts.nonce); if (keys.length === 1) throw new Error('ECONNRESET'); return { id: '9', channelId: 'T1' } }
  try { expect(await real.send('T1', 'x', true)).toBe('9') } finally { (gateway as any).send = realSend }
  expect(keys).toHaveLength(2)
  expect(keys[0]).toBeTruthy()
  expect(keys[0]).toBe(keys[1])
  expect(keys[0]!.length).toBeLessThanOrEqual(25)
}, 10_000)

test('an edit refused because the message was deleted is posted again as a new message, which later sends edit', async () => {
  await post('T1', note('vale', 'result', 'a'))
  clock += 100
  editFails = 'Unknown Message'
  await post('T1', note('vale', 'result', 'b'))
  expect(calls.map(c => c.op)).toEqual(['send', 'send'])
  expect(calls[1]!.text).toContain('📨2')
  editFails = false
  clock += 100
  await post('T1', note('vale', 'result', 'c'))
  expect(calls[2]).toMatchObject({ op: 'edit', id: '1002' })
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
  expect(calls[1]).toMatchObject({ id: '1001' })
  expect(calls[1]!.text).toContain('📨3')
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
  expect(calls).toEqual([{ op: 'send', threadId: 'T1', text: '⚡ vale · 📤0 📨1 · t0 · ← ❓ which branch?' }])
  clock += 100
  await post('T1', note('vale', 'result', 'main'))
  expect(calls).toHaveLength(2)
  expect(calls[1]).toMatchObject({ op: 'edit', id: '1001', text: '⚡ vale · 📤0 📨2 · t0.1 · ← ✅ main' })
})

test('"lines" posts every line, as before', async () => {
  await postNote('T1', { ...note('vale', 'result'), where: noteWhere('lines', 'result') as 'line' })
  await postNote('T1', { ...note('vale', 'result'), where: noteWhere('lines', 'result') as 'line' })
  expect(calls.map(c => c.op)).toEqual(['send', 'send'])
})

test('foldPeer counts each direction, shows the latest one, and moves the session to the end', () => {
  const e = (k: string, dir: 'sent' | 'received', at: number) => ({ peer: { key: k, name: k, emoji: '⚡' }, dir, type: 'result' as const, headline: `h${at}`, at })
  const peers = [e('a', 'received', 1), e('b', 'sent', 2), e('a', 'sent', 3), e('a', 'sent', 4)].reduce((ps, x) => foldPeer(ps, x), [] as Peer[])
  expect(peers.map(p => `${p.key}:${p.sent}/${p.received}:${p.dir}`)).toEqual(['b:1/0:sent', 'a:2/1:sent'])
  expect(peers[1]!.headline).toBe('h4')
})

test('a line shows both counts, the time, and the direction of the latest note before its kind', async () => {
  await post('T1', note('vale', 'result', 'PR up', clock, 'https://chat.example/vale', 'received'))
  clock += 60_000
  await post('T1', note('vale', 'question', 'rebase?', clock, 'https://chat.example/vale', 'sent'))
  expect(calls[1]!.text).toBe('⚡ [vale](<https://chat.example/vale>) · 📤1 📨1 · t60 · → ❓ rebase?')
})

test('the most recently active session is the last line, and the least recent is dropped from the top past the cap', async () => {
  await post('T1', note('vale', 'result', 'x'))
  clock += 100
  await post('T1', note('plume', 'result', 'x'))
  clock += 100
  await post('T1', note('vale', 'result', 'x'))
  expect(calls[2]!.text.split('\n').map(l => l.split(' ')[1])).toEqual(['plume', 'vale'])
  for (let i = 0; i < ROLLING_MAX_PEERS; i++) { clock += 100; await post('T1', note(`s${i}`, 'result', 'x')) }
  const lines = calls.at(-1)!.text.split('\n')
  expect(lines).toHaveLength(ROLLING_MAX_PEERS)
  expect(lines.at(-1)).toContain(` s${ROLLING_MAX_PEERS - 1} `)
  expect(lines.join('\n')).not.toContain(' plume ')
})

test('a rolling post is silent, a line of its own is not', async () => {
  const seen: unknown[] = []
  const realSend = gateway.send
  ;(gateway as any).send = async (_t: string, _x: string, opts: unknown) => { seen.push(opts); return { id: 'x', channelId: 'T1' } }
  try { await real.send('T1', 'hello', true); await real.send('T1', 'a line of its own', false) } finally { (gateway as any).send = realSend }
  expect(seen).toMatchObject([{ subtext: true, silent: true }, { subtext: true }])
})

// A restart (modelled by forgetting memory; the file stays) goes on with the same message.
// What the thread holds is not known after one.
const restart = () => { _resetRollingNotes(true) }

test('after a restart the message is edited in place, unless the operator wrote below it before: that is saved, and the first note moves it', async () => {
  await post('T1', note('vale', 'result', 'a'))
  restart()
  clock += 100
  await post('T1', note('vale', 'result', 'b'))
  expect(calls.map(c => `${c.op}:${c.id ?? ''}`)).toEqual(['send:', 'edit:1001'])
  operator()
  restart()
  clock += 100
  await post('T1', note('vale', 'result', 'c'))
  expect(calls.map(c => `${c.op}:${c.id ?? ''}`)).toEqual(['send:', 'edit:1001', 'delete:1001', 'send:'])
  expect(calls[3]!.text).toContain('📨3')
})

test('after a restart a message that is gone, or whose thread is closed, is posted again', async () => {
  for (const gone of ['Unknown Message', 'Thread is archived']) {
    _resetRollingNotes(); calls = []
    await post('T1', note('vale', 'result', 'a'))
    operator()
    restart()
    removeFails = gone
    clock += 100
    await post('T1', note('vale', 'result', 'b'))
    expect(calls.map(c => c.op)).toEqual(['send', 'send'])
  }
})

test('a saved message whose lines do not read right is not taken up', async () => {
  writeFileSync(noteDeps.path, JSON.stringify({ threads: { T1: { messageId: '1001', at: clock, peers: [{ key: 'vale', name: 'vale' }] } } }))
  await post('T1', note('vale', 'result', 'a'))
  expect(calls.map(c => c.op)).toEqual(['send'])
})

test('a saved message id that is not a message id is never deleted', async () => {
  const peers = [{ key: 'vale', name: 'vale', emoji: '⚡', sent: 0, received: 1, at: clock, dir: 'received', type: 'result', headline: 'x' }]
  writeFileSync(noteDeps.path, JSON.stringify({ threads: { T1: { messageId: '1001', at: clock, peers, operatorAt: '1001.5' } } }))   // control: a real id is taken up, and the operator wrote below it, so the note moves it
  await post('T1', note('vale', 'result', 'a'))
  expect(calls.map(c => c.op)).toEqual(['delete', 'send'])
  for (const messageId of ['../x', 'm1', '', '12 34', '1700000000.']) {
    _resetRollingNotes(); calls = []
    writeFileSync(noteDeps.path, JSON.stringify({ threads: { T1: { messageId, at: clock, peers, operatorAt: '1001.5' } } }))
    await post('T1', note('vale', 'result', 'a'))
    expect(calls.map(c => c.op)).toEqual(['send'])
  }
})

test('with no file, or one that cannot be read, the notes start empty', async () => {
  for (const content of [undefined, 'not json', '{"threads": 7}', '{"threads":{"T1":{"messageId":3}}}']) {
    _resetRollingNotes(); calls = []
    if (content !== undefined) writeFileSync(noteDeps.path, content)
    await post('T1', note('vale', 'result', 'a'))
    expect(calls.map(c => c.op)).toEqual(['send'])
  }
})

test('a saved message is kept however long ago it was noted: the thread has one message, and a new one would leave it behind', async () => {
  writeFileSync(noteDeps.path, JSON.stringify({ threads: { T1: { messageId: '1001', at: 1, peers: [{ key: 'vale', name: 'vale', emoji: '⚡', sent: 0, received: 1, at: 1, dir: 'received', type: 'result', headline: 'x' }] } } }))
  await post('T1', note('vale', 'result', 'a'))
  expect(calls.map(c => `${c.op}:${c.id ?? ''}`)).toEqual(['edit:1001'])   // taken up as it was
})

test('a file that cannot be written is logged and the notes go on', async () => {
  noteDeps.path = join(tmpdir(), 'no-such-dir-rolling', 'x.json')
  await post('T1', note('vale', 'result', 'a'))
  expect(calls.map(c => c.op)).toEqual(['send'])
  expect(logs.join('\n')).toContain('could not save')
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

test('the time on a line is the platform\'s own clock time: in the reader\'s zone, and it does not tick', () => {
  expect(real.time(1_700_000_000_000)).toBe('<t:1700000000:t>')   // the suite runs as the discord platform: a short clock time in the reader's zone, which does not tick
})

// The probe from review: a send that lands while a post is waiting on the platform is not shown by that post.
test('a send that lands while a post waits on the platform is shown by the next write, not lost', async () => {
  let release!: () => void
  const held = new Promise<void>(r => { release = r })
  const sendOnce = noteDeps.send
  noteDeps.send = async (t, text, silent) => { await held; return sendOnce(t, text, silent) }
  await postNote('T1', note('vale', 'question', 'which branch?'))
  await sleep(5)
  await postNote('T1', note('vale', 'result', 'main'))   // lands while the first post is open
  release()
  await sleep(10)
  clock += 1000
  await sleep(80)
  await _rollingSettled()
  expect(calls.at(-1)!.text).toBe('⚡ vale · 📤0 📨2 · t0 · ← ✅ main')
})

test('an edit refused because the thread was archived is posted again as a new message', async () => {
  await post('T1', note('vale', 'result', 'a'))
  clock += 100
  editFails = 'Thread is archived'
  await post('T1', note('vale', 'result', 'b'))
  // the old message still exists in an archived thread: the new one is posted first (it reopens the thread), then the old one goes
  expect(calls.map(c => `${c.op}:${c.id ?? ''}`)).toEqual(['send:', 'send:', 'delete:1001'])
})

test('a move refused because the thread is archived also posts first and deletes the old message after, and keeps the old one if the post fails', async () => {
  await post('T1', note('vale', 'result', 'a'))
  operator()
  removeFails = 'Thread is archived'
  clock += 100
  sendFails = 1
  await post('T1', note('vale', 'result', 'b'))
  expect(calls.map(c => c.op)).toEqual(['send'])
  removeFails = false
  clock += 100
  await post('T1', note('vale', 'result', 'c'))
  expect(calls.map(c => `${c.op}:${c.id ?? ''}`)).toEqual(['send:', 'delete:1001', 'send:'])   // the first post failed, so the old message was kept; the thread is open again now
  expect(calls[2]!.text).toContain('📨3')
})

test('an old message that cannot be deleted after the new one is up is kept, saved across a restart, and deleted by a later write', async () => {
  await post('T1', note('vale', 'result', 'a'))
  clock += 100
  editFails = 'Thread is archived'
  removeFails = 'Internal Server Error'
  await post('T1', note('vale', 'result', 'b'))
  expect(calls.map(c => c.op)).toEqual(['send', 'send'])
  expect(JSON.parse(readFileSync(noteDeps.path, 'utf8')).threads.T1).toMatchObject({ messageId: '1002', leftover: ['1001'] })
  restart()
  editFails = false
  clock += 100
  await post('T1', note('vale', 'result', 'c'))   // the platform still refuses the delete: it stays on the list
  expect(JSON.parse(readFileSync(noteDeps.path, 'utf8')).threads.T1.leftover).toEqual(['1001'])
  removeFails = false
  clock += 100
  await post('T1', note('vale', 'result', 'd'))
  expect(calls.map(c => `${c.op}:${c.id ?? ''}`)).toEqual(['send:', 'send:', 'edit:1002', 'delete:1001', 'edit:1002'])
  expect(JSON.parse(readFileSync(noteDeps.path, 'utf8')).threads.T1.leftover).toBeUndefined()
})

test('a post that fails on the network is tried again', async () => {
  const sends: string[] = []
  const realSend = gateway.send
  let n = 0
  ;(gateway as any).send = async (_t: string, text: string) => { if (++n === 1) throw new Error('ECONNRESET'); sends.push(text); return { id: 'x', channelId: 'T1' } }
  try { expect(await real.send('T1', 'hello', false)).toBe('x') } finally { (gateway as any).send = realSend }
  expect(sends).toEqual(['hello'])
})

test('the tool result words a rolling note as queued, since it is not awaited', () => {
  const lines = { posted: true, echoed: true, headline: 'x' }
  expect(linesNote(lines, 'rolling')).toBe('; note queued in their thread and yours')
  expect(linesNote(lines, 'lines')).toBe('; one-line note in their thread and yours')
})

// The note moves only for the operator: the first note after they write. Whatever else is posted below it, it is edited in place.
test('with nothing from the operator below it, a note is edited in place', async () => {
  await post('T1', note('vale', 'result', 'a'))
  clock += 100
  await post('T1', note('vale', 'result', 'b'))
  expect(calls.map(c => c.op)).toEqual(['send', 'edit'])
})

test('after the operator wrote below it, the next note deletes it and posts again at the bottom; later notes edit that one', async () => {
  await post('T1', note('vale', 'result', 'a'))
  operator()
  clock += 100
  await post('T1', note('vale', 'result', 'b'))
  expect(calls.map(c => `${c.op}:${c.id ?? ''}`)).toEqual(['send:', 'delete:1001', 'send:'])
  expect(calls[2]!.text).toContain('📨2')
  clock += 100
  await post('T1', note('vale', 'result', 'c'))
  expect(calls[3]).toMatchObject({ op: 'edit', id: '1002' })
})

test('a burst of five notes after the operator wrote is one move, then edits', async () => {
  await post('T1', note('vale', 'result', 'a'))
  operator()
  clock += 100
  for (const h of ['b', 'c', 'd', 'e', 'f']) await post('T1', note('vale', 'result', h))
  clock += 100
  await sleep(80)
  await _rollingSettled()
  expect(calls.filter(c => c.op === 'delete')).toHaveLength(1)
  expect(calls.filter(c => c.op === 'send')).toHaveLength(2)
  expect(calls.at(-1)!.text).toContain('📨6')
})

test('a delete that finds the message gone posts the new message once, and does not edit', async () => {
  await post('T1', note('vale', 'result', 'a'))
  operator()
  removeFails = 'Unknown Message'
  clock += 100
  await post('T1', note('vale', 'result', 'b'))
  expect(calls.map(c => c.op)).toEqual(['send', 'send'])
  removeFails = false
  clock += 100
  await post('T1', note('vale', 'result', 'c'))
  expect(calls[2]).toMatchObject({ op: 'edit', id: '1002' })
})

test('a delete that fails for another reason leaves the message and edits it in place', async () => {
  await post('T1', note('vale', 'result', 'a'))
  operator()
  removeFails = 'Missing Permissions'
  clock += 100
  await post('T1', note('vale', 'result', 'b'))
  expect(calls.map(c => c.op)).toEqual(['send', 'edit'])
  expect(calls[1]).toMatchObject({ id: '1001' })
  expect(logs.join('\n')).toContain('Missing Permissions')
})

test('a move is one write: it waits out the edit gap like an edit', async () => {
  await post('T1', note('vale', 'result', 'a'))
  operator()
  await post('T1', note('vale', 'result', 'b'))   // inside the gap: nothing yet
  expect(calls.map(c => c.op)).toEqual(['send'])
  clock += 30
  await sleep(80)
  expect(calls.map(c => c.op)).toEqual(['send', 'delete', 'send'])
})

// One message per thread, ever: the operator's post is just another message; the next note moves the one message.
test('an operator post, then a note: one move, with no new message', async () => {
  await post('T1', note('vale', 'result', 'a'))
  operator()
  clock += 1000
  await post('T1', note('vale', 'result', 'b'))
  expect(calls.map(c => `${c.op}:${c.id ?? ''}`)).toEqual(['send:', 'delete:1001', 'send:'])
  expect(calls[2]!.text).toContain('📨2')
})

test('ten alternating operator posts and notes leave exactly one notes message in the thread, the last one', async () => {
  type M = { id: string; text: string; notes: boolean }   // a notes message is one the notes posted
  const thread: M[] = []
  let next = 5000
  noteDeps.send = async (_t, text) => { const id = String(next++); thread.push({ id, text, notes: true }); return id }
  noteDeps.edit = async (_t, id, text) => { thread.find(m => m.id === id)!.text = text }
  noteDeps.remove = async (_t, id) => { thread.splice(thread.findIndex(m => m.id === id), 1) }
  const peers = ['vale', 'wren', 'bear']
  for (let i = 0; i < 10; i++) {
    const op = String(next++); thread.push({ id: op, text: `operator ${i}`, notes: false }); noteOperatorPost('T1', op)
    clock += 6000
    await post('T1', note(peers[i % 3]!, 'result', `note ${i}`, clock))
    expect(thread.filter(m => m.notes)).toHaveLength(1)
    expect(thread.at(-1)!.notes).toBe(true)
  }
  expect(thread.filter(m => m.text.startsWith('operator'))).toHaveLength(10)
  expect(thread.at(-1)!.text.split('\n')).toHaveLength(3)
})

test('a session\'s line is dropped after a day without a note; its counts start again when it comes back', async () => {
  await post('T1', note('vale', 'result', 'a', clock))
  clock += 60_000
  await post('T1', note('wren', 'result', 'b', clock))
  clock += 24 * 60 * 60 * 1000 - 30_000   // vale has been idle a day and a half minute; wren has not
  await post('T1', note('bear', 'result', 'c', clock))
  const lines = calls.at(-1)!.text.split('\n')
  expect(lines.map(l => l.includes(' wren ') ? 'wren' : l.includes(' bear ') ? 'bear' : 'other')).toEqual(['wren', 'bear'])
  clock += 24 * 60 * 60 * 1000 + 1000   // now everyone has been idle a day
  await post('T1', note('vale', 'result', 'again', clock))
  expect(calls.at(-1)!.text.split('\n')).toHaveLength(1)
  expect(calls.at(-1)!.text).toContain('📤0 📨1')
})

test('the file of the build before this one (a close map, stretch fields) is read, and this build\'s file carries only what that build reads', async () => {
  const peers = [{ key: 'vale', name: 'vale', emoji: '⚡', sent: 0, received: 1, at: clock, dir: 'received', type: 'result', headline: 'x' }]
  writeFileSync(noteDeps.path, JSON.stringify({ threads: { T1: { messageId: '1001', at: clock, peers, closed: true } }, closes: { T1: { id: '1900', at: clock } } }))
  await post('T1', note('vale', 'result', 'a'))
  expect(calls.map(c => `${c.op}:${c.id ?? ''}`)).toEqual(['edit:1001'])   // taken up: it was the thread's message
  const saved = JSON.parse(readFileSync(noteDeps.path, 'utf8'))
  expect(Object.keys(saved)).toEqual(['threads'])
  expect(Object.keys(saved.threads.T1).sort()).toEqual(['at', 'messageId', 'peers'])
})

test('a session that comes back after a day starts its counts again; one that comes back sooner goes on', () => {
  const entry = (at: number) => ({ peer: { key: 'vale', name: 'vale', emoji: '⚡' }, dir: 'received' as const, type: 'result' as const, headline: 'x', at })
  const first = foldPeer([], entry(1_000))
  expect(foldPeer(first, entry(1_000 + 24 * 60 * 60 * 1000))[0]).toMatchObject({ sent: 0, received: 2 })
  expect(foldPeer(first, entry(1_001 + 24 * 60 * 60 * 1000))[0]).toMatchObject({ sent: 0, received: 1 })
})
