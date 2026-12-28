// The watch on running sessions' logs, over real files.
import { afterEach, expect, test } from 'bun:test'
import { appendFileSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { watchLogs } from '../../app/web-watch.js'

const dir = mkdtempSync(join(tmpdir(), 'hydra-watch-'))
afterEach(() => rmSync(dir, { recursive: true, force: true }))

// Guards: a write not told, a burst told many times, a renamed or missing log crashing or staying watched, and a cleared watch still telling.
test('tells once of writes close together, follows a replaced file, and is silent once cleared or stopped', async () => {
  const path = join(dir, 'log'), told: string[] = []
  writeFileSync(path, '')
  let targets = [{ key: 'k', thread: 't', path }, { key: 'gone', thread: 'u', path: join(dir, 'none') }]
  const logs = watchLogs(target => told.push(target.key))
  const watched = { sync: () => logs.sync(targets), clear: logs.clear, stop: logs.stop }
  // A second watch, written to after what is being looked at: once it has told, any tell owed before it has come. A write can be
  // missed as other watches open, so it is written again, further apart than the debounce so that no tell of its own is left owing.
  const marker = join(dir, 'marker')
  writeFileSync(marker, '')
  let marks = 0
  const witness = watchLogs(() => marks++)
  witness.sync([{ key: 'm', thread: 'm', path: marker }])
  const settle = async () => {
    const before = marks
    for (let i = 0; i < 300 && marks === before; i++) {
      if (i % 50 === 0) appendFileSync(marker, '.')
      await Bun.sleep(10)
    }
    expect(marks).toBeGreaterThan(before)
  }
  const wrote = async () => { told.length = 0; appendFileSync(path, 'x'); appendFileSync(path, 'y'); await settle(); return told }
  watched.sync()
  await settle()
  expect(await wrote()).toEqual(['k'])
  renameSync(path, join(dir, 'old'))
  await settle()
  writeFileSync(path, '')
  watched.sync()
  await settle()
  expect(await wrote()).toEqual(['k'])
  // Renamed, then no longer wanted before the tell is due: the tell goes with the watch.
  told.length = 0
  renameSync(path, join(dir, 'older'))
  await Bun.sleep(20)
  targets = []
  watched.sync()
  await settle()
  expect(told).toEqual([])
  writeFileSync(path, '')
  targets = [{ key: 'k', thread: 't', path }]
  watched.sync()
  await settle()
  // Dropped with a tell still due: nothing is told of the log it named.
  told.length = 0
  appendFileSync(path, 'x')
  await Bun.sleep(20)
  targets = []
  watched.sync()
  await settle()
  expect(told).toEqual([])
  targets = [{ key: 'k', thread: 't', path }]
  watched.sync()
  watched.clear()
  expect(await wrote()).toEqual([])
  watched.sync()
  targets = []
  watched.sync()
  expect(await wrote()).toEqual([])
  targets = [{ key: 'k', thread: 't', path }]
  watched.stop()
  watched.sync()
  expect(await wrote()).toEqual([])
  witness.stop()
})
