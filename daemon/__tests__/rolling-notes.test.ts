// `[threads] session_notes = "rolling"`: one message per thread the sends between sessions rewrite in place, a line per session.
import { readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, expect, test } from 'bun:test'
import { bindRollingNotes, forgetNote, noteDeps, noteOperatorPost, postNote, _resetRollingNotes, _rollingSettled } from '../../app/rolling-notes.js'
import { emit } from '../../infra/event-bus.js'
import { gateway } from '../../infra/config.js'
import { linesNote, quietSend, type Note } from '../../infra/quiet-send.js'
import { _resetTails, noteTail, tailOf } from '../../infra/thread-tail.js'
import { SAVED_TTL_MS } from '../../infra/rolling-notes-store.js'
import { foldPeer, noteWhere, ROLLING_MAX_PEERS, SESSION_NOTES, type Peer } from '../../shared/rolling-notes.js'
import type { SendType } from '../../shared/tool-definitions.js'

type Call = { op: 'send' | 'edit' | 'delete'; threadId: string; id?: string; text: string }
let calls: Call[]
let clock: number
let editFails: false | string
let logs: string[]
let tail: string | undefined
let removeFails: false | string
let sendFails: number
let removeGate: Promise<void> | undefined
const real = { ...noteDeps }
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))
/** Posts a note and waits for what it queued. */
const post = async (threadId: string, n: Note) => { await postNote(threadId, n); await _rollingSettled() }

beforeEach(() => {
  noteDeps.path = join(tmpdir(), `rolling-notes-test-${process.pid}.json`)
  _resetRollingNotes(); _resetTails()   // and the file
  calls = []; logs = []; clock = 1_000_000; editFails = false; removeFails = false; removeGate = undefined; sendFails = 0; tail = undefined
  noteDeps.now = () => clock
  noteDeps.gapMs = 30
  noteDeps.time = at => `t${(at - 1_000_000) / 1000}`
  noteDeps.log = m => logs.push(m)
  noteDeps.lost = err => ['Unknown Message', 'Thread is archived'].includes((err as Error).message)
  noteDeps.send = async (threadId, text, _silent) => { if (sendFails > 0) { sendFails--; throw new Error('down') }; calls.push({ op: 'send', threadId, text }); tail = `100${calls.filter(c => c.op === 'send').length}`; return tail }   // like the gateway, a post is the thread's newest message
  noteDeps.newest = () => tail
  noteDeps.remove = async (threadId, id) => { await removeGate; if (removeFails) throw new Error(removeFails); calls.push({ op: 'delete', threadId, id, text: '' }) }
  noteDeps.edit = async (threadId, id, text) => { if (editFails) throw new Error(editFails); calls.push({ op: 'edit', threadId, id, text }) }
})
afterEach(() => { _resetRollingNotes(); Object.assign(noteDeps, real) })

const note = (peer: string, type: SendType = 'result', headline = `${peer} done`, at = clock, url?: string, dir: 'sent' | 'received' = 'received'): Note => ({
  where: noteWhere('rolling', type) as 'line' | 'fold',
  line: `📨 from ⚡ ${peer} → ${headline}`,
  entry: { peer: { key: peer, name: peer, emoji: '⚡', ...(url && { url }) }, dir, type, headline, at },
})

test('the first result posts the rolling message: the name linking the peer\'s thread, a count, the time, the kind and the headline', async () => {
  await post('T1', note('vale', 'result', 'PR up', clock, 'https://chat.example/vale'))
  expect(calls).toEqual([{ op: 'send', threadId: 'T1', text: '🔁 ⚡ [vale](<https://chat.example/vale>) · 📤0 📨1 · t0 · ← ✅ PR up' }])
})

test('a later send edits that message in place instead of posting another', async () => {
  await post('T1', note('vale', 'result', 'first'))
  clock += 60_000
  await post('T1', note('vale', 'result', 'second', clock))
  expect(calls.map(c => c.op)).toEqual(['send', 'edit'])
  expect(calls[1]).toMatchObject({ id: '1001', text: '🔁 ⚡ vale · 📤0 📨2 · t60 · ← ✅ second' })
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
  expect(calls[1]!.text.split('\n')).toEqual(['🔁 ⚡ vale · 📤0 📨1 · t0 · ← ✅ one', '🔁 ⚡ plume · 📤0 📨1 · t0.1 · ← ✅ two'])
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
  expect(calls[1]!.text).toBe('🔁 ⚡ vale · 📤0 📨1 · t60 · ← ✅ after')
})

test('what waited for its edit is shown when the operator writes, and no later timer edits the old message', async () => {
  await post('T1', note('vale', 'result', 'a'))
  await post('T1', note('vale', 'result', 'b'))
  noteOperatorPost('T1')
  await sleep(20)
  expect(calls.map(c => `${c.op}:${c.id ?? ''}`)).toEqual(['send:', 'edit:1001'])
  expect(calls[1]!.text).toContain('📨2')
  clock += 1000
  await sleep(60)
  expect(calls).toHaveLength(2)
})

test('the operator writing with a note waiting: the flush edits the old message in place, never below the operator, and the next note starts the new one', async () => {
  await post('T1', note('vale', 'result', 'a'))
  await post('T1', note('vale', 'result', 'b'))
  tail = 'operator-1'   // the gateway has heard the post before the router reaches noteOperatorPost
  noteOperatorPost('T1')
  await _rollingSettled()
  await post('T1', note('vale', 'result', 'c'))
  expect(calls.map(c => `${c.op}:${c.id ?? ''}`)).toEqual(['send:', 'edit:1001', 'send:'])
})

test('a post that fails after the delete is tried once more; if that fails too the next note posts', async () => {
  await post('T1', note('vale', 'result', 'a'))
  tail = 'reply-1'
  clock += 100
  sendFails = 1
  await post('T1', note('vale', 'result', 'b'))
  expect(calls.map(c => c.op)).toEqual(['send', 'delete', 'send'])
  tail = 'reply-2'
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

test('the gateway\'s messages seen keep the thread\'s newest message', () => {
  const real = gateway.onMessageSeen
  let handler: ((t: string, id: string) => void) | undefined
  ;(gateway as any).onMessageSeen = (h: typeof handler) => { handler = h }
  try { bindRollingNotes() } finally { (gateway as any).onMessageSeen = real }
  handler!('T1', '1005'); handler!('T1', '1004')
  expect(tailOf('T1')).toBe('1005')
})

/** The handler the gateway is given, with the operator being 'U-op'. */
function seenHandler(): (t: string, id: string, author?: string) => void {
  const real = gateway.onMessageSeen
  let handler: ((t: string, id: string, author?: string) => void) | undefined
  ;(gateway as any).onMessageSeen = (h: typeof handler) => { handler = h }
  try { bindRollingNotes() } finally { (gateway as any).onMessageSeen = real }
  noteDeps.isOperator = id => id === 'U-op'
  return handler!
}

test('the operator heard by the gateway closes the stretch at once: a write waiting, or queued, edits in place and never moves below them', async () => {
  const seen = seenHandler()
  await post('T1', note('vale', 'result', 'a'))
  await post('T1', note('vale', 'result', 'b'))   // waits for the edit gap
  tail = '1900'; seen('T1', '1900', 'U-op')        // the router has not reached noteOperatorPost yet
  await sleep(60)                                    // the timer fires
  expect(calls.map(c => `${c.op}:${c.id ?? ''}`)).toEqual(['send:', 'edit:1001'])
  clock += 1000
  await post('T1', note('vale', 'result', 'c'))      // the next note is the new stretch's message
  expect(calls.map(c => c.op)).toEqual(['send', 'edit', 'send'])
})

test('a write already queued when the operator writes does not move the message either', async () => {
  const seen = seenHandler()
  await post('T1', note('vale', 'result', 'a'))
  clock += 1000
  tail = '1900'
  void postNote('T1', note('vale', 'result', 'b'))
  seen('T1', '1900', 'U-op')
  await _rollingSettled()
  expect(calls.map(c => c.op)).toEqual(['send', 'edit'])
})

test('a delete already in flight when the operator writes: the old message is posted again before the new stretch\'s message, so it is not left below it', async () => {
  const seen = seenHandler()
  await post('T1', note('vale', 'result', 'a'))
  clock += 1000
  tail = '1500'
  let release!: () => void
  removeGate = new Promise<void>(r => { release = r })
  void postNote('T1', note('vale', 'result', 'b'))
  await sleep(5)                                    // the delete is out, waiting on the platform
  tail = '1900'; seen('T1', '1900', 'U-op')
  void postNote('T1', note('vale', 'result', 'c'))  // the new stretch
  release()
  await _rollingSettled()
  expect(calls.map(c => c.op)).toEqual(['send', 'delete', 'send', 'send'])
  expect(calls[2]!.text).toContain('📨2')
  expect(calls[3]!.text).toContain('📨1')
})

test('the same operator message heard twice closes the stretch once: a repeat does not close the next one', async () => {
  const seen = seenHandler()
  await post('T1', note('vale', 'result', 'a'))
  tail = '1900'; seen('T1', '1900', 'U-op')
  await post('T1', note('vale', 'result', 'b'))      // the new stretch
  seen('T1', '1900', 'U-op')                          // a replay, or a retried event
  clock += 1000
  await post('T1', note('vale', 'result', 'c'))
  expect(calls.map(c => c.op)).toEqual(['send', 'send', 'edit'])
})

test('an operator message heard after a later message still closes the stretch: events arrive late', async () => {
  const seen = seenHandler()
  await post('T1', note('vale', 'result', 'a'))
  await post('T1', note('vale', 'result', 'b'))      // waits for the gap
  tail = '2000'; seen('T1', '2000')                  // a session's post, heard first
  seen('T1', '1900', 'U-op')                          // the operator's older message, heard second
  await sleep(60)
  expect(calls.map(c => `${c.op}:${c.id ?? ''}`)).toEqual(['send:', 'edit:1001'])
  clock += 1000
  await post('T1', note('vale', 'result', 'c'))
  expect(calls.map(c => c.op)).toEqual(['send', 'edit', 'send'])
})

test('the last operator message that closed a stretch is saved: after a restart a replay of it closes nothing', async () => {
  const seen = seenHandler()
  await post('T1', note('vale', 'result', 'a'))
  seen('T1', '1900', 'U-op')
  await post('T1', note('vale', 'result', 'b'))      // the new stretch
  restart(); tail = '1002'
  seen('T1', '1900', 'U-op')                          // replayed after the restart
  clock += 1000
  await post('T1', note('vale', 'result', 'c'))
  expect(calls.map(c => c.op)).toEqual(['send', 'send', 'edit'])
  seen('T1', '2100', 'U-op')                          // a newer one still closes
  await post('T1', note('vale', 'result', 'd'))
  expect(calls.map(c => c.op)).toEqual(['send', 'send', 'edit', 'send'])
})

test('an operator message heard when the thread has no stretch is saved too', async () => {
  const seen = seenHandler()
  seen('T1', '1900', 'U-op')
  restart()                                           // nothing else was written since
  await post('T1', note('vale', 'result', 'a'))
  tail = '1001'
  seen('T1', '1900', 'U-op')
  clock += 1000
  await post('T1', note('vale', 'result', 'b'))
  expect(calls.map(c => c.op)).toEqual(['send', 'edit'])
})

test('a saved close that does not read right, or is old, blocks nothing; a good one blocks an older message', async () => {
  const peers = [{ key: 'vale', name: 'vale', emoji: '⚡', sent: 0, received: 1, at: clock, dir: 'received', type: 'result', headline: 'x' }]
  for (const [close, blocks] of [[{ id: 'x', at: clock }, false], [{ id: '9999', at: clock - SAVED_TTL_MS - 1 }, false], [{ id: '9999', at: clock }, true]] as const) {
    _resetRollingNotes(); calls = []; tail = undefined
    writeFileSync(noteDeps.path, JSON.stringify({ threads: { T1: { messageId: '1001', at: clock, peers } }, closes: { T1: close } }))
    const seen = seenHandler()
    seen('T1', '1900', 'U-op')
    clock += 1000
    await post('T1', note('vale', 'result', 'a'))
    expect(calls.map(c => c.op)).toEqual(blocks ? ['delete', 'send'] : ['send'])
  }
})

test('a delete that never returns holds the next stretch only for the wait: then it goes ahead', async () => {
  const seen = seenHandler()
  noteDeps.closedWaitMs = 30
  await post('T1', note('vale', 'result', 'a'))
  clock += 1000
  tail = '1500'
  removeGate = new Promise<void>(() => {})
  void postNote('T1', note('vale', 'result', 'b'))
  await sleep(5)
  tail = '1900'; seen('T1', '1900', 'U-op')
  void postNote('T1', note('vale', 'result', 'c'))
  await sleep(10)
  expect(calls.map(c => c.op)).toEqual(['send'])     // still waiting for the move
  await sleep(60)
  expect(calls.map(c => c.op)).toEqual(['send', 'send'])
})

test('an edit still in progress does not hold the next stretch', async () => {
  const seen = seenHandler()
  noteDeps.closedWaitMs = 10_000
  await post('T1', note('vale', 'result', 'a'))
  clock += 1000
  let release!: () => void
  const edit = noteDeps.edit
  noteDeps.edit = async (t, id, text) => { await new Promise<void>(r => { release = r }); return edit(t, id, text) }
  tail = '1001'
  void postNote('T1', note('vale', 'result', 'b'))   // an edit in place, hanging
  await sleep(5)
  tail = '1900'; seen('T1', '1900', 'U-op')
  void postNote('T1', note('vale', 'result', 'c'))
  await sleep(20)
  expect(calls.map(c => c.op)).toEqual(['send', 'send'])
  release()
})

test('someone who is not the operator writing below the note does not close it: the note moves', async () => {
  const seen = seenHandler()
  await post('T1', note('vale', 'result', 'a'))
  clock += 1000
  tail = '1900'; seen('T1', '1900', 'U-other')
  await post('T1', note('vale', 'result', 'b'))
  expect(calls.map(c => c.op)).toEqual(['send', 'delete', 'send'])
})

test('a session ended on purpose drops its thread\'s saved stretch; one that is not ended on purpose keeps it', async () => {
  bindRollingNotes()
  await post('T1', note('vale', 'result', 'a'))
  await post('T2', note('vale', 'result', 'a'))
  emit('session:death', { sessionId: 's', threadId: 'T1', wasOwner: true, tmuxName: 't' })
  emit('session:death', { sessionId: 's', threadId: 'T2', wasOwner: true, tmuxName: 't', deliberate: true })
  expect(Object.keys(JSON.parse(readFileSync(noteDeps.path, 'utf8')).threads)).toEqual(['T1'])
  forgetNote('T1')
  expect(JSON.parse(readFileSync(noteDeps.path, 'utf8')).threads).toEqual({})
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
  expect(calls).toEqual([{ op: 'send', threadId: 'T1', text: '🔁 ⚡ vale · 📤0 📨1 · t0 · ← ❓ which branch?' }])
  clock += 100
  await post('T1', note('vale', 'result', 'main'))
  expect(calls).toHaveLength(2)
  expect(calls[1]).toMatchObject({ op: 'edit', id: '1001', text: '🔁 ⚡ vale · 📤0 📨2 · t0.1 · ← ✅ main' })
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
  expect(calls[1]!.text).toBe('🔁 ⚡ [vale](<https://chat.example/vale>) · 📤1 📨1 · t60 · → ❓ rebase?')
})

test('the most recently active session is the last line, and the least recent is dropped from the top past the cap', async () => {
  await post('T1', note('vale', 'result', 'x'))
  clock += 100
  await post('T1', note('plume', 'result', 'x'))
  clock += 100
  await post('T1', note('vale', 'result', 'x'))
  expect(calls[2]!.text.split('\n').map(l => l.split(' ')[2])).toEqual(['plume', 'vale'])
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
  expect(seen).toEqual([{ subtext: true, silent: true }, { subtext: true }])
})

// A restart (modelled by forgetting memory; the file stays) goes on with the same message.
// What the thread holds is not known after one.
const restart = () => { _resetRollingNotes(true); tail = undefined }

test('after a restart the first note moves the message, with the counts so far: what the thread holds is not known', async () => {
  await post('T1', note('vale', 'result', 'a'))
  restart()
  clock += 100
  await post('T1', note('vale', 'result', 'b'))
  expect(calls.map(c => `${c.op}:${c.id ?? ''}`)).toEqual(['send:', 'delete:1001', 'send:'])
  expect(calls[2]!.text).toContain('📨2')
})

test('after a restart, once the note itself is the newest message seen, it is edited in place', async () => {
  await post('T1', note('vale', 'result', 'a'))
  restart()
  tail = '1001'
  clock += 100
  await post('T1', note('vale', 'result', 'b'))
  expect(calls.map(c => `${c.op}:${c.id ?? ''}`)).toEqual(['send:', 'edit:1001'])
})

test('after a restart a message that is gone, or whose thread is closed, is posted again', async () => {
  for (const gone of ['Unknown Message', 'Thread is archived']) {
    _resetRollingNotes(); calls = []
    await post('T1', note('vale', 'result', 'a'))
    restart()
    removeFails = gone
    clock += 100
    await post('T1', note('vale', 'result', 'b'))
    expect(calls.map(c => c.op)).toEqual(['send', 'send'])
  }
})

test('the operator writing clears the thread\'s saved stretch: after a restart the next note is a new message', async () => {
  await post('T1', note('vale', 'result', 'a'))
  noteOperatorPost('T1')
  restart()
  clock += 100
  await post('T1', note('vale', 'result', 'b'))
  expect(calls.map(c => c.op)).toEqual(['send', 'send'])
  expect(Object.keys(JSON.parse(readFileSync(noteDeps.path, 'utf8')).threads)).toEqual(['T1'])
  expect(JSON.parse(readFileSync(noteDeps.path, 'utf8')).threads.T1.peers[0].headline).toBe('b')
})

test('the operator writing as the first thing after a restart still clears the saved stretch', async () => {
  await post('T1', note('vale', 'result', 'a'))
  restart()
  noteOperatorPost('T1')
  restart()
  clock += 100
  await post('T1', note('vale', 'result', 'b'))
  expect(calls.map(c => c.op)).toEqual(['send', 'send'])
})

test('a saved stretch whose lines do not read right is not taken up', async () => {
  writeFileSync(noteDeps.path, JSON.stringify({ threads: { T1: { messageId: '1001', at: clock, peers: [{ key: 'vale', name: 'vale' }] } } }))
  await post('T1', note('vale', 'result', 'a'))
  expect(calls.map(c => c.op)).toEqual(['send'])
})

test('a saved message id that is not a message id is never deleted', async () => {
  const peers = [{ key: 'vale', name: 'vale', emoji: '⚡', sent: 0, received: 1, at: clock, dir: 'received', type: 'result', headline: 'x' }]
  writeFileSync(noteDeps.path, JSON.stringify({ threads: { T1: { messageId: '1001', at: clock, peers } } }))   // control: a real id is taken up, so the note moves it
  await post('T1', note('vale', 'result', 'a'))
  expect(calls.map(c => c.op)).toEqual(['delete', 'send'])
  for (const messageId of ['../x', 'm1', '', '12 34', '1700000000.']) {
    _resetRollingNotes(); calls = []
    writeFileSync(noteDeps.path, JSON.stringify({ threads: { T1: { messageId, at: clock, peers } } }))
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

test('a saved stretch untouched for two weeks is not taken up', async () => {
  writeFileSync(noteDeps.path, JSON.stringify({ threads: { T1: { messageId: 'old', at: clock - SAVED_TTL_MS - 1, peers: [{ key: 'vale', name: 'vale', emoji: '⚡', sent: 0, received: 1, at: 1, dir: 'received', type: 'result', headline: 'x' }] } } }))
  await post('T1', note('vale', 'result', 'a'))
  expect(calls.map(c => c.op)).toEqual(['send'])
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

test('the time on a line is the platform\'s own, which keeps drawing as time passes', () => {
  expect(real.time(1_700_000_000_000)).toBe('<t:1700000000:R>')   // the suite runs as the discord platform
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
  expect(calls.at(-1)!.text).toBe('🔁 ⚡ vale · 📤0 📨2 · t0 · ← ✅ main')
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
  try { expect(await real.send('T1', 'hello', false)).toBe('x') } finally { (gateway as any).send = realSend }
  expect(sends).toEqual(['hello'])
})

test('the tool result words a rolling note as queued, since it is not awaited', () => {
  const lines = { posted: true, echoed: true, headline: 'x' }
  expect(linesNote(lines, 'rolling')).toBe('; note queued in their thread and yours')
  expect(linesNote(lines, 'lines')).toBe('; one-line note in their thread and yours')
})

// The note stays where the operator is looking: anything posted below it moves it to the bottom.
test('while the note is still the newest message it is edited in place', async () => {
  await post('T1', note('vale', 'result', 'a'))
  clock += 100
  await post('T1', note('vale', 'result', 'b'))
  expect(calls.map(c => c.op)).toEqual(['send', 'edit'])
})

test('with something posted below it, the next note deletes it and posts again at the bottom; later notes edit that one', async () => {
  await post('T1', note('vale', 'result', 'a'))
  tail = 'reply-1'
  clock += 100
  await post('T1', note('vale', 'result', 'b'))
  expect(calls.map(c => `${c.op}:${c.id ?? ''}`)).toEqual(['send:', 'delete:1001', 'send:'])
  expect(calls[2]!.text).toContain('📨2')
  clock += 100
  await post('T1', note('vale', 'result', 'c'))
  expect(calls[3]).toMatchObject({ op: 'edit', id: '1002' })
})

test('a burst of five notes after a reply is one move, then edits', async () => {
  await post('T1', note('vale', 'result', 'a'))
  tail = 'reply-1'
  clock += 100
  for (const h of ['b', 'c', 'd', 'e', 'f']) await post('T1', note('vale', 'result', h))
  clock += 100
  await sleep(80)
  await _rollingSettled()
  expect(calls.filter(c => c.op === 'delete')).toHaveLength(1)
  expect(calls.filter(c => c.op === 'send')).toHaveLength(2)
  expect(calls.at(-1)!.text).toContain('📨6')
})

test('a thread whose newest message is not known reads as the note being newest', async () => {
  await post('T1', note('vale', 'result', 'a'))
  tail = undefined
  clock += 100
  await post('T1', note('vale', 'result', 'b'))
  expect(calls.map(c => c.op)).toEqual(['send', 'edit'])
})

test('after the operator writes, the old note stays as the record and the next note is a new message, with no delete', async () => {
  await post('T1', note('vale', 'result', 'a'))
  noteOperatorPost('T1')
  tail = 'operator-1'
  clock += 100
  await post('T1', note('vale', 'result', 'b'))
  expect(calls.map(c => c.op)).toEqual(['send', 'send'])
})

test('a delete that finds the message gone posts the new message once, and does not edit', async () => {
  await post('T1', note('vale', 'result', 'a'))
  tail = 'reply-1'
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
  tail = 'reply-1'
  removeFails = 'Missing Permissions'
  clock += 100
  await post('T1', note('vale', 'result', 'b'))
  expect(calls.map(c => c.op)).toEqual(['send', 'edit'])
  expect(calls[1]).toMatchObject({ id: '1001' })
  expect(logs.join('\n')).toContain('Missing Permissions')
})

test('a move is one write: it waits out the edit gap like an edit', async () => {
  await post('T1', note('vale', 'result', 'a'))
  tail = 'reply-1'
  await post('T1', note('vale', 'result', 'b'))   // inside the gap: nothing yet
  expect(calls.map(c => c.op)).toEqual(['send'])
  clock += 30
  await sleep(80)
  expect(calls.map(c => c.op)).toEqual(['send', 'delete', 'send'])
})
