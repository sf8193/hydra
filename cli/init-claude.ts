// What a fresh byte config dir needs so Claude does not stop on a first-run screen in a detached tmux pane.
import { existsSync, mkdirSync, readFileSync } from 'fs'
import { join } from 'path'
import { preApproveClaudeTrust } from '../infra/claude-trust.js'
import { atomicWriteFileSync } from '../infra/atomic-write.js'

/**
 * Marks the config dir onboarded (the two flags `hydra preflight` checks) and the work dir trusted, in `<configDir>/.claude.json`.
 * Trust is the daemon's own writer (preApproveClaudeTrust), so a home folder or the disk is never trusted. Other keys are kept.
 * Returns false when the file is not a JSON object (left alone) or the work dir could not be trusted.
 */
export function seedByteConfig(configDir: string, workDir: string): boolean {
  const path = join(configDir, '.claude.json')
  let doc: Record<string, unknown> = {}
  if (existsSync(path)) {
    try {
      const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'))
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false
      doc = parsed as Record<string, unknown>
    } catch { return false }
  }
  mkdirSync(configDir, { recursive: true })
  atomicWriteFileSync(path, JSON.stringify({ ...doc, hasCompletedOnboarding: true, bypassPermissionsModeAccepted: true }, null, 2) + '\n')
  return preApproveClaudeTrust([workDir], 'the work dir', configDir)
}
