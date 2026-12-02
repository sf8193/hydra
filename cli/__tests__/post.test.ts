import { describe, test, expect } from 'bun:test'
import { resolve } from 'path'
import { postFlags, postOutput, POST_USAGE } from '../post.js'
import { POST_FILES_FAILED } from '../../shared/exit-codes.js'

describe('hydra post flags', () => {
  test('all four, in any order', () => {
    expect(postFlags(['--to', 'slack:C1:1.000001', '--as', 'app:alpha', '--text-file', '/t.md', '--key', 'job-1:v1'])).toEqual({ as: 'app:alpha', to: 'slack:C1:1.000001', key: 'job-1:v1', textFile: '/t.md', files: [] })
  })
  test('--file repeats, in order, each made absolute against the directory it is run from', () => {
    const r = postFlags(['--as', 'app:alpha', '--to', 'slack:C1:1.000001', '--key', 'k', '--text-file', '/t.md', '--file', '/a/step1.png', '--file', 'step2.png'])
    expect(r).toEqual({ as: 'app:alpha', to: 'slack:C1:1.000001', key: 'k', textFile: '/t.md', files: ['/a/step1.png', resolve('step2.png')] })
  })
  test('a missing, repeated, unknown or valueless flag is the usage', () => {
    for (const args of [
      ['--as', 'app:alpha', '--to', 'slack:C1:1.000001', '--key', 'k'],
      ['--as', 'app:alpha', '--as', 'app:beta', '--to', 'slack:C1:1.000001', '--key', 'k', '--text-file', '/t'],
      ['--as', 'app:alpha', '--to', 'slack:C1:1.000001', '--key', 'k', '--text-file', '/t', '--text', 'hi'],
      ['--as', 'app:alpha', '--to', 'slack:C1:1.000001', '--key', 'k', '--text-file'],
    ]) expect(postFlags(args)).toEqual({ error: POST_USAGE })
  })
})

describe('hydra post output', () => {
  const base = { ts: '5.000001', permalink: 'https://x.slack.com/archives/C1/p5000001?thread_ts=1.000001', reused: false, thread_ts: '1.000001', files: [{ name: 'a.png', id: 'F1' }], unknown: [], failed: [], files_known: true, text_known: true }
  const NOT_KNOWN_TEXT = 'note: whether all of its text landed is not known (the post was found by its key in the thread, or stored before hydra kept that): check the thread'
  test('the post, as one JSON line, exit 0', () => {
    expect(postOutput(base, true, true)).toEqual({ stdout: JSON.stringify({ ts: '5.000001', permalink: base.permalink, reused: false, thread_ts: '1.000001', files: [{ name: 'a.png', id: 'F1' }], unknown: [], failed: [], files_known: true, text_known: true }), stderr: '', code: 0 })
  })
  test('a file that did not attach is an error, exit 2 (a retry sends it); one Slack gave no clear answer for is a note (a retry never sends it)', () => {
    const d = { ...base, failed: [
      { name: 'b.png', why: 'An API error occurred: ratelimited' },
      { name: 'c.png', why: 'An API error occurred: missing_scope (the app needs the files:write bot scope)' },
    ], unknown: [{ name: 'd.png', why: 'A request error occurred: timeout' }] }
    const out = postOutput(d, true, true)
    expect(JSON.parse(out.stdout)).toMatchObject({ files: [{ name: 'a.png', id: 'F1' }], unknown: [{ name: 'd.png', why: 'A request error occurred: timeout' }] })
    expect(JSON.parse(out.stdout).failed.map((f: { name: string }) => f.name)).toEqual(['b.png', 'c.png'])
    expect(out.stderr.split('\n')).toEqual([
      'error: b.png did not attach: An API error occurred: ratelimited. Retry with the same --key: only the files that did not go are sent',
      'error: c.png did not attach: An API error occurred: missing_scope (the app needs the files:write bot scope). Add the files:write bot scope to the app and reinstall it, then retry with the same --key',
      'note: d.png may have attached (no clear answer from Slack: A request error occurred: timeout): check the thread; it is not sent again under this key',
    ])
    expect(out.code).toBe(POST_FILES_FAILED)
    // Only a file of unknown outcome: nothing a retry could send, so exit 0.
    expect(postOutput({ ...base, unknown: [{ name: 'd.png' }] }, true, true)).toMatchObject({ stderr: 'note: d.png may have attached (no clear answer from Slack): check the thread; it is not sent again under this key', code: 0 })
  })
  test('a post found by its key: files_known and text_known false, each with a note; exit 0, as a retry cannot change either', () => {
    const out = postOutput({ ...base, reused: true, files: [], files_known: false, text_known: false }, true, true)
    expect(JSON.parse(out.stdout)).toMatchObject({ reused: true, files: [], files_known: false, text_known: false })
    expect(out.stderr.split('\n')).toEqual(['note: no files were sent: which of its files went is not known (the post was found by its key in the thread, or stored before hydra kept its files)', NOT_KNOWN_TEXT])
    expect(out.code).toBe(0)
    // No files asked for: only the text's note.
    expect(postOutput({ ...base, reused: true, files: [], files_known: false, text_known: false }, false, false)).toEqual({ stdout: `already posted (its text not posted again): ${base.permalink}`, stderr: NOT_KNOWN_TEXT, code: 0 })
  })
})
