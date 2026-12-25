// A link to a PR in a reply watches it: announced in the thread once, when the watch starts. A PR already watched or
// already ended posts nothing. A watch a link started belongs to whoever explicitly asks for it, and its CI lines go
// only there.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import {
  prWatchDeps, autoWatch, watchPr, unwatchPr, listWatches, parsePersistedWatches, _pollForTesting, _setPortsForTesting, _setWatchForTesting, type WatchEntry,
} from '../pr-watch.js'
import type { DeliverOutcome } from '../../../app/targets.js'
import { registry } from '../../../sessions/registry.js'
import { gateway } from '../../../infra/config.js'

process.stderr.write = (() => true) as any

const pr = (n: number) => `https://github.com/o/r/pull/${n}`
const BOARD = [21, 22, 23, 24, 25].map(pr)   // an hourly check-in board's five PR links
const real = { api: prWatchDeps.api, send: gateway.send, pin: gateway.pin, unpin: gateway.unpin }

let posted: Array<{ chat: string; text: string }> = []
let delivered: Array<{ to: string; text: string }> = []
let merged = new Set<number>()
let ci: 'success' | 'failure' = 'success'

const watchOf = (url: string) => listWatches().find(w => w.prUrl === url)
const postsIn = (chat: string) => posted.filter(p => p.chat === chat).map(p => p.text)
// autoWatch starts its watches without waiting on them, as the reply path does: let them land.
const settle = async () => { for (let i = 0; i < 10; i++) await Bun.sleep(1) }

beforeEach(() => {
  posted = []; delivered = []; merged = new Set(); ci = 'success'
  registry.set('s-pm', { sessionId: 's-pm', threadId: 'thread-pm', tmuxName: 'pm' } as any)
  registry.set('s-builder', { sessionId: 's-builder', threadId: 'thread-b', tmuxName: 'builder' } as any)
  prWatchDeps.api = async (endpoint: string) => {
    const m = endpoint.match(/pulls\/(\d+)$/)
    if (m) {
      const n = Number(m[1])
      return merged.has(n) ? { state: 'closed', merged: true, title: `PR ${n}`, head: { sha: 'h1' } } : { state: 'open', title: `PR ${n}`, head: { sha: 'h1' }, mergeable: true }
    }
    if (endpoint.includes('check-runs')) return { check_runs: [{ name: 'ci', status: 'completed', conclusion: ci, html_url: '' }] }
    if (endpoint.endsWith('/status')) return { statuses: [] }
    return []
  }
  _setPortsForTesting({
    deliver: async (t, text) => { delivered.push({ to: t.to, text }); return { ok: true, status: 'queued', sessionId: 's', sessionName: 's', threadId: t.to, revived: false } as DeliverOutcome },
    onWatchRemoved: () => {},
  })
  ;(gateway as any).send = async (chat: string, text: string) => { posted.push({ chat, text }); return { id: `m${posted.length}` } }
  ;(gateway as any).pin = async () => {}
  ;(gateway as any).unpin = async () => {}
})

afterEach(() => {
  for (const w of listWatches()) unwatchPr(w.prUrl)
  Object.assign(prWatchDeps, { api: real.api })
  Object.assign(gateway as any, { send: real.send, pin: real.pin, unpin: real.unpin })
  registry.delete('s-pm'); registry.delete('s-builder')
})

describe('auto-watch announces only when a watch starts', () => {
  test('the first link posts the pin line and one auto-watching line; the same link again posts nothing', async () => {
    autoWatch('s-pm', `status: ${pr(21)}`)
    await settle()
    expect(postsIn('thread-pm')).toEqual([`[#21](${pr(21)}) PR 21`, `_Auto-watching_ ${pr(21)}`])
    expect(watchOf(pr(21))).toMatchObject({ to: 'thread-pm', auto: true })

    posted = []
    autoWatch('s-pm', `status again: ${pr(21)}`)
    await settle()
    expect(posted).toEqual([])
  })

  test('a link to a merged or closed PR starts no watch and posts nothing', async () => {
    merged.add(21)
    autoWatch('s-pm', pr(21))
    await settle()
    expect(posted).toEqual([])
    expect(watchOf(pr(21))).toBeUndefined()
    expect(await watchPr(pr(21), 's-pm', 'thread-pm')).toBe(`not watching ${pr(21)} — it is merged`)
  })

  test('another thread linking a watched PR posts nothing and leaves the watch where it is', async () => {
    autoWatch('s-builder', pr(21))
    await settle()
    posted = []
    autoWatch('s-pm', pr(21))
    await settle()
    expect(posted).toEqual([])
    expect(watchOf(pr(21))!.to).toBe('thread-b')
  })

  test('an hourly board of 5 PR links: 10 lines in its first hour, 0 after; 0 every hour once they are merged', async () => {
    const board = `check-in\n${BOARD.map(u => `- ${u}`).join('\n')}`
    autoWatch('s-pm', board)
    await settle()
    expect(postsIn('thread-pm')).toHaveLength(10)

    posted = []
    autoWatch('s-pm', board)   // an hour later, all still open
    await settle()
    expect(posted).toEqual([])

    for (const n of [21, 22, 23, 24, 25]) merged.add(n)
    for (const w of listWatches()) await _pollForTesting(w)   // the poll ends each watch
    expect(listWatches()).toEqual([])
    for (let hour = 0; hour < 3; hour++) autoWatch('s-pm', board)
    await settle()
    expect(posted).toEqual([])   // before: each board re-watched all 5, 2 lines each, 10 lines an hour
  })
})

describe('CI lines go only to the watch\'s owner', () => {
  const failingPoll = async (url: string) => { ci = 'failure'; await _pollForTesting(watchOf(url)!) }

  test('a PR linked by a board, then watched by its builder: the watch, its pin and its CI lines move to the builder', async () => {
    autoWatch('s-pm', pr(21))
    await settle()
    posted = []
    expect(await watchPr(pr(21), 's-builder', 'thread-b', { notifyGreen: true })).toBe(`watching ${pr(21)} — moved here from thread thread-pm — will now post when CI goes green`)
    await settle()
    expect(watchOf(pr(21))).toMatchObject({ to: 'thread-b', threadId: 'thread-b', notifyGreen: true })
    expect(watchOf(pr(21))!.auto).toBeUndefined()
    expect(postsIn('thread-b')).toEqual([`[#21](${pr(21)}) PR 21`])
    expect(postsIn('thread-pm')).toEqual([])

    await failingPoll(pr(21))
    expect(delivered.map(d => d.to)).toEqual(['thread-b'])
    expect(delivered[0].text).toContain('CI Failed')
  })

  test('a watch someone asked for is not taken: another explicit watch coexists on its own target and does not steal the first', async () => {
    await watchPr(pr(21), 's-builder', 'thread-b')
    const res = await watchPr(pr(21), 's-pm', 'thread-pm', { wakeOn: ['close'] })
    expect(res).toContain('wakes you on: merge or close. Not on: review feedback, green.')
    expect(listWatches().filter(w => w.prUrl === pr(21)).map(w => w.to).sort()).toEqual(['thread-b', 'thread-pm'])
    await failingPoll(pr(21))
    expect(delivered.map(d => d.to)).toEqual(['thread-b'])
  })

  test('the session that linked it asking for it keeps it, now as its own: a later watch from elsewhere coexists without moving it', async () => {
    autoWatch('s-pm', pr(21))
    await settle()
    expect(await watchPr(pr(21), 's-pm', 'thread-pm')).toBe(`already watching ${pr(21)} (→ thread thread-pm)`)
    expect(watchOf(pr(21))!.auto).toBeUndefined()
    await watchPr(pr(21), 's-builder', 'thread-b')
    expect(listWatches().filter(w => w.prUrl === pr(21)).map(w => w.to).sort()).toEqual(['thread-b', 'thread-pm'])
  })

  test('a watch persisted without the field reads as asked for (not taken over by another caller)', async () => {
    const [loaded] = parsePersistedWatches(JSON.stringify([{ prUrl: pr(21), owner: 'o', repo: 'r', prNumber: 21, to: 'thread-pm', revive: true, threadId: 'thread-pm', lastCheckedAt: '', lastReviewCommentId: 0, lastIssueCommentId: 0, lastReviewId: 0, lastHeadSha: 'h1', lastCheckStatus: 'success', createdAt: 1 } satisfies WatchEntry]))
    _setWatchForTesting(loaded)
    await watchPr(pr(21), 's-builder', 'thread-b')
    expect(listWatches().filter(w => w.prUrl === pr(21)).map(w => w.to).sort()).toEqual(['thread-b', 'thread-pm'])
  })

  for (const first of ['link', 'explicit watch'] as const) {
    test(`a link and an explicit watch of one PR at once (${first} first): one watch, the explicit caller's`, async () => {
      const link = () => autoWatch('s-pm', pr(21))
      const ask = () => watchPr(pr(21), 's-builder', 'thread-b')
      const asked = first === 'link' ? (link(), ask()) : (() => { const p = ask(); link(); return p })()
      await asked
      await settle()
      expect(listWatches()).toHaveLength(1)
      expect(watchOf(pr(21))).toMatchObject({ to: 'thread-b', threadId: 'thread-b' })
      expect(watchOf(pr(21))!.auto).toBeUndefined()
    })
  }

  test('a moved watch whose PR merges while its new pin is still posting leaves no pin behind', async () => {
    let release!: () => void
    const gate = new Promise<void>(r => { release = r })
    const send = gateway.send
    const pinned = new Set<string>()
    ;(gateway as any).pin = async (chat: string, id: string) => { pinned.add(`${chat}:${id}`) }
    ;(gateway as any).unpin = async (chat: string, id: string) => { pinned.delete(`${chat}:${id}`) }
    autoWatch('s-pm', pr(21))
    await settle()
    ;(gateway as any).send = async (chat: string, text: string) => { if (chat === 'thread-b' && text.startsWith('[#21]')) await gate; return send(chat, text) }
    await watchPr(pr(21), 's-builder', 'thread-b')   // moves; thread-b's pin is now posting
    merged.add(21)
    await _pollForTesting(watchOf(pr(21))!)         // the poll ends the watch before that pin lands
    expect(watchOf(pr(21))).toBeUndefined()
    release()
    await settle()
    expect(posted.some(p => p.chat === 'thread-b' && p.text.startsWith('[#21]'))).toBe(true)
    expect([...pinned]).toEqual([])
  })

  test('a watch moved while its first pin is still posting is pinned in its new thread, not the old one', async () => {
    let release!: () => void
    const gate = new Promise<void>(r => { release = r })
    const send = gateway.send
    const pins: string[] = [], unpins: string[] = []
    ;(gateway as any).pin = async (chat: string, id: string) => { pins.push(`${chat}:${id}`) }
    ;(gateway as any).unpin = async (chat: string, id: string) => { unpins.push(`${chat}:${id}`) }
    ;(gateway as any).send = async (chat: string, text: string) => { if (chat === 'thread-pm' && text.startsWith('[#21]')) await gate; return send(chat, text) }
    autoWatch('s-pm', pr(21))
    await settle()
    await watchPr(pr(21), 's-builder', 'thread-b')   // moves while thread-pm's pin is still posting
    await settle()
    release()
    await settle()
    const pmPin = posted.find(p => p.chat === 'thread-pm' && p.text.startsWith('[#21]'))
    expect(pmPin).toBeDefined()
    expect(watchOf(pr(21))).toMatchObject({ threadId: 'thread-b' })
    expect(pins.some(p => p.startsWith('thread-b:'))).toBe(true)
    expect(pins.filter(p => p.startsWith('thread-pm:')).every(p => unpins.includes(p))).toBe(true)
    expect(watchOf(pr(21))!.pinMessageId).toBe(pins.find(p => p.startsWith('thread-b:'))!.split(':')[1])
  })
})
