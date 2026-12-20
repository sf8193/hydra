// The goal of the rolling notes, as an invariant: a thread never holds more than one notes message, whatever happens to it.
// A simulated thread (messages, archive state, ids like a platform's) is driven through random interleavings from fixed seeds, and the notes
// messages are counted after every step.
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, expect, test } from 'bun:test'
import { forgetNote, noteDeps, postNote, _resetRollingNotes, _rollingSettled } from '../../app/rolling-notes.js'
import { _resetTails, noteTail, tailOf } from '../../infra/thread-tail.js'
import { noteWhere, ROLLING_IDLE_MS } from '../../shared/rolling-notes.js'
import type { Note } from '../../infra/quiet-send.js'

type Msg = { id: string; kind: 'notes' | 'other'; text: string }
let thread: Msg[]
let seq: bigint
let archived: boolean
let removeFailNext: number
let sendFailNext: number
let clock: number
let unseen: string[]
const real = { ...noteDeps }
const T = 'T1'
const nextId = () => String(++seq)
const count = () => thread.filter(m => m.kind === 'notes').length
const err = (m: string) => new Error(m)

beforeEach(() => {
  _resetRollingNotes(); _resetTails()
  thread = []; seq = 1_000_000_000_000_000_000n; archived = false; removeFailNext = 0; sendFailNext = 0; clock = 1_000_000; unseen = []
  noteDeps.path = join(tmpdir(), `rolling-notes-one-${process.pid}.json`)
  _resetRollingNotes()
  noteDeps.now = () => clock
  noteDeps.gapMs = 0
  noteDeps.time = at => `t${at}`
  noteDeps.log = () => {}
  noteDeps.newest = tid => tailOf(tid)
  noteDeps.lost = e => (e as Error).message === 'Unknown Message' ? 'gone' : (e as Error).message === 'Thread is archived' ? 'closed' : undefined
  // Like the gateways: a post reopens an archived thread and is reported as seen.
  noteDeps.send = async (tid, text) => {
    if (sendFailNext > 0) { sendFailNext--; throw err('down') }
    archived = false
    const id = nextId(); thread.push({ id, kind: 'notes', text }); noteTail(tid, id); return id
  }
  noteDeps.edit = async (_tid, id, text) => {
    const m = thread.find(x => x.id === id)
    if (!m) throw err('Unknown Message')
    if (archived) throw err('Thread is archived')
    m.text = text
  }
  noteDeps.remove = async (_tid, id) => {
    if (removeFailNext > 0) { removeFailNext--; throw err('Internal Server Error') }
    const i = thread.findIndex(x => x.id === id)
    if (i < 0) throw err('Unknown Message')
    if (archived) throw err('Thread is archived')
    thread.splice(i, 1)
  }
})
afterEach(() => { _resetRollingNotes(); Object.assign(noteDeps, real) })

const mk = (peer: string): Note => ({
  where: noteWhere('rolling', 'result') as 'fold',
  line: 'x',
  entry: { peer: { key: peer, name: peer, emoji: '⚡' }, dir: 'received', type: 'result', headline: `${peer} @${clock}`, at: clock },
})

type Ev = 'operator' | 'operatorUnseen' | 'replay' | 'reply' | 'note' | 'burst' | 'restart' | 'lost' | 'deleteFails' | 'postFails' | 'archive' | 'idle' | 'quiet60' | 'kill' | 'threadDeleted'
const EVENTS: Ev[] = ['operator', 'operatorUnseen', 'replay', 'reply', 'note', 'note', 'note', 'burst', 'restart', 'lost', 'deleteFails', 'postFails', 'archive', 'idle', 'quiet60', 'kill', 'threadDeleted']
const PEERS = ['a', 'b', 'c', 'd']

async function step(ev: Ev, rnd: () => number): Promise<void> {
  const peer = () => PEERS[Math.floor(rnd() * PEERS.length)]!
  switch (ev) {
    case 'operator': { archived = false; const id = nextId(); thread.push({ id, kind: 'other', text: 'operator' }); noteTail(T, id); break }
    case 'operatorUnseen': { const id = nextId(); thread.push({ id, kind: 'other', text: 'operator' }); unseen.push(id); break }   // lost to a gap in the connection
    case 'replay': for (const id of unseen) noteTail(T, id); unseen = []; break
    case 'reply': { archived = false; const id = nextId(); thread.push({ id, kind: 'other', text: 'reply' }); noteTail(T, id); break }
    case 'note': clock += 10; await postNote(T, mk(peer())); break
    case 'burst': for (let i = 0; i < 5; i++) { clock += 1; void postNote(T, mk(peer())) } break
    case 'restart': _resetRollingNotes(true); _resetTails(); break   // memory and tails gone, the file stays
    case 'lost': thread = thread.filter(m => m.kind !== 'notes'); break
    case 'deleteFails': removeFailNext = 1; break
    case 'postFails': sendFailNext = 1 + Math.floor(rnd() * 2); break
    case 'archive': archived = true; break
    case 'idle': clock += ROLLING_IDLE_MS + 1; break
    case 'quiet60': clock += 60 * 86_400_000; break   // two months with nothing, then whatever comes next
    case 'kill': break   // a session killed on purpose, then respawned or resumed in the thread: the notes belong to the thread, and nothing is forgotten
    case 'threadDeleted': thread = []; unseen = []; archived = false; forgetNote(T); _resetTails(); break
  }
  await _rollingSettled()
}

function mulberry(seed: number) { return () => { seed |= 0; seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296 } }

test('whatever happens to a thread, it never holds more than one notes message: 400 fixed seeds of 40 random events', async () => {
  for (let seed = 1; seed <= 400; seed++) {
    _resetRollingNotes(); _resetTails()
    thread = []; archived = false; removeFailNext = 0; sendFailNext = 0; clock = 1_000_000; unseen = []
    const rnd = mulberry(seed), trace: string[] = []
    for (let i = 0; i < 40; i++) {
      const ev = EVENTS[Math.floor(rnd() * EVENTS.length)]!
      trace.push(ev)
      await step(ev, rnd)
      if (count() > 1) throw new Error(`seed ${seed}: ${count()} notes messages after ${trace.join(', ')}`)
    }
  }
}, 120_000)

test('without a failure in the way, a note leaves exactly one message, at the bottom, after any mix of operator posts, replies, restarts, kills and a day of quiet', async () => {
  const calm: Ev[] = ['operator', 'reply', 'note', 'burst', 'restart', 'kill', 'idle', 'quiet60', 'lost', 'archive']
  for (let seed = 1; seed <= 200; seed++) {
    _resetRollingNotes(); _resetTails()
    thread = []; archived = false; clock = 1_000_000
    const rnd = mulberry(seed + 5000)
    for (let i = 0; i < 30; i++) {
      const ev = calm[Math.floor(rnd() * calm.length)]!
      await step(ev, rnd)
      if (ev === 'note' || ev === 'burst') {
        expect(count()).toBe(1)
        expect(thread.at(-1)!.kind).toBe('notes')
      }
    }
  }
}, 120_000)
