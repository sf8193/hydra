import { afterEach, beforeEach, expect, setSystemTime, spyOn, test } from 'bun:test'
import * as fs from 'fs'
import { mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { unchangedRead } from '../../infra/unchanged-read.js'
import { rewrite } from './rewrite.js'

let dir: string, file: string
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'unchanged-')); file = join(dir, 'f'); setSystemTime(new Date(Date.now() + 60_000)) })
afterEach(() => { setSystemTime(); rmSync(dir, { recursive: true, force: true }) })

test('a read that found nothing is made again, though the file has not changed', () => {
  writeFileSync(file, 'x')
  let reads = 0
  const read = unchangedRead(() => { reads++; return null })
  expect([read(file), read(file)]).toEqual([null, null])
  expect(reads).toBe(2)
})

test('a write that lands during the read is seen at the next call', () => {
  writeFileSync(file, 'busy')
  let during = () => rewrite(file, 'idle')
  const read = unchangedRead(path => { const text = readFileSync(path, 'utf8'); during(); during = () => {}; return { text } })
  expect(read(file)?.text).toBe('busy')
  expect(read(file)?.text).toBe('idle')
})

test('no file: null, and its old answer is not kept for the file that comes after it', () => {
  const read = unchangedRead(path => ({ text: readFileSync(path, 'utf8') }))
  writeFileSync(file, 'old'); read(file); rmSync(file)
  expect(read(file)).toBeNull()
  writeFileSync(file, 'new')
  expect(read(file)?.text).toBe('new')
})

test('no more than the most allowed are remembered: the one longest unused goes', () => {
  const reads: string[] = []
  const read = unchangedRead(path => { reads.push(path); return { path } }, 2)
  const [a, b, c] = ['a', 'b', 'c'].map(n => { const p = join(dir, n); writeFileSync(p, n); return p })
  read(a); read(b); read(a); read(c)   // b is the one longest unused
  expect(reads).toEqual([a, b, c])
  read(a); read(c)
  expect(reads).toEqual([a, b, c])
  read(b)
  expect(reads).toEqual([a, b, c, b])
})

// A coarse change time hides the second write, and the daemon is held before it keeps what it read: the file was not settled when it was asked.
test('a file written just before it is read is read again, however long the daemon is held in between', () => {
  writeFileSync(file, 'idle')
  const at = statSync(file, { bigint: true }), stat = spyOn(fs, 'statSync').mockImplementation((() => at) as unknown as typeof fs.statSync)
  const written = Number(at.ctimeMs)
  setSystemTime(new Date(written + 1))
  let held = () => { writeFileSync(file, 'busy'); setSystemTime(new Date(written + 1_501)) }
  const read = unchangedRead(path => { const text = readFileSync(path, 'utf8'); held(); held = () => {}; return { text } })
  try {
    expect(read(file)?.text).toBe('idle')
    expect(read(file)?.text).toBe('busy')
  } finally { stat.mockRestore() }
})

test('a file rewritten at the same length with its modified time put back is read again', () => {
  const read = unchangedRead(path => ({ text: readFileSync(path, 'utf8') })), then = new Date(1_700_000_000_000)
  writeFileSync(file, 'busy'); utimesSync(file, then, then)
  expect(read(file)?.text).toBe('busy')
  rewrite(file, 'idle'); utimesSync(file, then, then)
  expect(read(file)?.text).toBe('idle')
})
