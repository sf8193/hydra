/**
 * Ticket links on the Home board: `[tickets] url` (a URL with `{key}` in it) and `key` (what a key looks like) say where a key such as
 * "NOCF-123" opens. Off unless `url` is set. The one place that reads the pair: the board's items take their page from it (app/dashboard.ts)
 * and a gateway links the keys in a session's line (`ticketRuns`).
 */

export type TicketLinks = { url: string; key: string }

/** A Linear-style key: capital letters, a dash, a number. `[tickets] key` replaces it. */
export const DEFAULT_TICKET_KEY = '[A-Z][A-Z0-9]+-\\d+'

/** The placeholder `[tickets] url` holds in the key's place. */
export const TICKET_URL_KEY = '{key}'

/** Why `url` cannot be a ticket URL template, or undefined when it can. */
export const ticketUrlProblem = (url: string): string | undefined => {
  if (url.split(TICKET_URL_KEY).length !== 2) return `must hold ${TICKET_URL_KEY} exactly once, where the key goes`
  // The whole template, key removed, is a plain http(s) URL: a space, `<` or `>` anywhere would break the link a line draws it in.
  return /^https?:\/\/[^\s<>{}]+$/.test(url.replace(TICKET_URL_KEY, '')) ? undefined : 'must be an http(s) URL with no space, "<" or ">"'
}

/** Why `key` cannot be a ticket key pattern, or undefined when it can. A pattern that matches the empty string would link every gap of a line. */
export const ticketKeyProblem = (key: string): string | undefined => {
  // Compiled bare as well as wrapped: a pattern such as `a)|(b` is only balanced once wrapped, and would then split the wrapper's alternation.
  try { new RegExp(key); return new RegExp(`(?:${key})`).test('') ? 'must not match the empty string' : undefined } catch (e) { return `is not a regular expression: ${e instanceof Error ? e.message : String(e)}` }
}

const urlOf = (key: string, t: TicketLinks): string => t.url.replace(TICKET_URL_KEY, encodeURIComponent(key))

/** The page of `key` when it is wholly a ticket key, else undefined. */
export const ticketUrl = (key: string, t: TicketLinks | undefined): string | undefined => t && new RegExp(`^(?:${t.key})$`).test(key) ? urlOf(key, t) : undefined

/** `text` in runs, each ticket key in it carrying its page. With no links set, the text is one run. */
export function ticketRuns(text: string, t: TicketLinks | undefined): { text: string; url?: string }[] {
  if (!t) return [{ text }]
  const out: { text: string; url?: string }[] = []
  let at = 0
  for (const m of text.matchAll(new RegExp(`(?<!\\w)(?:${t.key})(?!\\w)`, 'g'))) {
    if (m.index > at) out.push({ text: text.slice(at, m.index) })
    out.push({ text: m[0], url: urlOf(m[0], t) })
    at = m.index + m[0].length
  }
  if (at < text.length || !out.length) out.push({ text: text.slice(at) })
  return out
}
