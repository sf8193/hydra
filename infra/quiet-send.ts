import { mkdirSync, readdirSync, statSync, unlinkSync, writeFileSync } from 'fs'
import { randomBytes } from 'crypto'
import { join } from 'path'
import { clean } from '../shared/untrusted-text.js'
import type { SendType } from '../shared/tool-definitions.js'
import { noteWhere, TYPE_MARK, type NoteEntry, type Peer, type SessionNotes } from '../shared/rolling-notes.js'
import type { PutAnswer } from '../shared/host-protocol.js'
import { nowMs } from '../shared/clock.js'

// Session-to-session sends reach the recipient's session in full. What each thread shows instead is `[threads] session_notes`
// (shared/rolling-notes.ts): under "rolling", one message per thread, rewritten in place, a line per session it talks with (a question is
// its peer's line until it is answered); under "lines", a subtext line for every question or result (📨 in the recipient's thread,
// 📤 in the sender's); under "off" (the default), none.
// A progress send shows none: it is the sessions' own traffic, and its lines buried the threads.

/** Past this many characters the recipient gets a file path and the opening lines, not the whole text. */
export const SPILL_THRESHOLD = 4000
const HEAD_LINES = 6
const HEAD_MAX_CHARS = 600
const NOTE_SUMMARY_MAX = 140
const SPILL_TTL_MS = 7 * 24 * 60 * 60 * 1000

/** A session as the line names it. Its URL links its own thread. */
export type Party = { name: string; emoji: string; url?: string }

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** The sender's own summary, else the first non-empty line: one line, bounded, identifiers intact. */
export function oneLine(text: string, summary?: string, sender?: string): string {
  // Hidden and direction-changing characters go first (they would otherwise survive into the human's thread).
  const source = clean(summary?.trim() || text.split('\n').map(l => l.trim()).find(l => l.length > 0) || '')
  let flat = source
    .replace(/^[#>*\-\s]+/, '')
    .replace(/\*\*/g, '')
    .replace(/\s+/g, ' ')
    .replace(/@/g, '@\u200b')
    // Any `<` could open a Slack link (`<https://x|label>`) or a mention: none does.
    .replace(/</g, '<\u200b')
    // Only the line itself links: a masked link in the summary would render on both platforms.
    .replace(/\]\(/g, '] (')
  // The line already names the sender.
  const stripped = sender ? flat.replace(new RegExp(`^[^\\p{L}\\p{N}]*${escapeRe(sender)}(?::|\\s+[—–-])\\s*`, 'iu'), '') : flat
  if (stripped) flat = stripped
  return flat.length > NOTE_SUMMARY_MAX ? `${flat.slice(0, NOTE_SUMMARY_MAX - 1)}…` : flat
}

/**
 * The line each thread shows: 📨 in the recipient's, 📤 in the sender's. Platform-neutral
 * markdown; the gateway renders it as subtext. The emoji stays outside the link because
 * Discord drops a masked link whose text holds an emoji.
 */
export function noteLine(dir: 'from' | 'to', party: Party, type: SendType, text: string, summary?: string, path?: string, sender?: string): string {
  const name = partyName(party)
  const line = `${dir === 'from' ? '📨' : '📤'} ${dir} ${party.emoji} ${name} → ${TYPE_MARK[type]}${oneLine(text, summary, sender)}`
  return path ? `${line} · \`${path}\`` : line
}

/**
 * A thread's rolling message: one line per session it talks with, the name linking that session's thread (where the sends are in full).
 * The oldest line is first, the most recently active last. `time` words a moment (the gateway's own clock text); a gateway with none leaves the time out.
 */
export function rollingText(peers: readonly Peer[], time: (at: number) => string | undefined): string {
  return peers.map(p => {
    const when = time(p.at)
    return `${p.emoji} ${partyName(p)} · 📤${p.sent} 📨${p.received}${when ? ` · ${when}` : ''} · ${p.dir === 'sent' ? '→' : '←'} ${TYPE_MARK[p.type]}${p.headline}`
  }).join('\n')
}

/** A party's name, linked to its thread when it has a link. */
function partyName(party: Party): string {
  return party.url ? `[${party.name}](<${party.url}>)` : party.name
}

/**
 * The line posted above a session's reply in a thread that is not its own. The bot posts for every session, so without it
 * the reader cannot tell which session wrote the reply. Same form as noteLine: the emoji outside the link.
 */
export function bylineLine(author: Party): string {
  return `✍️ by ${author.emoji} ${partyName(author)}`
}

function sweep(dir: string, now: number): void {
  try {
    for (const f of readdirSync(dir)) {
      const p = join(dir, f)
      if (now - statSync(p).mtimeMs > SPILL_TTL_MS) unlinkSync(p)
    }
  } catch {}
}

/** Long text is saved under <dir>; the returned text is what the recipient session is shown. */
export function spillIfLong(text: string, dir: string, from: string, to: string, now = nowMs()): { text: string; path?: string } {
  if (text.length <= SPILL_THRESHOLD) return { text }
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  sweep(dir, now)
  const safe = (s: string) => s.replace(/[^\w-]/g, '_')
  const path = join(dir, `${now}-${safe(from)}-to-${safe(to)}-${randomBytes(3).toString('hex')}.md`)
  writeFileSync(path, text, { mode: 0o600, flag: 'wx' })
  const head = text.split('\n').slice(0, HEAD_LINES).join('\n').slice(0, HEAD_MAX_CHARS)
  return { text: `${head}\n[full text: ${path}]`, path }
}

/** Whether a send is shown as a one-line note. A protocol child's result must be posted in full to count, so it stays loud. */
export function shouldQuiet(o: { protocolParticipant: boolean; hasFiles: boolean }): boolean {
  return !o.protocolParticipant && !o.hasFiles
}

/** What a send adds to a thread: where it shows (`noteWhere`), the line of its own, and its share of the rolling message. */
export type Note = { where: 'line' | 'fold'; line: string; entry: NoteEntry }

export type QuietIO = {
  /** Saves a long text for the recipient (`put` `text_file` on its host) and says what it is shown; a refusal is `{ ok: false }`, and the full text is delivered. */
  spill: (text: string, from: string, to: string) => Promise<PutAnswer['text_file']>
  postLine: (note: Note) => Promise<unknown>
  /** Posts to the sender's own thread; absent when there is none to post to. */
  postEcho?: (note: Note) => Promise<unknown>
  log: (msg: string) => void
}

/** The notes a send posted or, under "rolling", queued: absent when the setting or its type shows none (`noteWhere`). */
export type Lines = { posted: boolean; echoed: boolean; headline: string }

/** What the recipient's thread holds of a quiet send, for a refusal's wording: its line, or nothing for a type that shows none. */
export function threadHolds(lines?: Lines): 'note' | 'nothing' {
  return lines ? 'note' : 'nothing'
}

/** What the sender's tool result says the threads show of a quiet send. */
export function linesNote(lines?: Lines, notes: SessionNotes = 'lines'): string {
  if (!lines) return notes === 'off' ? '; session notes are off: no line in either thread' : '; a progress send posts no line in either thread'
  // A rolling note is queued behind the platform, never awaited: the line below is all that is known of it.
  if (notes === 'rolling') return `; note queued in their thread${lines.echoed ? ' and yours' : ''}`
  return `${lines.posted ? '' : ' (note failed, logged)'}; one-line note in their thread${lines.echoed ? ' and yours' : ''}`
}

/**
 * Prepares what the recipient session is shown and, for a type that shows one, posts a line in
 * each thread. None of it may stop delivery: a spill failure delivers the full text, and a line
 * failure is logged (posted=false for the recipient's). The lines are notices, not the sender
 * speaking to the human: only a session's own reply does that.
 */
export async function quietSend(
  o: { from: Party; to: Party; type: SendType; text: string; summary?: string; notes: SessionNotes },
  io: QuietIO,
): Promise<{ delivered: string; lines?: Lines }> {
  let delivered = o.text
  let path: string | undefined
  const spilled = await io.spill(o.text, o.from.name, o.to.name).catch(err => ({ ok: false as const, reason: err instanceof Error ? err.message : String(err) }))
  if (spilled.ok) {
    delivered = spilled.text
    path = spilled.path
  } else io.log(`quiet-send: spill failed, delivering full text: ${spilled.reason}`)
  const where = noteWhere(o.notes, o.type)
  if (where === 'none') return { delivered }
  const post = async (what: string, send: () => Promise<unknown>) => {
    try {
      await send()
      return true
    } catch (err) {
      io.log(`quiet-send: ${what} post failed, line skipped: ${err instanceof Error ? err.message : err}`)
      return false
    }
  }
  const echo = io.postEcho
  const headline = oneLine(o.text, o.summary, o.from.name)
  const noteFor = (dir: 'from' | 'to', peer: Party, spill?: string): Note => ({
    where,
    line: noteLine(dir, peer, o.type, o.text, o.summary, spill, o.from.name),
    entry: { peer: { key: peer.name, name: peer.name, emoji: peer.emoji, ...(peer.url && { url: peer.url }) }, dir: dir === 'from' ? 'received' : 'sent', type: o.type, headline, at: nowMs() },
  })
  const [posted, echoed] = await Promise.all([
    post('note', () => io.postLine(noteFor('from', o.from, path))),
    echo ? post('echo', () => echo(noteFor('to', o.to))) : false,
  ])
  return { delivered, lines: { posted, echoed, headline } }
}

/**
 * The link a relay line gives a party: the thread URL its record holds, else one looked up now. A line is a nicety and never blocks delivery, so
 * no link leaves the name plain, and says why in the log: the lookup failed, or the thread is not a chat thread at all (a record whose threadId is
 * not an id the platform knows has nothing to link to).
 */
export async function partyLink(
  s: { tmuxName: string; threadId: string; threadUrl?: string },
  lookup: (threadId: string) => Promise<string>,
  log: (msg: string) => void,
): Promise<string | undefined> {
  if (s.threadUrl) return s.threadUrl
  let url = ''
  let failure = 'the platform has no such thread'
  try { url = await lookup(s.threadId) } catch (err) { failure = err instanceof Error ? err.message : String(err) }
  if (!url) log(`quiet-send: no link for ${s.tmuxName} (thread ${s.threadId}): ${failure}; its name is plain in the line`)
  return url || undefined
}
