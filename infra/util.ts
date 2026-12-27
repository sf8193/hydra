import { realpathSync, statSync } from 'fs'
import type { SendOptions } from '../gateways/gateway.js'
import { isAbsolute, join, sep } from 'path'
import { gateway, STATE_DIR, STATE_WRITABLE } from './config.js'
import { isUnder } from './path-containment.js'
import type { ButtonDef, Outbound } from '../gateways/gateway.js'
import { MAX_ATTACHMENT_BYTES, parseSessionLabel, type SessionLabel } from '../shared/constants.js'

import { atomicWriteFileSync as writeAtomically } from './atomic-write.js'

/**
 * Every daemon-module write of its state goes through here. A process that doesn't own the state (STATE_WRITABLE:
 * not the daemon, and pointed at a live state dir) writes nothing into it, and says so once per file: importing a
 * daemon module from a one-off script must never change a running daemon's state.
 */
const refusedWrites = new Set<string>()
export function atomicWriteFileSync(filePath: string, data: string, mode?: number): void {
  if (!STATE_WRITABLE && isUnder(filePath, STATE_DIR)) {
    if (!refusedWrites.has(filePath)) {
      refusedWrites.add(filePath)
      process.stderr.write(`hydra: not writing ${filePath}: it's a live daemon's state, and this process isn't that daemon\n`)
    }
    return
  }
  writeAtomically(filePath, data, mode)
}

// Base session name embedded in a worktree branch: `wt/<name>` or `wt/<name>-<suffix>` → `<name>`.
// Load-bearing: pickSessionName reserves this token and createWorktree's stale
// `branch -D wt/<name>` targets it, so recoverOne's name reservation must derive it identically.
// INVARIANT: session names must be hyphen-free (they come from SESSION_CATALOG, all single
// words; the one exception, `session-<hex>`, is given only when every catalog name is held live, and its random suffix makes a collision with a kept branch negligible). The `split('-')[0]` peels only the `-<suffix>` — a hyphenated name (e.g. `my-feature`)
// would be truncated to `my`, reserving the wrong token and exposing the preserved branch to a
// stray `branch -D`. A unit test asserts the catalog stays hyphen-free so this can't regress.
// Callers must first confirm the branch starts with `wt/`.
export function baseNameFromBranch(branch: string): string {
  return branch.slice(3).split('-')[0]
}

export function fallbackDescription(topic: string): string {
  const firstLine = topic.split('\n')[0].replace(/^\/\S+\s*/, '').trim()
  return firstLine.length > 100 ? firstLine.slice(0, 97) + '...' : firstLine
}

export function formatDuration(ms: number): string {
  const mins = Math.floor(ms / 60000)
  if (mins < 60) return `${mins}m`
  const hrs = Math.floor(mins / 60)
  const remMins = mins % 60
  if (hrs < 24) return remMins > 0 ? `${hrs}h ${remMins}m` : `${hrs}h`
  const days = Math.floor(hrs / 24)
  const remHrs = hrs % 24
  return remHrs > 0 ? `${days}d ${remHrs}h` : `${days}d`
}

// The statusLine renders below the input box's bottom rule, so only the lines
// after the LAST full-width rule are the footer; anything above is conversation
// text, where a stray "34%" must never read as context usage. Two footer shapes
// count: `ctx: N%` (hydra's mod, mod/hooks/register.ts) and a progress bar followed
// by `N%` (an operator's own statusline). A bare `N%` is not enough — Claude Code's own "Context left until
// auto-compact: N%" shares the footer and reports REMAINING, not used.
const INPUT_RULE_RE = /^\s*─{8,}\s*$/
const CTX_LABEL_RE = /\bctx:\s*(\d+(?:\.\d+)?)%/
const CTX_BAR_RE = /[█░]+\s*(\d+(?:\.\d+)?)%/

// Which footer form matched: 'ctx' (a `ctx: N%` label) or 'bar' (a progress bar then N%); 'ctx' wins when both render.
export type ContextFooter = { percent: number; shape: 'ctx' | 'bar' }

export function parseContextFooter(pane: string): ContextFooter | null {
  const lines = pane.trimEnd().split('\n')
  let rule = -1
  for (let i = lines.length - 1; i >= 0; i--) {
    if (INPUT_RULE_RE.test(lines[i])) { rule = i; break }
  }
  if (rule === -1) return null
  const footer = lines.slice(rule + 1).join('\n')
  const label = footer.match(CTX_LABEL_RE)
  if (label) return { percent: Math.round(parseFloat(label[1])), shape: 'ctx' }
  const bar = footer.match(CTX_BAR_RE)
  return bar ? { percent: Math.round(parseFloat(bar[1])), shape: 'bar' } : null
}

export const parseContextPercent = (pane: string): number | null => parseContextFooter(pane)?.percent ?? null

// Strip protocol routing tags from displayed text. The machine tag
// ([critic→owner]) is consumed by dispatchSessionReply for routing; the human
// sees only the content. [summary] stripping is handled unconditionally
// in bridge-dispatch.ts (survives cancel/timeout). Free-form posts and
// non-routing sentinels ([done]) pass through unchanged.
const ROLE_TAG_RE = /^\[([a-z][\w-]*)→[\w-]+\]\s*/i

const titleCaseRole = (role: string): string =>
  role.split('-').map(w => (w ? w[0].toUpperCase() + w.slice(1) : w)).join('-')

export function transformProtocolTag(
  text: string,
): string {
  const nl = text.indexOf('\n')
  const firstLine = (nl === -1 ? text : text.slice(0, nl)).trim()

  const m = firstLine.match(ROLE_TAG_RE)
  if (!m) return text
  const rest = nl === -1 ? '' : text.slice(nl)
  const remainder = firstLine.replace(ROLE_TAG_RE, '')
  const stripped = remainder ? `${remainder}${rest}` : rest
  const result = stripped.replace(/^\n+/, '')
  return result || text
}

// Bounded to 24h: a zero duration is meaningless for any timer this feeds,
// and values past 2^31-1 ms overflow setTimeout (fires immediately). Out of
// range → null, same visible-failure contract as unparseable input.
export const MAX_DURATION_MS = 24 * 3_600_000

export function parseDuration(s: string): number | null {
  const m = s.trim().match(/^(\d+)(s|m|h)$/i)
  if (!m) return null
  const n = parseInt(m[1], 10)
  const unit = m[2].toLowerCase()
  const ms = n * (unit === 's' ? 1000 : unit === 'm' ? 60_000 : 3_600_000)
  if (ms <= 0 || ms > MAX_DURATION_MS) return null
  return ms
}

// The one place a spawn's cost bucket is decided; the test harness calls it too.
// A caller's explicit choice beats a flag typed on the topic, which beats the
// bucket a parent or dead predecessor hands down.
export function resolveSpawnLabel(
  topic: string,
  optsLabel?: SessionLabel,
  inheritedLabel?: SessionLabel,
): { label?: SessionLabel } {
  const label = optsLabel ?? parseSpawnTopic(topic).label ?? inheritedLabel
  return label ? { label } : {}
}

// Order is load-bearing: loosest anchor first, and the label runs again after
// the prefix, which occupies one of the two ends the label may sit at.
export function parseSpawnTopic(topic: string): { topic: string; worktree?: string; label?: SessionLabel; budgetMs?: number } {
  const budget = extractPhaseBudget(topic)
  const before = parseSessionLabel(budget.topic)
  const wt = extractWorktreeTarget(before.topic)
  const after = parseSessionLabel(wt.topic)
  return { topic: after.topic, worktree: wt.worktree, label: before.label ?? after.label, budgetMs: budget.budgetMs }
}

// Matches a bare prefix too: a topic of nothing but flags must not keep "wt:repo".
export function extractWorktreeTarget(topic: string): { topic: string; worktree?: string } {
  const m = topic.match(/^(?:worktree|wt):(\S+)(?:\s+|$)/)
  if (!m) return { topic }
  return { topic: topic.slice(m[0].length), worktree: m[1] }
}

// Strips a spawn-level `--phase-budget <dur>` flag from a topic string.
// An unparseable duration is left in the topic on purpose — it surfaces in
// the thread name instead of being silently dropped.
export function extractPhaseBudget(topic: string): { topic: string; budgetMs?: number } {
  const m = topic.match(/(^|\s)--phase-budget[= ](\d+[smh])(?=\s|$)/i)
  if (!m) return { topic }
  const budgetMs = parseDuration(m[2])
  if (budgetMs == null) return { topic }
  return { topic: topic.replace(m[0], m[1] ? ' ' : '').replace(/\s+/g, ' ').trim(), budgetMs }
}

// One spawn, one line, one grammar — emitted from doSpawnSession itself so no
// spawn path (chat, template, protocol role, CLI, bridge tool, fork, respawn)
// can forget to announce. Scaffolding is blockquoted; performance is not.
export function formatSpawnLine(p: {
  roleLabel?: string
  emoji: string
  name: string
  model: string
  trigger: string
  initiator?: string
}): string {
  const title = p.roleLabel ? `The ${titleCaseRole(p.roleLabel)} • ` : ''
  const by = p.initiator ? `${p.trigger} from ${p.initiator}` : p.trigger
  return `> ⚡ spawned [ ${title}${p.emoji} ${p.name} ] · model \`${p.model}\` · by ${by}`
}

export type StatusLineState = {
  messageIds: string[]
  statusHistory?: string[]
}

export function chunk(text: string, limit: number, mode: 'length' | 'newline' | 'markdown'): string[] {
  if (text.length <= limit) return [text]

  if (mode !== 'markdown') {
    const out: string[] = []
    let rest = text
    while (rest.length > limit) {
      let cut = limit
      if (mode === 'newline') {
        const para = rest.lastIndexOf('\n\n', limit)
        const line = rest.lastIndexOf('\n', limit)
        const space = rest.lastIndexOf(' ', limit)
        cut = para > limit / 2 ? para : line > limit / 2 ? line : space > 0 ? space : limit
      }
      out.push(rest.slice(0, cut))
      rest = rest.slice(cut).replace(/^\n+/, '')
    }
    if (rest) out.push(rest)
    return out
  }

  return chunkMarkdown(text, limit)
}

function fenceState(text: string): { open: boolean; lang: string } {
  let open = false
  let lang = ''
  for (const m of text.matchAll(/^(`{3,})(.*)?$/gm)) {
    if (!open) {
      open = true
      lang = (m[2] ?? '').trim()
    } else {
      open = false
      lang = ''
    }
  }
  return { open, lang }
}

function chunkMarkdown(text: string, limit: number): string[] {
  const FENCE_CLOSER = '\n```'
  const safeLimit = Math.max(limit, FENCE_CLOSER.length + 1)
  const out: string[] = []
  let rest = text

  while (rest.length > safeLimit) {
    const cut = pickMarkdownCut(rest, safeLimit - FENCE_CLOSER.length)
    let part = rest.slice(0, cut)
    let nextRest = rest.slice(cut).replace(/^\n+/, '')

    const { open, lang } = fenceState(part)
    if (open) {
      const opener = lang ? '```' + lang : '```'
      const candidateRest = opener + '\n' + nextRest
      if (candidateRest.length < rest.length) {
        part = part.replace(/\n?$/, FENCE_CLOSER)
        nextRest = candidateRest
      }
    }

    out.push(part)
    rest = nextRest
  }

  if (rest) out.push(rest)
  return out
}

function pickMarkdownCut(text: string, limit: number): number {
  const window = text.slice(0, limit)
  const lines = window.split('\n')

  let bestParaOutside = -1
  let bestLineOutside = -1
  let bestInsideFence = -1
  let pos = 0
  let fenceOpen = false
  let inTable = false

  for (let i = 0; i < lines.length; i++) {
    const lineEnd = pos + lines[i].length
    if (lineEnd > limit) break
    const cutAfter = lineEnd + 1

    if (/^`{3,}/.test(lines[i])) fenceOpen = !fenceOpen

    const isTableRow = /^\s*\|/.test(lines[i])
    if (!isTableRow) inTable = false
    else if (!inTable) inTable = true

    if (!fenceOpen) {
      if (lines[i] === '' && i > 0 && cutAfter <= limit) {
        bestParaOutside = cutAfter
      } else if (!inTable && cutAfter <= limit) {
        bestLineOutside = cutAfter
      }
    } else {
      if (cutAfter <= limit) bestInsideFence = cutAfter
    }

    pos = lineEnd + 1
  }

  if (bestParaOutside > limit / 4) return bestParaOutside
  if (bestLineOutside > limit / 4) return bestLineOutside
  if (bestInsideFence > limit / 4) return bestInsideFence

  const space = text.lastIndexOf(' ', limit)
  if (space > 0) return space
  return limit
}

export function assertSendable(f: string): void {
  let real, stateReal: string
  try {
    real = realpathSync(f)
    stateReal = realpathSync(STATE_DIR)
  } catch { return }
  const inbox = join(stateReal, 'inbox')
  if (real.startsWith(stateReal + sep) && !real.startsWith(inbox + sep)) {
    throw new Error(`refusing to send channel state: ${f}`)
  }
}

/**
 * The files a session attaches to one send, checked before anything is sent, or why not: each an absolute path (the tools' contract) to a plain file,
 * never hydra's own state (assertSendable), at most MAX_ATTACHMENT_BYTES; and at most `maxFiles` of them, the most the place they go takes.
 */
export function checkSendable(files: readonly string[], maxFiles: number): { path: string; size: number }[] {
  const checked = files.map(f => {
    if (!isAbsolute(f)) throw new Error(`${f} is not an absolute path`)
    assertSendable(f)
    const st = statSync(f)
    if (!st.isFile()) throw new Error(`${f} is not a file`)
    if (st.size > MAX_ATTACHMENT_BYTES) throw new Error(`file too large: ${f} (${(st.size / 1024 / 1024).toFixed(1)}MB, max ${MAX_ATTACHMENT_BYTES / 1024 / 1024}MB)`)
    return { path: f, size: st.size }
  })
  if (files.length > maxFiles) throw new Error(`max ${maxFiles} attachments per message`)
  return checked
}

export async function reportError(
  channelId: string, messageId: string,
  command: string, reason: string, suggestion?: string,
): Promise<void> {
  void gateway.react(channelId, messageId, '❌').catch(() => {})
  const lines = [`:x: \`${command}\` failed: ${reason}`]
  if (suggestion) lines.push(suggestion)
  await safeSend(channelId, lines.join('\n'), { replyTo: messageId })
}

/**
 * How an edit ended. `failed` is the one worth keeping a message for.
 *
 * A vanished message and a vanished channel want opposite responses — re-post
 * versus give up — and both differ from a rate-limit or a dropped connection,
 * which want another attempt at the same message. Callers that collapse these
 * into "the message is gone" drop a live message on the first blip.
 */
export type EditOutcome = 'ok' | 'message-gone' | 'channel-gone' | 'failed'

export function editErrorOutcome(err: unknown): EditOutcome {
  const code = (err as { code?: unknown })?.code
  const slack = (err as { data?: { error?: unknown } })?.data?.error
  const text = err instanceof Error ? err.message : String(err)
  if (code === 10008 || slack === 'message_not_found' || /unknown message|message_not_found/i.test(text)) {
    return 'message-gone'
  }
  if (code === 10003 || slack === 'channel_not_found' || /unknown channel|channel_not_found/i.test(text)) {
    return 'channel-gone'
  }
  return 'failed'
}

/**
 * The edit counterpart to safeSend: bounded, formatted, and classified.
 *
 * safeSend chunks over-length text across several messages; an edit has only
 * the one message, so it truncates instead. Without that bound the platform
 * rejects the whole edit (Discord 50035) and the message simply stops updating
 * — silently, because the rejection reads like any other failure.
 */
export async function safeEdit(
  channelId: string, messageId: string, text: string,
): Promise<EditOutcome> {
  return withOutbound(text, 0, async ({ text: formatted }) => {
    let bounded = formatted
    if (bounded.length > gateway.maxMessageLength) {
      const marker = '\n_…truncated_'
      bounded = chunk(formatted, gateway.maxMessageLength - marker.length, 'markdown')[0] + marker
    }
    try {
      await gateway.edit(channelId, messageId, bounded)
      return 'ok'
    } catch (err) {
      const outcome = editErrorOutcome(err)
      process.stderr.write(`daemon: safeEdit ${outcome} for message ${messageId}: ${String(err)}\n`)
      return outcome
    }
  })
}

const toldOnce = new Set<string>()
/** Logs `line` the first time `key` is seen in this process; true when it did. For a fault that repeats on every post. */
export function tellOnce(key: string, line: string): boolean {
  if (toldOnce.has(key)) return false
  toldOnce.add(key)
  process.stderr.write(`daemon: ${line}\n`)
  return true
}

/**
 * Daemon-owned send path: address-checks, shapes, chunks, and logs failures — never throws.
 * Returns the sent message IDs (`[]` when nothing landed: unaddressable thread, shaping error, or send error).
 * `files` (ahead of shapeOutbound-drawn files, reserving attachment slots) and `replyTo` attach to the first chunk;
 * `buttons` attach only to the last chunk; `subtext` and `unfurl` apply to every chunk.
 */
export async function safeSend(
  channelId: string, text: string,
  opts?: { replyTo?: string; unfurl?: boolean; files?: string[]; buttons?: ButtonDef[]; subtext?: boolean; keep?: boolean; oneMessage?: boolean; card?: boolean; silent?: boolean; author?: SendOptions['author'] },
): Promise<string[]> {
  // A thread the gateway cannot address (a record that stored a session id as its thread) fails every post forever: dropped, and told once.
  if (!gateway.isThreadId(channelId)) {
    tellOnce(`post:${channelId}`, `safeSend: "${channelId}" is not a ${gateway.platform} thread; posts to it are dropped`)
    return []
  }
  const callerFiles = opts?.files ?? []
  const maxExtra = Math.max(0, gateway.maxAttachments - callerFiles.length)
  try {
    return await withOutbound(text, maxExtra, async ({ text: formatted, files }) => {
      const allFiles = [...callerFiles, ...files]
      const chunks = chunk(formatted, gateway.maxMessageLength, 'markdown')
      // `oneMessage`: a message whose parts must stay together (buttons under their question) is sent whole or not at all.
      if (opts?.oneMessage && chunks.length > 1) {
        process.stderr.write(`daemon: safeSend: ${formatted.length} characters once formatted for ${channelId}; one message was required, nothing sent\n`)
        return []
      }
      const sentIds: string[] = []
      for (let i = 0; i < chunks.length; i++) {
        try {
          const sent = await gateway.send(channelId, chunks[i], {
            ...(i === 0 && allFiles.length ? { files: allFiles } : {}),
            ...(i === 0 && opts?.replyTo ? { replyTo: opts.replyTo } : {}),
            ...(i === chunks.length - 1 && opts?.buttons?.length ? { buttons: opts.buttons } : {}),
            ...(opts?.unfurl !== undefined ? { unfurl: opts.unfurl } : {}),
            ...(opts?.subtext ? { subtext: opts.subtext } : {}),
            ...(opts?.keep && gateway.page ? { keep: true } : {}),
            ...(opts?.card ? { card: true } : {}),
            ...(opts?.silent ? { silent: true } : {}),
            ...(opts?.author ? { author: opts.author } : {}),
          })
          sentIds.push(sent.id)
        } catch (err) {
          const btnNote = opts?.buttons?.length ? ' (buttons not delivered)' : ''
          process.stderr.write(`daemon: safeSend failed on chunk ${i + 1}/${chunks.length} for ${channelId}${btnNote}: ${String(err)}\n`)
          if (sentIds.length > 0 && i < chunks.length - 1) {
            try { await gateway.send(channelId, '_[message truncated]_') } catch {}
          }
          break
        }
      }
      return sentIds
    })
  } catch (err) {
    process.stderr.write(`daemon: safeSend failed for ${channelId}: ${String(err)}\n`)
    return []
  }
}

/**
 * A post's text on its way to the gateway (reply, send_to_thread, edit_message, safeSend, safeEdit): shaped by the
 * platform first (ChatGateway.shapeOutbound), then handed to `post` with any files that made, at most `maxFiles`. The
 * gateway removes those files once `post` settles, so `post` owns the whole send, retries included. Called before the
 * text is chunked, so a table in it is shaped whole.
 */
export function withOutbound<R>(text: string, maxFiles: number, post: (out: Outbound) => Promise<R>): Promise<R> {
  return gateway.shapeOutbound ? gateway.shapeOutbound(text, maxFiles, post) : post({ text, files: [] })
}

/** A send or an edit that failed on the network is tried again, a few times, with a growing wait; any other failure is the caller's. */
const SEND_RETRY_ATTEMPTS = 3
const SEND_RETRY_BASE_MS = 1_000
const RETRYABLE_PATTERNS = /ECONNREFUSED|ECONNRESET|ENOTFOUND|EPIPE|socket hang up|not connected|network/i

function isRetryable(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err)
  return RETRYABLE_PATTERNS.test(msg)
}

export async function retrySend<T>(fn: () => Promise<T>): Promise<T> {
  for (let i = 0; i < SEND_RETRY_ATTEMPTS; i++) {
    try {
      return await fn()
    } catch (err) {
      if (i === SEND_RETRY_ATTEMPTS - 1 || !isRetryable(err)) throw err
      const delay = SEND_RETRY_BASE_MS * Math.pow(2, i)
      process.stderr.write(`daemon: send failed (attempt ${i + 1}/${SEND_RETRY_ATTEMPTS}), retrying in ${delay}ms: ${err instanceof Error ? err.message : err}\n`)
      await new Promise(r => setTimeout(r, delay))
    }
  }
  throw new Error('unreachable')
}
