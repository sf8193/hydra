import { describe, expect, test } from 'bun:test'
import { mkdtempSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { decide } from '../app/web-alerts.js'
import { quietRequest } from '../app/web-quiet.js'
import { changeQuiet, readQuiet, unsnooze } from '../infra/web-quiet.js'
import { saidAskId, type HomeBoard } from '../shared/home-board.js'
import type { BoardResponse, Quiet } from '../shared/web-api.js'
import { boardOf } from '../web/board.js'

const NOW = 1_000_000, THREAD = 'web-00000000-0000-4000-8000-000000000001'
const file = () => join(mkdtempSync(join(tmpdir(), 'quiet-')), 'web-quiet.json')
const id = (text: string) => saidAskId('birch', text)
/** A board where birch, with no row, asks each of `asks`; crashed, it is stuck. */
const res = (asks: string[], quiet: Quiet, crashed: string[] = []): BoardResponse => ({
  board: { sessions: [], recent: [], onYou: { needs: asks.map(text => ({ session: { sessionId: 'birch', name: 'birch', url: '' }, text, since: 0 })) } } as unknown as HomeBoard,
  threads: { birch: THREAD }, own: [], crashed, starting: [], mainThread: 'web-main', quiet, asks: asks.map(text => ({ askId: id(text), canSnooze: true })),
}) as unknown as BoardResponse
const later = (...asks: string[]): Quiet => ({ snoozedUntil: Object.fromEntries(asks.map(a => [id(a), NOW + 10])), mutedThreads: {} })

describe('Later and mute', () => {
  // Guards against a put-off question still counted, or gone from its own chat, or a changed one staying hidden.
  test('a put-off question leaves the count, not the chat', () => {
    const board = boardOf(res(['Merge?'], later('Merge?')))
    expect(board.waiting).toEqual([])
    expect(board.needsIn(THREAD).flatMap(w => w.asks.map(a => a.text))).toEqual(['Merge?'])
    expect(boardOf(res(['Merge now?'], later('Merge?'))).waiting).toHaveLength(1)
  })
  // Guards against a crashed session, or a bare hold that says nothing new the next time, being hidden.
  test('only a question can be put off', () => {
    expect(boardOf(res(['birch crashed'], later('birch crashed'), ['birch'])).waiting).toHaveLength(1)
  })
  test('a bare hold cannot be put off', () => {
    const bare = res([], later('Needs you'))
    bare.board.sessions = [{ sessionId: 'birch', name: 'birch', description: '', holds: true, status: { state: 'working' } }] as unknown as HomeBoard['sessions']
    expect(boardOf(bare).waiting.map(w => w.asks.map(a => a.text))).toEqual([['Needs you']])
    expect(boardOf(bare).puttableIn(THREAD)).toEqual([])
  })
  // Guards against a guest's bare hold in the chat taking away "Bring back", or a row that asks nothing reading as put off.
  test('a chat is put off when its questions are, and only the rows that asked them', () => {
    const chat = res(['Ship?'], later('Ship?'))
    chat.threads = { birch: THREAD, guest: THREAD }
    chat.board.sessions = [{ sessionId: 'guest', name: 'guest', description: '', holds: true, status: { state: 'working' } }] as unknown as HomeBoard['sessions']
    const board = boardOf(chat)
    expect(board.laterIn(THREAD)).toBe(NOW + 10)
    expect(board.every.map(r => [r.s.sessionId, r.later])).toEqual([['guest', undefined]])
    // The guest still waits, so the block is not quiet.
    expect(board.quietIn(THREAD)).toBe(false)
  })
  // Guards against a card with no need of its own reading as put off.
  test('a chat with nothing on the board is not quiet', () => {
    expect(boardOf(res([], later())).quietIn(THREAD)).toBe(false)
  })
  // Guards against a muted session alerting, or one that waited through the mute never alerting.
  test('mute holds the alert until its time', () => {
    const { waiting } = boardOf(res(['Merge?'], { snoozedUntil: {}, mutedThreads: {} }))
    const held = decide(waiting, {}, NOW, () => true)
    expect(held.send).toEqual([])
    expect(decide(waiting, held.told, NOW + 60_000).send).toHaveLength(1)
  })
  // Guards against a bad file hiding everything, past entries piling up, and writing there leaving it put off.
  test('the file keeps only what still holds', () => {
    const path = file()
    writeFileSync(path, '{nonsense')
    expect(readQuiet(path, NOW)).toEqual({ snoozedUntil: {}, mutedThreads: {} })
    changeQuiet({ kind: 'snooze', askIds: ['a-1', 'a-2'], until: Date.now() + 60_000 }, path)
    changeQuiet({ kind: 'mute', thread: 'web-2', until: null }, path)
    changeQuiet({ kind: 'mute', thread: 'web-3', until: NOW }, path, NOW - 1)
    unsnooze(askId => askId === 'a-1', path)
    // A mute until turned on stays.
    expect(readQuiet(path)).toEqual({ snoozedUntil: { 'a-2': expect.any(Number) }, mutedThreads: { 'web-2': null } })
    // A hydra from before kept what was put off by words, and its mutes under another name.
    writeFileSync(path, JSON.stringify({ later: { [THREAD]: { 'Merge?': 9e15 } }, done: { [THREAD]: { s1: { a: 1 } } }, muted: { 'web-2': null } }))
    expect(readQuiet(path)).toEqual({ snoozedUntil: {}, mutedThreads: { 'web-2': null } })
  })
  // Outside input. Guards against a path as a chat id, or a time so far off that a question is as good as deleted.
  test('takes only a whole change with a sane time', () => {
    const snooze = { kind: 'snooze', askIds: ['a-1'], until: NOW + 5 }
    expect([quietRequest(snooze, NOW), quietRequest({ ...snooze, until: 0 }, NOW)]).toEqual([snooze, { ...snooze, until: 0 }] as never)
    for (const bad of [null, { ...snooze, askIds: [] }, { ...snooze, askIds: [1] }, { ...snooze, askIds: ['a-1', 'tr:birch:attention'] }, { ...snooze, until: 1e18 }, { ...snooze, until: -Infinity }, { kind: 'done', targets: [] }, { kind: 'done', targets: [{ askId: 'a-1' }] }, { kind: 'mute', thread: '../x', until: null }, { kind: 'mute', thread: THREAD, until: NOW - 1 }, { kind: 'mute', thread: THREAD, until: 1e18 }])
      expect(quietRequest(bad, NOW)).toBeUndefined()
  })
})
