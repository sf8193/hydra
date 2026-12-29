import { afterEach, beforeEach, expect, setSystemTime, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { unchangedRead } from '../../infra/unchanged-read.js'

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
  let during = () => writeFileSync(file, 'idle')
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
