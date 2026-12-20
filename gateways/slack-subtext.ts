// Hydra's own small grey lines on Slack (a relay note, a reply's byline). Slack has no `-#`: its small grey text is a context block.

/**
 * A context block reads classic mrkdwn only. Markdown links to web URLs become `<url|label>`; everything else is escaped so
 * `<!channel>` and the like stay inert.
 */
export function slackSubtextBlocks(text: string): Array<Record<string, unknown>> {
  const escape = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  // A date token (`<!date^1700000000^{ago}|14:05 UTC>`, the form `GatewayProfile.relativeTime` writes) is drawn live; its fallback holds no markup.
  const link = /\[([^\]]+)\]\(<?(https?:\/\/[^)\s>|]+)>?\)|<!date\^\d+\^\{(?:ago|time)\}\|[0-9A-Za-z :]*>/g
  let out = ''
  let last = 0
  for (const m of text.matchAll(link)) {
    out += escape(text.slice(last, m.index)) + (m[2] ? `<${m[2]}|${escape(m[1]!)}>` : m[0])
    last = m.index! + m[0].length
  }
  out += escape(text.slice(last))
  return [{ type: 'context', elements: [{ type: 'mrkdwn', text: out }] }]
}

/**
 * Puts a byline above a chat.postMessage or chat.update payload's body, in the same message: its own context block first.
 * `markdown_text` cannot sit beside blocks, so a plain body goes as a markdown block (none when the message is only files).
 */
export function addSlackByline(payload: Record<string, unknown>, byline: string, text: string): void {
  const body = (payload.blocks as unknown[] | undefined) ?? (text ? [{ type: 'markdown', text }] : [])
  payload.blocks = [...slackSubtextBlocks(byline), ...body]
  payload.text ??= text
  delete payload.markdown_text
}
