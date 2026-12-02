import { describe, test, expect } from 'bun:test'
import { resolve } from 'path'
import { postFlags, postOutput, POST_USAGE, POST_FILES_FAILED_EXIT } from '../post.js'

describe('hydra post flags', () => {
  test('all four, in any order', () => {
    expect(postFlags(['--to', 'slack:C1:1.000001', '--as', 'app:alpha', '--text-file', '/t.md', '--key', 'ticket-1:v1'])).toEqual({ as: 'app:alpha', to: 'slack:C1:1.000001', key: 'ticket-1:v1', textFile: '/t.md', files: [] })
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
  const base = { ts: '5.000001', permalink: 'https://x.slack.com/archives/C1/p5000001?thread_ts=1.000001', reused: false, files: [{ name: 'a.png', id: 'F1' }], files_known: true, failed: [] }
  test('the post, as one JSON line, exit 0', () => {
    expect(postOutput(base, true, true)).toEqual({ stdout: JSON.stringify({ ts: '5.000001', permalink: base.permalink, reused: false, files: [{ name: 'a.png', id: 'F1' }], files_known: true, failed: [] }), stderr: '', code: 0 })
  })
  test('a file that did not attach: the JSON still prints what went, stderr says what to do for each, exit 2', () => {
    const d = { ...base, failed: [
      { name: 'b.png', why: 'An API error occurred: ratelimited', unknown: false },
      { name: 'c.png', why: 'An API error occurred: missing_scope (the app needs the files:write bot scope)', unknown: false },
      { name: 'd.png', why: 'A request error occurred: timeout', unknown: true },
    ] }
    const out = postOutput(d, true, true)
    expect(JSON.parse(out.stdout).files).toEqual([{ name: 'a.png', id: 'F1' }])
    expect(JSON.parse(out.stdout).failed.map((f: { name: string }) => f.name)).toEqual(['b.png', 'c.png', 'd.png'])
    expect(out.stderr.split('\n')).toEqual([
      'error: b.png did not attach: An API error occurred: ratelimited. Retry with the same --key: only the files that did not go are sent',
      'error: c.png did not attach: An API error occurred: missing_scope (the app needs the files:write bot scope). Add the files:write bot scope to the app and reinstall it, then retry with the same --key',
      'error: d.png may have attached (no clear answer from Slack: A request error occurred: timeout): check the thread; it is not sent again under this key',
    ])
    expect(out.code).toBe(POST_FILES_FAILED_EXIT)
  })
  test('files asked for on a post found by its key: files_known false, and stderr says none were sent', () => {
    const out = postOutput({ ...base, reused: true, files: [], files_known: false }, true, true)
    expect(JSON.parse(out.stdout)).toMatchObject({ reused: true, files: [], files_known: false })
    expect(out.stderr).toBe('error: no files were sent: the post was found by its key in the thread, so which of its files went is not known')
    expect(out.code).toBe(0)
    expect(postOutput({ ...base, files: [], files_known: false }, false, false)).toEqual({ stdout: `posted: ${base.permalink}`, stderr: '', code: 0 })
  })
})
