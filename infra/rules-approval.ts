// The text of each rules file the operator last approved. A rules file lives in the work folder, where sessions run and can write, so
// a rule a confirm-first or an act cites backs it only while the file is as the operator last approved it: at `hydra init`, or when they
// approved an edit of it as a config proposal (app/config-proposals.ts), which diffs against this text. No session reads this file.
import { existsSync, readFileSync } from 'fs'
import { join } from 'path'
import { atomicWriteFileSync } from './atomic-write.js'

export const RULES_APPROVED = 'rules-approved.json'
type Approved = Record<string, string>

function read(stateDir: string): Approved {
  const path = join(stateDir, RULES_APPROVED)
  if (!existsSync(path)) return {}
  try {
    const v: unknown = JSON.parse(readFileSync(path, 'utf8'))
    return v && typeof v === 'object' && !Array.isArray(v) ? v as Approved : {}
  } catch { return {} }   // unreadable approves nothing: a rule then backs nothing (fail closed)
}

/** Files whose change outside a proposal the operator was told of, while the daemon runs: told once, until they approve the file again. */
const toldChanged = new Set<string>()
export const changeTold = (file: string): boolean => toldChanged.has(file)
export const noteChangeTold = (file: string): void => { toldChanged.add(file) }

/** The operator approved `text` as the contents of `file`. */
export function approveRules(stateDir: string, file: string, text: string): void {
  toldChanged.delete(file)
  atomicWriteFileSync(join(stateDir, RULES_APPROVED), JSON.stringify({ ...read(stateDir), [file]: text }, null, 1) + '\n')
}

/** The text of `file` the operator last approved; undefined when they never did. */
export const approvedRules = (stateDir: string, file: string): string | undefined => read(stateDir)[file]

/** Whether `text`, what `file` holds now, is what the operator approved: never approved, changed since, or as approved. */
export function rulesApproval(stateDir: string, file: string, text: string): 'unrecorded' | 'changed' | 'approved' {
  const was = approvedRules(stateDir, file)
  return was === undefined ? 'unrecorded' : was === text ? 'approved' : 'changed'
}
