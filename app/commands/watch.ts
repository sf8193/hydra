import { gateway } from '../../infra/config.js'
import { registry } from '../../sessions/registry.js'
import { watchPr, unwatchPr, listWatches, formatWatchEntry, type WatchOpts } from '../../connectors/github/pr-watch.js'
import { resolvePrUrl } from '../../connectors/github/detect-pr.js'
import { WATCH_ERRORS } from '../../infra/detect-pr.js'
import { hosts } from '../../infra/host/pool.js'
import { reportError, safeSend } from '../../infra/util.js'
import type { InboundMessage } from '../../gateways/gateway.js'

// `watch [pr-url] [+green]` — the URL may arrive Slack-wrapped (<url|label>).
const WATCH_RE = /^(?:\/watch|watch)(?:\s+<?(?:(https:\/\/[^\s|>]+)(?:\|[^>]*)?)>?)?(\s+\+green)?\s*$/i

export function parseWatchCommand(content: string): { url?: string; notifyGreen: boolean } | null {
  const m = content.match(WATCH_RE)
  if (!m) return null
  return { url: m[1]?.trim(), notifyGreen: !!m[2] }
}

export async function handleWatchIntercept(msg: InboundMessage, url?: string, opts: WatchOpts = {}): Promise<void> {
  void gateway.react(msg.channelId, msg.id, '👁️').catch(e => process.stderr.write(`daemon: watch react failed: ${e}\n`))

  const resolvedThreadId = registry.resolveThreadId(msg)
  const sessionId = registry.getByThread(resolvedThreadId)

  const targetSessionId = sessionId ?? 'main'
  const info = sessionId ? registry.get(sessionId) : undefined
  const threadId = info?.threadId ?? resolvedThreadId

  // Auto-detect PR from session's cwd if no URL provided
  if (!url && !sessionId) {
    await reportError(msg.channelId, msg.id, 'watch', WATCH_ERRORS.NO_SESSION)
    return
  }
  // A thread with no session record is asked on this machine; step 8 needs the record.
  const found = await resolvePrUrl(url, info?.sessionMetadata?.cwd, info ? hosts.of(info) : hosts.local)
  if (!found.ok) {
    await reportError(msg.channelId, msg.id, 'watch', found.reason)
    return
  }
  const resolvedUrl = found.url

  try {
    const result = await watchPr(resolvedUrl, targetSessionId, threadId, opts)
    await safeSend(msg.channelId, result, { replyTo: msg.id })
  } catch (err) {
    await reportError(msg.channelId, msg.id, 'watch', err instanceof Error ? err.message : String(err))
  }
}

export async function handleUnwatchIntercept(msg: InboundMessage, url: string): Promise<void> {
  void gateway.react(msg.channelId, msg.id, '🙈').catch(e => process.stderr.write(`daemon: unwatch react failed: ${e}\n`))

  const resolvedThreadId = registry.resolveThreadId(msg)
  const sessionId = registry.getByThread(resolvedThreadId)

  try {
    const result = unwatchPr(url, sessionId)
    await safeSend(msg.channelId, result, { replyTo: msg.id })
  } catch (err) {
    await reportError(msg.channelId, msg.id, 'unwatch', err instanceof Error ? err.message : String(err))
  }
}

export async function handleWatchesIntercept(msg: InboundMessage): Promise<void> {
  void gateway.react(msg.channelId, msg.id, '📡').catch(e => process.stderr.write(`daemon: watches react failed: ${e}\n`))
  const entries = listWatches()
  if (entries.length === 0) {
    await safeSend(msg.channelId, 'No PRs being watched.', { replyTo: msg.id })
    return
  }

  const lines = entries.map(e => `• ${formatWatchEntry(e)}`)
  await safeSend(msg.channelId, `**Watched PRs:**\n${lines.join('\n')}`, { replyTo: msg.id })
}
