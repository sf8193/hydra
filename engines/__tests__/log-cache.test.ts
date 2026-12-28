import { expect, test } from 'bun:test'
import { appendFileSync, mkdtempSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { cachedLogRead } from '../log-cache.js'

// Guards: every read parsing an unchanged log again; a changed one served stale; main's chats evicting each other; a gone log still answered.
test('parses a log again only when its file changed, once for each thing asked of it', () => {
  const dir = mkdtempSync(join(tmpdir(), 'log-cache-'))
  const path = join(dir, 'log.jsonl')
  writeFileSync(path, 'a')
  let parses = 0
  const read = (key: string) => cachedLogRead(path, key, () => ({ n: ++parses }))!.n
  expect([read('x'), read('x'), read('y'), read('x'), read('y')]).toEqual([1, 1, 2, 1, 2])
  appendFileSync(path, 'b')
  expect([read('x'), read('x')]).toEqual([3, 3])
  utimesSync(path, new Date(0), new Date(0))
  expect(read('x')).toBe(4)
  // Another file of the same size and time, moved into its place.
  const other = join(dir, 'other')
  writeFileSync(other, 'cd')
  utimesSync(other, new Date(0), new Date(0))
  expect(statSync(other).size).toBe(statSync(path).size)
  renameSync(other, path)
  expect(read('x')).toBe(5)
  rmSync(path)
  expect(cachedLogRead(path, 'x', () => ({ n: 0 }))).toBeNull()
  rmSync(dir, { recursive: true })
})
