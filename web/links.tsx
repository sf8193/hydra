// A session's pull requests, as links.

import { CHECK_WORDS, type CheckStatusType } from '../shared/board-links.js'
import type { BoardSession } from '../shared/home-board.js'
import { parsePrUrl } from '../shared/pr-url.js'

/** `title`: the PR's own, when a link carries more than its number. `check`: its checks, when hydra watches them. */
export type Pr = { url: string; number: string; repo?: string; title?: string; check?: CheckStatusType }

/**
 * Watched ones first, then the newest: the order of the session's links, then what its progress names beyond their cap (oldest first there).
 * Not a link someone only sent it: that PR is not its own.
 */
export const prsOf = (s: BoardSession): Pr[] => {
  const prs = new Map<string, Pr>()
  for (const url of [...s.links.flatMap(l => l.kind !== 'context' && 'url' in l && l.url ? [l.url] : []), ...(s.progress?.prs ?? []).toReversed()]) {
    if (!/^https?:/i.test(url) || !url.includes('/pull/')) continue
    // One PR under two addresses (a watch on its /files page, say) is listed once, as the first.
    const at = parsePrUrl(url), key = at ? `${at.owner}/${at.repo}#${at.prNumber}` : url
    if (prs.has(key)) continue
    const link = s.links.find(l => (l.kind === 'watch' || l.kind === 'artifact') && l.url === url)
    const number = String(at?.prNumber ?? url.slice(url.lastIndexOf('/') + 1)), repo = at?.repo
    const title = link && 'label' in link && link.label !== `#${number}` && link.label !== `${repo}#${number}` ? link.label : undefined
    const check = link?.kind === 'watch' ? link.check : undefined
    prs.set(key, { url, number, ...(repo && { repo }), ...(title && { title }), ...(check && { check }) })
  }
  return [...prs.values()]
}

/** How many a session's header has room for: a PM can have a dozen. */
const HEADER_PRS = 3

/** For the line under a chat's title, with what is known of their checks. */
export function PrStates({ s }: { s: BoardSession }) {
  const prs = prsOf(s)
  return <>
    {prs.slice(0, HEADER_PRS).map(p => {
      const state = p.check && CHECK_WORDS[p.check]
      return <span class="mute"><a href={p.url} target="_blank" rel="noreferrer noopener">PR {p.number}</a>{state && `, ${state}`}</span>
    })}
    {prs.length > HEADER_PRS && <span class="mute">+{prs.length - HEADER_PRS} more</span>}
  </>
}

/** How many a fold-out lists. */
const PEEK_PRS = 3

export function PrLinks({ s, but = [] }: { s: BoardSession; /** Shown elsewhere on the screen. */ but?: readonly string[] }) {
  const prs = prsOf(s).filter(p => !but.includes(p.url))
  if (!prs.length) return null
  return <div><dt>PR</dt><dd><ul class="prs">
    {prs.slice(0, PEEK_PRS).map(p => {
      const named = `${p.repo ?? 'PR'} #${p.number}`, state = p.check && CHECK_WORDS[p.check]
      return <li><a href={p.url} target="_blank" rel="noreferrer noopener">{p.title ?? named}</a><span class="mute">{p.title && ` (${named})`}{state && ` · ${state}`}</span></li>
    })}
    {prs.length > PEEK_PRS && <li class="mute">+{prs.length - PEEK_PRS} more</li>}
  </ul></dd></div>
}
