// What a fresh config dir needs so Claude does not stop on a first-run screen in a detached tmux pane.
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, statSync } from 'fs'
import { join } from 'path'
import { BYPASS_ACCEPTED_SETTING, ONBOARDING_FLAGS, preApproveClaudeTrust } from '../infra/claude-trust.js'
import { atomicWriteFileSync } from '../infra/atomic-write.js'
import { BRIDGE_INSTALL_ARGV, bridgeInstallHint, bridgePluginVersions } from '../infra/plugin-manifest.js'

/**
 * Marks the config dir onboarded (ONBOARDING_FLAGS in `.claude.json`, BYPASS_ACCEPTED_SETTING in `settings.json`) and the
 * work dir trusted. Trust is the daemon's own writer (preApproveClaudeTrust), so a home folder or the disk is never trusted:
 * `trusted` is false then. `wrote` and `settings` say whether each file was updated: false when it is not a JSON object
 * (left alone) or could not be written.
 */
export function seedByteConfig(configDir: string, workDir: string): { wrote: boolean; trusted: boolean; settings: boolean } {
  try { mkdirSync(configDir, { recursive: true, mode: 0o700 }) } catch {}
  const settings = mergeJsonObject(join(configDir, 'settings.json'), { [BYPASS_ACCEPTED_SETTING]: true })
  const wrote = mergeJsonObject(join(configDir, '.claude.json'), Object.fromEntries(ONBOARDING_FLAGS.map(f => [f, true])))
  return { wrote, settings, trusted: wrote && preApproveClaudeTrust([workDir], configDir).trusted }
}

/**
 * Adds `patch` to the JSON object at `path`, keeping its other keys and its mode; a symlink is written through to its target
 * (here only: preApproveClaudeTrust's later write of `.claude.json` replaces a link with a regular file).
 * Returns false, and leaves the file alone, when it is not a JSON object or cannot be written.
 */
function mergeJsonObject(path: string, patch: Record<string, unknown>): boolean {
  try {
    const target = lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink() ? realpathSync(path) : path
    let doc: Record<string, unknown> = {}
    if (existsSync(target)) {
      const text = readFileSync(target, 'utf8')
      const parsed: unknown = text.trim() ? JSON.parse(text) : {}
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false
      doc = parsed as Record<string, unknown>
    }
    const mode = existsSync(target) ? statSync(target).mode & 0o777 : undefined
    atomicWriteFileSync(target, JSON.stringify({ ...doc, ...patch }, null, 2) + '\n', mode)
    return true
  } catch { return false }
}

/** Installs the bridge plugin into `configDir`, running every BRIDGE_INSTALL_ARGV command; the last (the install) decides. `run` says whether a command exited 0. */
export function installBridgePlugin(configDir: string, run: (argv: readonly string[], env: NodeJS.ProcessEnv) => boolean): boolean {
  const env = { ...process.env, CLAUDE_CONFIG_DIR: configDir }
  return BRIDGE_INSTALL_ARGV.map(argv => run(argv, env)).at(-1) === true
}

/** Runs one install command on the terminal; false when it exits non-zero or `claude` is not on PATH. */
const runOnTerminal = (argv: readonly string[], env: NodeJS.ProcessEnv): boolean => {
  try { return Bun.spawnSync([...argv], { stdout: 'inherit', stderr: 'inherit', env }).exitCode === 0 } catch { return false }
}

/** `hydra install`'s plugin step: installs the bridge plugin into `configDir` when no version of it is there, and says so. */
export function ensureBridgePlugin(configDir: string, log: (line: string) => void, run = runOnTerminal): void {
  if (bridgePluginVersions(configDir).length > 0) return
  log(`installing the bridge plugin into ${configDir}`)
  if (!installBridgePlugin(configDir, run)) log(`⚠ bridge plugin install failed — run: ${bridgeInstallHint(configDir)}`)
}
