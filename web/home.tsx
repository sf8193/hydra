// Home: the box that finds or starts a session, the tree of sessions with each one's fold-out, and the ended ones a search finds.

import { useState } from 'preact/hooks'
import type { ComponentChildren } from 'preact'
import type { HomeBoard } from '../shared/home-board.js'
import type { BoardGroup } from '../shared/session-group.js'
import type { EndedResponse } from '../shared/web-api.js'
import { Go } from './act.js'
import { SinceYouLeft, type useAway } from './away.js'
import { NEW_CHAT } from '../shared/web-files.js'
import { Attach, HeldFiles, takePasted, useDrop, useHeld } from './files.js'
import { KEYS_HINT } from './finder.js'
import { PrLinks } from './links.js'
import { appendWords, Mic } from './mic.js'
import { useIntent } from './peek.js'
import { useSearch, type Ended } from './search.js'
import { planLabel, doing, FILTERS, grouped, passes, waitingOf, withParents, type Filter, type Row, type Waiting } from './tree.js'
import { ago } from './age.js'
import { clock, Muted } from './quiet.js'

const FOLD = <path d="M4 6l4 4 4-4" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" />
const GUIDE = { pass: 'g', tee: 'g tee', last: 'g last' }

export function Home({ away, alerts, unsent, rows, every, groups, shut, toggleGroup, rowless, waiting, unread, open, ahead, fold, folded, start, openThread, controls, search, openEnded }: {
  away: ReturnType<typeof useAway>
  alerts: { line?: ComponentChildren; link?: ComponentChildren }
  unsent: ComponentChildren
  rows: Row[]; folded: ReadonlySet<string>
  /** Folded or not: what the box searches. */
  every: Row[]
  groups: readonly BoardGroup[] | undefined
  /** The groups folded here, by id. */
  shut: readonly string[]; toggleGroup: (id: string) => void
  /** Needs no row holds. */
  rowless: Waiting[]
  /** What needs the operator now: not what was put off. */
  waiting: Waiting[]
  openThread: (w: Waiting) => (() => void) | undefined
  /** The answer box and the restart button of a session. */
  controls: (w: Waiting) => ComponentChildren
  search: (q: string) => Promise<EndedResponse>
  openEnded: (s: Ended) => void
  /** The board's sessions that got no row: idle over a day, and past its limit. */
  unread: Pick<HomeBoard, 'longIdle' | 'more'> | undefined
  open: (row: Row) => void; fold: (row: Row) => void
  /** A row looks likely to be opened. */
  ahead: (row: Row) => void
  /** Resolves to why the session did not start, or nothing. */
  start: (topic: string, files: string[]) => Promise<string | undefined>
}) {
  const intent = useIntent()
  const [task, setTask] = useState('')
  const [peek, setPeek] = useState<string>()
  const [starting, setStarting] = useState(false)
  const [error, setError] = useState<string>()
  const [filter, setFilter] = useState<Filter>('all')
  const { query, rows: matches, rowless: found, ended: endedFound } = useSearch(task, every, rowless, search)
  const filtered = filter !== 'all'
  /** Not the tree as folded: what was typed or picked can be under a fold. */
  const listed = query || filtered
  const match = new Set(matches)
  const shown = filtered ? withParents(every, r => match.has(r) && passes(filter, r.mark, !!r.need && !r.later)) : query ? matches : rows
  // A need with no row that was put off is under no filter.
  const owedRows = filtered ? found.filter(w => waiting.some(x => x.id === w.id) && passes(filter, w.mark, true)) : found
  // An ended session is under no filter.
  const ended = filtered ? [] : endedFound

  /** A row's fold-out button. */
  const chevron = (id: string, name: string) => <button class="chev" aria-expanded={peek === id} aria-label={`${peek === id ? 'Hide' : 'Show'} details for ${name}`} onClick={() => setPeek(peek === id ? undefined : id)}>
    <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true" class={peek === id ? 'up' : ''}>{FOLD}</svg>
  </button>

  const item = (r: Row) => {
    const { s } = r
    const under = r.hiddenNeeds ? `${r.hiddenNeeds} under it need${r.hiddenNeeds === 1 ? 's' : ''} you` : ''
    const need = [r.need, r.later && `Later, back ${clock(r.later)}`, under].filter(Boolean).join(' · ')
    /** Unset where nothing waits, or what does is put off: the cell is then quiet. */
    const tone = need && !r.later ? (r.mark === 'stuck' ? 'stuck' : 'you') : undefined
    return <div class="item" key={s.sessionId} style={`--_depth:${query && !filtered ? 0 : r.depth}`}>
      {!listed && r.guides.map(g => <i class={GUIDE[g.kind]} style={`--_col:${g.col}`} />)}
      <div class="line">
        <span class="tog">
          {!listed && r.kids > 0 && <button aria-expanded={!folded.has(s.sessionId)} aria-label={`${folded.has(s.sessionId) ? 'Show' : 'Hide'} sessions under ${s.name}`} onClick={() => fold(r)}>
            <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true" class={folded.has(s.sessionId) ? 'shut' : ''}>{FOLD}</svg>
          </button>}
        </span>
        <button class="open" {...intent(() => ahead(r))} onClick={() => open(r)}>
          <span class="nm">
            <span class="em" aria-hidden="true">{s.emoji}</span><b>{s.name}</b>{r.muted !== undefined && <Muted />}
            <i class={r.mark === 'you' ? 'live none' : 'live'} data-s={r.mark} role="img" aria-label={r.status} />
          </span>
          <span class="job"><span>{s.description}</span><span class="mute sm">{[s.plan && planLabel(s.plan), doing(s) !== r.need && doing(s)].filter(Boolean).join(' · ')}</span></span>
          <span class="need" data-s={tone}>
            {tone ? <><i class="dot" data-s={tone} /><span><span class="vh">Needs you: </span>{need}</span></> : need && <span class="mute">{need}</span>}
          </span>
          <span class="mute age sm">{s.age.replace(/ ago$/, '')}</span>
        </button>
        {chevron(s.sessionId, s.name)}
      </div>
      {peek === s.sessionId && <div class="peek"><div class="pk">
        {r.asks.map(a => <p>{a}</p>)}
        <dl><PrLinks s={s} /></dl>
        {controls(waitingOf(r))}
      </div></div>}
    </div>
  }

  const { held, unready, add, drop } = useHeld(NEW_CHAT)
  const dropped = useDrop(add)

  const submit = async (text = task) => {
    const topic = text.trim()
    if (starting || unready) return
    if (!topic) { if (held.length) setError('A session needs a task: say what to do with the file.'); return }
    setStarting(true)
    const why = await start(topic, held.map(h => h.id!))
    setStarting(false)
    setError(why)
    // Only what was sent: a file added while it started stays.
    if (!why) { setTask(''); held.forEach(drop) }
  }

  return <div class={dropped.over ? 'page home dropping' : 'page home'} {...dropped.on}>
    <h1 class="vh">Home</h1>
    {alerts.line}
    <div class="go"><Attach add={add} /><input class="box" enterkeyhint="go" title={KEYS_HINT} aria-label="Find a session, or type a task and press Enter to start a new one" placeholder="Find any session, or start a task"
      value={task} readOnly={starting} onInput={e => { setTask(e.currentTarget.value); setError(undefined) }} onPaste={e => takePasted(e, add)}
      onKeyDown={e => { if (e.key === 'Enter' && !e.isComposing) void submit(e.currentTarget.value) }} /><Mic onText={text => { setTask(prev => appendWords(prev, text)); setError(undefined) }} disabled={starting} hints={every.map(r => r.s.name)} /><Go label="Start" ready={!!task.trim() || held.length > 0} run={() => void submit()} busy={starting || unready} /></div>
    <HeldFiles held={held} drop={drop} />
    {unsent}
    <p role="status" class="sm mute">{starting ? 'Starting…' : ''}</p>
    {error && <p role="alert" class="failed">{error}</p>}
    {!query && <SinceYouLeft away={away} />}
    {(every.length > 0 || filtered) && <div class="filters sm" role="group" aria-label="Show">{FILTERS.map(([id, label]) => <button key={id} aria-pressed={filter === id} onClick={() => setFilter(id)}>{label}</button>)}</div>}
    <div class="heads sm mute" aria-hidden="true"><span>Session</span><span>Working on</span><span>Needs you</span></div>
    <div class="list">
      {/* What was searched or picked is one list: a folded group would hide a hit. */}
      {listed || !groups?.length ? shown.map(item) : grouped(groups, shown, every).flatMap(g => {
        const closed = shut.includes(g.id)
        return [<button key={`group ${g.id}`} class="hgrp-head" aria-expanded={!closed} onClick={() => toggleGroup(g.id)}>
          <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true" class={closed ? 'shut' : ''}>{FOLD}</svg>
          <span class="hgrp-name">{g.label}</span><span>{g.count}<span class="vh"> session{g.count === 1 ? '' : 's'}</span></span>
          {closed && g.needs > 0 && <span class="grp-need"><i class="dot" data-s="you" />{g.needs} need{g.needs === 1 ? 's' : ''} you</span>}
        </button>, ...(closed ? [] : g.rows.map(item))]
      })}
    </div>
    {owedRows.map(w => {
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
    {!listed && unread && !every.length && !rowless.length && !unread.longIdle.length && <p class="mute none">No sessions yet. Type a task above and press Enter to start one.</p>}
    {!listed && !!unread?.longIdle.length && <p class="mute sm none">Idle over a day: {unread.longIdle.map(s => s.name).join(', ')}</p>}
    {!listed && !!unread?.more && <p class="mute sm none">{unread.more} more sessions are not shown.</p>}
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
    {filtered && !shown.length && !owedRows.length && <p class="mute none" role="status">No session{query ? ' matching that' : ''} {filter === 'you' ? 'needs you' : `is ${filter}`}.</p>}
    {query && !filtered && !shown.length && Array.isArray(ended) && !ended.length && <p class="mute none">No session matches. Press Enter to start this as a new one.</p>}
    {!query && alerts.link}
  </div>
}
