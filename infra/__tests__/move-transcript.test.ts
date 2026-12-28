import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { copyTranscript, findTranscript } from '../move-transcript.js'

let root: string, src: string, dst: string
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'move-'))
  src = join(root, 'src'), dst = join(root, 'dst')
  mkdirSync(join(src, 'projects', '-w', 'c1', 'tool-results'), { recursive: true })
  writeFileSync(join(src, 'projects', '-w', 'c1.jsonl'), 'one\n')
  writeFileSync(join(src, 'projects', '-w', 'c1', 'tool-results', 'r.txt'), 'out')
})
afterEach(() => rmSync(root, { recursive: true, force: true }))
const at = (dir: string, ...p: string[]) => join(dir, 'projects', '-w', ...p)
const read = (dir: string, ...p: string[]) => readFileSync(at(dir, ...p), 'utf8')
/** Every file under `dir` with its words and time: what "the source is only read" is checked against. */
const snapshot = (dir: string) => (readdirSync(dir, { recursive: true }) as string[]).sort()
  .map(f => { const s = statSync(join(dir, f)); return [f, s.isFile() ? readFileSync(join(dir, f), 'utf8') : '', s.mtimeMs] })
const later = (path: string, s: number) => utimesSync(path, Date.now() / 1000 + s, Date.now() / 1000 + s)

describe('copyTranscript', () => {
  // Guards: tool results left behind, or the source changed by a move.
  test('copies the transcript and its folder, and leaves the source as it was', () => {
    const before = snapshot(src)
    expect(copyTranscript(src, dst, 'c1')).toEqual({ projectDir: '-w', bytes: 4, siblingFiles: 1, skipped: false })
    expect([read(dst, 'c1.jsonl'), read(dst, 'c1', 'tool-results', 'r.txt')]).toEqual(['one\n', 'out'])
    expect(readdirSync(at(dst)).sort()).toEqual(['c1', 'c1.jsonl'])
    expect(snapshot(src)).toEqual(before)
  })

  test('a second run copies nothing, and one after the source grew brings the rest', () => {
    copyTranscript(src, dst, 'c1')
    expect(copyTranscript(src, dst, 'c1').skipped).toBe(true)
    appendFileSync(at(src, 'c1.jsonl'), 'two\n')
    later(at(src, 'c1.jsonl'), 60)
    expect(copyTranscript(src, dst, 'c1').skipped).toBe(false)
    expect(read(dst, 'c1.jsonl')).toBe('one\ntwo\n')
  })

  // Guards: a rerun throwing away what was said after the move.
  test('keeps a destination that has gone on since the copy', () => {
    copyTranscript(src, dst, 'c1')
    for (const file of [at(dst, 'c1.jsonl'), at(dst, 'c1', 'tool-results', 'r.txt')]) { appendFileSync(file, 'new'); later(file, 60) }
    expect(copyTranscript(src, dst, 'c1').skipped).toBe(true)
    expect([read(dst, 'c1.jsonl'), read(dst, 'c1', 'tool-results', 'r.txt')]).toEqual(['one\nnew', 'outnew'])
  })

  test('one config dir under two names is left alone', () => {
    symlinkSync(src, dst)
    const before = snapshot(src)
    expect(copyTranscript(src, dst, 'c1').skipped).toBe(true)
    expect(snapshot(src)).toEqual(before)
  })

  // Guards: an id or a link reading a file from outside the source's projects.
  test('refuses a bad id, a missing transcript and links that lead out', () => {
    writeFileSync(join(root, 'secret.jsonl'), 'secret')
    writeFileSync(join(src, 'secret.jsonl'), 'secret')
    symlinkSync(join(root, 'secret.jsonl'), at(src, 'out.jsonl'))
    for (const id of ['../../secret', 'none', 'out']) expect(() => copyTranscript(src, dst, id)).toThrow('no transcript')
    expect(existsSync(dst)).toBe(false)
    symlinkSync(join(root, 'secret.jsonl'), at(src, 'c1', 'leak.txt'))
    expect(copyTranscript(src, dst, 'c1').siblingFiles).toBe(1)
    expect(existsSync(at(dst, 'c1', 'leak.txt'))).toBe(false)
  })

  // Guards: another session's transcripts copied as this one's folder.
  test('a link in the folder\'s place, even one staying in projects, is not its folder', () => {
    rmSync(at(src, 'c1'), { recursive: true })
    symlinkSync(at(src), at(src, 'c1'))
    expect(findTranscript(src, 'c1')!.siblingDir).toBeUndefined()
  })
})
