// What a fresh config dir needs so Claude does not stop on a first-run screen in a detached tmux pane.
import { existsSync, mkdirSync, readFileSync } from 'fs'
import { join } from 'path'
import { preApproveClaudeTrust } from '../infra/claude-trust.js'
import { atomicWriteFileSync } from '../infra/atomic-write.js'

/**
 * Marks the config dir onboarded (the two flags `hydra preflight` checks) and the work dir trusted, in `<configDir>/.claude.json`.
 * Trust is the daemon's own writer (preApproveClaudeTrust), so a home folder or the disk is never trusted: `trusted` is false then.
 * Other keys are kept. `wrote` is false when the file is not a JSON object (left alone) or could not be written.
 */
export function seedByteConfig(configDir: string, workDir: string): { wrote: boolean; trusted: boolean } {
  const path = join(configDir, '.claude.json')
  let doc: Record<string, unknown> = {}
  if (existsSync(path)) {
    try {
      const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'))
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { wrote: false, trusted: false }
      doc = parsed as Record<string, unknown>
    } catch { return { wrote: false, trusted: false } }
  }
  try {
    mkdirSync(configDir, { recursive: true, mode: 0o700 })
    atomicWriteFileSync(path, JSON.stringify({ ...doc, hasCompletedOnboarding: true, bypassPermissionsModeAccepted: true }, null, 2) + '\n')
  } catch { return { wrote: false, trusted: false } }
  return { wrote: true, trusted: preApproveClaudeTrust([workDir], 'the work dir', configDir) }
}
