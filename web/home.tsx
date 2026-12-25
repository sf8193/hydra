// Home: the box that finds or starts a session, and the tree of sessions.

import { useState } from 'preact/hooks'
import type { HomeBoard } from '../shared/home-board.js'
import { doing, type Row, type Rowless } from './tree.js'

const FOLD = <path d="M4 6l4 4 4-4" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" />
const GUIDE = { pass: 'g', tee: 'g tee', last: 'g last' }

export function Home({ rows, every, rowless, unread, open, fold, folded, start }: {
  rows: Row[]; folded: ReadonlySet<string>
  /** Folded or not: what the box searches. */
  every: Row[]
  /** Needs no row holds. */
  rowless: (Rowless & { /** Opens its chat, when hydra still has one. */ open?: () => void })[]
  /** The board's sessions that got no row: idle over a day, and past its limit. */
  unread: Pick<HomeBoard, 'longIdle' | 'more'> | undefined
  open: (row: Row) => void; fold: (row: Row) => void
  /** Resolves to why the session did not start, or nothing. */
  start: (topic: string) => Promise<string | undefined>
}) {
  const [task, setTask] = useState('')
  const [starting, setStarting] = useState(false)
  const [error, setError] = useState<string>()
  const query = task.trim().toLowerCase()
  const shown = query ? every.filter(r => `${r.s.name} ${r.s.description} ${doing(r.s)} ${r.status}`.toLowerCase().includes(query)) : rows

  const submit = async () => {
    if (!query || starting) return
    setStarting(true)
    const why = await start(task.trim())
    setStarting(false)
    setError(why)
    if (!why) setTask('')
  }

  return <div class="page home">
    <h1 class="vh">Home</h1>
    <input class="box" aria-label="Find a session, or type a task and press Enter to start a new one" placeholder="Find any session, or type a task and press Enter to start one"
      value={task} readOnly={starting} onInput={e => { setTask(e.currentTarget.value); setError(undefined) }}
      onKeyDown={e => { if (e.key === 'Enter' && !e.isComposing) void submit() }} />
    <p role="status" class="sm mute">{starting ? 'Starting…' : ''}</p>
    {error && <p role="alert" class="failed">{error}</p>}
    <div class="heads sm mute" aria-hidden="true"><span>Session</span><span>Working on</span><span>Needs you</span></div>
    <div class="list">
      {shown.map(r => {
        const { s } = r
        const under = r.hiddenNeeds ? `${r.hiddenNeeds} under it need${r.hiddenNeeds === 1 ? 's' : ''} you` : ''
        const need = [r.need, under].filter(Boolean).join(' · ')
        return <div class="item" key={s.sessionId} style={`--_depth:${query ? 0 : r.depth}`}>
          {!query && r.guides.map(g => <i class={GUIDE[g.kind]} style={`--_col:${g.col}`} />)}
          <div class="line">
            <span class="tog">
              {!query && r.kids > 0 && <button aria-expanded={!folded.has(s.sessionId)} aria-label={`${folded.has(s.sessionId) ? 'Show' : 'Hide'} sessions under ${s.name}`} onClick={() => fold(r)}>
                <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true" class={folded.has(s.sessionId) ? 'shut' : ''}>{FOLD}</svg>
              </button>}
            </span>
            <button class="open" onClick={() => open(r)}>
              <span class="nm">
                <span class="em" aria-hidden="true">{s.emoji}</span><b>{s.name}</b>
                <i class={r.mark === 'you' ? 'live none' : 'live'} data-s={r.mark} role="img" aria-label={r.status} />
              </span>
              <span class="job"><span>{s.description}</span><span class="mute sm">{doing(s) !== r.need && doing(s)}</span></span>
              <span class="need" data-s={need ? (r.mark === 'stuck' ? 'stuck' : 'you') : undefined}>
                {need && <><i class="dot" data-s={r.mark === 'stuck' ? 'stuck' : 'you'} /><span><span class="vh">Needs you: </span>{need}</span></>}
              </span>
              <span class="mute age sm">{s.age.replace(/ ago$/, '')}</span>
            </button>
            {/* The room the mock's fold-out button takes; the columns line up with their heads. */}
            <span class="chev" aria-hidden="true" />
          </div>
        </div>
      })}
    </div>
    {rowless.map(n => {
      const Line = n.open ? 'button' : 'div'
      return <div class="item" key={`${n.session?.name} ${n.text}`}>
        <div class="line"><span class="tog" /><Line class="open" onClick={n.open}>
          <span class="nm"><b>{n.session?.name ?? 'hydra'}</b></span>
          <span class="job"><span>{n.work}</span></span>
          <span class="need" data-s="you"><i class="dot" data-s="you" /><span><span class="vh">Needs you: </span>{n.text}</span></span>
        </Line><span class="chev" aria-hidden="true" /></div>
      </div>
    })}
    {!!unread?.longIdle.length && <p class="mute sm none">Idle over a day: {unread.longIdle.map(s => s.name).join(', ')}</p>}
    {!!unread?.more && <p class="mute sm none">{unread.more} more sessions are not shown.</p>}
    {query && !shown.length && <p class="mute none">No session matches. Press Enter to start this as a new one.</p>}
  </div>
}
