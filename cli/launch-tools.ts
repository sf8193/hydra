import { existsSync, lstatSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'fs'
import { homedir } from 'os'
import { dirname, join } from 'path'
import { atomicWriteFileSync } from '../infra/atomic-write.js'
import { pathWithBun, pinnedBun, resolveConfig, shq, type HydraConfig } from './helpers.js'

const CHANNELS_MIN_VERSION = '2.1.80'
const TMUX_MIN_VERSION = '3.2'
/** The person's own PATH: read on import, before resolveConfig adds the tool folders, `~/.local/bin` among them. */
const SHELL_PATH = process.env.PATH ?? ''

export function linuxToolIssue(cmd: string, version: string): string | undefined {
  if (cmd === 'tmux') {
    // tmux releases include patch letters (3.1c, 3.2a) and development builds (next-3.6).
    const release = /^tmux (?:next-)?(\d+\.\d+)/.exec(version)?.[1]
    if (!release || !Bun.semver.satisfies(`${release}.0`, `>=${TMUX_MIN_VERSION}`)) {
      return `Linux requires tmux ${TMUX_MIN_VERSION} or newer to set PATH per session (found ${version}). Upgrade tmux before starting Hydra.`
    }
  }
  if (cmd === 'claude' && Bun.semver.satisfies(version.split(/\s+/)[0]!, `<${CHANNELS_MIN_VERSION}`)) {
    const bin = Bun.which(cmd, { PATH: process.env.PATH })
    return `Claude Code ${version} at ${bin} predates --channels. Update Claude Code or put version ${CHANNELS_MIN_VERSION} or newer first on PATH.`
  }
}

/** The installer, preflight, daemon and tmux sessions must all see the same tools. */
export function launchConfig(platform: string, stateDirOpt?: string): HydraConfig {
  const cfg = resolveConfig(platform, stateDirOpt)
  if (process.platform === 'linux') process.env.PATH = pathWithBun(pinnedBun(cfg.hydraDir).path)
  return cfg
}

/**
 * The script behind the `hydra` command. The pinned bun leads PATH, for hydra and what it starts: an asdf shim picks bun by the
 * caller's folder, and fails where its .tool-versions names none. Only an install writes this script; once that bun is uninstalled, the
 * next one on PATH runs. For Homebrew's bun it is the folder of its link: `brew upgrade` removes the versioned Cellar path.
 */
export function hydraCommand(bun: string, cliEntry: string): string {
  const dir = dirname(bun).replace(/\/Cellar\/.*/, '/bin')
  const lead = bun.includes('/') ? `PATH=${shq(dir)}:"$PATH"\nexport PATH\n` : ''
  return `#!/bin/sh\n${lead}exec bun ${shq(cliEntry)} "$@"\n`
}

export function installCLILink(hydraDir: string, os = process.platform): void {
  const binDir = join(homedir(), '.local', 'bin')
  const linkPath = join(binDir, 'hydra')
  const cliEntry = join(hydraDir, 'cli', 'hydra.ts')
  const wrapper = hydraCommand(pinnedBun(hydraDir).path, cliEntry)
  if (os !== 'darwin') {
    mkdirSync(binDir, { recursive: true })
    // Rename over a legacy symlink without writing through it to cli/hydra.ts.
    atomicWriteFileSync(linkPath, wrapper, 0o755)
    console.log(`installed hydra CLI → ${linkPath}`)
    console.log('  If your shell cannot find hydra: export PATH="$HOME/.local/bin:$PATH"')
    return
  }
  try {
    mkdirSync(binDir, { recursive: true })
    if (lstatSync(linkPath, { throwIfNoEntry: false })?.isSymbolicLink()) {
      unlinkSync(linkPath)
      console.log(`removed legacy hydra symlink at ${linkPath}`)
    }
    if (existsSync(linkPath) && readFileSync(linkPath, 'utf-8') === wrapper) {
      console.log(`hydra CLI already at ${linkPath}`)
    } else {
      writeFileSync(linkPath, wrapper, { mode: 0o755 })
      console.log(`installed hydra CLI → ${linkPath}`)
    }
  } catch (err) {
    console.log(`⚠ failed to install hydra CLI: ${err instanceof Error ? err.message : String(err)}`)
    return
  }
  // Never in a test run: a spec must not edit the .zshrc of whoever runs it.
  if (!SHELL_PATH.split(':').includes(binDir) && process.env.HYDRA_TEST_PRELOADED !== '1') {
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
