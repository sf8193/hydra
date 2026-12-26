// The Linear tickets each chat's sessions looked up, as Linear answered them (hydra's mod reports each, mod/hooks/register.ts). Shown in the web panel.

import { readFileSync } from 'fs'
import { join } from 'path'
import { linearIssue } from './artifacts.js'
import { atomicWriteFileSync } from './atomic-write.js'
import { STATE_DIR } from './config.js'
import { nowMs } from '../shared/clock.js'

/** `at`: when Linear last said so; `status` is no fresher than that. */
export type Ticket = { key: string; title: string; url: string; status?: string; at: number }

/** More than the panel lists, so a PR naming one looked up earlier is not called another ticket. */
const KEEP = 20
/** As long as chat history is kept. */
const DROP_MS = 30 * 86_400_000

const path = join(STATE_DIR, 'linear-tickets.json')
let held: Record<string, Ticket[]> | undefined
function load(): Record<string, Ticket[]> {
  if (held) return held
  try { return held = JSON.parse(readFileSync(path, 'utf8')) as Record<string, Ticket[]> } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') process.stderr.write(`daemon: linear tickets: ${path} can't be read, starting empty: ${err}\n`)
    return held = {}
  }
}

/** Newest first. */
export const ticketsOf = (thread: string): Ticket[] => load()[thread] ?? []

/** One lookup as reported from inside a session: nothing is kept unless the link is a Linear issue's and there is a title. */
export function recordTicket(thread: string, said: { url: string; title: string; status?: string }): string {
  const issue = said.url.startsWith('https://') && said.url.length <= 500 && !/[\s"<>]/.test(said.url) ? linearIssue(said.url) : null
  const title = said.title.trim().slice(0, 200)
  if (!issue || !title) throw new Error('report_linear_ticket: needs a Linear issue link and its title')
  const { key } = issue
  const status = said.status?.trim().slice(0, 40)
  const at = nowMs()
  const all = Object.fromEntries(Object.entries(load()).filter(([, t]) => at - t[0]!.at < DROP_MS))
  all[thread] = [{ key, title, url: said.url, ...(status && { status }), at }, ...(all[thread] ?? []).filter(t => t.key !== key)].slice(0, KEEP)
  held = all
  try { atomicWriteFileSync(path, JSON.stringify(all)) } catch (err) { process.stderr.write(`daemon: linear tickets: could not save ${path}: ${err}\n`) }
  return `recorded ${key}`
}
