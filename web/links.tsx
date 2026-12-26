// A session's pull requests, as links.

import { CHECK_WORDS } from '../shared/board-links.js'
import type { BoardSession } from '../shared/home-board.js'

/** `check`: its checks, when hydra watches them. */
export type Pr = { url: string; number: string; check?: keyof typeof CHECK_WORDS }

/** Not a link someone only sent it: that PR is not its own. */
export const prsOf = (s: BoardSession): Pr[] => [...new Set([...s.links.flatMap(l => l.kind !== 'context' && 'url' in l && l.url ? [l.url] : []), ...s.progress?.prs ?? []])]
  .filter(u => /^https?:/i.test(u) && u.includes('/pull/'))
  .map(url => {
    const watch = s.links.find(l => l.kind === 'watch' && l.url === url)
    const check = watch?.kind === 'watch' ? watch.check as Pr['check'] : undefined
    return { url, number: url.slice(url.lastIndexOf('/') + 1), ...(check && { check }) }
  })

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

export function PrLinks({ s }: { s: BoardSession }) {
  const prs = prsOf(s)
  if (!prs.length) return null
  return <div><dt>PR</dt><dd>{prs.map(p => <><a href={p.url} target="_blank" rel="noreferrer noopener">#{p.number}</a> </>)}</dd></div>
}
