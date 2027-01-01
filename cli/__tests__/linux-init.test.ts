import { afterEach, beforeEach, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { dirname, join } from 'path'
import type { HydraConfig } from '../helpers.js'
import { hydraCommand, linuxToolIssue } from '../launch-tools.js'
import { watchdogPaths } from '../lifecycle.js'
import { timerActive, unitPaths, userUnits } from '../../infra/watchdog-loaded.js'
import { controlTimer, installTimer, lingerWarning } from '../systemd-watchdog.js'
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

test('Linux preflight requires new-session -e and Claude channels', () => {
  for (const v of ['2.9', '3.0a', '3.1c', 'unknown']) expect(linuxToolIssue('tmux', `tmux ${v}`)).toContain('tmux 3.2')
  for (const v of ['3.2', '3.2a', 'next-3.6', '3.10', '4.0']) expect(linuxToolIssue('tmux', `tmux ${v}`)).toBeUndefined()
  expect(linuxToolIssue('claude', '2.1.80 (Claude Code)')).toBeUndefined()
  expect(linuxToolIssue('claude', '2.1.79 (Claude Code)')).toContain('first on PATH')
})

test('linger is opt-in and a missing loginctl does not fail installation', () => {
  expect(lingerWarning(() => 'yes\n')).toBeUndefined()
  expect(lingerWarning(() => 'no\n')).toContain('loginctl enable-linger')
  expect(lingerWarning(() => { throw new Error('no loginctl') })).toContain('Could not check')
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

test('with installed units but no user bus, up and down warn; uninstall preserves both files for retry', () => {
  const units = userUnits('slack')
  installTimer(cfg(), '/bin/bun', () => '')
  const offline = () => { throw new Error('no bus') }
  const warnings: string[] = []
  const warn = (message: string) => { warnings.push(message) }
  controlTimer(units, 'start', offline, warn)
  controlTimer(units, 'stop', offline, warn)
  expect(warnings).toHaveLength(2)
  expect(warnings[0]).toContain(`could not start ${units.timer}`)
  expect(warnings[1]).toContain('may restart Hydra')
  expect(() => controlTimer(units, 'uninstall', offline)).toThrow('retry uninstall')
  expect(unitPaths(units).every(existsSync)).toBe(true)
  expect(() => controlTimer(units, 'uninstall', cmd => cmd === 'stop' ? offline() : '')).toThrow('no bus')
  expect(unitPaths(units).every(existsSync)).toBe(true)
  controlTimer(units, 'uninstall', () => '')
  expect(unitPaths(units).some(existsSync)).toBe(false)
})

test('macOS loads the plist before a failing preflight, even when the CLI wrapper cannot be written', () => {
  const config = join(home, '.claude')
  const plugin = join(bridgePluginCache(config), '0.0.6')
  const bin = join(home, 'bin')
  const plist = join(home, 'Library/LaunchAgents/com.hydra.watchdog.slack.plist')
  for (const d of [plugin, bin]) mkdirSync(d, { recursive: true })
  writeFileSync(join(plugin, 'server.ts'), 'original')
  writeFileSync(join(home, '.local'), 'not a directory')
  writeFileSync(join(bin, 'claude'), `#!/bin/sh\necho '{"loggedIn":false}'\n`, { mode: 0o755 })
  // Preflight exits the process. Keep the whole install in a scratch HOME and replace launchctl.
  const script = `
    import { lifecycleInstall } from ${JSON.stringify(join(import.meta.dir, '../lifecycle.ts'))}
    await lifecycleInstall('slack', {}, {
      os: 'darwin',
      launchctl(action, path) { console.log('stub launchctl', action, path) },
    })`
  const env = {
    HOME: home, PATH: `${bin}:${dirname(process.execPath)}:/usr/bin:/bin`, CLAUDE_CONFIG_DIR: config,
    HYDRA_NO_LAUNCHD: '1', TMUX_TMPDIR: home,
  }
  const run = () => Bun.spawnSync([process.execPath, '-e', script], { env, cwd: home })
  const first = run()
  const out = first.stdout.toString()
  expect(first.exitCode, first.stderr.toString()).toBe(1)
  expect(out).toContain(`stub launchctl load ${plist}`)
  expect(out).toMatch(/stub launchctl load .*failed to install hydra CLI.*hydra preflight.*RESULT: NOT READY/s)
  expect(readFileSync(plist, 'utf8')).toContain('<string>com.hydra.watchdog.slack</string>')
  // Linked before preflight looks, or a fresh install ends NOT READY.
  expect(readlinkSync(join(plugin, 'server.ts'))).toBe(join(import.meta.dir, '../..', 'bridge.ts'))
  expect(out).not.toContain('is not a link')
  writeFileSync(plist, 'old')
  const rerun = run()
  expect(rerun.stdout.toString()).toMatch(/stub launchctl unload .*stub launchctl load .*RESULT: NOT READY/s)
  expect(readFileSync(plist, 'utf8')).toContain('<key>RunAtLoad</key>')
}, 15_000)

// Guards: `hydra: command not found` after install, because resolveConfig had already added ~/.local/bin to the PATH that was checked.
test('install adds the hydra command to .zshrc once, when the shell PATH lacks it', () => {
  const script = `
    import { installCLILink } from ${JSON.stringify(join(import.meta.dir, '../launch-tools.ts'))}
    import { resolveConfig } from ${JSON.stringify(join(import.meta.dir, '../helpers.ts'))}
    resolveConfig('slack')
    installCLILink('/repo', 'darwin')`
  const run = () => Bun.spawnSync([process.execPath, '-e', script], { env: { HOME: home, PATH: `${home}/.local/bin-old:/usr/bin:/bin` }, cwd: home })
  expect([run().exitCode, run().exitCode]).toEqual([0, 0])
  expect(readFileSync(join(home, '.zshrc'), 'utf8').match(/\.local\/bin/g)).toHaveLength(1)
})

// Guards: "No version is set for command bun" when hydra is run in a folder whose .tool-versions names no bun.
for (const os of ['darwin', 'linux']) test(`the hydra command runs the pinned bun, not the one the folder picks (${os})`, () => {
  const repo = join(home, 'repo')
  const bin = join(home, 'bin')
  const pinned = join(home, '.asdf/installs/bun/9.9.9/bin')
  for (const d of [repo, bin, pinned]) mkdirSync(d, { recursive: true })
  writeFileSync(join(repo, '.tool-versions'), 'bun 9.9.9\n')
  writeFileSync(join(pinned, 'bun'), '#!/bin/sh\necho pinned "$(command -v bun)" "$@"\n', { mode: 0o755 })
  writeFileSync(join(bin, 'bun'), '#!/bin/sh\necho shim "$@"\n', { mode: 0o755 })
  const env = { HOME: home, PATH: `${home}/.local/bin:${bin}:/usr/bin:/bin` }
  const script = `
    import { installCLILink } from ${JSON.stringify(join(import.meta.dir, '../launch-tools.ts'))}
    installCLILink(${JSON.stringify(repo)}, ${JSON.stringify(os)})`
  expect(Bun.spawnSync([process.execPath, '-e', script], { env, cwd: home }).exitCode).toBe(0)
  const hydra = () => Bun.spawnSync([join(home, '.local/bin/hydra'), 'a b'], { env, cwd: home }).stdout.toString()
  expect(hydra()).toBe(`pinned ${pinned}/bun ${repo}/cli/hydra.ts a b\n`)   // what it starts gets the same bun
  rmSync(pinned, { recursive: true })
  expect(hydra()).toBe(`shim ${repo}/cli/hydra.ts a b\n`)
})

test('a Homebrew bun is run by its link, not by the versioned path an upgrade removes', () => {
  expect(hydraCommand('/opt/homebrew/Cellar/bun/9.9.9/bin/bun', '/repo/cli/hydra.ts')).toBe(`#!/bin/sh\nPATH='/opt/homebrew/bin':"$PATH"\nexport PATH\nexec bun '/repo/cli/hydra.ts' "$@"\n`)
})

/** One watchdog tick over a tmux that only remembers its sessions. */
function tick(env: Record<string, string> = {}) {
  const state = join(home, '.hydra-web')
  const config = join(home, '.claude')
  const plugin = join(bridgePluginCache(config), '0.0.6')
  const bin = join(home, 'bin')
  for (const d of [state, plugin, bin]) mkdirSync(d, { recursive: true })
  // Starting the daemon's session makes the socket, as the daemon would.
  writeFileSync(join(bin, 'tmux'), `#!/bin/sh
case "$1" in
  has-session) for a; do n=\${a%:}; done; test -e "${home}/session-\${n#=}" ;;
  new-session) case "$*" in
    *"-s web-daemon"*) : > "${home}/session-web-daemon"; (cd "${state}"; sleep 1; python3 -c 'import socket; socket.socket(socket.AF_UNIX).bind("daemon.sock")') >/dev/null 2>&1 & ;;
    *"-s web-byte"*) : > "${home}/session-web-byte" ;;
  esac ;;
esac
`, { mode: 0o755 })
  const script = `
    import { lifecycleWatchdog } from ${JSON.stringify(join(import.meta.dir, '../lifecycle.ts'))}
    await lifecycleWatchdog('web')`
  // Every folder resolveConfig would add is already here, so none goes ahead of the stub tmux.
  const PATH = [bin, ...['.npm-global/bin', '.asdf/shims', '.local/bin', '.bun/bin'].map(d => join(home, d)), '/opt/homebrew/bin', '/usr/local/bin', dirname(process.execPath), '/usr/bin', '/bin'].join(':')
  const r = Bun.spawnSync([process.execPath, '-e', script], { env: { HOME: home, PATH, CLAUDE_CONFIG_DIR: config, TMUX_TMPDIR: home, HYDRA_NO_LAUNCHD: '1', HYDRA_TRANSCRIBE_ENABLED: '0', ...env }, cwd: home })
  expect(r.exitCode, r.stderr.toString()).toBe(0)
  return { main: existsSync(join(home, 'session-web-byte')), lock: existsSync(join(state, 'main-start.lock')) }
}

// Guards: main starting a tick (120 s) after the daemon, so a fresh install or a reboot answers nothing for two minutes.
test('the tick that starts a missing daemon starts main too', () => {
  expect(tick()).toEqual({ main: true, lock: false })
}, 30_000)

// Guards: a main that died alone staying down, since only a tick that restarts the daemon would start it.
test('a tick over a healthy daemon starts a missing main', () => {
  const state = join(home, '.hydra-web')
  mkdirSync(state, { recursive: true })
  writeFileSync(join(home, 'session-web-daemon'), '')
  writeFileSync(join(state, 'daemon.alive'), String(Date.now()))
  Bun.spawnSync(['python3', '-c', 'import socket; socket.socket(socket.AF_UNIX).bind("daemon.sock")'], { cwd: state })
  expect(tick()).toEqual({ main: true, lock: false })
}, 30_000)

// Guards: `hydra up` waiting a minute on the lock of a tick that found the daemon still starting, and gave up on main.
test('a tick over a daemon with no socket yet leaves no lock', () => {
  writeFileSync(join(home, 'session-web-daemon'), '')
  expect(tick({ HYDRA_SOCKET_TIMEOUT: '1000' })).toEqual({ main: false, lock: false })
}, 30_000)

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
  writeFileSync(join(bin, 'tmux'), '#!/bin/sh\necho "tmux 3.2"\n', { mode: 0o755 })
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

  writeFileSync(join(bin, 'tmux'), '#!/bin/sh\necho "tmux 3.1c"\n', { mode: 0o755 })
  writeFileSync(join(bin, 'claude'), '#!/bin/sh\necho "2.1.71 (Claude Code)"\n')
  const failed = Bun.spawnSync([installed, 'install', 'slack'], { env: { ...env, PATH: `${bin}:/bin` }, cwd: home })
  expect(failed.exitCode).toBe(1)
  expect(failed.stdout.toString()).toContain('requires tmux 3.2')
  expect(failed.stdout.toString()).toContain(join(bin, 'claude'))
  expect(failed.stdout.toString()).toContain('predates --channels')
  expect(failed.stdout.toString()).not.toMatch(/watchdog installed|Start manually/)
  expect(readFileSync(join(state, '.env'), 'utf8')).toBe(saved)
}, 15_000)
