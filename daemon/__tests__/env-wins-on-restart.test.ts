// On restart, state-dir .env wins over stale session/tmux values (e.g. AUTO_CONVERGE_PCT=50 vs 30 in .env),
// while caller-wins vars (HYDRA_STATE_DIR, CHAT_PLATFORM, CLAUDE_CONFIG_DIR, PATH, …) still win over .env.
import { describe, expect, test } from 'bun:test'
import { execFileSync } from 'child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { daemonSpawnEnv, daemonTmuxSpawn, sweepStaleTmuxEnv } from '../../cli/daemon-env.js'
import { tmuxKill, tmuxSpawn } from '../../cli/helpers.js'

const root = join(import.meta.dir, '..', '..')

describe('.env wins on daemon boot and restart', () => {
  test('daemon boot: state-dir .env overwrites stale inherited AUTO_CONVERGE_PCT while keeping HYDRA_STATE_DIR and CHAT_PLATFORM', () => {
    const dir = mkdtempSync(join(tmpdir(), 'env-wins-'))
    try {
      writeFileSync(
        join(dir, '.env'),
        [
          'DISCORD_BOT_TOKEN=from-dotenv',
          'DEFAULT_SESSION_CHANNEL=000000000000000000',
          'AUTO_CONVERGE_PCT=30',
          'AUTO_HANDOFF_FULL=1',
          'AUTO_HANDOFF_FULL_PCT=40',
          'HYDRA_STATE_DIR=/wrong/from-dotenv',
          'CHAT_PLATFORM=slack',
        ].join('\n') + '\n',
      )
      const env: Record<string, string> = {
        ...process.env as Record<string, string>,
        HYDRA_STATE_DIR: dir,
        CHAT_PLATFORM: 'discord',
        AUTO_CONVERGE_PCT: '50',
        AUTO_HANDOFF_FULL_PCT: '85',
      }
      const p = Bun.spawnSync(
        [
          'bun', '-e',
          "import { STATE_DIR, PLATFORM, envPercent } from './infra/config.ts'; console.log(JSON.stringify({ stateDir: STATE_DIR, platform: PLATFORM, converge: envPercent('AUTO_CONVERGE_PCT'), full: envPercent('AUTO_HANDOFF_FULL_PCT', 85) }))",
        ],
        { cwd: root, env, timeout: 30_000 },
      )
      expect(p.exitCode, p.stderr.toString()).toBe(0)
      const out = JSON.parse(p.stdout.toString().trim().split('\n').at(-1)!)
      expect(out).toEqual({ stateDir: dir, platform: 'discord', converge: 30, full: 40 })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, 30_000)

  test('daemonSpawnEnv drops stale daemon/session vars and .env keys while keeping caller-wins and unrelated env vars', () => {
    const dir = mkdtempSync(join(tmpdir(), 'daemon-spawn-env-'))
    try {
      writeFileSync(join(dir, '.env'), 'CUSTOM_FROM_DOTENV=new\nAUTO_CONVERGE_PCT=30\n')
      const out = daemonSpawnEnv(
        {
          PATH: '/usr/bin',
          HOME: '/home/op',
          HYDRA_STATE_DIR: dir,
          CHAT_PLATFORM: 'discord',
          CLAUDE_CONFIG_DIR: '/cfg',
          HYDRA_LOG: '/tmp/d.log',
          SSH_AUTH_SOCK: '/tmp/ssh.sock',
          AUTO_CONVERGE_PCT: '50',
          AUTO_HANDOFF_FULL: '1',
          HYDRA_MODEL: 'old-model',
          HYDRA_SESSION_ID: 'sess-1',
          DAEMON_SOCK: '/old/daemon.sock',
          SPAWN_CWD: '/old/cwd',
          CUSTOM_FROM_DOTENV: 'old',
        },
        dir,
      )
      // Caller-wins and unrelated OS vars stay
      expect(out.PATH).toBe('/usr/bin')
      expect(out.HOME).toBe('/home/op')
      expect(out.HYDRA_STATE_DIR).toBe(dir)
      expect(out.CHAT_PLATFORM).toBe('discord')
      expect(out.CLAUDE_CONFIG_DIR).toBe('/cfg')
      expect(out.HYDRA_LOG).toBe('/tmp/d.log')
      expect(out.SSH_AUTH_SOCK).toBe('/tmp/ssh.sock')
      // Stale daemon/session/dot-env vars are dropped
      for (const k of ['AUTO_CONVERGE_PCT', 'AUTO_HANDOFF_FULL', 'HYDRA_MODEL', 'HYDRA_SESSION_ID', 'DAEMON_SOCK', 'SPAWN_CWD', 'CUSTOM_FROM_DOTENV']) {
        expect(out[k], k).toBeUndefined()
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('sweepStaleTmuxEnv removes stale daemon/auto/.env vars from tmux global env and leaves caller-wins and OS vars alone', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tmux-sweep-'))
    try {
      writeFileSync(join(dir, '.env'), 'CUSTOM_KNOB=1\n')
      const calls: string[][] = []
      const exec = ((_bin: string, argv: string[]) => {
        calls.push(argv)
        if (argv[0] === 'show-environment') {
          return [
            'PATH=/usr/bin',
            'HOME=/home/op',
            'SSH_AUTH_SOCK=/tmp/ssh.sock',
            'HYDRA_STATE_DIR=/s',
            'CHAT_PLATFORM=discord',
            'AUTO_CONVERGE_PCT=50',
            'HYDRA_MODEL=stale',
            'HYDRA_SESSION_ID=s1',
            'SPAWN_CWD=/old',
            'CUSTOM_KNOB=0',
            '-ALREADY_REMOVED',
          ].join('\n')
        }
        return ''
      }) as never
      const swept = sweepStaleTmuxEnv(dir, exec)
      expect(swept.sort()).toEqual(['AUTO_CONVERGE_PCT', 'CUSTOM_KNOB', 'HYDRA_MODEL', 'HYDRA_SESSION_ID', 'SPAWN_CWD'])
      expect(calls).toHaveLength(2)
      expect(calls[1]).toEqual([
        'set-environment', '-gr', 'AUTO_CONVERGE_PCT',
        ';', 'set-environment', '-gr', 'CUSTOM_KNOB',
        ';', 'set-environment', '-gr', 'HYDRA_MODEL',
        ';', 'set-environment', '-gr', 'HYDRA_SESSION_ID',
        ';', 'set-environment', '-gr', 'SPAWN_CWD',
      ])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('real private tmux: daemonTmuxSpawn sweeps frozen global AUTO_CONVERGE_PCT so a removed var does not leak into the restarted daemon pane', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tmux-real-sweep-'))
    const outFile = join(dir, 'seen.txt')
    const anchor = `anchor-${process.pid}`
    const daemon = `daemon-${process.pid}`
    try {
      // Seed a running private tmux server (isolated by scripts/test.sh TMUX_TMPDIR) with a frozen stale AUTO_CONVERGE_PCT=50.
      tmuxSpawn(anchor, 'sleep 30')
      execFileSync('tmux', ['set-environment', '-g', 'AUTO_CONVERGE_PCT', '50'], { stdio: 'pipe' })
      // .env has NO AUTO_CONVERGE_PCT (operator commented it out / removed it).
      writeFileSync(join(dir, '.env'), 'DISCORD_BOT_TOKEN=tok\n')
      daemonTmuxSpawn({ stateDir: dir }, daemon, `printf '%s' "\${AUTO_CONVERGE_PCT:-UNSET}" > '${outFile}'`)
      const deadline = Date.now() + 5_000
      while (Date.now() < deadline) {
        try { if (readFileSync(outFile, 'utf8').length > 0) break } catch {}
        await Bun.sleep(50)
      }
      expect(readFileSync(outFile, 'utf8')).toBe('UNSET')
      const globalEnv = execFileSync('tmux', ['show-environment', '-g'], { encoding: 'utf8', stdio: 'pipe' })
      expect(globalEnv).not.toContain('AUTO_CONVERGE_PCT=50')
    } finally {
      tmuxKill(daemon)
      tmuxKill(anchor)
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
