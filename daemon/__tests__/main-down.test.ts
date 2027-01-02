// Main down: said on the web page's board, and started again once however many ask.
import { afterEach, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { mainDownSince, restartMain, withMain } from '../../app/main-down.js'
import { startOnce } from '../../cli/start-once.js'
import { transport } from '../../sessions/bridge-transport.js'
import { _setDaemonStartedAtForTesting } from '../../sessions/occupancy.js'
import type { BoardResponse } from '../../shared/web-api.js'
import { waiting } from '../../web/tree.js'

afterEach(() => { transport.delete('main'); _setDaemonStartedAtForTesting(undefined) })

// Guards: main gone with nothing said, a normal start or restart called down, or the notice outliving it.
test('main is down once it has had no bridge for longer than a restart, and not after it is back', () => {
  const now = Date.now()
  const asks = () => {
    const res = withMain({ board: { sessions: [], onYou: null, recent: [] }, threads: {}, own: [], crashed: [] } as unknown as BoardResponse, mainDownSince(now))
    return waiting(res.board, new Set(), new Set(res.crashed)).map(w => [w.id, w.mark, ...w.asks.map(a => a.text)])
  }
  _setDaemonStartedAtForTesting(now - 40_000)
  expect(asks()).toEqual([])
  _setDaemonStartedAtForTesting(now - 50_000)
  expect(asks()).toEqual([['main', 'stuck', "main isn't running. Messages wait until it's back."]])
  transport.set('main', { sessionId: 'main' } as never)
  expect(asks()).toEqual([])
  _setDaemonStartedAtForTesting(now - 500_000)
  transport.delete('main')   // dropped just now
  expect(asks()).toEqual([])
})

// Guards: a stuck main left in place, which the tick then takes for a running one; a running main ended by a late press; a failure answered as done.
test('a restart ends what is left of main, starts it, and says why it did not come back', async () => {
  const did: string[] = []
  let up = false
  const deps = (tick: () => Promise<string | undefined>) => ({ connected: () => up, end: async () => { did.push('end'); return 'stopped' as const }, tick: () => { did.push('tick'); return tick() }, waitMs: 20 })
  expect(await restartMain(deps(async () => 'no plugin'))).toBe("main didn't start: no plugin")
  expect(await restartMain(deps(async () => undefined))).toBe("main didn't come back; see the watchdog log")
  expect(await restartMain(deps(async () => { up = true; return undefined }))).toBeUndefined()
  expect(did).toEqual(['end', 'tick', 'end', 'tick', 'end', 'tick'])
  expect(await restartMain(deps(async () => undefined))).toBeUndefined()
  expect(did).toHaveLength(6)
})

// Guards: the timer's tick and Restart at once starting main twice, the second ending the one that took the waiting messages; or a start that died blocking every later one.
test('two starts at once start main once, and a lock left behind does not hold for good', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hydra-start-')), lock = join(dir, 'lock')
  try {
    let up = false, starts = 0
    const start = async () => { starts++; await Bun.sleep(150); up = true }
    await Promise.all([startOnce(lock, () => up, start), startOnce(lock, () => up, start)])
    expect(starts).toBe(1)
    up = false
    writeFileSync(lock, '')
    utimesSync(lock, new Date(0), new Date(0))
    await startOnce(lock, () => up, start)
    expect([starts, existsSync(lock)]).toEqual([2, false])
  } finally { rmSync(dir, { recursive: true }) }
})
