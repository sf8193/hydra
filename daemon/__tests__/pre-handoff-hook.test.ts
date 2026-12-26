import { afterEach, beforeEach, expect, test } from 'bun:test'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { dirname, join } from 'path'
import { executeTool, handoffWait } from '../../app/bridge-dispatch.js'
import { PRE_HANDOFF_HOOK_PATH } from '../../app/session-lifecycle.js'
import { hookSubjectOf, runPreHandoffHook } from '../../infra/hooks.js'
import { registry, type SessionInfo } from '../../sessions/registry.js'
import { STATE_DIR } from '../../infra/config.js'
import { openHandoffThread, waitFor, type HandoffThread } from './handoff-thread.js'

const stderr: string[] = []
process.stderr.write = ((s: string) => { stderr.push(String(s)); return true }) as any

let dir: string, letter: string, thread: HandoffThread, info: SessionInfo, id: string
// Who each successor spawn handed off from.
const spawned = () => thread.spawned.map(o => o.handedOffFrom)

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'pre-handoff-'))
  letter = join(dir, 'HANDOFF.md'); writeFileSync(letter, '# Goal\nx\n# Next action\ny\n')
  stderr.length = 0
  thread = openHandoffThread('flint'); info = thread.info; id = info.sessionId
  mkdirSync(dirname(PRE_HANDOFF_HOOK_PATH), { recursive: true })
})

afterEach(() => {
  thread.restore()
  rmSync(PRE_HANDOFF_HOOK_PATH, { force: true })
  rmSync(dir, { recursive: true, force: true })
})

const writeHook = (body: string, mode = 0o755) => { writeFileSync(PRE_HANDOFF_HOOK_PATH, `#!/bin/sh\n${body}\n`); chmodSync(PRE_HANDOFF_HOOK_PATH, mode) }

test('hook path lives under the test state dir, never the real one', () => {
  expect(PRE_HANDOFF_HOOK_PATH.startsWith(STATE_DIR)).toBe(true)
})

test('no hook: the handoff proceeds', async () => {
  expect((await executeTool('handoff', { path: letter }, id)).isError).toBeFalsy()
  await waitFor(() => spawned().length > 0)
  expect(spawned()).toEqual(['flint'])
})

test('hook exits 0: the handoff proceeds, and the hook got the letter path and session name', async () => {
  const out = join(dir, 'seen')
  writeHook(`echo "$1|$HYDRA_SESSION_NAME" > ${out}`)
  expect((await executeTool('handoff', { path: letter }, id)).isError).toBeFalsy()
  expect(readFileSync(out, 'utf8').trim()).toBe(`${letter}|flint`)
  await waitFor(() => spawned().length > 0)
  expect(spawned()).toEqual(['flint'])
})

test('hook exits non-zero: the tool errors with its output and the session is not handed off', async () => {
  writeHook(`echo "letter has no Next action"\necho "push your branch" >&2\nexit 1`)
  const res = await executeTool('handoff', { path: letter }, id)
  expect(res.isError).toBe(true)
  const text = res.content.map((c: any) => c.text).join('')
  expect(text).toContain('handoff refused by hooks/pre-handoff:')
  expect(text).toContain('letter has no Next action')
  expect(text).toContain('push your branch')
  await Bun.sleep(handoffWait.ms + 50)
  expect(spawned()).toEqual([])
  expect(registry.has(id)).toBe(true)
})

test('hook times out: fails open with one log line', async () => {
  writeHook('exec sleep 5')
  const t = Date.now()
  expect(await runPreHandoffHook(info, letter, PRE_HANDOFF_HOOK_PATH, 200)).toEqual({ ok: true })
  expect(Date.now() - t).toBeLessThan(3000)
  expect(stderr.filter(l => l.startsWith('daemon: pre-handoff hook')).length).toBe(1)
})

test('every run logs one line: outcome, exit code, duration, and why for a fail-open', async () => {
  const runs: Array<[string, RegExp]> = [
    ['exit 0', /^daemon: pre-handoff hook flint: pass, exit 0, \d+ms\n$/],
    ['echo no; exit 3', /^daemon: pre-handoff hook flint: refused, exit 3, \d+ms\n$/],
    ['no-such-command-xyz', /^daemon: pre-handoff hook flint: fail-open, exit 127, \d+ms \(the hook could not run a command\)\n$/],
    ['kill -9 $$', /^daemon: pre-handoff hook flint: fail-open, exit none, \d+ms \(signal SIGKILL\)\n$/],
  ]
  for (const [body, line] of runs) {
    writeHook(body); stderr.length = 0
    await runPreHandoffHook(info, letter)
    const logged = stderr.filter(l => l.startsWith('daemon: pre-handoff hook'))
    expect([body, logged.length]).toEqual([body, 1])
    expect(logged[0]).toMatch(line)
  }
})

test('a hook that cannot start logs one fail-open line with no exit code', async () => {
  // The interpreter doesn't exist, so the spawn itself fails (a throw or an 'error' event): no verdict, hand off anyway.
  writeFileSync(PRE_HANDOFF_HOOK_PATH, '#!/nonexistent/interpreter\nexit 1\n'); chmodSync(PRE_HANDOFF_HOOK_PATH, 0o755)
  expect(await runPreHandoffHook(info, letter)).toEqual({ ok: true })
  const logged = stderr.filter(l => l.startsWith('daemon: pre-handoff hook'))
  expect(logged.length).toBe(1)
  expect(logged[0]).toMatch(/^daemon: pre-handoff hook flint: fail-open, exit none, \d+ms \(.+\)\n$/)
})

test('the daemon keeps running while a hook runs', async () => {
  // The hook cannot exit until the daemon's own timer fires and writes `go`, proving async execution by order instead of milliseconds.
  const release = join(dir, 'go')
  writeHook(`while [ ! -f "${release}" ]; do sleep 0.02; done\nexit 0`)
  let ticked = false
  const timer = setTimeout(() => { ticked = true; writeFileSync(release, '1') }, 50)
  try {
    expect(await runPreHandoffHook(info, letter, PRE_HANDOFF_HOOK_PATH, 2000)).toEqual({ ok: true })
    expect(ticked).toBe(true)
    expect(stderr.some(l => l.includes('pass, exit 0'))).toBe(true)
  } finally {
    clearTimeout(timer)
    if (!existsSync(release)) writeFileSync(release, '1')
  }
})

test('a background child holding stdout open does not delay the verdict', async () => {
  // The background child stays alive holding stdout open until `release` exists, so waiting for EOF times out instead of returning the refusal.
  const release = join(dir, 'child-go')
  const pidFile = join(dir, 'child-pid')
  writeHook(`(while [ ! -f "${release}" ]; do sleep 0.05; done) &\necho $! > "${pidFile}"\necho not ready\nexit 1`)
  try {
    expect(await runPreHandoffHook(info, letter, PRE_HANDOFF_HOOK_PATH, 3000)).toEqual({ ok: false, output: 'not ready' })
    expect(existsSync(release)).toBe(false)
    const pid = Number(readFileSync(pidFile, 'utf8').trim())
    let alive = true
    try { process.kill(pid, 0) } catch { alive = false }
    expect(alive).toBe(true)
  } finally {
    writeFileSync(release, '1')
    try { process.kill(Number(readFileSync(pidFile, 'utf8').trim()), 'SIGKILL') } catch {}
  }
})

test('non-executable hook: treated as no hook, with a warning', async () => {
  writeHook('exit 1', 0o644)
  expect((await executeTool('handoff', { path: letter }, id)).isError).toBeFalsy()
  expect(stderr.some(l => l.includes('pre-handoff hook') && l.includes('not executable'))).toBe(true)
  await waitFor(() => spawned().length > 0)
  expect(spawned()).toEqual(['flint'])
})

test('exit 126/127 (the hook could not run a command) is no verdict, not a refusal', async () => {
  writeHook('no-such-command-xyz "$1"')
  expect(await runPreHandoffHook(info, letter)).toEqual({ ok: true })
  expect(stderr.some(l => l.includes('exit 127'))).toBe(true)
})

test('the reason survives: large output is read to the end, and the tail is kept', async () => {
  writeHook(`head -c 200000 /dev/zero | tr '\\0' x\necho\necho "REASON: push first"\nexit 1`)
  const r = await runPreHandoffHook(info, letter)
  expect(r.ok).toBe(false)
  if (!r.ok) { expect(r.output.endsWith('REASON: push first')).toBe(true); expect(r.output.length).toBeLessThanOrEqual(1501) }
})

test('a second handoff call during the hook is refused at once; the first proceeds', async () => {
  writeHook('sleep 0.2\nexit 0')
  const [a, b] = await Promise.all([executeTool('handoff', { path: letter }, id), Bun.sleep(10).then(() => executeTool('handoff', { path: letter }, id))])
  expect(a.isError).toBeFalsy()
  expect(b.isError).toBe(true)
  expect(JSON.stringify(b)).toContain('already handing off')
  await waitFor(() => spawned().length > 0)
  expect(spawned()).toEqual(['flint'])
})

test('a session killed during the hook does not hand off', async () => {
  writeHook('sleep 0.2\nexit 0')
  const call = executeTool('handoff', { path: letter }, id)
  await Bun.sleep(10); registry.delete(id)
  const r = await call
  expect(r.isError).toBe(true)
  expect(JSON.stringify(r)).toContain('ended during the pre-handoff check')
  await Bun.sleep(handoffWait.ms + 50)
  expect(spawned()).toEqual([])
})

test('a relative letter path resolves against the session dir, for the daemon and the hook alike', async () => {
  const out = join(dir, 'arg')
  writeHook(`echo "$1|$HYDRA_CWD|$(pwd -P)" > ${out}`)
  info.worktree = { repo: '/repo', path: dir, branch: 'wt/x' }
  expect((await executeTool('handoff', { path: 'HANDOFF.md' }, id)).isError).toBeFalsy()
  const [arg, cwdVar, pwd] = readFileSync(out, 'utf8').trim().split('|')
  expect(arg).toBe(letter)
  expect(cwdVar).toBe(dir)
  expect(pwd).toBe(realpathSync(dir))
  // Let the handoff finish here, so its timer can't fire after afterEach restores the gateway.
  await waitFor(() => spawned().length > 0)
})

test('a session dir that is gone: the hook runs from the temp dir with HYDRA_CWD empty', async () => {
  const out = join(dir, 'cwd')
  writeHook(`echo "[$HYDRA_CWD]|$(pwd -P)" > ${out}`)
  info.worktree = { repo: '/repo', path: join(dir, 'gone'), branch: 'wt/x' }
  await runPreHandoffHook(info, letter)
  const [cwdVar, pwd] = readFileSync(out, 'utf8').trim().split('|')
  expect(cwdVar).toBe('[]')
  expect(pwd).toBe(realpathSync(tmpdir()))
})

test('a timeout kills the hook\'s whole process group', async () => {
  const pidFile = join(dir, 'pid')
  writeHook(`sleep 30 &\necho $! > ${pidFile}\nwait`)
  // Room for the first exec of a new script, which macOS can hold while it scans it
  // (reported at ~400-450ms on macOS 13): a 300ms budget killed the hook before it wrote its pid.
  expect(await runPreHandoffHook(info, letter, PRE_HANDOFF_HOOK_PATH, 1500)).toEqual({ ok: true })
  await Bun.sleep(100)
  const pid = Number(readFileSync(pidFile, 'utf8'))
  let alive = true
  try { process.kill(pid, 0) } catch { alive = false }
  expect(alive).toBe(false)
})

test('the hook gets every identity field of the session as env', async () => {
  const out = join(dir, 'env')
  writeHook(`echo "$HYDRA_THREAD_ID|$HYDRA_ENGINE|$HYDRA_CLAUDE_SESSION_ID|$HYDRA_CODEX_HOME_NAME|$HYDRA_SESSION_TYPE|$HYDRA_RESTRICTED|$HYDRA_CWD" > ${out}`)
  Object.assign(info, {
    threadId: 'thr-1', engine: 'codex', claudeSessionId: 'cl-1', codexHomeName: 'home-1', sessionType: 'thread_owner',
    policy: { specialist: 'sp', id: 'p1', restricted: true, workdir: dir, tools: [], servers: [] },
    sessionMetadata: { cwd: dir },
  })
  expect(await runPreHandoffHook(hookSubjectOf(info), letter)).toEqual({ ok: true })
  expect(readFileSync(out, 'utf8').trim()).toBe(`thr-1|codex|cl-1|home-1|thread_owner|1|${dir}`)
})
