// A session's pull requests, as links.

import type { BoardSession } from '../shared/home-board.js'

export function PrLinks({ s }: { s: BoardSession }) {
  const prs = [...new Set([...s.links.flatMap(l => 'url' in l && l.url ? [l.url] : []), ...s.progress?.prs ?? []])].filter(u => /^https?:/i.test(u) && u.includes('/pull/'))
  if (!prs.length) return null
  return <div><dt>PR</dt><dd>{prs.map(u => <><a href={u} target="_blank" rel="noreferrer noopener">#{u.slice(u.lastIndexOf('/') + 1)}</a> </>)}</dd></div>
}
