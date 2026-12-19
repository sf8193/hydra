import { execFileSync } from 'child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs'
import { homedir } from 'os'
import { dirname, join } from 'path'
import { atomicWriteFileSync } from '../infra/atomic-write.js'
import { pathWithBun, pinnedBun, resolveConfig, shq, type HydraConfig } from './helpers.js'

// Claude Code added --channels in 2.1.80.
export const CHANNELS_MIN_VERSION = '2.1.80'
const versionNumber = (output: string) => output.trim().split(/\s+/)[0]!
export const tooOldForChannels = (output: string) =>
  Bun.semver.satisfies(versionNumber(output), `<${CHANNELS_MIN_VERSION}`)

/** Keep the user's Claude unless it predates channels and the distro copy supports them. */
export function linuxClaudePath(path: string, version = (bin: string) =>
  execFileSync(bin, ['--version'], { encoding: 'utf8', timeout: 5000, stdio: 'pipe' }),
  first = Bun.which('claude', { PATH: path }),
): string {
  const system = '/usr/bin'
  const dirs = path.split(':')
  if (!first || dirname(first) === system || !dirs.includes(system)) return path
  try {
    if (!tooOldForChannels(version(first))) return path
    const other = versionNumber(version(join(system, 'claude')))
    if (!Bun.semver.satisfies(other, `>=${CHANNELS_MIN_VERSION}`)) return path
  } catch { return path }
  const at = dirs.findIndex(dir => join(dir, 'claude') === first)
  dirs.splice(Math.max(0, at), 0, system)
  return [...new Set(dirs)].join(':')
}

/** The installer, preflight, daemon and tmux sessions must all see the same tools. */
export function launchConfig(platform: string, stateDirOpt?: string): HydraConfig {
  const cfg = resolveConfig(platform, stateDirOpt)
  if (process.platform === 'linux') {
    const path = process.env.PATH ?? ''
    const selected = linuxClaudePath(path)
    if (selected !== path) console.error(`Using /usr/bin/claude: the first claude on PATH predates --channels (${CHANNELS_MIN_VERSION}).`)
    process.env.PATH = selected
    process.env.PATH = pathWithBun(pinnedBun(cfg.hydraDir).path)
  }
  return cfg
}

export function installCLILink(hydraDir: string): void {
  const binDir = join(homedir(), '.local', 'bin')
  const linkPath = join(binDir, 'hydra')
  const cliEntry = join(hydraDir, 'cli', 'hydra.ts')
  // An asdf shim may have no version outside the checkout.
  const bun = process.platform === 'linux' ? shq(pinnedBun(hydraDir).path) : 'bun'
  const wrapper = `#!/bin/sh\nexec ${bun} ${shq(cliEntry)} "$@"\n`
  mkdirSync(binDir, { recursive: true })
  // Rename over a legacy symlink without writing through it to cli/hydra.ts.
  atomicWriteFileSync(linkPath, wrapper, 0o755)
  console.log(`installed hydra CLI → ${linkPath}`)

  if (process.platform !== 'darwin') {
    console.log('  If your shell cannot find hydra: export PATH="$HOME/.local/bin:$PATH"')
    return
  }
  if (!(process.env.PATH ?? '').split(':').includes(binDir)) {
    const rcFile = join(homedir(), '.zshrc')
    const exportLine = `export PATH="$HOME/.local/bin:$PATH"`
    try {
      const rc = existsSync(rcFile) ? readFileSync(rcFile, 'utf-8') : ''
      if (!rc.includes('.local/bin')) {
        writeFileSync(rcFile, rc + `\n# Added by hydra install\n${exportLine}\n`)
        console.log(`added ${binDir} to PATH in ~/.zshrc`)
        console.log(`  run: source ~/.zshrc  (or open a new terminal)`)
      }
    } catch {}
  }
}
