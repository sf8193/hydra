// What `runTask` adds on the host: the fork's kill, the hook's verdicts and the PR text are pinned where they were (ask-predecessor, pre-handoff-hook,
// handoff and main-handoff specs reach them through the host). This pins that each kind reaches its own job, and that a failure is an answer.
import { afterAll, expect, spyOn, test } from 'bun:test'
import { EventEmitter } from 'events'
import { mkdtempSync, realpathSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { claudeForkProcess } from '../../infra/claude-fork.js'
import { WATCH_ERRORS } from '../../infra/detect-pr.js'
import { resolvePrUrl } from '../../connectors/github/detect-pr.js'
import { LocalHost } from '../../infra/host/local-host.js'
import { hosts } from '../../infra/host/pool.js'

const root = realpathSync(mkdtempSync(join(tmpdir(), 'host-tasks-')))
afterAll(() => rmSync(root, { recursive: true, force: true }))

test('each task kind reaches its own job and answers as its kind says, a failure included', async () => {
  const host = new LocalHost()
  const asked: string[][] = []
  const orig = claudeForkProcess.spawn
  claudeForkProcess.spawn = ((args: string[]) => {
    asked.push(args)
    const child: any = new EventEmitter()
    child.stdout = new EventEmitter(); child.stderr = new EventEmitter()
    child.stdout.setEncoding = () => {}; child.stderr.setEncoding = () => {}
    setTimeout(() => { child.stdout.emit('data', 'because\n'); child.emit('close', 0, null) }, 0)
    return child
  }) as any
  try {
    expect(await host.runTask({ kind: 'ask_fork', claudeSessionId: 'c1', cwd: root, question: 'why?', timeoutMs: 5000 })).toEqual({ ok: true, text: 'because' })
    expect(asked[0]).toContain('c1')
  } finally { claudeForkProcess.spawn = orig }
  expect(await host.runTask({ kind: 'ask_fork', claudeSessionId: 'c1', cwd: join(root, 'gone'), question: 'why?', timeoutMs: 5000 })).toMatchObject({ ok: false, reason: expect.stringContaining('no longer exists') })

  // A folder with no repo has no PR: the text a person is shown, not a throw.
  expect(await host.runTask({ kind: 'detect_pr', cwd: root })).toEqual({ ok: false, reason: WATCH_ERRORS.NO_PR })

  const subject = { sessionId: 's1', tmuxName: 'flint' }
  expect(await host.runTask({ kind: 'pre_handoff', subject, letter: join(root, 'nope.md') })).toEqual({ ok: false, kind: 'letter', path: join(root, 'nope.md') })
  expect(await host.runTask({ kind: 'pre_handoff', subject, letter: undefined })).toEqual({ ok: false, kind: 'letter', path: undefined })
})

// Regression: the fork's children (rg, hooks) outlive `claude`, so a timeout must signal the process group, not only the child.
test('ask_fork past its timeout signals the whole process group and answers that it gave none', async () => {
  const host = new LocalHost()
  const PID = 999_999
  const signalled: [number, string][] = []
  const origKill = process.kill, origSpawn = claudeForkProcess.spawn
  process.kill = ((pid: number, sig: string) => { signalled.push([pid, sig]); return true }) as any
  claudeForkProcess.spawn = (() => {
    const child: any = new EventEmitter()
    child.pid = PID; child.stdout = new EventEmitter(); child.stderr = new EventEmitter()
    child.stdout.setEncoding = () => {}; child.stderr.setEncoding = () => {}
    child.kill = () => true
    return child
  }) as any
  try {
    expect(await host.runTask({ kind: 'ask_fork', claudeSessionId: 'c1', cwd: root, question: 'why?', timeoutMs: 20 })).toMatchObject({ ok: false, reason: expect.stringContaining('no answer within') })
    expect(signalled[0]).toEqual([-PID, 'SIGTERM'])
  } finally { process.kill = origKill; claudeForkProcess.spawn = origSpawn }
})

// Regression: PR detection must ask the session's host (its folder is on that machine), and must not ask any host without a folder.
test('resolvePrUrl asks the session\'s host for its working folder, and none when it has no folder', async () => {
  const ask = spyOn(hosts.local, 'runTask').mockResolvedValue({ ok: true, url: 'https://github.com/o/r/pull/1' } as any)
  try {
    await resolvePrUrl(undefined, { sessionMetadata: { cwd: root } } as any)
    expect(ask).toHaveBeenCalledWith({ kind: 'detect_pr', cwd: root })
    ask.mockClear()
    expect(await resolvePrUrl(undefined, { sessionMetadata: {} } as any)).toMatchObject({ ok: false })
    expect(ask).not.toHaveBeenCalled()
  } finally { ask.mockRestore() }
})
