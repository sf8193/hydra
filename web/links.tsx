// A session's pull requests, as links.

import { CHECK_WORDS } from '../shared/board-links.js'
import type { BoardSession } from '../shared/home-board.js'

/** Not a link someone only sent it: that PR is not its own. */
export const prsOf = (s: BoardSession): string[] => [...new Set([...s.links.flatMap(l => l.kind !== 'context' && 'url' in l && l.url ? [l.url] : []), ...s.progress?.prs ?? []])].filter(u => /^https?:/i.test(u) && u.includes('/pull/'))

/** How many a session's header has room for: a PM can have a dozen. */
const HEADER_PRS = 3

/** For the line under a chat's title, with what is known of their checks. */
export function PrStates({ s }: { s: BoardSession }) {
  const prs = prsOf(s)
  return <>
    {prs.slice(0, HEADER_PRS).map(u => {
      const watch = s.links.find(l => l.kind === 'watch' && l.url === u)
      const state = watch?.kind === 'watch' && CHECK_WORDS[watch.check]
      return <span class="mute"><a href={u} target="_blank" rel="noreferrer noopener">PR {u.slice(u.lastIndexOf('/') + 1)}</a>{state && `, ${state}`}</span>
    })}
    {prs.length > HEADER_PRS && <span class="mute">+{prs.length - HEADER_PRS} more</span>}
  </>
}

export function PrLinks({ s }: { s: BoardSession }) {
  const prs = prsOf(s)
  if (!prs.length) return null
  return <div><dt>PR</dt><dd>{prs.map(u => <><a href={u} target="_blank" rel="noreferrer noopener">#{u.slice(u.lastIndexOf('/') + 1)}</a> </>)}</dd></div>
}
