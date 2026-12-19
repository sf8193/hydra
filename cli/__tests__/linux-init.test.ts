import { afterEach, beforeEach, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import type { HydraConfig } from '../helpers.js'
import { linuxClaudePath } from '../launch-tools.js'
import { watchdogPaths } from '../lifecycle.js'
import { controlTimer, installTimer, timerActive, unitPaths, userUnits } from '../systemd-watchdog.js'
import { bridgePluginCache } from '../../infra/plugin-manifest.js'

let home: string
let xdg: string | undefined
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'hydra-linux-'))
  xdg = process.env.XDG_CONFIG_HOME
  process.env.XDG_CONFIG_HOME = join(home, 'config')
})
afterEach(() => {
  if (xdg === undefined) delete process.env.XDG_CONFIG_HOME
  else process.env.XDG_CONFIG_HOME = xdg
  rmSync(home, { recursive: true, force: true })
})

const cfg = () => ({
  platform: 'slack', hydraDir: join(home, 'repo $x %i'), stateDir: join(home, 'state'),
  spawnCwd: join(home, 'a "quoted" path'), configDir: join(home, 'custom'),
} as HydraConfig)

test('init checks only the watchdog files for the current OS', () => {
  expect(watchdogPaths('slack', 'linux')).toEqual(unitPaths(userUnits('slack')))
  const mac = watchdogPaths('slack', 'darwin')
  expect(mac).toHaveLength(1)
  expect(mac[0]).toEndWith('/Library/LaunchAgents/com.hydra.watchdog.slack.plist')
  expect(watchdogPaths('slack', 'freebsd')).toEqual([])
})

test('a shadowed distro Claude is used only if the first predates channels', () => {
  const path = '/opt/bin:/custom:/usr/bin'
  const pick = (user: string, system: string) =>
    linuxClaudePath(path, bin => `${bin === '/usr/bin/claude' ? system : user} (Claude Code)`, '/custom/claude')
  expect(pick('2.1.71', '2.1.331')).toBe('/opt/bin:/usr/bin:/custom')
  expect(pick('2.1.80', '2.1.331')).toBe(path)
  expect(pick('2.1.71', '2.1.79')).toBe(path)
  expect(pick('unknown', '2.1.331')).toBe(path)
  expect(linuxClaudePath(path, () => { throw new Error('missing') }, '/custom/claude')).toBe(path)
})

test('install, monitor, stop, restart and remove just the platform user timer', () => {
  const commands: string[][] = []
  const run = (...args: string[]) => { commands.push(args); return 'active\n\ninactive\n' }
  const units = userUnits('slack')
  const [timer, service] = unitPaths(units)
  expect(timer).toBe(join(home, 'config/systemd/user/hydra-watchdog-slack.timer'))
  expect(installTimer(cfg(), '/tools/bun', run)).toBe(true)
  const text = readFileSync(service, 'utf8')
  expect(text).toContain(`ExecStart=:systemd-run --user --scope --quiet -- "/tools/bun" "${home}/repo $x %%i/cli/hydra.ts" "watchdog" "slack"`)
  expect(text).toContain(`Environment="SPAWN_CWD=${home}/a \\"quoted\\" path"`)
  expect(text).toContain(`Environment="CLAUDE_CONFIG_DIR=${home}/custom"`)
  expect(text).not.toMatch(/SLACK_.*TOKEN|ANTHROPIC_API_KEY/)
  expect(readFileSync(timer, 'utf8')).toContain('OnUnitActiveSec=120s')
  expect(timerActive(units, run)).toBe(true)
  expect(timerActive(units, () => 'inactive\n\nactivating\n')).toBe(true)
  expect(timerActive(units, () => 'inactive\n\nfailed\n')).toBe(false)
  expect(timerActive(units, () => { throw new Error('no bus') })).toBe(true)
  controlTimer(units, 'stop', run)
  controlTimer(units, 'start', run)
  controlTimer(userUnits('discord'), 'uninstall', run)
  controlTimer(units, 'uninstall', run)
  expect(commands).toEqual([
    ['show', '--property=Version'], ['daemon-reload'], ['enable', '--now', units.timer],
    ['show', '--property=ActiveState', '--value', units.timer, units.service],
    ['disable', '--now', units.timer], ['stop', units.service], ['enable', '--now', units.timer],
    ['disable', '--now', units.timer], ['stop', units.service], ['daemon-reload'],
  ])
  expect(existsSync(timer)).toBe(false)
  expect(existsSync(service)).toBe(false)
})

test('an unavailable user bus leaves no units; an activation error is reported', () => {
  const offline = () => { throw new Error('no bus') }
  const units = userUnits('slack')
  expect(installTimer(cfg(), '/bin/bun', offline)).toBe(false)
  expect(timerActive(units, offline)).toBe(false)
  expect(existsSync(units.dir)).toBe(false)
  expect(() => installTimer(cfg(), '/bin/bun', cmd => {
    if (cmd === 'enable') throw new Error('enable failed')
    return ''
  })).toThrow('enable failed')
  expect(() => installTimer(cfg(), '/bin/bun', offline)).toThrow('no bus')
})

test.skipIf(process.platform !== 'linux')('install resumes saved Slack setup without a user manager or a macOS LaunchAgent', () => {
  const cli = join(import.meta.dir, '..', 'hydra.ts')
  const config = join(home, '.claude')
  const state = join(config, 'channels/slack')
  const plugin = join(bridgePluginCache(config), '0.0.6')
  const bin = join(home, 'bin')
  for (const d of [state, plugin, bin]) mkdirSync(d, { recursive: true })
  const saved = `CHAT_PLATFORM=slack\nSLACK_BOT_TOKEN=xoxb-test\nSLACK_APP_TOKEN=xapp-test\nSPAWN_CWD='${home}'\n`
  writeFileSync(join(state, '.env'), saved)
  writeFileSync(join(state, 'hydra.toml'), 'operator = "me"\n[people.me]\naddresses = ["slack:U12345678"]\n')
  writeFileSync(join(plugin, 'server.ts'), 'original')
  writeFileSync(join(bin, 'claude'), `#!/bin/sh
case "$1" in
  --version) echo "2.1.331 (Claude Code)";;
  auth) echo '{"loggedIn":true}';;
  *) exit 1;;
esac\n`, { mode: 0o755 })
  const env = {
    HOME: home, PATH: `${bin}:${process.env.PATH}`, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
    HYDRA_NO_LAUNCHD: '1', TMUX_TMPDIR: home, CLAUDE_CONFIG_DIR: config,
  }
  const r = Bun.spawnSync([process.execPath, cli, 'install', 'slack'], { env, cwd: home })
  expect(r.exitCode).toBe(0)
  expect(r.stdout.toString()).toContain('Start manually: hydra up slack')
  expect(r.stdout.toString()).not.toContain('watchdog installed')
  expect(readFileSync(join(state, '.env'), 'utf8')).toBe(saved)
  expect(readlinkSync(join(plugin, 'server.ts'))).toBe(join(import.meta.dir, '../..', 'bridge.ts'))
  expect(existsSync(join(home, 'Library'))).toBe(false)
  expect(existsSync(join(home, '.zshrc'))).toBe(false)
  expect(existsSync(userUnits('slack').dir)).toBe(false)
  const installed = join(home, '.local/bin/hydra')
  expect(Bun.spawnSync([installed, '--help'], { env: { ...env, PATH: bin }, cwd: home }).exitCode).toBe(0)

  // No compatible distro copy on this PATH. Preflight must stop installation.
  writeFileSync(join(bin, 'claude'), '#!/bin/sh\necho "2.1.71 (Claude Code)"\n')
  const failed = Bun.spawnSync([installed, 'install', 'slack'], { env: { ...env, PATH: `${bin}:/bin` }, cwd: home })
  expect(failed.exitCode).toBe(1)
  expect(failed.stdout.toString()).toContain('predates --channels')
  expect(failed.stdout.toString()).not.toMatch(/watchdog installed|Start manually/)
  expect(readFileSync(join(state, '.env'), 'utf8')).toBe(saved)
}, 15_000)
