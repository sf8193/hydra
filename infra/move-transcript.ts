// A Claude conversation copied from one config dir to another, so `--resume` under the other finds it. The source is only read.

import { copyFileSync, lstatSync, mkdirSync, readdirSync, renameSync, statSync } from 'fs'
import { basename, dirname, join } from 'path'
import { isUnder } from './path-containment.js'
import { transcriptPathFor } from './usage.js'

export type Transcript = { projectDir: string; jsonlPath: string; /** Its tool results and subagent logs. */ siblingDir?: string }

export function findTranscript(claudeConfigDir: string, claudeSessionId: string): Transcript | undefined {
  const root = join(claudeConfigDir, 'projects')
  const jsonlPath = transcriptPathFor(claudeSessionId, root)
  if (!jsonlPath) return undefined
  const sibling = join(dirname(jsonlPath), claudeSessionId)
  const siblingDir = lstatSync(sibling, { throwIfNoEntry: false })?.isDirectory() && isUnder(sibling, root, { realpath: true }) ? sibling : undefined
  return { projectDir: basename(dirname(jsonlPath)), jsonlPath, ...(siblingDir && { siblingDir }) }
}

/**
 * Atomic. False when the destination is as new or newer: a second run, one file under both names, or a conversation that has
 * gone on at the destination, which an older copy must not replace.
 */
function copyNewer(from: string, to: string): boolean {
  // The source's time first: when both names are one live file, a write in between must not make the copy look newer.
  const { mtimeMs } = statSync(from)
  const at = statSync(to, { throwIfNoEntry: false })
  if (at && at.mtimeMs >= mtimeMs) return false
  const tmp = `${to}.tmp.${process.pid}`
  copyFileSync(from, tmp)
  renameSync(tmp, to)
  return true
}

/** Links are left behind: one may lead out of the source. Returns how many files the source folder holds. */
function copyTree(from: string, to: string): number {
  mkdirSync(to, { recursive: true, mode: 0o700 })
  let files = 0
  for (const entry of readdirSync(from, { withFileTypes: true })) {
    const src = join(from, entry.name), dst = join(to, entry.name)
    if (entry.isDirectory()) files += copyTree(src, dst)
    else if (entry.isFile()) { copyNewer(src, dst); files++ }
  }
  return files
}

/** `skipped`: the transcript itself was already there. Its folder is brought up to date either way. */
export function copyTranscript(srcClaudeDir: string, dstClaudeDir: string, claudeSessionId: string): { projectDir: string; bytes: number; siblingFiles: number; skipped: boolean } {
  const found = findTranscript(srcClaudeDir, claudeSessionId)
  if (!found) throw new Error(`no transcript for Claude session ${claudeSessionId} under ${join(srcClaudeDir, 'projects')}`)
  const { projectDir, jsonlPath, siblingDir } = found
  const to = join(dstClaudeDir, 'projects', projectDir)
  mkdirSync(to, { recursive: true, mode: 0o700 })
  // The folder first: a transcript that is there has what it points to.
  const siblingFiles = siblingDir ? copyTree(siblingDir, join(to, claudeSessionId)) : 0
  const skipped = !copyNewer(jsonlPath, join(to, basename(jsonlPath)))
  return { projectDir, bytes: statSync(jsonlPath).size, siblingFiles, skipped }
}
