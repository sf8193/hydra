import { execFileSync } from 'child_process'
import { existsSync, mkdirSync, rmSync } from 'fs'
import { homedir } from 'os'
import { join } from 'path'
import { atomicWriteFileSync } from '../infra/atomic-write.js'
import type { HydraConfig } from './helpers.js'

export const WATCHDOG_INTERVAL_S = 120

export function userUnits(platform: string) {
  const dir = join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'systemd', 'user')
  const name = `hydra-watchdog-${platform}`
  return { dir, timer: `${name}.timer`, service: `${name}.service` }
}

type Units = ReturnType<typeof userUnits>
export const unitPaths = ({ dir, timer, service }: Units) => [join(dir, timer), join(dir, service)]

// systemd expands % specifiers even inside quotes. ExecStart's ":" disables $ expansion.
const quote = (s: string) => JSON.stringify(s.replaceAll('%', '%%'))

export function unitContents(cfg: HydraConfig, bun: string, path: string) {
  const env = {
    PATH: path, CHAT_PLATFORM: cfg.platform, HYDRA_STATE_DIR: cfg.stateDir,
    SPAWN_CWD: cfg.spawnCwd, CLAUDE_CONFIG_DIR: cfg.configDir, HYDRA_AUTO_RECOVER: '1',
  }
  const args = [bun, join(cfg.hydraDir, 'cli', 'hydra.ts'), 'watchdog', cfg.platform]
  // A cold tmux server must outlive the oneshot service that started it.
  const service = `[Unit]
Description=Hydra ${cfg.platform} watchdog tick

[Service]
Type=oneshot
${Object.entries(env).map(([k, v]) => `Environment=${quote(`${k}=${v}`)}`).join('\n')}
ExecStart=:systemd-run --user --scope --quiet -- ${args.map(quote).join(' ')}
`
  const timer = `[Unit]
Description=Hydra ${cfg.platform} watchdog

[Timer]
OnActiveSec=10s
OnUnitActiveSec=${WATCHDOG_INTERVAL_S}s
AccuracySec=1s

[Install]
WantedBy=timers.target
`
  return { service, timer }
}

type Control = (...args: string[]) => string

function systemctl(...args: string[]): string {
  if (process.env.HYDRA_NO_LAUNCHD === '1') throw new Error('watchdog disabled during tests')
  return execFileSync('systemctl', ['--user', ...args], { encoding: 'utf8', stdio: 'pipe', timeout: 15_000 })
}

function readLinger(): string {
  return execFileSync('loginctl', ['show-user', String(process.getuid!()), '--property=Linger', '--value'],
    { encoding: 'utf8', stdio: 'pipe', timeout: 5000 })
}

/** Linger affects the whole account. Explain how to opt in; never change it during install. */
export function lingerWarning(read = readLinger): string | undefined {
  let status = 'Could not check systemd linger.'
  try {
    const value = read().trim()
    if (value === 'yes') return
    if (value === 'no') status = 'Systemd linger is off.'
  } catch {}
  return `${status} Without linger, the watchdog and its sessions can stop at logout. For startup at boot and after logout, run: loginctl enable-linger "$(id -un)" (may require administrator approval).`
}

/** An unavailable user bus is normal in containers, WSL, and some SSH sessions. */
export function installTimer(cfg: HydraConfig, bun: string, run: Control = systemctl): boolean {
  const units = userUnits(cfg.platform)
  try { run('show', '--property=Version') } catch (err) {
    if (unitPaths(units).some(existsSync)) throw err
    return false
  }
  const { service, timer } = unitContents(cfg, bun, process.env.PATH ?? '')
  mkdirSync(units.dir, { recursive: true })
  atomicWriteFileSync(join(units.dir, units.service), service)
  atomicWriteFileSync(join(units.dir, units.timer), timer)
  run('daemon-reload')
  run('enable', '--now', units.timer)
  return true
}

export function timerActive(units: Units, run: Control = systemctl): boolean {
  // A oneshot stays "activating" while it runs. Block migration if the
  // manager can't confirm that an installed watchdog has stopped.
  try {
    const states = run('show', '--property=ActiveState', '--value', units.timer, units.service)
    return states.trim().split(/\s+/).some(s => s !== 'inactive' && s !== 'failed')
  } catch { return unitPaths(units).some(existsSync) }
}

export function controlTimer(units: Units, action: 'start' | 'stop' | 'uninstall', run: Control = systemctl, warn = console.warn): void {
  const [timerPath, servicePath] = unitPaths(units)
  const timer = existsSync(timerPath)
  const service = existsSync(servicePath)
  if (!timer && !service) return
  try {
    if (action === 'start') {
      run('enable', '--now', units.timer)
      return
    }
    // Also disable on login: an intentional down lasts until up or install.
    if (timer) run('disable', '--now', units.timer)
    if (service) run('stop', units.service)
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err)
    if (action === 'uninstall') {
      throw new Error(`Could not stop ${units.timer}. Kept the unit files; retry uninstall from a login with working systemctl --user. ${reason}`)
    }
    const effect = action === 'stop' ? 'The watchdog may restart Hydra.' : 'Automatic restarts may be off.'
    warn(`Warning: could not ${action} ${units.timer}. ${effect} ${reason}`)
    return
  }
  if (action === 'uninstall') {
    for (const path of [timerPath, servicePath]) rmSync(path, { force: true })
    run('daemon-reload')
  }
}
