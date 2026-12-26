// Whether a platform's background check (`hydra watchdog`) is loaded, for the CLI and the web app's settings.

import { execFileSync } from 'child_process'
import { existsSync } from 'fs'
import { homedir } from 'os'
import { join } from 'path'

export function userUnits(platform: string) {
  const dir = join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'systemd', 'user')
  const name = `hydra-watchdog-${platform}`
  return { dir, timer: `${name}.timer`, service: `${name}.service` }
}

export type Units = ReturnType<typeof userUnits>
export const unitPaths = ({ dir, timer, service }: Units) => [join(dir, timer), join(dir, service)]

export type Control = (...args: string[]) => string

export function systemctl(...args: string[]): string {
  if (process.env.HYDRA_NO_LAUNCHD === '1') throw new Error('watchdog disabled during tests')
  return execFileSync('systemctl', ['--user', ...args], { encoding: 'utf8', stdio: 'pipe', timeout: 15_000 })
}

export function timerActive(units: Units, run: Control = systemctl): boolean {
  // A oneshot stays "activating" while it runs. Block migration if the
  // manager can't confirm that an installed watchdog has stopped.
  try {
    const states = run('show', '--property=ActiveState', '--value', units.timer, units.service)
    return states.trim().split(/\s+/).some(s => s !== 'inactive' && s !== 'failed')
  } catch { return unitPaths(units).some(existsSync) }
}

export const plistLabel = (platform: string): string => `com.hydra.watchdog.${platform}`

/** A loaded watchdog can start the daemon during a migration. */
export function watchdogLoaded(platform: string): boolean {
  if (process.platform === 'linux') return timerActive(userUnits(platform))
  if (process.platform !== 'darwin') return false
  try { execFileSync('launchctl', ['list', plistLabel(platform)], { stdio: 'pipe' }); return true } catch { return false }
}
