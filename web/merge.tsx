// The PRs a chat's question asks the operator to merge: what GitHub says of each now, and the button.

import { useEffect, useState } from 'preact/hooks'
import { mergesOn } from '../shared/merge-needs.js'
import type { Act, BoardResponse, MergeCard, MergeResponse } from '../shared/web-api.js'
import { useHydra } from './hydra.js'
import type { Outgoing } from './store.js'

const size = (n: number, one: string): string => `${n} ${one}${n === 1 ? '' : 's'}`

export function Merges({ thread, board, outbox, tap }: { thread: string; board: BoardResponse; outbox: Outgoing[]; tap: (label: string, act: Act) => void }) {
  const { call } = useHydra()
  const [merges, setMerges] = useState<MergeCard[]>()
  const [problem, setProblem] = useState<string>()
  const taps = outbox.filter(o => o.act?.kind === 'merge' && o.thread === thread)
  // Read again after a tap settles (a refusal, a lost answer), and when the signal or the page is back.
  const settled = taps.filter(o => o.state === 'failed' || o.state === 'sent').map(o => o.key + o.state).join()
  const [again, setAgain] = useState(0)
  // GitHub is asked only while the board asks a merge here.
  const asked = mergesOn(board, thread).map(m => m.need + m.url).join()
  useEffect(() => {
    const back = () => { if (!document.hidden) setAgain(n => n + 1) }
    addEventListener('online', back)
    document.addEventListener('visibilitychange', back)
    return () => { removeEventListener('online', back); document.removeEventListener('visibilitychange', back) }
  }, [])
  useEffect(() => {
    if (!asked) return setMerges(undefined)
    let old = false
    call<MergeResponse>(`/api/chats/${encodeURIComponent(thread)}/merge`).then(
      res => { if (!old) { setMerges(res.merges); setProblem(undefined) } },
      (err: Error) => { if (!old) setProblem(`The PR could not be read: ${err.message}`) })
    return () => { old = true }
  }, [thread, asked, settled, again])
  if (!asked) return null
  return <>
    {problem && <p class="sm mute" role="status">{problem}</p>}
    {merges?.map(m => {
      if ('error' in m) return <p key={m.need} class="sm failed"><a href={m.url} target="_blank" rel="noreferrer noopener">{m.url}</a>: {m.error}</p>
      // One tap a PR: until it is refused or taken back, its button is gone.
      const mine = taps.filter(o => o.act!.kind === 'merge' && o.act!.need === m.need)
      const sent = mine.some(o => o.state !== 'failed')
      const failedChecks = m.failed || m.checks.some(c => c.state === 'failed')
      const trouble = [m.draft && 'It is a draft.', m.conflict && 'It conflicts with its base branch.', m.open > 0 && `${size(m.open, 'review comment')} still open.`].filter(Boolean)
      return <div key={m.need} class="merge" role="group" aria-label={`Merge ${m.title}`}>
        <p><a href={m.url} target="_blank" rel="noreferrer noopener">{m.title}</a> <span class="mute">({m.repo}#{m.number})</span></p>
        <p class="sm mute">{m.files === 1 ? '1 file' : `${m.files} files`}, +{m.additions} −{m.deletions}</p>
        {m.about && <p class="sm mute about">{m.about}</p>}
        <p class="sm">{m.checks.length === 0 ? 'No checks.' : (['failed', 'running', 'passed'] as const).map(state => {
          const names = m.checks.filter(c => c.state === state).map(c => c.name)
          return names.length > 0 && <span class={state === 'failed' ? 'failed' : 'mute'}>{state[0]!.toUpperCase() + state.slice(1)}: {names.join(', ')}. </span>
        })}</p>
        {trouble.length > 0 && <p class="sm failed">{trouble.join(' ')}</p>}
        {m.state !== 'OPEN' && <p class="sm">{m.state === 'MERGED' ? 'Already merged.' : 'Closed without merging.'}</p>}
        {!sent && m.state !== 'CLOSED' && <div class="acts"><button class="btn pri" onClick={() => tap(`Merge ${m.repo}#${m.number}`, { kind: 'merge', need: m.need, sha: m.sha })}>
          {m.state === 'MERGED' ? 'Tell the session' : mine.at(-1)?.error === 'no signal' ? 'Try again' : failedChecks || m.open > 0 ? 'Merge anyway' : 'Merge'}
        </button></div>}
      </div>
    })}
  </>
}
