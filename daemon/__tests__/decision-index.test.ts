// The open-cards index (infra/decision-log.ts): a board build reads no file when nothing changed, appendLog keeps it current, and a write by
// another process rebuilds it.
import { afterEach, expect, test } from 'bun:test'
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { DECISIONS_LOG, _forgetIndexesForTesting, _indexBuildsForTesting, appendLog, openCards, openDecisions, readLog } from '../../infra/decision-log.js'
import { NOW, asked } from './decision-fixtures.js'

const dirs: string[] = []
const tmp = () => { const d = mkdtempSync(join(tmpdir(), 'index-')); dirs.push(d); return d }
afterEach(() => { _forgetIndexesForTesting(); for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }) })
const ask = (id: string, expiresAt = '2099-01-01T00:00:00Z') => ({ ...asked, id, expiresAt })
const close = (id: string) => ({ event: 'closed', id, how: 'voided', by: 'kid', evidence: { text: 'x', at: '2026-12-13T00:00:00Z' }, at: '2026-12-13T00:00:00Z' }) as any
const ids = (dir: string) => openCards(dir, NOW).map(a => a.id)

test('a build with nothing changed reads no file; an append through appendLog keeps the index without a read', () => {
  const dir = tmp()
  writeFileSync(join(dir, DECISIONS_LOG), [ask('a000000001'), ask('a000000002'), close('a000000001')].map(e => '\n' + JSON.stringify(e)).join(''))
  const before = _indexBuildsForTesting()
  expect(ids(dir)).toEqual(['a000000002'])
  expect(_indexBuildsForTesting()).toBe(before + 1)
  for (let i = 0; i < 5; i++) ids(dir)
  expect(_indexBuildsForTesting()).toBe(before + 1)
  appendLog(dir, ask('a000000003') as any)
  expect(ids(dir)).toEqual(['a000000002', 'a000000003'])
  appendLog(dir, close('a000000002'))
  expect(ids(dir)).toEqual(['a000000003'])
  expect(_indexBuildsForTesting()).toBe(before + 1)
  // The index answers as the whole log does.
  expect(ids(dir)).toEqual(openDecisions(readLog(dir), NOW).map(a => a.id))
})

test('a write by another process, or a missing file, is seen: the index is rebuilt only then', () => {
  const dir = tmp()
  expect(ids(dir)).toEqual([])   // no log yet
  appendFileSync(join(dir, DECISIONS_LOG), '\n' + JSON.stringify(ask('a000000001')))
  expect(ids(dir)).toEqual(['a000000001'])
  const built = _indexBuildsForTesting()
  appendFileSync(join(dir, DECISIONS_LOG), '\n' + JSON.stringify(close('a000000001')))   // not through appendLog
  expect(ids(dir)).toEqual([])
  expect(_indexBuildsForTesting()).toBe(built + 1)
  // An expiry is read at the time asked, with no file read.
  appendLog(dir, ask('a000000002', '2026-12-13T00:10:00Z') as any)
  expect(openCards(dir, NOW).map(a => a.id)).toEqual([])
  expect(openCards(dir, NOW - 3_600_000).map(a => a.id)).toEqual(['a000000002'])
})

// appendLog updates the index in place only when it still matches the file: a foreign line written since it was built would otherwise
// be missed for good, because the append's own new signature covers it.
test('another process writes, then the daemon appends before any read: the foreign line is in the index too', () => {
  const dir = tmp()
  appendLog(dir, ask('a000000001') as any)
  expect(ids(dir)).toEqual(['a000000001'])   // the index is built and current
  appendFileSync(join(dir, DECISIONS_LOG), '\n' + JSON.stringify(close('a000000001')))   // a foreign write, not through appendLog
  appendLog(dir, ask('a000000002') as any)
  expect(ids(dir)).toEqual(['a000000002'])
  expect(ids(dir)).toEqual(openDecisions(readLog(dir), NOW).map(a => a.id))
})
