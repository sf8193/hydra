// Home: the box that finds or starts a session, the tree of sessions with each one's fold-out, and the ended ones a search finds.

import { useEffect, useState } from 'preact/hooks'
import type { ComponentChildren } from 'preact'
import type { HomeBoard } from '../shared/home-board.js'
import type { EndedResponse } from '../shared/web-api.js'
import { Go } from './act.js'
import { SinceYouLeft, type useAway } from './away.js'
import { PrLinks } from './links.js'
import { StartModel } from './model.js'
import { doing, type Row, type Waiting } from './tree.js'
import { ago } from './age.js'

/** Typing pauses this long before the ended sessions are asked for. */
const SEARCH_MS = 200
export type Ended = EndedResponse['sessions'][number]

const FOLD = <path d="M4 6l4 4 4-4" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" />
const GUIDE = { pass: 'g', tee: 'g tee', last: 'g last' }

export function Home({ away, alerts, unsent, rows, every, rowless, unread, open, fold, folded, start, openThread, controls, search, openEnded }: {
  away: ReturnType<typeof useAway>
  alerts: { line?: ComponentChildren; link?: ComponentChildren }
  unsent: ComponentChildren
  rows: Row[]; folded: ReadonlySet<string>
  /** Folded or not: what the box searches. */
  every: Row[]
  /** Needs no row holds. */
  rowless: Waiting[]
  openThread: (w: Waiting) => (() => void) | undefined
  /** The answer box and the restart button of a session. */
  controls: (w: Waiting) => ComponentChildren
  search: (q: string) => Promise<EndedResponse>
  openEnded: (s: Ended) => void
  /** The board's sessions that got no row: idle over a day, and past its limit. */
  unread: Pick<HomeBoard, 'longIdle' | 'more'> | undefined
  open: (row: Row) => void; fold: (row: Row) => void
  /** Resolves to why the session did not start, or nothing. */
  start: (topic: string, model?: string) => Promise<string | undefined>
}) {
  const [task, setTask] = useState('')
  const [model, setModel] = useState<string>()
  const [peek, setPeek] = useState<string>()
  /** Undefined while the search is still out. */
  const [ended, setEnded] = useState<Ended[] | { error: string }>()
  const [starting, setStarting] = useState(false)
  const [error, setError] = useState<string>()
  const query = task.trim().toLowerCase()
  const shown = query ? every.filter(r => `${r.s.name} ${r.s.description} ${doing(r.s)} ${r.status}`.toLowerCase().includes(query)) : rows

  useEffect(() => {
    setEnded(undefined)
    if (!query) return
    // A slow answer to an older search is dropped with its timer.
    let live = true
    const wait = setTimeout(() => search(query).then(
      r => { if (live) setEnded(r.sessions) }, (err: Error) => { if (live) setEnded({ error: err.message }) }), SEARCH_MS)
    return () => { live = false; clearTimeout(wait) }
  }, [query])

  /** A row's fold-out button. */
  const chevron = (id: string, name: string) => <button class="chev" aria-expanded={peek === id} aria-label={`${peek === id ? 'Hide' : 'Show'} details for ${name}`} onClick={() => setPeek(peek === id ? undefined : id)}>
    <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true" class={peek === id ? 'up' : ''}>{FOLD}</svg>
  </button>

  const submit = async () => {
    if (!query || starting) return
    setStarting(true)
    const why = await start(task.trim(), model)
    setStarting(false)
    setError(why)
    if (!why) setTask('')
  }

  return <div class="page home">
    <h1 class="vh">Home</h1>
    {alerts.line}
    <div class="go"><input class="box" enterkeyhint="go" aria-label="Find a session, or type a task and press Enter to start a new one" placeholder="Find any session, or start a task"
      value={task} readOnly={starting} onInput={e => { setTask(e.currentTarget.value); setError(undefined) }}
      onKeyDown={e => { if (e.key === 'Enter' && !e.isComposing) void submit() }} />{!!task.trim() && <StartModel model={model} pick={setModel} />}<Go label="Start" ready={!!task.trim()} run={() => void submit()} busy={starting} /></div>
    {unsent}
    <p role="status" class="sm mute">{starting ? 'Starting…' : ''}</p>
    {error && <p role="alert" class="failed">{error}</p>}
    {!query && <SinceYouLeft away={away} />}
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
            {chevron(s.sessionId, s.name)}
          </div>
          {peek === s.sessionId && <div class="peek"><div class="pk">
            {r.asks.map(a => <p>{a}</p>)}
            <dl><PrLinks s={s} /></dl>
            {controls({ id: s.sessionId, name: s.name, mark: r.mark === 'stuck' ? 'stuck' : 'you', asks: r.asks, row: r, work: s.description })}
          </div></div>}
        </div>
      })}
    </div>
    {rowless.filter(w => !query || `${w.name} ${w.work} ${w.asks.join(' ')}`.toLowerCase().includes(query)).map(w => {
      const chat = openThread(w)
      const Line = chat ? 'button' : 'div'
      return <div class="item" key={w.id}>
        <div class="line"><span class="tog" /><Line class="open" onClick={chat}>
          <span class="nm"><b>{w.name}</b></span>
          <span class="job"><span>{w.work}</span></span>
          <span class="need" data-s={w.mark}><i class="dot" data-s={w.mark} /><span><span class="vh">Needs you: </span>{w.asks.join(' · ')}</span></span>
        </Line>{chevron(w.id, w.name)}</div>
        {peek === w.id && <div class="peek"><div class="pk">{w.asks.map(a => <p>{a}</p>)}{controls(w)}</div></div>}
      </div>
    })}
    {!query && unread && !every.length && !rowless.length && !unread.longIdle.length && <p class="mute none">No sessions yet. Type a task above and press Enter to start one.</p>}
    {!query && !!unread?.longIdle.length && <p class="mute sm none">Idle over a day: {unread.longIdle.map(s => s.name).join(', ')}</p>}
    {!query && !!unread?.more && <p class="mute sm none">{unread.more} more sessions are not shown.</p>}
    {ended && 'error' in ended
      ? <p class="failed none" role="alert">Couldn't search ended sessions: {ended.error}</p>
      : !!ended?.length && <section aria-label="Ended sessions">
        <h2 class="sm mute none">Ended</h2>
        {(ended as Ended[]).map(e => <div class="item" key={e.thread}><div class="line"><span class="tog" /><button class="open" onClick={() => openEnded(e)}>
          <span class="nm"><span class="em" aria-hidden="true">{e.emoji}</span><b>{e.name}</b></span>
          <span class="job"><span>{e.description}</span></span>
          <span class="need" />
          <span class="mute age sm">{ago(e.endedAt)}</span>
        </button><span class="chev" aria-hidden="true" /></div></div>)}
      </section>}
    {query && !shown.length && Array.isArray(ended) && !ended.length && <p class="mute none">No session matches. Press Enter to start this as a new one.</p>}
    {!query && alerts.link}
  </div>
}
