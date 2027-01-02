// The PRs a chat's question asks the operator to merge: what GitHub says of each now, and the button.

import type { ComponentChildren } from 'preact'
import { useEffect, useRef, useState } from 'preact/hooks'
import { nowMs } from '../shared/clock.js'
import type { Act, BoardResponse, MergeCard, MergeResponse } from '../shared/web-api.js'
import { chatPath } from './hydra.js'
import { markdown } from './markdown.js'
import { mergesIn } from '../shared/waiting.js'
import { useRead } from './read.js'
import type { Outgoing } from './store.js'
import { everyRow } from './tree.js'

/** While GitHub has not finished with a PR, it is read again this often. */
const AGAIN_MS = 20_000

/** What became of a merge whose answer was lost, read from GitHub once it can be. */
export function Outcome({ thread, url }: { thread: string; url: string }) {
  const { data } = useRead<MergeResponse>(chatPath(thread, `/merge?pr=${encodeURIComponent(url)}`))
  const m = data?.merges[0], state = m && 'state' in m ? m.state : undefined
  return <>{state === 'MERGED' ? 'Merged.' : state === 'OPEN' ? "Couldn't confirm the merge: GitHub still shows it open." : state === 'CLOSED' ? 'Closed without merging.' : "Couldn't confirm whether it merged."}</>
}

/** The names of the checks that stand so, or ''. */
const checksIn = (m: Extract<MergeCard, { checks: unknown }>, state: 'failed' | 'running' | 'passed') => m.checks.filter(c => c.state === state).map(c => c.name).join(', ')

const checked = (at: number): string => {
  const minutes = Math.floor((nowMs() - at) / 60_000)
  return minutes < 1 ? 'Checked just now.' : minutes < 60 ? `Checked ${minutes} min ago.` : `Checked ${Math.floor(minutes / 60)} h ago.`
}

/** What speaks against merging, a line each, right over the button: the mark says it without the colour. */
const Warn = ({ children }: { children: ComponentChildren }) => <div class="warn"><i class="dot" data-s="stuck" aria-hidden="true" /><span>{children}</span></div>

const size = (n: number, one: string): string => `${n} ${one}${n === 1 ? '' : 's'}`

export function Merges({ thread, board, outbox, tap }: { thread: string; board: BoardResponse; outbox: Outgoing[]; tap: (label: string, act: Act) => void }) {
  const taps = outbox.filter(o => o.act?.kind === 'merge' && o.thread === thread)
  // Read again after a tap settles: a refusal, a lost answer.
  const settled = taps.filter(o => o.state !== 'held' && o.state !== 'sending').map(o => o.key + o.state).join()
  // GitHub is asked only while the board asks a merge here.
  const asks = mergesIn(board, thread), asked = asks.map(a => a.askId).join()
  const unfinished = (merges: MergeCard[] = []) => merges.some(m => 'state' in m && m.state === 'OPEN' && (m.conflict === undefined || m.checks.some(c => c.state === 'running')))
  // `rechecks` counts the presses of Re-check, each a read of its own.
  const [rechecks, setRechecks] = useState(0), [checking, setChecking] = useState(false), [, tick] = useState(0)
  /** Each PR as GitHub last answered for it: a read it does not answer keeps this, with its age. */
  const last = useRef(new Map<string, MergeCard>())
  const kept = (read: MergeCard): MergeCard => 'error' in read ? last.current.get(read.askId) ?? read : read
  const { data, error } = useRead<MergeResponse>(asked ? chatPath(thread, '/merge') : undefined, { again: `${asked} ${settled} ${rechecks}`, every: now => unfinished(now.data?.merges.map(kept)) ? AGAIN_MS : undefined })
  useEffect(() => setChecking(false), [data, error])
  // The age of a check is shown, so it is drawn again as it grows.
  useEffect(() => { const again = setInterval(() => tick(n => n + 1), 30_000); return () => clearInterval(again) }, [])
  if (!asked) return null
  const recheck = <button class="btn" disabled={checking} onClick={() => { setChecking(true); setRechecks(n => n + 1) }}>{checking ? 'Checking…' : 'Re-check'}</button>
  return <>
    {error && <p class="sm mute" role="status">The PR could not be read: {error.message} {!data && recheck}</p>}
    {data?.merges.map(read => {
      if (!('error' in read)) last.current.set(read.askId, read)
      const m = kept(read)
      if ('error' in m) return <div key={m.askId} class="merge"><Warn><a href={m.url} target="_blank" rel="noreferrer noopener">{m.url}</a>: {m.error}</Warn><div class="acts">{recheck}</div></div>
      // One tap a PR: until it is refused or taken back, its button is gone.
      const mine = taps.filter(o => o.act!.kind === 'merge' && o.act!.askId === m.askId)
      const tapped = mine.some(o => o.state !== 'failed' && o.state !== 'unsure')
      const failed = checksIn(m, 'failed')
      const trouble = [failed && `Failed: ${failed}.`, m.draft && 'It is a draft.', m.conflict && 'It conflicts with its base branch.', m.conflict === undefined && 'GitHub has not said whether it conflicts.', m.moreThreads && 'There may be more review comments.', m.checksUnread && 'Not all checks could be read.', m.open > 0 && `${size(m.open, 'review comment')} still open.`, m.base !== m.mainBranch && `Merges into ${m.base}, not ${m.mainBranch}.`].filter(t => typeof t === 'string' && t !== '')
      const moved = m.state === 'OPEN' && m.asked !== undefined && m.asked !== m.sha
      const asker = () => everyRow(board.board).find(r => r.s.sessionId === asks.find(a => a.askId === m.askId)?.sessionId)?.s.name ?? 'the session'
      return <div key={m.askId} class="merge" role="group" aria-label={`Merge ${m.title}`}>
        <p><a href={m.url} target="_blank" rel="noreferrer noopener">{m.title}</a> <span class="mute">({m.repo}#{m.number})</span></p>
        <p class="sm mute">{m.files === 1 ? '1 file' : `${m.files} files`}, +{m.additions} −{m.deletions}</p>
        {m.about && <div class="tx sm mute about">{markdown(m.about)}</div>}
        <p class="sm mute">{m.checks.length === 0 && !m.checksUnread ? 'No checks. ' : (['running', 'passed'] as const).map(state => {
          const names = checksIn(m, state)
          return names && `${state[0]!.toUpperCase() + state.slice(1)}: ${names}. `
        })}{m.at && checked(m.at)}</p>
        {m.state !== 'OPEN' && <p class="sm">{m.state === 'MERGED' ? 'Already merged.' : 'Closed without merging.'}</p>}
        <div role="status">{'error' in read && <Warn>Couldn't check with GitHub, so this is the last check: {read.error}</Warn>}</div>
        {trouble.map(t => <Warn key={t}>{t}</Warn>)}
        {moved && <Warn>New commits since {asker()} asked. <a href={`https://github.com/${m.repo}/compare/${m.asked}...${m.sha}`} target="_blank" rel="noreferrer noopener">See them</a></Warn>}
        {!tapped && <div class="acts">
          {m.state !== 'CLOSED' && <button class="btn pri" onClick={() => tap(`Merge ${m.repo}#${m.number}`, { kind: 'merge', askId: m.askId, sha: m.sha, base: m.base, url: m.url, failed: m.failed, open: m.open })}>
            {m.state === 'MERGED' ? 'Tell the session' : `${mine.length ? 'Try again: ' : ''}${m.base === m.mainBranch ? 'Merge' : `Merge into ${m.base}`}${m.failed || m.open > 0 || moved ? ' anyway' : ''}`}
          </button>}
          {recheck}
        </div>}
      </div>
    })}
  </>
}
