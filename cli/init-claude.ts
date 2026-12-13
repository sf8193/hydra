// What a fresh byte config dir needs so Claude does not stop on a first-run screen in a detached tmux pane.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs'
import { join } from 'path'

/**
 * Marks the config dir onboarded and the work dir trusted, in `<configDir>/.claude.json`. `hydra preflight` checks the same two flags
 * (hasCompletedOnboarding, bypassPermissionsModeAccepted); trust is per project path. Other keys are kept. Returns false when the file
 * is not a JSON object, which init leaves alone.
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
  const projects = (doc.projects && typeof doc.projects === 'object' ? doc.projects : {}) as Record<string, Record<string, unknown>>
  writeFileSync(path, JSON.stringify({
    ...doc,
    hasCompletedOnboarding: true,
    bypassPermissionsModeAccepted: true,
    projects: { ...projects, [workDir]: { ...projects[workDir], hasTrustDialogAccepted: true } },
  }, null, 2) + '\n', { mode: 0o600 })
  return true
}
