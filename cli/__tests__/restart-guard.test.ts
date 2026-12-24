import { describe, test, expect, afterEach } from 'bun:test'
import { createServer, type Server } from 'net'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { restartRefusedBy } from '../restart-guard.js'

let dir: string | undefined
let server: Server | undefined
afterEach(() => { server?.close(); server = undefined; if (dir) rmSync(dir, { recursive: true, force: true }); dir = undefined })

/** A daemon socket that answers each request with `reply` (a line of JSON), or never answers. */
async function daemonAnswering(reply?: unknown): Promise<string> {
  dir = mkdtempSync(join(tmpdir(), 'rg-'))
  const sock = join(dir, 'd.sock')
  server = createServer(c => { c.on('data', () => { if (reply !== undefined) c.write(JSON.stringify(reply) + '\n') }) })
  await new Promise<void>(r => server!.listen(sock, r))
  return sock
}

const run = { what: 'adversarial review', thread: 't1', owner: 'own', where: 'round 1 of 2', turn: 'critic', minutes: 4 }

describe('hydra restart asks the live daemon what is running', () => {
  test('no daemon there: nothing to cut, the restart goes on', async () => {
    dir = mkdtempSync(join(tmpdir(), 'rg-'))
    expect(await restartRefusedBy('discord', join(dir, 'none.sock'), dir)).toBeUndefined()
  })

  test('a daemon that names runs: the restart is refused, with --force as the way past', async () => {
    const sock = await daemonAnswering({ type: 'cli-response', ok: true, data: { runs: [run] } })
    const refusal = await restartRefusedBy('discord', sock, dir!)
    expect(refusal).toContain('a run is in progress')
    expect(refusal).toContain('own (thread t1)')
    expect(refusal).toContain('hydra restart discord --force')
  })

  test('a daemon with no runs: the restart goes on', async () => {
    expect(await restartRefusedBy('discord', await daemonAnswering({ type: 'cli-response', ok: true, data: { runs: [] } }), dir!)).toBeUndefined()
  })

  test('an older daemon that reports no runs, and holds a guest: the restart is refused, naming it (it would end the critic in silence)', async () => {
    const sock = await daemonAnswering({ type: 'cli-response', ok: true, data: {} })
    writeFileSync(join(dir!, 'sessions.json'), JSON.stringify([
      { sessionType: 'thread_guest', tmuxName: 'critic-1', threadId: 'T9' },
      { sessionType: 'thread_guest', tmuxName: 'old-guest', threadId: 'T8', deadAt: 1 },
      { sessionType: 'thread_owner', tmuxName: 'owner-1', threadId: 'T9' },
    ]))
    const refusal = await restartRefusedBy('discord', sock, dir!)
    expect(refusal).toContain('does not report its runs')
    expect(refusal).toContain('critic-1 in thread T9')
    expect(refusal).not.toContain('old-guest')
    expect(refusal).not.toContain('owner-1')
    expect(refusal).toContain('hydra restart discord --force')
  })

  test('an older daemon that holds no guest: nothing to end, the restart goes on', async () => {
    const sock = await daemonAnswering({ type: 'cli-response', ok: true, data: {} })
    writeFileSync(join(dir!, 'sessions.json'), JSON.stringify([{ sessionType: 'thread_owner', tmuxName: 'owner-1', threadId: 'T9' }]))
    expect(await restartRefusedBy('discord', sock, dir!)).toBeUndefined()
  })

  test('a daemon that is up but refuses the question: fail closed, --force is the way past', async () => {
    const sock = await daemonAnswering({ type: 'cli-response', ok: false, error: 'busy' })
    const refusal = await restartRefusedBy('discord', sock, dir!)
    expect(refusal).toContain('did not say whether a run is in progress')
    expect(refusal).toContain('--force')
  })
})
