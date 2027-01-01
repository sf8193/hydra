// A session asked for by name is that session or none: with only `work-local` running on a real, private tmux server, everything
// hydra does to `work` finds nothing, and `work-local` is left alone. With a bare `-t work`, tmux picks `work-local`.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { execFileSync, spawnSync } from 'child_process'
import { mkdtempSync, rmSync } from 'fs'
import { join } from 'path'
import { paneProbeSeams } from '../../app/pane-probe.js'
import { tmuxExists, tmuxKill, tmuxPanePid, tmuxSessionAge } from '../../cli/helpers.js'
import { LocalHost } from '../../infra/host/local-host.js'
import { tmuxLiveness, tmuxWindowActivity } from '../../infra/tmux.js'
import { exactTarget } from '../../infra/tmux-target.js'
import { tmuxNewSession } from '../../infra/tmux-session.js'
import { engines } from '../../sessions/engine-instances.js'
import type { SessionInfo } from '../../sessions/registry.js'
import { keepGuest } from '../../sessions/run-store.js'
import type { LocalInteractAction } from '../../shared/host-protocol.js'

const available = spawnSync('tmux', ['-V']).status === 0
const saved = { TMUX_TMPDIR: process.env.TMUX_TMPDIR, TMUX: process.env.TMUX }
let dir = ''
const tmux = (...args: string[]) => spawnSync('tmux', args, { encoding: 'utf8', env: process.env })
const sessions = () => tmux('list-sessions', '-F', '#{session_name}').stdout.trim().split('\n').filter(Boolean)
const windows = () => tmux('list-windows', '-a', '-F', '#{session_name}:#{window_name}').stdout.trim().split('\n').sort()

describe.skipIf(!available)('only `work-local` is running, and `work` is asked for', () => {
  beforeAll(() => {
    dir = mkdtempSync('/tmp/hxt-')
    process.env.TMUX_TMPDIR = dir
    delete process.env.TMUX
  })
  beforeEach(() => {
    if (!sessions().includes('work-local')) tmuxNewSession(['-d', '-s', 'work-local', '-n', 'chat', 'cat'])
    expect(sessions()).toEqual(['work-local'])
  })
  afterAll(() => {
    try { execFileSync('tmux', ['-S', join(dir, `tmux-${process.getuid!()}`, 'default'), 'kill-server'], { stdio: 'pipe' }) } catch {}
    rmSync(dir, { recursive: true, force: true })
    if (saved.TMUX_TMPDIR === undefined) delete process.env.TMUX_TMPDIR; else process.env.TMUX_TMPDIR = saved.TMUX_TMPDIR
    if (saved.TMUX !== undefined) process.env.TMUX = saved.TMUX
  })

  test('tmux itself: the bare name reaches `work-local`, which is what the rest guards against', () => {
    expect(tmux('has-session', '-t', 'work').status).toBe(0)
  })

  // Each command hydra runs, with the error a missing target gives. display-message gives none: it answers with empty values.
  const COMMANDS: [string, string[]][] = [
    ['has-session', []], ['list-panes', []], ['list-windows', []], ['capture-pane', ['-p']], ['pipe-pane', ['-o', 'cat >/dev/null']],
    ['select-window', []], ['set-option', ['window-size', 'largest']], ['set-option', ['status-left', 'x']], ['new-window', ['-d', 'cat']],
    ['rename-window', ['renamed']], ['send-keys', ['x']], ['copy-mode', ['-q']], ['kill-window', []], ['kill-session', []],
  ]
  for (const [command, rest] of COMMANDS) {
    test(`${command} ${rest.join(' ')}: refused for \`work\`, and works for \`work-local\``, () => {
      const at = (name: string) => [command, '-t', exactTarget(name), ...rest]
      const before = windows()
      expect(tmux(...at('work')).status).not.toBe(0)
      expect(tmux(...at('work:chat')).status).not.toBe(0)
      expect(windows()).toEqual(before)
      expect(tmux(...at('work-local')).status).toBe(0)
      tmux('kill-session', '-t', exactTarget('work-local'))   // the next test starts afresh
    })
  }

  test('link-window: neither takes a window from `work` nor puts one there', () => {
    const before = windows()
    expect(tmux('link-window', '-s', exactTarget('work:0'), '-t', exactTarget('work-local')).status).not.toBe(0)
    expect(tmux('link-window', '-s', exactTarget('work-local:0'), '-t', exactTarget('work')).status).not.toBe(0)
    expect(windows()).toEqual(before)
  })

  test("the CLI's helpers: not there, no pid, no age, and ending it ends nothing", () => {
    expect(tmuxExists('work')).toBe(false)
    expect(tmuxPanePid('work')).toBeUndefined()
    expect(tmuxSessionAge('work')).toBeNull()
    tmuxKill('work')
    expect(sessions()).toEqual(['work-local'])

    expect(tmuxExists('work-local')).toBe(true)
    expect(tmuxPanePid('work-local')).toBeGreaterThan(0)
    expect(tmuxSessionAge('work-local')).toBeGreaterThanOrEqual(0)
    tmuxKill('work-local')
    expect(sessions()).toEqual([])
  })

  test('boot ends a guest no run claims: its own session, not the one its name starts', () => {
    const guest = (tmuxName: string, gone: boolean) => keepGuest({ sessionId: 'no-run-names-it', tmuxName }, gone)
    expect(guest('work', true)).toBe(false)
    expect(sessions()).toEqual(['work-local'])
    expect(guest('work-local', false)).toBe(false)
    expect(sessions()).toEqual([])
  })

  test('the host: `work` is dead, its screen cannot be read, and nothing typed for it lands in `work-local`', async () => {
    const host = new LocalHost({ stateDir: dir, claudeConfigDir: () => dir })
    expect(tmuxLiveness('work')).toBe('dead')
    await expect(host.screen({ tmuxName: 'work' })).rejects.toThrow()
    await expect(host.screen({ tmuxName: 'work', window: 'chat' })).rejects.toThrow()
    const writes: LocalInteractAction[] = [{ kind: 'keys', keys: ['typed'] }, { kind: 'literal', text: 'typed' }, { kind: 'paste', text: 'typed' }, { kind: 'interrupt' }]
    for (const action of writes) {
      await expect(host.interact({ tmuxName: 'work' }, action)).rejects.toThrow()
    }
    await host.interact({ tmuxName: 'work-local' }, { kind: 'literal', text: 'for-local' })
    let text = ''
    for (let i = 0; i < 100 && !text.includes('for-local'); i++) { await Bun.sleep(10); text = await host.screen({ tmuxName: 'work-local', window: 'chat' }) }
    expect(text).toContain('for-local')
    expect(text).not.toContain('typed')
    expect(await host.stop('work')).toBe('stopped')
    expect(sessions()).toEqual(['work-local'])
  })

  test('window activity: none is read from `work-local`, so the blocked-prompt check takes `work` as gone', async () => {
    expect(() => tmuxWindowActivity('work')).toThrow('no window activity')   // not 0, which reads as last active in 1970
    for (const engine of Object.values(engines)) expect(engine.turn({ sessionId: 'w', tmuxName: 'work' } as SessionInfo, 0).activityAt).toBeNull()
    expect(await paneProbeSeams.idleSeconds('work')).toBeNull()
    expect(await paneProbeSeams.idleSeconds('work-local')).toBeGreaterThanOrEqual(0)
    expect(tmuxWindowActivity('work-local')).toBeGreaterThan(0)
  })
})
