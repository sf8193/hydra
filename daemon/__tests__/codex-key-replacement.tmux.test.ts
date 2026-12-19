import { expect, test } from 'bun:test'
import { execFileSync } from 'child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'fs'
import { join } from 'path'
import { LocalHost } from '../../infra/host/local-host.js'
import { tmuxNewSession } from '../../infra/tmux-session.js'

// Isolated real tmux server (its own TMUX_TMPDIR, every command by explicit -S).
const available = Bun.spawnSync(['tmux', '-V']).exitCode === 0
const quote = (value: string) => "'" + value.replace(/'/g, "'\\''") + "'"
async function until(predicate: () => boolean) {
  const end = Date.now() + 2000
  while (!predicate()) {
    if (Date.now() >= end) throw new Error('timed out waiting for isolated pane')
    await Bun.sleep(5)
  }
}

for (const change of ['replacement', 'respawn'] as const) {
  test.skipIf(!available)(`literal submission never sends Enter after pane ${change}`, async () => {
    const dir = mkdtempSync('/tmp/gkr-')
    const saved = { TMUX_TMPDIR: process.env.TMUX_TMPDIR, TMUX: process.env.TMUX }
    process.env.TMUX_TMPDIR = dir
    delete process.env.TMUX
    const socket = join(dir, `tmux-${process.getuid!()}`, 'default')
    const tmux = (...args: string[]) => execFileSync('tmux', ['-S', socket, ...args], { encoding: 'utf8', stdio: 'pipe' })
    const oldLog = join(dir, 'old')
    const newLog = join(dir, 'new')
    const reader = (file: string) => `stty -echo -icanon; exec cat > ${quote(file)}`
    let sending: Promise<unknown> | undefined
    try {
      tmuxNewSession(['-d', '-s', 'isolated', '-n', 'anchor', 'sleep 30'])
      tmux('new-window', '-t', 'isolated', '-n', 'hydra-chat', reader(oldLog))
      await until(() => existsSync(oldLog))
      const target = 'isolated:hydra-chat'
      const oldPane = tmux('display-message', '-p', '-t', target, '#{pane_id}').trim()
      sending = new LocalHost().interact({ tmuxName: 'isolated', window: 'hydra-chat' }, { kind: 'literal', text: '/status', pinned: { ready: async () => {} } }).catch((error: unknown) => error)
      await until(() => readFileSync(oldLog, 'utf8') === '/status')
      if (change === 'replacement') {
        tmux('kill-window', '-t', target)
        tmux('new-window', '-t', 'isolated', '-n', 'hydra-chat', reader(newLog))
        expect(tmux('display-message', '-p', '-t', target, '#{pane_id}').trim()).not.toBe(oldPane)
      } else {
        tmux('respawn-pane', '-k', '-t', oldPane, reader(newLog))
        expect(tmux('display-message', '-p', '-t', target, '#{pane_id}').trim()).toBe(oldPane)
      }
      await until(() => existsSync(newLog))
      expect(await sending).toBeInstanceOf(Error)
      await Bun.sleep(100)
      expect(readFileSync(newLog, 'utf8')).toBe('')
    } finally {
      if (sending) await sending
      try { execFileSync('tmux', ['-S', socket, 'kill-server'], { stdio: 'pipe' }) } catch {}
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
      rmSync(dir, { recursive: true, force: true })
    }
  }, 8000)
}

test.skipIf(!available)('a pane respawned while the composer is awaited receives nothing', async () => {
  const dir = mkdtempSync('/tmp/gkr-')
  const saved = { TMUX_TMPDIR: process.env.TMUX_TMPDIR, TMUX: process.env.TMUX }
  process.env.TMUX_TMPDIR = dir
  delete process.env.TMUX
  const socket = join(dir, `tmux-${process.getuid!()}`, 'default')
  const tmux = (...args: string[]) => execFileSync('tmux', ['-S', socket, ...args], { encoding: 'utf8', stdio: 'pipe' })
  const newLog = join(dir, 'new')
  try {
    tmuxNewSession(['-d', '-s', 'isolated', '-n', 'anchor', 'sleep 30'])
    tmux('new-window', '-t', 'isolated', '-n', 'hydra-chat', 'sleep 30')
    const replaceWhileWaiting = async () => {
      tmux('respawn-pane', '-k', '-t', 'isolated:hydra-chat', `stty -echo -icanon; exec cat > '${newLog}'`)
      await until(() => existsSync(newLog))
    }
    await expect(new LocalHost().interact({ tmuxName: 'isolated', window: 'hydra-chat' }, { kind: 'literal', text: '/status', pinned: { ready: replaceWhileWaiting } })).rejects.toThrow('changed during submission')
    await Bun.sleep(100)
    expect(readFileSync(newLog, 'utf8')).toBe('')
  } finally {
    try { execFileSync('tmux', ['-S', socket, 'kill-server'], { stdio: 'pipe' }) } catch {}
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    rmSync(dir, { recursive: true, force: true })
  }
}, 8000)
