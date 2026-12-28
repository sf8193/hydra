// Standards ([standards.<name>] in hydra.toml): a file of the operator's that a Claude session is shown before its first use, each day, of a
// tool the standard applies to. The hydra mod asks for it (mod/hooks/register.ts); which sessions may is sessions/tool-surface.ts takesStandards.

import { readFileSync } from 'fs'
import { join } from 'path'
import { atomicWriteFileSync } from './atomic-write.js'
import { STATE_DIR } from './config.js'
import { currentStandards } from './hydra-config.js'
import { nowDate } from '../shared/clock.js'
import { localDay } from '../shared/jobs.js'
import { namesTool } from '../shared/standards.js'

/** The Claude sessions shown each standard on `day` (the operator's local day), by the standard's name; a new day starts empty. */
type Shown = { day: string; sessions: Record<string, string[]> }

export const standardsShownPath = join(STATE_DIR, 'standards-shown.json')

/** What the file holds. One that is damaged counts as empty, at the cost of one more showing: it would otherwise stop every showing until someone deleted it. */
function shownOn(day: string): Map<string, string[]> {
  let text: string
  try { text = readFileSync(standardsShownPath, 'utf8') } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return new Map()
    throw err
  }
  let shown: Partial<Shown> | null = null
  try { shown = JSON.parse(text) as Partial<Shown> | null } catch { /* damaged */ }
  return new Map(shown?.day === day ? Object.entries(shown.sessions ?? {}).filter(([, ids]) => Array.isArray(ids)) : [])
}

/** The files the daemon log has said can't be read: each said once a run, not at each call. */
const saidUnreadable = new Set<string>()

/** The text of a standard's file, or '' when it is empty or can't be read: then there is nothing to show, and the standards beside it are still shown. */
function textOf({ name, file }: { name: string; file: string }): string {
  try { return readFileSync(file, 'utf8').trim() } catch (err) {
    if (!saidUnreadable.has(file)) process.stderr.write(`daemon: [standards.${name}]: ${file} can't be read (${(err as NodeJS.ErrnoException).code}), so no session is shown it\n`)
    saidUnreadable.add(file)
    return ''
  }
}

/**
 * What to show this Claude session before the call it is making: the file of each standard that applies to the tool and that it has not seen
 * today, in config order, each under its marker (`[<name> page]`, which scripts count); '' when there is none. The showing is recorded before
 * it is returned, so a record that cannot be opened or saved throws and nothing is shown: a missed file costs less than a second stop.
 */
export function takeStandards(claudeSessionId: string, tool: string): string {
  const applying = currentStandards().filter(s => s.appliesTo.some(entry => namesTool(entry, tool)))
  if (!applying.length) return ''
  const day = localDay(nowDate())
  const sessions = shownOn(day)
  const unseen = applying.filter(s => !sessions.get(s.name)?.includes(claudeSessionId)).map(s => ({ name: s.name, text: textOf(s) })).filter(s => s.text)
  if (!unseen.length) return ''
  for (const { name } of unseen) sessions.set(name, [...(sessions.get(name) ?? []), claudeSessionId])
  atomicWriteFileSync(standardsShownPath, JSON.stringify({ day, sessions: Object.fromEntries(sessions) } satisfies Shown))
  const said = ' This call was not made. Read what follows, revise the call where it asks, and call again: your next call to this tool passes.'
  return unseen.map(({ name, text }, i) => `[${name} page]${i === 0 ? said : ''}\n\n${text}`).join('\n\n')
}
