import { expect, spyOn, test } from 'bun:test'
import { MAX_PROGRESS_BYTES, PROGRESS_USAGE, parseProgressInput, progressCommand, type ProgressIO } from '../progress.js'
import { EX_TEMPFAIL } from '../../shared/exit-codes.js'

const SESSION_ENV = { HYDRA_SESSION_ID: 'sid-1', HYDRA_SESSION_TOKEN: 'tok-1' }
const GOOD = '{"in_flight":"merging","next":"confirm","needs_you":[]}'

function run(args: string[], io: Partial<ProgressIO> & { stdin?: string }, socket: () => string = () => '/tmp/x.sock') {
  const sent: unknown[] = []
  const err = spyOn(console, 'error').mockImplementation(() => {})
  const out = spyOn(console, 'log').mockImplementation(() => {})
  const full: ProgressIO = {
    env: SESSION_ENV,
    readStdin: () => io.stdin ?? GOOD,
    send: (async (_s: string, req: unknown) => { sent.push(req); return { type: 'cli-response', command: 'progress', id: 'x', ok: true, data: 'progress set, nothing posted' } }) as any,
    ...io,
  }
  return progressCommand(args, socket, full).then(code => {
    const r = { code, sent, stderr: err.mock.calls.map(c => c.join(' ')).join('\n'), stdout: out.mock.calls.map(c => c.join(' ')).join('\n') }
    err.mockRestore(); out.mockRestore()
    return r
  })
}

test('stdin is one JSON value: an object goes on, empty or non-JSON is refused before any request', async () => {
  expect(parseProgressInput(GOOD)).toEqual({ progress: { in_flight: 'merging', next: 'confirm', needs_you: [] } })
  expect(parseProgressInput('{"now":"x","items":[]}')).toEqual({ progress: { now: 'x', items: [] } })
  expect(parseProgressInput('null')).toEqual({ progress: null })   // the daemon refuses it: null keeps what the session last said
  expect('error' in parseProgressInput('  \n')).toBe(true)
  expect('error' in parseProgressInput('{nope')).toBe(true)
  const r = await run(['discord'], { stdin: '{nope' })
  expect(r.code).toBe(1)
  expect(r.sent).toEqual([])
  expect(r.stderr).toMatch(/progress not changed: stdin is not JSON/)
})

test('it sends the session\'s own id and the progress, and prints the daemon\'s answer (exit 0)', async () => {
  const r = await run(['discord'], {})
  expect(r.code).toBe(0)
  expect(r.sent).toEqual([expect.objectContaining({ command: 'progress', params: { sessionId: 'sid-1', progress: { in_flight: 'merging', next: 'confirm', needs_you: [] } } })])
  expect(r.stdout).toBe('progress set, nothing posted')
})

test('no session environment, or a half of one: refused before the socket, with nothing sent', async () => {
  for (const env of [{}, { HYDRA_SESSION_ID: 'sid-1' }, { HYDRA_SESSION_TOKEN: 'tok-1' }]) {
    const r = await run(['discord'], { env })
    expect(r.code).toBe(1)
    expect(r.sent).toEqual([])
    expect(r.stderr).toMatch(/not a session's shell/)
  }
})

test('a platform is required, and nothing else: anything more is the usage', async () => {
  for (const args of [[], ['discord', '--session', 'other'], ['Not A Platform'], ['bogus']]) {
    const r = await run(args, {})
    expect(r.code).toBe(1)
    expect(r.stderr).toBe(PROGRESS_USAGE)
    expect(r.sent).toEqual([])
  }
})

test('an older daemon says it has no such command: exit 1, with the hint to restart it', async () => {
  const send = (async () => ({ type: 'cli-response', command: 'progress', id: 'x', ok: false, error: 'unknown command: progress' })) as any
  const r = await run(['discord'], { send })
  expect(r.code).toBe(1)
  expect(r.stderr).toMatch(/predates `hydra progress`: restart it/)
})

test('the daemon refusing it: exit 1 with its reason on stderr', async () => {
  const send = (async () => ({ type: 'cli-response', command: 'progress', id: 'x', ok: false, error: 'progress not changed: in_flight is empty' })) as any
  const r = await run(['discord'], { send })
  expect(r.code).toBe(1)
  expect(r.stderr).toBe('error: progress not changed: in_flight is empty')
})

test('no daemon runs for the platform: exit 1 with the reason, nothing sent (a retry cannot help)', async () => {
  const r = await run(['slack'], {}, () => { throw new Error('daemon "slack" not found\ndiscovered: discord') })
  expect(r.code).toBe(1)
  expect(r.sent).toEqual([])
  expect(r.stderr).toMatch(/no slack daemon is running \(daemon "slack" not found\)/)
})

test('stdin over the cap is refused before any request', async () => {
  const r = await run(['discord'], { stdin: JSON.stringify({ in_flight: 'x'.repeat(MAX_PROGRESS_BYTES), next: 'n', needs_you: [] }) })
  expect(r.code).toBe(1)
  expect(r.sent).toEqual([])
  expect(r.stderr).toMatch(/stdin is over 256 KB/)
})

test('the daemon up but silent or refusing connections (restarting, timed out): exit 75, not confirmed, the script retries', async () => {
  const down = await run(['discord'], { send: (async () => { throw new Error('socket error: connect ECONNREFUSED') }) as any })
  expect(down.code).toBe(EX_TEMPFAIL)
  expect(down.stderr).toMatch(/not confirmed: the daemon did not answer.*last-write-wins/)
  const silent = await run(['discord'], { send: (async () => { throw new Error('connection timed out') }) as any })
  expect(silent.code).toBe(EX_TEMPFAIL)
})

test('a restricted or write-confined session cannot reach the socket: it is told so, plainly, and it is not a retry', async () => {
  for (const flag of ['HYDRA_RESTRICTED', 'HYDRA_WRITE_CONFINED']) {
    const r = await run(['discord'], { env: { ...SESSION_ENV, [flag]: '1' }, send: (async () => { throw new Error('socket error: connect EPERM') }) as any })
    expect(r.code).toBe(1)
    expect(r.stderr).toMatch(/restricted or write-confined.*cannot reach the daemon's socket.*set_progress/)
  }
})
