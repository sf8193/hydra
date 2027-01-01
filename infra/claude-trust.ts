// Claude's per-folder trust, in <config dir>/.claude.json. Shared by the daemon (spawn) and `hydra init`, so it imports nothing of the daemon.
import { existsSync, readFileSync, realpathSync } from 'fs'
import { homedir } from 'os'
import { basename, dirname, join, resolve } from 'path'
import { atomicWriteFileSync } from './atomic-write.js'

/** The `<config dir>/.claude.json` flag `hydra preflight` checks; Claude 2.1.291 moves the bypass flag out of `.claude.json` (BYPASS_ACCEPTED_SETTING is checked on its own). */
export const ONBOARDED_FLAG = 'hasCompletedOnboarding'
/** The `<config dir>/.claude.json` flags that say Claude's first-run screens are done; `hydra init` sets them all. */
export const ONBOARDING_FLAGS = [ONBOARDED_FLAG, 'bypassPermissionsModeAccepted'] as const

/**
 * The `<config dir>/settings.json` key that says the bypass-permissions screen was accepted; without it every session hydra
 * starts stops on that screen. On Claude Code 2.1.291 this key removed the screen where the old `.claude.json` flag
 * (`bypassPermissionsModeAccepted`, still written for older versions) alone did not, in a config dir Claude had already run in.
 */
export const BYPASS_ACCEPTED_SETTING = 'skipDangerousModePermissionPrompt'

/** Whether `<config dir>/settings.json` holds BYPASS_ACCEPTED_SETTING as true; a missing or unreadable file is no. */
export function bypassScreenAccepted(configDir: string): boolean {
  try { return JSON.parse(readFileSync(join(configDir, 'settings.json'), 'utf-8'))?.[BYPASS_ACCEPTED_SETTING] === true } catch { return false }
}

/**
 * The `projects` keys Claude Code looks a folder's trust up under. Claude takes its folder from getcwd(), which gives the
 * case on disk, and matches keys case-sensitively, so a path spelled in another case (a case-insensitive volume opens both)
 * never matches: the on-disk spelling is written beside the given one. From its folder Claude walks up to the git
 * repository's root and takes the first trusted key it meets, so the folder's own key is enough; the root is never
 * written, since trusting it would trust every session started anywhere in the repository. Never a whole home folder or
 * the disk: trusting those would cover everything.
 */
export function claudeTrustKeys(path: string, home = homedir(), onDisk: (p: string) => string = onDiskSpelling): string[] {
  const broad = new Set(['/', resolve(home), onDisk(resolve(home))])
  const real = onDisk(resolve(path))
  if (broad.has(real)) return []
  return [...new Set([resolve(path), real])].filter(k => !broad.has(k))
}

/** The path as the disk spells it (case and links resolved), or the path itself when it cannot be read. */
export function onDiskSpelling(p: string): string {
  try { return realpathSync.native(p) } catch { return p }
}

/** The main repository of the git worktree at `root`, or undefined. The repository must list this very folder back, in an entry of its own: a `.git` file alone, or a link to another worktree's, is only a claim. */
function mainRepository(root: string): string | undefined {
  try {
    const entry = /^gitdir: (.+)\n?$/.exec(readFileSync(join(root, '.git'), 'utf8'))?.[1]
    if (!entry) return undefined
    const at = resolve(root, entry)
    const listed = resolve(at, readFileSync(join(at, 'gitdir'), 'utf8').trim())
    const git = dirname(dirname(at))
    const common = resolve(at, readFileSync(join(at, 'commondir'), 'utf8').trim())
    if (basename(dirname(at)) !== 'worktrees' || basename(git) !== '.git' || onDiskSpelling(common) !== onDiskSpelling(git)) return undefined
    if (onDiskSpelling(dirname(listed)) !== root) return undefined   // the folder, not its `.git`: following a linked `.git` would let another folder pass as this worktree
    return onDiskSpelling(dirname(git))
  } catch { return undefined }
}

/**
 * Whether Claude would start in this folder with no trust dialog, read the way Claude Code 2.1.358 does: the folder or any above it is
 * trusted, up to its git repository's root (to the disk's when it is in none), or its main repository is when it is in a git worktree.
 * Deliberately stricter than Claude in one case: a recorded home folder or `/` is honoured there and never here, since it would cover everything. A config that cannot be read trusts nothing.
 */
export function claudeTrusts(path: string, configDir: string, home = homedir()): boolean {
  let projects: Record<string, { hasTrustDialogAccepted?: unknown } | undefined>
  try { projects = JSON.parse(readFileSync(join(configDir, '.claude.json'), 'utf8')).projects ?? {} } catch { return false }
  const trusted = (folder: string) => claudeTrustKeys(folder, home).length > 0 && projects[folder]?.hasTrustDialogAccepted === true
  for (let folder = onDiskSpelling(resolve(path)); ; folder = dirname(folder)) {
    if (trusted(folder)) return true
    if (existsSync(join(folder, '.git'))) {
      const main = mainRepository(folder)
      return main !== undefined && trusted(main)
    }
    if (folder === dirname(folder)) return false
  }
}

/**
 * Marks folders as trusted in Claude's config, so a session launched there doesn't wait on the trust dialog.
 * For folders hydra chose (a worktree it made) or the operator declared (a specialist's workdir). Each is written under
 * every key Claude may look it up by (claudeTrustKeys). Never fatal, and silent: the caller logs `written` or `error`. `trusted` is false
 * when no folder was eligible (a home folder or the disk is never trusted) or the file could not be read or written.
 */
export type TrustResult = { trusted: boolean; written: string[]; error?: string }

export function preApproveClaudeTrust(paths: string[], configDir: string): TrustResult {
  // Atomic: a running Claude reads this file too, and must never see half of it.
  const claudeJsonPath = join(configDir, '.claude.json')
  try {
    const claudeJson = JSON.parse(readFileSync(claudeJsonPath, 'utf8'))
    if (!claudeJson.projects) claudeJson.projects = {}
    const trustEntry = {
      allowedTools: [] as string[],
      mcpContextUris: [] as string[],
      mcpServers: {} as Record<string, unknown>,
      enabledMcpjsonServers: [] as string[],
      disabledMcpjsonServers: [] as string[],
      hasTrustDialogAccepted: true,
      hasClaudeMdExternalIncludesApproved: true,
      hasClaudeMdExternalIncludesWarningShown: true,
      hasCompletedProjectOnboarding: true,
      projectOnboardingSeenCount: 0,
    }
    const written: string[] = []
    const keys = new Set(paths.flatMap(p => claudeTrustKeys(p)))
    if (!keys.size) return { trusted: false, written: [] }
    for (const key of keys) {
      const existing = claudeJson.projects[key]
      if (!existing?.hasTrustDialogAccepted || !existing.hasClaudeMdExternalIncludesApproved) {
        // A folder Claude already knows keeps its own tools and servers: only the approvals are added.
        claudeJson.projects[key] = existing
          ? { ...existing, hasTrustDialogAccepted: true, hasClaudeMdExternalIncludesApproved: true, hasClaudeMdExternalIncludesWarningShown: true }
          : trustEntry
        written.push(key)
      }
    }
    if (written.length) {
      atomicWriteFileSync(claudeJsonPath, JSON.stringify(claudeJson, null, 2) + '\n')
    }
    return { trusted: true, written }
  } catch (err) {
    return { trusted: false, written: [], error: err instanceof Error ? err.message : String(err) }
  }
}
