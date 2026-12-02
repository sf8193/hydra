import { describe, test, expect } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { createServer } from 'net'
import { tmpdir } from 'os'
import { join, resolve } from 'path'
import { postCommand, postFlags, postOutput, POST_USAGE } from '../post.js'
import { EX_TEMPFAIL } from '../../shared/exit-codes.js'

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

describe('hydra post output and exit codes', () => {
  const d = { ts: '5.000001', permalink: 'https://x.slack.com/archives/C1/p5000001?thread_ts=1.000001', reused: false }
  test('--json prints exactly {ts, permalink, reused}; text mode says posted or found, with the link', () => {
    expect(postOutput({ ...d, extra: 1 } as typeof d, true)).toBe(JSON.stringify(d))
    expect(postOutput(d, false)).toBe(`posted: ${d.permalink}`)
    expect(postOutput({ ...d, reused: true }, false)).toBe(`already posted (found by its key, nothing posted again): ${d.permalink}`)
  })

  /** A daemon on a socket that answers each request with `answer` (or closes it unanswered), and the exit code and output of one `hydra post`. */
  async function run(answer: ((id: string) => object) | null): Promise<{ code: number; out: string; err: string }> {
    const dir = mkdtempSync(join(tmpdir(), 'post-cli-'))
    const sock = join(dir, 's.sock'), text = join(dir, 't.md')
    writeFileSync(text, 'hi')
    const server = createServer(c => c.on('data', b => { if (!answer) return c.end(); c.end(JSON.stringify({ type: 'cli-response', command: 'post', ...answer(JSON.parse(b.toString()).id) }) + '\n') }))
    await new Promise<void>(r => server.listen(sock, r))
    const out: string[] = [], err: string[] = []
    const [log, error] = [console.log, console.error]
    console.log = (s: string) => { out.push(s) }; console.error = (s: string) => { err.push(s) }
    try {
      const code = await postCommand(['--as', 'app:default', '--to', 'slack:C1:1.000001', '--key', 'k', '--text-file', text], sock, true)
      return { code, out: out.join('\n'), err: err.join('\n') }
    } finally { console.log = log; console.error = error; server.close(); rmSync(dir, { recursive: true, force: true }) }
  }

  test('exit 0 with the post; 1 when nothing was posted; 75 (EX_TEMPFAIL) when the daemon says not confirmed, or the request went and no answer came', async () => {
    expect(await run(id => ({ id, ok: true, data: d }))).toEqual({ code: 0, out: JSON.stringify(d), err: '' })
    expect(await run(id => ({ id, ok: false, error: 'nothing was posted: x' }))).toEqual({ code: 1, out: '', err: 'error: nothing was posted: x' })
    expect(await run(id => ({ id, ok: false, error: 'not confirmed: y', exitCode: EX_TEMPFAIL }))).toMatchObject({ code: EX_TEMPFAIL, out: '' })
    const lost = await run(null)
    expect(lost.code).toBe(EX_TEMPFAIL)
    expect(lost.err).toStartWith('error: not confirmed: no answer from the daemon')
  })

  test('no daemon to connect to: the request never went, so nothing was posted (exit 1)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'post-cli-'))
    const text = join(dir, 't.md'); writeFileSync(text, 'hi')
    const error = console.error; const err: string[] = []; console.error = (s: string) => { err.push(s) }
    try {
      expect(await postCommand(['--as', 'app:default', '--to', 'slack:C1:1.000001', '--key', 'k', '--text-file', text], join(dir, 'none.sock'), true)).toBe(1)
      expect(err[0]).toStartWith('error: nothing was posted: the daemon could not be reached')
    } finally { console.error = error; rmSync(dir, { recursive: true, force: true }) }
  })
})
