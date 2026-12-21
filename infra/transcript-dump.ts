// Data-safety half of preserve-then-strike (golden pattern 14c): protocol
// messages are never deleted without a raw dump on disk first. This is the
// guarantee layer — the curated checkpoint genre (naming, format, citation;
// see the workstream's harvested design forks) may supersede its form, but
// never the guarantee.
import { existsSync, mkdirSync } from 'fs'
import { join } from 'path'
import { gateway, STATE_DIR } from './config.js'
import { atomicWriteFileSync } from './util.js'
import type { FetchedMessage, MessagePage } from '../gateways/gateway.js'
import { nowMs } from '../shared/clock.js'

const TRANSCRIPTS_DIR = join(STATE_DIR, 'transcripts')

export type TranscriptEntry = { ts: string; author: string; content: string }

// A sentinel-tagged first line marks substance; short italic one-liners are
// protocol scaffolding (status edits, banners). Both are preserved — the
// split just puts the exchange where a reader starts.
const MAX_SCAFFOLDING_LENGTH = 200

function isScaffolding(content: string): boolean {
  const firstLine = content.split('\n')[0].trim()
  if (firstLine.startsWith('[')) return false
  return content.length < MAX_SCAFFOLDING_LENGTH && (firstLine.startsWith('_') || firstLine.startsWith('**'))
}

export function formatTranscript(
  protocol: string,
  threadId: string,
  entries: TranscriptEntry[],
  totalTracked: number,
  meta: Record<string, string> = {},
  statusHistory?: string[],
  alreadyGone: string[] = [],
  unread: string[] = [],
): string {
  const exchange = entries.filter(e => !isScaffolding(e.content))
  const scaffolding = entries.filter(e => isScaffolding(e.content))
  const metaLines = Object.entries(meta).map(([k, v]) => `> ${k}: ${v}`)
  return [
    `# ${protocol} transcript — thread ${threadId}`,
    '',
    `> Pre-deletion dump; ${entries.length}/${totalTracked} tracked messages captured (${exchange.length} exchange, ${scaffolding.length} scaffolding)${alreadyGone.length > 0 ? `; ${alreadyGone.length} deleted before the run ended` : ''}${unread.length > 0 ? `; ${unread.length} could not be read and were left in place` : ''}.`,
    ...metaLines,
    '',
    '## The exchange',
    '',
    ...exchange.map(e => `### [${e.ts}] ${e.author}\n\n${e.content}\n`),
    ...(scaffolding.length > 0
      ? ['## Scaffolding (status lines, banners)', '', ...scaffolding.map(e => `- \`[${e.ts}]\` ${e.content.split('\n')[0]}`)]
      : []),
    ...(statusHistory && statusHistory.length > 0
      ? ['', '## Transitions', '', ...statusHistory.map((line, i) => `${i + 1}. ${line}`)]
      : []),
    ...(alreadyGone.length > 0
      ? ['', '## Deleted before the run ended', '', ...alreadyGone.map(id => `- \`${id}\``)]
      : []),
    ...(unread.length > 0
      ? ['', '## Could not be read (left in the thread)', '', ...unread.map(id => `- \`${id}\``)]
      : []),
  ].join('\n')
}

/** How a failed page read is retried: waits doubling from the first, never past the last, with no
 *  limit on tries. After `slowAfterMs` of waiting on one run of failures, the caller is told once;
 *  the log repeats at most once per `logEveryMs`. */
export const PAGE_RETRY = { firstDelayMs: 1_000, maxDelayMs: 60_000, slowAfterMs: 5 * 60_000, logEveryMs: 10 * 60_000 }

/** What a dump left behind. On `saved`, `kept` lists the ids saved in the file: the only ones a caller
 *  may delete. `alreadyGone` are tracked ids the platform says no longer exist; `unread` are ids
 *  whose existence could not be checked, which stay in the thread. On `failed` nothing was written
 *  and nothing may be deleted; `threadGone` means the platform says the thread itself is gone. */
export type DumpResult =
  | { saved: string; kept: string[]; alreadyGone: string[]; unread: string[] }
  | { failed: string }
  | { threadGone: true }

/** `since` bounds the read to the run's own span. `onSlow` hears once, with the last error, when
 *  reads have kept failing for `PAGE_RETRY.slowAfterMs`. */
export type DumpOptions = { since?: Date; onSlow?: (reason: string) => void }

type Failing = { waitedMs: number; loggedAtMs: number; told: boolean }

/** One page, read again after each failure until it comes back, or null when the thread is gone. */
async function readPage(threadId: string, cursor: string | undefined, failing: Failing, opts: DumpOptions): Promise<MessagePage | null> {
  for (let delay = PAGE_RETRY.firstDelayMs; ; delay = Math.min(delay * 2, PAGE_RETRY.maxDelayMs)) {
    try {
      const page = await gateway.fetchMessagePage(threadId, cursor, opts.since)
      failing.waitedMs = 0
      return page
    } catch (err) {
      // Only a thread can be gone; a plain channel's failed read is retried like any other.
      if (gateway.isThreadId(threadId) && !(await gateway.threadExists(threadId))) return null
      const reason = String((err as Error)?.message ?? err)
      if (failing.waitedMs >= PAGE_RETRY.slowAfterMs && !failing.told) {
        failing.told = true
        opts.onSlow?.(reason)
      }
      if (failing.waitedMs === 0 || failing.waitedMs - failing.loggedAtMs >= PAGE_RETRY.logEveryMs) {
        failing.loggedAtMs = failing.waitedMs
        process.stderr.write(`daemon: transcript dump for ${threadId}: reading a page failed (${reason}); retrying with waits up to ${Math.round(PAGE_RETRY.maxDelayMs / 1000)}s\n`)
      }
      await new Promise(r => setTimeout(r, delay))
      failing.waitedMs += delay
    }
  }
}

/** Reads the thread page by page until every tracked message is found or the history ends; null when the thread is gone. */
async function readTracked(threadId: string, wanted: Set<string>, opts: DumpOptions): Promise<Map<string, FetchedMessage> | null> {
  const found = new Map<string, FetchedMessage>()
  const cursors = new Set<string>()
  const failing: Failing = { waitedMs: 0, loggedAtMs: 0, told: false }
  let cursor: string | undefined
  while (found.size < wanted.size) {
    const page = await readPage(threadId, cursor, failing, opts)
    if (!page) return null
    for (const m of page.messages) if (wanted.has(m.id)) found.set(m.id, m)
    // A cursor seen before would read the same pages again forever.
    if (!page.next || cursors.has(page.next)) break
    cursors.add(page.next)
    cursor = page.next
  }
  return found
}

/** Asks the platform for each tracked message the pages did not return. Not reaching a page is no
 *  proof a message is gone: only the platform saying so is. */
async function checkMissing(threadId: string, ids: string[], found: Map<string, FetchedMessage>): Promise<{ alreadyGone: string[]; unread: string[] }> {
  const alreadyGone: string[] = []
  const unread: string[] = []
  for (const id of ids) {
    try {
      const m = await gateway.fetchMessageById(threadId, id)
      if (m) found.set(id, m)
      else alreadyGone.push(id)
    } catch (err) {
      process.stderr.write(`daemon: transcript dump for ${threadId}: could not read message ${id} (${err}); leaving it in place\n`)
      unread.push(id)
    }
  }
  return { alreadyGone, unread }
}

/** Saves the tracked messages to disk. Only a failed save returns `failed`, and then callers must delete nothing. */
export async function dumpTranscript(
  threadId: string,
  protocol: string,
  messageIds: string[],
  meta: Record<string, string> = {},
  statusHistory?: string[],
  opts: DumpOptions = {},
): Promise<DumpResult> {
  const found = await readTracked(threadId, new Set(messageIds), opts)
  if (!found) return { threadGone: true }
  const { alreadyGone, unread } = await checkMissing(threadId, messageIds.filter(id => !found.has(id)), found)
  const entries = [...found.values()]
    .map(m => ({ ts: m.createdAt.toISOString(), author: m.authorUsername, content: m.content }))
    .sort((a, b) => a.ts.localeCompare(b.ts))
  try {
    mkdirSync(TRANSCRIPTS_DIR, { recursive: true })
    const path = join(TRANSCRIPTS_DIR, `${protocol}-${nowMs()}-${threadId.slice(-4)}.md`)
    atomicWriteFileSync(path, formatTranscript(protocol, threadId, entries, messageIds.length, meta, statusHistory, alreadyGone, unread))
    if (!existsSync(path)) return { failed: 'this process is not the daemon, so it may not write there' }
    return { saved: path, kept: messageIds.filter(id => found.has(id)), alreadyGone, unread }
  } catch (err) {
    process.stderr.write(`daemon: transcript save failed for ${threadId}: ${err}\n`)
    return { failed: String((err as Error)?.message ?? err) }
  }
}
