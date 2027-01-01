// A session's pull requests, as links.

import { CHECK_WORDS, slashlessKey, type CheckStatusType } from '../shared/board-links.js'
import type { BoardSession } from '../shared/home-board.js'
import { canonicalPr, isPrPage, parsePrUrl } from '../shared/pr-url.js'

/** `title`: the PR's own, when a link carries more than its number. `check`: its checks, when hydra watches them. */
export type Pr = { url: string; number: string; repo?: string; title?: string; check?: CheckStatusType }

/** The PR an address is anywhere in. */
const prKey = (url: string): string => canonicalPr(url)?.prUrl ?? slashlessKey(url)
/** One page under two addresses is one: a PR's /files is the PR, and a trailing slash is nothing (as sameLink). A comment in it is a page of its own. */
const pageKey = (url: string): string => isPrPage(url) ? prKey(url) : slashlessKey(url)

/**
 * Watched ones first, then the newest: the order of the session's links, then what its progress names beyond their cap, in the same order.
 * Not a link someone only sent it: that PR is not its own.
 */
export const prsOf = (s: BoardSession): Pr[] => {
  const prs = new Map<string, Pr>()
  for (const url of [...s.links.flatMap(l => l.kind !== 'context' && 'url' in l && l.url ? [l.url] : []), ...s.progress?.prs ?? []]) {
    if (!/^https?:/i.test(url) || !url.includes('/pull/')) continue
    // Listed once, as the first.
    const at = parsePrUrl(url), key = prKey(url)
    if (prs.has(key)) continue
    const link = s.links.find(l => (l.kind === 'watch' || l.kind === 'artifact') && l.url === url)
    const number = String(at?.prNumber ?? url.slice(url.lastIndexOf('/') + 1)), repo = at?.repo
    const title = link && 'title' in link ? link.title : undefined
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

export function PrLinks({ prs }: { prs: readonly Pr[] }) {
  if (!prs.length) return null
  return <div><dt>PR</dt><dd><ul class="prs">
    {prs.slice(0, PEEK_PRS).map(p => {
      const named = `${p.repo ?? 'PR'} #${p.number}`, state = p.check && CHECK_WORDS[p.check]
      return <li><a href={p.url} target="_blank" rel="noreferrer noopener">{p.title ?? named}</a><span class="mute">{p.title && ` (${named})`}{state && ` · ${state}`}</span></li>
    })}
    {prs.length > PEEK_PRS && <li class="mute">+{prs.length - PEEK_PRS} more</li>}
  </ul></dd></div>
}

/** The question screen's links, none twice: its PRs, then where its asks are done (`urls`). `merges`: drawn there already. */
export function ContextLinks({ s, urls, merges = [] }: { s: BoardSession | undefined; urls: readonly string[]; merges?: readonly string[] }) {
  // A merge is drawn with a link to its PR alone.
  const merging = new Set(merges.map(prKey)), shown = new Set(merging)
  const prs = s ? prsOf(s).filter(p => !merging.has(prKey(p.url))) : []
  for (const p of prs.slice(0, PEEK_PRS)) shown.add(pageKey(p.url)).add(prKey(p.url))
  const links = urls.filter(u => { const key = pageKey(u), fresh = !shown.has(key); shown.add(key); return fresh })
  return <dl class="ctx">
    <PrLinks prs={prs} />
    {links.length > 0 && <div><dt>Link</dt>{links.map(u => <dd><a class="goto" href={u} target="_blank" rel="noreferrer noopener">
      <span>{u.replace(/^https?:\/\//i, '').replace(/^([^?#]*)\/$/, '$1')}</span><span aria-hidden="true">↗</span></a></dd>)}</div>}
  </dl>
}
