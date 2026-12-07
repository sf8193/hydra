import { describe, test, expect } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { createServer } from 'net'
import { tmpdir } from 'os'
import { join, resolve } from 'path'
import { PICTURE_WAITS_TOTAL_MS, SLACK_UPLOAD_BACKSTOP_MS } from '../../shared/constants.js'
import { deliverCommand, deliverFlags, deliverRequest, postTimeoutMs, sendDeliver, unbroadcast } from '../deliver.js'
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
  test('--broadcast is read and sent to the daemon, which says where it goes; absent, the request carries none', () => {
    expect(deliverFlags(['--to', CONV, '--message', 'x', '--idempotency-key', 'k', '--broadcast'])).toMatchObject({ broadcast: true })
    expect(deliverRequest(flags({ to: CONV, message: 'x', idempotencyKey: 'k', broadcast: true }))).toMatchObject({ command: 'deliver', params: { to: CONV, broadcast: true } })
    expect('broadcast' in (deliverRequest(flags({ to: CONV, message: 'x', idempotencyKey: 'k' })) as { params: object }).params).toBe(false)
  })

  test('an on/off flag given a value is refused, never read as on: --broadcast=false does not broadcast', () => {
    const f = deliverFlags(['--to', CONV, '--message', 'x', '--idempotency-key', 'k', '--broadcast=false'])
    expect(f.broadcast).toBeUndefined()
    expect(deliverRequest(f)).toEqual({ error: '--broadcast=false: this flag takes no value; give the flag alone for on, leave it out for off' })
    expect(deliverRequest(deliverFlags(['--to', 'specialist:ops', '--message', 'x', '--queue=1', '--revive=yes']))).toEqual({ error: '--queue=1, --revive=yes: these flags take no value; give the flag alone for on, leave it out for off' })
    expect(deliverRequest(deliverFlags(['--held=no']))).toMatchObject({ error: expect.stringMatching(/^--held=no: this flag takes no value/) })
  })

  test('--broadcast asked and the answer does not say "also sent to the channel" (a daemon older than the CLI): it fails, naming the post', () => {
    const r = deliverRequest(flags({ to: CONV, message: 'x', idempotencyKey: 'k', broadcast: true }))
    if ('error' in r) throw new Error(r.error)
    const link = 'https://x.slack.com/archives/C1/p1'
    expect(unbroadcast(r, { type: 'cli-response', command: 'deliver', id: '1', ok: true, data: { ts: '1', permalink: link, reused: false } })).toMatch(/^--broadcast was asked, but the post is in the thread only, not the channel: https:\/\/x.slack.com\/archives\/C1\/p1\. The daemon may be older than this CLI \(restart it\)/)
    // Found by its key in the thread only (exit 2, or ok on a retry): the daemon is fine, so no restart; a new key is needed to broadcast.
    for (const found of [
      { type: 'cli-response' as const, command: 'deliver', id: '1', ok: false, error: 'already delivered', exitCode: 2, data: { ts: '1', permalink: link, reused: true } },
      { type: 'cli-response' as const, command: 'deliver', id: '1', ok: true, data: { ts: '1', permalink: link, reused: true } },
    ]) {
      const why = unbroadcast(r, found)
      expect(why).toMatch(/^--broadcast was asked, but the post is in the thread only, not the channel: https:\/\/x.slack.com\/archives\/C1\/p1\. This key found a post made earlier into the thread only/)
      expect(why).toContain('use a new key to broadcast')
      expect(why).not.toContain('restart')
    }
    expect(unbroadcast(r, { type: 'cli-response', command: 'deliver', id: '1', ok: true, data: { ts: '1', permalink: link, reused: false, broadcast: true } })).toBeUndefined()
    // Nothing posted: the daemon's own error stands.
    expect(unbroadcast(r, { type: 'cli-response', command: 'deliver', id: '1', ok: false, error: 'nothing was posted: x' })).toBeUndefined()
    // Not asked: never.
    const plain = deliverRequest(flags({ to: CONV, message: 'x', idempotencyKey: 'k' }))
    if ('error' in plain) throw new Error(plain.error)
    expect(unbroadcast(plain, { type: 'cli-response', command: 'deliver', id: '1', ok: true, data: { ts: '1', permalink: link, reused: false } })).toBeUndefined()
  })
  test('--at, --cancel and --held are the held command, never deliver: a daemon that predates it refuses it, so nothing posts at once', () => {
    const at = '2026-12-06T09:00:00+04:00'
    expect(deliverFlags(['--to', CONV, '--message', 'x', '--idempotency-key', 'remind:1:v1', '--at', at, '--not-after', '2026-12-06T12:00Z'])).toMatchObject({ at, notAfter: '2026-12-06T12:00Z' })
    expect(deliverRequest(flags({ to: CONV, message: 'x', idempotencyKey: 'remind:1:v1', at, notAfter: '2026-12-06T12:00Z', initiator: 'job' }))).toEqual({
      command: 'held', params: { action: 'hold', to: CONV, message: 'x', key: 'remind:1:v1', at, notAfter: '2026-12-06T12:00Z' }, timeoutMs: postTimeoutMs(0), toConversation: true,
    })
    expect(deliverFlags(['--cancel', 'remind:1:v1'])).toMatchObject({ cancel: 'remind:1:v1' })
    expect(deliverRequest(flags({ cancel: 'remind:1:v1' }))).toEqual({ command: 'held', params: { action: 'cancel', key: 'remind:1:v1' }, timeoutMs: postTimeoutMs(0), toConversation: true })
    expect(deliverRequest(flags({ held: true }))).toEqual({ command: 'held', params: { action: 'list' }, toConversation: false })
  })
  test('--flag=value reads as --flag value: --at=<time> is a held post, never a post now', () => {
    expect(deliverRequest(deliverFlags(['--to=' + CONV, '--message', 'x', '--idempotency-key=k', '--at=2026-12-06T09:00Z', '--not-after=2026-12-06T10:00Z']))).toMatchObject({
      command: 'held', params: { action: 'hold', to: CONV, key: 'k', at: '2026-12-06T09:00Z', notAfter: '2026-12-06T10:00Z' },
    })
    expect(deliverFlags(['--message=a=b'])).toMatchObject({ message: 'a=b' })
    expect(deliverRequest(deliverFlags(['--cancel=k']))).toMatchObject({ command: 'held', params: { action: 'cancel', key: 'k' } })
  })
  test('only a flag is split at its =: a value that looks like one is taken whole', () => {
    expect(deliverFlags(['--to', CONV, '--message', '--dry-run=true failed', '--idempotency-key', 'k'])).toMatchObject({ to: CONV, message: '--dry-run=true failed', idempotencyKey: 'k' })
    expect(deliverFlags(['--message=--at=x', '--to', CONV])).toMatchObject({ message: '--at=x', to: CONV })
    expect(deliverFlags(['--message', '--at=soon']).at).toBeUndefined()
  })
  test('--at, --not-after or --cancel last with no value is given empty, for the daemon to refuse: never dropped, so never a post now', () => {
    const r = deliverRequest(deliverFlags(['--to', CONV, '--message', 'x', '--idempotency-key', 'k', '--at']))
    expect(r).toMatchObject({ command: 'held', params: { action: 'hold', at: '' } })
    expect(deliverFlags(['--to', CONV, '--at', 'T', '--not-after'])).toMatchObject({ at: 'T', notAfter: '' })
    expect(deliverRequest(deliverFlags(['--cancel']))).toEqual({ command: 'held', params: { action: 'cancel', key: '' }, timeoutMs: postTimeoutMs(0), toConversation: true })
  })
  test('a held post refuses the flags its command has no field for, and goes only to a Slack conversation, with a key', () => {
    const at = '2026-12-06T09:00:00Z'
    expect(deliverRequest(flags({ held: true, to: CONV, message: 'x' }))).toEqual({ error: '--held takes nothing else (given: --to, --message)' })
    expect(deliverRequest(flags({ cancel: 'k', queue: true }))).toEqual({ error: '--cancel takes nothing else (given: --queue)' })
    expect(deliverRequest(flags({ to: CONV, message: 'x', idempotencyKey: 'k', at, files: ['/a.png'], bind: 'main' }))).toEqual({ error: expect.stringMatching(/^--bind, --file do not go with --at/) })
    expect(deliverRequest(flags({ to: CONV, message: 'x', idempotencyKey: 'k', at, idempotencyTtl: '2d' }))).toEqual({ error: expect.stringMatching(/^--idempotency-ttl does not go with --at/) })
    expect(deliverRequest(flags({ to: CONV, message: 'x', idempotencyKey: 'k', at, broadcast: true }))).toEqual({ error: expect.stringMatching(/^--broadcast does not go with --at/) })
    expect(deliverRequest(flags({ to: 'main', message: 'x', idempotencyKey: 'k', at }))).toEqual({ error: expect.stringContaining('a held delivery to a session is not built (#1072)') })
    expect(deliverRequest(flags({ to: CONV, message: 'x', at }))).toEqual({ error: expect.stringMatching(/^a held post needs --idempotency-key/) })
    expect(deliverRequest(flags({ to: CONV, message: 'x', idempotencyKey: 'k', notAfter: at }))).toEqual({ error: '--not-after goes with --at' })
  })
  test('to a session: as before, and not a conversation', () => {
    expect(deliverRequest(flags({ to: 'main', message: 'x' }))).toMatchObject({ params: { to: 'main', message: 'x' }, toConversation: false, timeoutMs: SPAWNING_REQUEST_TIMEOUT_MS })
    expect(deliverRequest(flags({ session: 's', message: 'x' }))).toEqual({ command: 'deliver', params: { session: 's', message: 'x', initiator: expect.any(String) }, toConversation: false })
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

describe('hydra deliver --broadcast: an answer in the thread only fails', () => {
  const args = ['--to', CONV, '--message', 'x', '--idempotency-key', 'k', '--broadcast']
  const link = 'https://x.slack.com/archives/C1/p1'
  test('--json: the printed answer says failed (ok false, the reason, exit 1), so a reader such as hydra jobs never records it done', async () => {
    const got = await daemon(() => ({ ok: true, result: 'done', data: { ts: '1', permalink: link, reused: false } }), sock => captured(() => deliverCommand(args, sock, true)))
    const { value, out, err } = got.result as { value: number; out: string; err: string }
    expect(value).toBe(1)
    const printed = JSON.parse(out)
    expect(printed).toMatchObject({ ok: false, exitCode: 1, result: 'failed', data: { permalink: link } })
    expect(printed.error).toMatch(/^--broadcast was asked, but the post is in the thread only/)
    expect(err).toBe(`error: ${printed.error}`)
  })
  test('the daemon\'s own error line (here what --bind did) is printed before the broadcast error, never dropped', async () => {
    const answer = { ok: false, exitCode: 2, result: 'done', error: 'already delivered under this key; bound: thread:123', data: { ts: '1', permalink: link, reused: true } }
    for (const json of [false, true]) {
      const got = await daemon(() => answer, sock => captured(() => deliverCommand([...args, '--bind', 'thread:123'], sock, json)))
      const { value, err } = got.result as { value: number; err: string }
      expect(value).toBe(1)
      const lines = err.split('\n')
      expect(lines[0]).toBe('error: already delivered under this key; bound: thread:123')
      expect(lines[1]).toMatch(/^error: --broadcast was asked, but the post is in the thread only.*use a new key to broadcast$/)
    }
  })
  test('a fresh post the daemon says is in the channel: no broadcast error, and --json prints it as is and exits 0', async () => {
    const got = await daemon(() => ({ ok: true, result: 'done', data: { ts: '1', permalink: link, reused: false, broadcast: true } }), sock => captured(() => deliverCommand(args, sock, true)))
    const { value, out, err } = got.result as { value: number; out: string; err: string }
    expect(value).toBe(0)
    expect(JSON.parse(out)).toMatchObject({ ok: true })
    expect(err).toBe('')
  })
})

describe('hydra deliver to a conversation: an unanswered request', () => {
  const conv = { command: 'deliver' as const, params: { to: CONV, message: 'x', idempotencyKey: 'k' }, toConversation: true, timeoutMs: 200 }
  const hold = { command: 'held' as const, params: { action: 'hold', to: CONV, message: 'x', key: 'k', at: '2026-12-06T09:00:00Z' }, toConversation: true, timeoutMs: 200 }
  test('sent with no answer: 75 (not confirmed); no daemon to connect to: 1 (nothing was posted)', async () => {
    const lost = await daemon(null, sock => captured(() => sendDeliver(sock, conv)))
    expect(lost.result).toMatchObject({ value: EX_TEMPFAIL, err: expect.stringMatching(/^error: not confirmed: no answer from the daemon/) })
    const none = await captured(() => sendDeliver('/nonexistent/hydra.sock', conv))
    expect(none).toMatchObject({ value: 1, err: expect.stringMatching(/^error: nothing was posted: the daemon could not be reached/) })
  })
  test('a held post: sent as the held command; unanswered, Slack may have scheduled it (75); no daemon, nothing reached Slack (1)', async () => {
    const lost = await daemon(null, sock => captured(() => sendDeliver(sock, hold)))
    expect(lost.sent).toEqual([{ command: 'held', params: hold.params }])
    expect(lost.result).toMatchObject({ value: EX_TEMPFAIL, err: expect.stringContaining('Slack may have scheduled it') })
    expect(await captured(() => sendDeliver('/nonexistent/hydra.sock', hold))).toMatchObject({ value: 1, err: expect.stringMatching(/^error: nothing was sent to Slack/) })
  })
  test('to a session, an unanswered request still throws (the CLI\'s fatal, exit 1)', async () => {
    await expect(sendDeliver('/nonexistent/hydra.sock', { command: 'deliver', params: { to: 'main', message: 'x' }, toConversation: false })).rejects.toThrow()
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
