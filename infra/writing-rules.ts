// `[experiments] writing_rules_page`: the operator's page of writing rules, shown to a Claude session before its first Slack draft of the
// day. The hydra mod asks for it (mod/hooks/register.ts); which sessions may is sessions/tool-surface.ts showsWritingRules.

import { readFileSync } from 'fs'
import { basename, extname, join } from 'path'
import { atomicWriteFileSync } from './atomic-write.js'
import { STATE_DIR } from './config.js'
import { writingRulesPage } from './hydra-config.js'
import { nowDate } from '../shared/clock.js'
import { localDay } from '../shared/jobs.js'

/** The Claude sessions shown the page on `day` (the operator's local day); a new day starts an empty list. */
type Shown = { day: string; sessions: string[] }

export const writingRulesShownPath = join(STATE_DIR, 'writing-rules-shown.json')

/** What the file holds. One that is damaged counts as empty, at the cost of one more showing: it would otherwise stop every showing until someone deleted it. */
function shownOn(day: string): Shown {
  let text: string
  try { text = readFileSync(writingRulesShownPath, 'utf8') } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { day, sessions: [] }
    throw err
  }
  let shown: Partial<Shown> | null = null
  try { shown = JSON.parse(text) as Partial<Shown> | null } catch { /* damaged */ }
  return shown?.day === day && Array.isArray(shown.sessions) ? { day, sessions: shown.sessions } : { day, sessions: [] }
}

/** The page the daemon log has said can't be read: said once a run, not at each draft. */
let saidUnreadable: string | undefined

function readPage(path: string): string {
  try { return readFileSync(path, 'utf8').trim() } catch (err) {
    if (saidUnreadable !== path) process.stderr.write(`daemon: [experiments] writing_rules_page: ${path} can't be read (${(err as NodeJS.ErrnoException).code}), so no session is shown it\n`)
    saidUnreadable = path
    throw err
  }
}

/**
 * What to show this Claude session before the Slack draft it is making: the page under its marker, or '' when there is nothing to show
 * (off, shown today already, or an empty page). The showing is recorded before it is returned, so a page that cannot be read, or
 * a record that cannot be opened or saved, throws and nothing is shown: a missed page costs less than a second stop.
 */
export function takeWritingRules(claudeSessionId: string): string {
  const path = writingRulesPage()
  if (!path) return ''
  const shown = shownOn(localDay(nowDate()))
  if (shown.sessions.includes(claudeSessionId)) return ''
  const page = readPage(path)
  if (!page) return ''
  atomicWriteFileSync(writingRulesShownPath, JSON.stringify({ ...shown, sessions: [...shown.sessions, claudeSessionId] }))
  return `[${basename(path, extname(path))} page] The draft was not made yet. These are the operator's writing rules, shown before your first Slack draft of the day. Revise the draft where they ask for it, then send it again: your next draft to this channel passes.\n\n${page}`
}
