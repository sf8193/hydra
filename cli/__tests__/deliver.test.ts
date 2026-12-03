import { describe, test, expect } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { createServer } from 'net'
import { tmpdir } from 'os'
import { join, resolve } from 'path'
import { PICTURE_WAITS_TOTAL_MS, SLACK_UPLOAD_BACKSTOP_MS } from '../../shared/constants.js'
import { deliverFlags, deliverRequest, postTimeoutMs, sendDeliver } from '../deliver.js'
import { postCommand, postConversation } from '../post.js'
import { SPAWNING_REQUEST_TIMEOUT_MS } from '../helpers.js'
import { EX_TEMPFAIL } from '../../shared/exit-codes.js'

const CONV = 'slack:C1:1.000001'

describe('hydra deliver flags', () => {
  test('a session target reads as before: value flags, --queue, --revive, an unknown flag passed over', () => {
    expect(deliverFlags(['--to', 'specialist:ops', '--message', 'hi', '--queue', '--revive', '--initiator', 'me', '--whatever'])).toEqual({ to: 'specialist:ops', message: 'hi', initiator: 'me', queue: true, revive: true, files: [] })
  })
  test('--file repeats, in order, each made absolute; --message-file and --bind are read', () => {
    expect(deliverFlags(['--to', CONV, '--message-file', '/m.md', '--idempotency-key', 'k', '--file', '/a/1.png', '--file', '2.png', '--bind', 'main'])).toEqual({
      to: CONV, messageFile: '/m.md', idempotencyKey: 'k', bind: 'main', queue: false, revive: false, files: ['/a/1.png', resolve('2.png')],
    })
  })
  test('--bind, --conversation and --idempotency-ttl given with no value reach the checks empty, never dropped', () => {
    expect(deliverFlags(['--to', CONV, '--bind'])).toMatchObject({ bind: '' })
    expect(deliverFlags(['--conversation'])).toMatchObject({ conversation: '' })
  })
})

describe('hydra deliver request', () => {
  const flags = (over: Partial<ReturnType<typeof deliverFlags>>) => ({ queue: false, revive: false, files: [], ...over })
  test('--message-file is read on this side and sent as the message; with --message too, or neither, it is refused', () => {
    const r = deliverRequest(flags({ to: CONV, messageFile: '/m.md', idempotencyKey: 'k' }), p => `text of ${p}`)
    expect(r).toMatchObject({ params: { to: CONV, message: 'text of /m.md', idempotencyKey: 'k' }, toConversation: true })
    expect(deliverRequest(flags({ to: CONV, message: 'x', messageFile: '/m.md' }), () => 'y')).toEqual({ error: '--message and --message-file: give one' })
    expect(deliverRequest(flags({ to: CONV }))).toEqual({ error: '--message or --message-file is required' })
    expect(deliverRequest(flags({ to: CONV, messageFile: '/none' }), () => { throw new Error('ENOENT') })).toEqual({ error: 'cannot read --message-file /none: ENOENT' })
  })
  test('to a conversation: files and bind go to the daemon, and it waits for the read, each upload and a bind notice', () => {
    const r = deliverRequest(flags({ to: CONV, message: 'x', idempotencyKey: 'k', files: ['/a.png', '/b.png'], bind: 'thread:123' }))
    expect(r).toMatchObject({ params: { to: CONV, files: ['/a.png', '/b.png'], bind: 'thread:123' }, toConversation: true, timeoutMs: postTimeoutMs(2, true) })
    expect(postTimeoutMs(2, true)).toBeGreaterThan(postTimeoutMs(2))
    // With pictures, the waits for Slack to read them are in the budget too.
    expect(postTimeoutMs(1) - postTimeoutMs(0)).toBe(SLACK_UPLOAD_BACKSTOP_MS + PICTURE_WAITS_TOTAL_MS)
  })
  test('to a session: as before, and not a conversation', () => {
    expect(deliverRequest(flags({ to: 'main', message: 'x' }))).toMatchObject({ params: { to: 'main', message: 'x' }, toConversation: false, timeoutMs: SPAWNING_REQUEST_TIMEOUT_MS })
    expect(deliverRequest(flags({ session: 's', message: 'x' }))).toEqual({ params: { session: 's', message: 'x', initiator: expect.any(String) }, toConversation: false })
  })
})

/** A daemon on a socket that answers each request with `answer` (or closes it unanswered), and what it was sent. */
async function daemon(answer: ((req: { id: string; command: string; params: Record<string, unknown> }) => object) | null, run: (sock: string) => Promise<unknown>) {
  const dir = mkdtempSync(join(tmpdir(), 'deliver-cli-'))
  const sock = join(dir, 's.sock')
  const sent: Array<{ command: string; params: Record<string, unknown> }> = []
  const server = createServer(c => c.on('data', b => {
    const req = JSON.parse(b.toString())
    sent.push({ command: req.command, params: req.params })
    if (!answer) return c.end()
    c.end(JSON.stringify({ type: 'cli-response', command: req.command, id: req.id, ...answer(req) }) + '\n')
  }))
  await new Promise<void>(r => server.listen(sock, r))
  try { return { result: await run(sock), sent } } finally { server.close(); rmSync(dir, { recursive: true, force: true }) }
}

/** stdout and stderr of `f`. */
async function captured<T>(f: () => Promise<T>): Promise<{ value: T; out: string; err: string }> {
  const out: string[] = [], err: string[] = []
  const [log, error] = [console.log, console.error]
  console.log = (s: string) => { out.push(s) }; console.error = (s: string) => { err.push(s) }
  try { return { value: await f(), out: out.join('\n'), err: err.join('\n') } } finally { console.log = log; console.error = error }
}

describe('hydra deliver to a conversation: an unanswered request', () => {
  const conv = { params: { to: CONV, message: 'x', idempotencyKey: 'k' }, toConversation: true, timeoutMs: 200 }
  test('sent with no answer: 75 (not confirmed); no daemon to connect to: 1 (nothing was posted)', async () => {
    const lost = await daemon(null, sock => captured(() => sendDeliver(sock, conv)))
    expect(lost.result).toMatchObject({ value: EX_TEMPFAIL, err: expect.stringMatching(/^error: not confirmed: no answer from the daemon/) })
    const none = await captured(() => sendDeliver('/nonexistent/hydra.sock', conv))
    expect(none).toMatchObject({ value: 1, err: expect.stringMatching(/^error: nothing was posted: the daemon could not be reached/) })
  })
  test('to a session, an unanswered request still throws (the CLI\'s fatal, exit 1)', async () => {
    await expect(sendDeliver('/nonexistent/hydra.sock', { params: { to: 'main', message: 'x' }, toConversation: false })).rejects.toThrow()
  })
})

describe('hydra post: a wrapper over hydra deliver to a conversation', () => {
  test('--as names the conversation\'s app (default is left out); a --to through another app is refused', () => {
    expect(postConversation('app:default', 'slack:C1:1.000001')).toBe('slack:C1:1.000001')
    expect(postConversation('app:sales', 'slack:C1:1.000001')).toBe('slack:sales:C1:1.000001')
    expect(postConversation('app:sales', 'slack:sales:C1:1.000001')).toBe('slack:sales:C1:1.000001')
    expect(postConversation('app:sales', 'slack:C1')).toBe('slack:sales:C1')   // the daemon refuses the top level
    expect(postConversation('app:alpha', 'slack:sales:C1:1.000001')).toEqual({ error: expect.stringContaining('--to names app sales, but --as is app:alpha') })
    expect(postConversation('sales', 'slack:C1:1.000001')).toEqual({ error: expect.stringContaining('--as must be app:<id>') })
  })

  const post = (answer: Parameters<typeof daemon>[0], json = true) => daemon(answer, async sock => {
    const text = join(tmpdir(), `post-wrapper-${process.pid}.md`)
    writeFileSync(text, 'the text')
    try { return await captured(() => postCommand(['--as', 'app:sales', '--to', 'slack:C1:1.000001', '--key', 'job:v1', '--text-file', text, '--file', '/a.png'], sock, json)) } finally { rmSync(text, { force: true }) }
  })
  const d = { ts: '5.000001', permalink: 'https://x.slack.com/archives/C1/p5000001?thread_ts=1.000001' }

  test('it sends one deliver request: the conversation, the key, the file\'s text, the pictures', async () => {
    const r = await post(() => ({ ok: true, data: { ...d, reused: false } }))
    expect(r.sent).toEqual([{ command: 'deliver', params: { to: 'slack:sales:C1:1.000001', message: 'the text', idempotencyKey: 'job:v1', files: ['/a.png'], initiator: expect.any(String) } }])
    expect(r.result).toMatchObject({ value: 0, out: JSON.stringify({ ...d, reused: false }), err: '' })
  })
  test("deliver's exit 2 (found by its key) is post's exit 0 with reused; 75 stays 75; any other refusal is 1", async () => {
    expect((await post(() => ({ ok: false, exitCode: 2, error: 'already delivered', data: { ...d, reused: true } }))).result).toMatchObject({ value: 0, out: JSON.stringify({ ...d, reused: true }), err: '' })
    expect((await post(() => ({ ok: false, exitCode: 2, error: 'already delivered', data: { ...d, reused: true } }), false)).result).toMatchObject({ value: 0, out: `already posted (found by its key, nothing posted again): ${d.permalink}` })
    expect((await post(() => ({ ok: false, exitCode: EX_TEMPFAIL, error: 'not confirmed: y' }))).result).toMatchObject({ value: EX_TEMPFAIL, out: '', err: 'error: not confirmed: y' })
    expect((await post(() => ({ ok: false, exitCode: 8, error: 'z' }))).result).toMatchObject({ value: 1, out: '', err: 'error: z' })
  })
})
