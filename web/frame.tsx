// The parts around a screen: the side, with the views and the sessions, and a session's header.

import type { ComponentChildren, Ref } from 'preact'
import { OTHER_GROUP_ID, type BoardGroup } from '../shared/session-group.js'
import { useEffect, useRef, useState } from 'preact/hooks'
import { MAIN_EMOJI } from '../shared/web-fleet.js'
import { ago } from './age.js'
import { ICON, NAME } from './name.js'
import { PrStates } from './links.js'
import { useIntent, usePeek } from './peek.js'
import { clock, morning, Muted } from './quiet.js'
import { EYE, NewMark } from './to-preview.js'
import { grouped, type Row } from './tree.js'

export { MAIN_EMOJI }
/** Each view: its address, its name, and what stands for it where the sidebar is folded. */
export const TABS = [
  ['home', 'Home', 'M4 11l8-7 8 7v9h-5v-6H9v6H4z'],
  ['fleet', 'Fleet', 'M4 7h10M4 12h16M4 17h7'],
  ['decisions', 'Decisions', 'M12 3.5a8.5 8.5 0 1 0 0 17 8.5 8.5 0 1 0 0-17M8.3 12.3l2.5 2.5 4.9-5.2'],
] as const

/** The number that opens the question screen. */
const ToTurn = ({ asks, questions }: { asks: number; questions: () => void }) => asks > 0 ? <button class="toturn" aria-label={`${asks} need you, one at a time`} title="Go through what needs you" onClick={questions}><span class="count">{asks}</span></button> : null

/** A phone's way into the sessions, with that number. A desk shows neither (layout.css). */
export function MenuButton({ show, asks, questions }: { show: () => void; asks: number; questions: () => void }) {
  return <div class="lead">
    <button class="ico menubtn" aria-label="Sessions" onClick={show}>
      <svg width="18" height="18" viewBox="0 0 18 18" aria-hidden="true"><path d="M3 5h12M3 9h12M3 13h12" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" /></svg>
    </button>
    <ToTurn asks={asks} questions={questions} />
  </div>
}

const Star = ({ on }: { on: boolean }) => <svg width="18" height="18" viewBox="0 0 18 18" aria-hidden="true"><path d="M9 2.5l2 4.2 4.500.6-3.300 3.1.900 4.600L9 12.800 4.900 15l.900-4.600-3.300-3.100 4.500-.6z" fill={on ? 'currentColor' : 'none'} stroke="currentColor" stroke-width="1.4" stroke-linejoin="round" /></svg>

/** The views and the sessions: a desk's sidebar, and on a phone the panel that slides over the screen. */
export function Sidebar({ hydras, starred: top, rest, every, groups, shut, toggleGroup, star, folded, fold, slim, toggle, current, main, openMain, open, ahead, aheadMain, views, newTask, nav }: {
  /** The switch between hydras. */
  hydras: ComponentChildren
  /** The starred sessions' rows, above the rest. */
  starred: Row[]; rest: Row[]
  /** `rest` with nothing folded: what a group counts. */
  every: Row[]
  groups: readonly BoardGroup[] | undefined
  /** The groups folded here, by id. */
  shut: readonly string[]; toggleGroup: (id: string) => void
  slim: boolean; toggle: () => void
  /** Absent where a row's chat is another's. The parents folded are one state with Home's. */
  star: (row: Row) => { on: boolean; toggle: () => void } | undefined; folded: ReadonlySet<string>; fold: (row: Row) => void
  /** The sessionId of the open session, or 'main'. */
  current: string | undefined
  main: boolean; openMain: () => void; open: (row: Row) => void
  /** A row, or main, looks likely to be opened. */
  ahead: (row: Row) => void; aheadMain: () => void
  views: { current: string | undefined; asks: number; open: (tab: string) => void; questions: () => void }
  newTask: () => void
  nav: Ref<HTMLElement>
}) {
  const peek = usePeek([...top, ...rest], slim)
  const intent = useIntent()
  const line = (r: Row) => { const starred = star(r), task = r.s.description.trim(); return <div key={r.s.sessionId} class="srow">
    <button class={current === r.s.sessionId ? 'row on' : 'row'} aria-current={current === r.s.sessionId}
      style={`--_depth:${r.depth}`} {...intent(() => ahead(r), peek.on(r))} onClick={() => { peek.hide(); open(r) }}>
      <span class="em" aria-hidden="true">{r.s.emoji}</span>
      <span class="named"><span class="sid">{r.s.name}</span>{r.muted !== undefined && <Muted />}</span>
      {!slim && task && task !== r.s.name && <span class="task">{task}</span>}
      <span class="dot end" data-s={r.mark} role="img" aria-label={r.hiddenNeeds ? `${r.status}, ${r.hiddenNeeds} under it need you` : r.status} />
    </button>
    {starred && <button class="starbtn" aria-label={`Star ${r.s.name}: keep at the top`} aria-pressed={starred.on} title={starred.on ? 'Starred: kept at the top' : 'Keep at the top'}
      // Not the start of a swipe on the phone's panel. The row moves with its star, and takes the keyboard's place with it.
      onTouchStart={e => e.stopPropagation()} onClick={e => { const at = e.currentTarget; starred.toggle(); setTimeout(() => at.focus()) }}><Star on={starred.on} /></button>}
    {r.kids > 0 && <button class="fold" aria-expanded={!folded.has(r.s.sessionId)} aria-label={`${folded.has(r.s.sessionId) ? 'Show' : 'Hide'} sessions under ${r.s.name}`} onClick={() => fold(r)}>
      <svg width="12" height="12" viewBox="0 0 16 16" aria-hidden="true"><path d={folded.has(r.s.sessionId) ? 'M6 4l4 4-4 4' : 'M4 6l4 4 4-4'} fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" /></svg>
    </button>}
  </div> }
  return <><nav class={slim ? 'side slim' : 'side'} ref={nav} aria-label="Sessions">
    {hydras}
    <div class="brand"><img src={ICON} alt="" width="28" height="28" loading="lazy" /><span>{NAME}</span><button aria-label={slim ? 'Expand sidebar' : 'Collapse sidebar'} aria-expanded={!slim} onClick={toggle}>
      <svg width="18" height="18" viewBox="0 0 18 18" aria-hidden="true"><path d="M2.5 3.5h13v11h-13zM7 3.5v11" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round" /></svg>
    </button></div>
    <div class="views" role="group" aria-label="Views">{TABS.map(([id, label, icon]) => <div key={id} class="view">
      <button class={views.current === id ? 'row on' : 'row'} aria-current={views.current === id ? 'page' : undefined} title={label} onClick={() => views.open(id)}>
        <svg width="19" height="19" viewBox="0 0 24 24" aria-hidden="true"><path d={icon} fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" /></svg>
        <span class="sid">{label}</span>{id === 'home' && views.asks > 0 && <span class="count end">{views.asks}</span>}
      </button>
      {id === 'home' && <ToTurn asks={views.asks} questions={views.questions} />}
    </div>)}</div>
    {/* Scrolls by itself on a desk, so the views stay in reach above it; on a phone the whole panel scrolls (layout.css). */}
    <div class="sessions">
      {main && <button class={current === 'main' ? 'row on' : 'row'} aria-current={current === 'main'} title="main" {...intent(aheadMain)} onClick={openMain}>
        <span class="em" aria-hidden="true">{MAIN_EMOJI}</span><span class="sid">main</span>
      </button>}
      {/* One list: a row moved by its star is then the same element, and keeps the keyboard. */}
      {[...top.map(line), ...!groups?.length ? rest.map(line) : grouped(groups, rest, every).flatMap(g => {
        // A folded sidebar has no room to say what a group hides, so it hides nothing: a line stands between groups.
        if (slim) return [<hr key={`group ${g.id}`} class="grp-line" />, ...g.rows.map(line)]
        const closed = shut.includes(g.id)
        return [<button key={`group ${g.id}`} class="grp-head" aria-expanded={!closed} onClick={() => toggleGroup(g.id)}>
          <svg width="12" height="12" viewBox="0 0 16 16" aria-hidden="true" class={closed ? 'shut' : ''}><path d="M4 6l4 4 4-4" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" /></svg>
          <span class="sid">{g.label}</span>
          {closed && <span>{g.count}<span class="vh"> session{g.count === 1 ? '' : 's'}</span></span>}
          {closed && g.needs > 0 && <span class="grp-need"><i class="dot" data-s="you" />{g.needs}<span class="vh"> need{g.needs === 1 ? 's' : ''} you</span></span>}
        </button>, ...(closed ? [] : g.rows.map(line))]
      })]}
      <button class="row newtask" onClick={newTask}><span class="em" aria-hidden="true">＋</span><span class="sid">New task</span></button>
    </div>
    <button class={views.current === 'settings' ? 'row gear on' : 'row gear'} aria-label="Settings" title="Settings" onClick={() => views.open('settings')}>
      <svg width="18" height="18" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"><circle cx="12" cy="12" r="3" /><path d="M10.3 3h3.4l.5 2.6 1.8 1 2.5-.9 1.7 3-2 1.7v2.2l2 1.7-1.7 3-2.5-.9-1.8 1-.5 2.6h-3.4l-.5-2.6-1.8-1-2.5.9-1.7-3 2-1.7v-2.2l-2-1.7 1.7-3 2.5.9 1.8-1z" /></svg>
    </button>
  </nav>
  {peek.card}</>
}

/** The commands hydra takes as messages in a session's own chat. Stop asks once first. */
/** The groups this chat can be moved to, the one it is in marked; null is none. */
export type Move = { to: { id: string | null; label: string; current: boolean }[]; set: (group: string | null) => void }

type Mute = { until: number | null | undefined; /** undefined turns alerts on. */ set: (until: number | null | undefined) => void }

function Menu({ name, command, mute, move }: { name: string; command: (text: string) => void; mute: Mute; move: Move | undefined }) {
  const [state, setState] = useState<'shut' | 'open' | 'stop' | 'move'>('shut')
  const box = useRef<HTMLDivElement>(null)
  // A move no longer offered (groups gone from hydra.toml, a child now) leaves the menu it came from.
  const at = state === 'move' && !move ? 'open' : state
  useEffect(() => {
    if (state === 'shut') return
    const away = (e: Event) => { if (!box.current!.contains(e.target as Node)) setState('shut') }
    const escape = (e: KeyboardEvent) => { if (e.key === 'Escape') { setState('shut'); box.current!.querySelector('button')!.focus() } }
    document.addEventListener('pointerdown', away)
    document.addEventListener('keydown', escape)
    return () => { document.removeEventListener('pointerdown', away); document.removeEventListener('keydown', escape) }
  }, [state])
  const run = (text: string) => { setState('shut'); command(text) }
  return <div class="more" ref={box} onTouchStart={e => { if (state !== 'shut') e.stopPropagation() }}>
    <button class="ico" aria-label="Session menu" aria-expanded={state !== 'shut'} onClick={() => setState(state === 'shut' ? 'open' : 'shut')}>
      <svg width="18" height="18" viewBox="0 0 18 18" aria-hidden="true"><path d="M4 9h.01M9 9h.01M14 9h.01" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" /></svg>
    </button>
    {at === 'open' && <div>
      <button onClick={() => run('handoff')}>Hand off</button>
      <button onClick={() => run('fork')}>Fork</button>
      {mute.until === undefined ? <>
        <button onClick={() => { setState('shut'); mute.set(morning()) }}>Mute alerts until tomorrow</button>
        <button onClick={() => { setState('shut'); mute.set(null) }}>Mute alerts</button>
      </> : <button onClick={() => { setState('shut'); mute.set(undefined) }}>Turn alerts on</button>}
      {move && <button onClick={() => setState('move')}>Move to group</button>}
      <button onClick={() => setState('stop')}>Stop</button>
    </div>}
    {at === 'move' && move && <div role="group" aria-label={`Move ${name} to`}>
      {move.to.map(g => <button key={g.id ?? OTHER_GROUP_ID} aria-current={g.current || undefined} disabled={g.current} onClick={() => { setState('shut'); move.set(g.id) }}>{g.label}</button>)}
      <button onClick={() => setState('open')}>Back</button>
    </div>}
    {/* Cancel is where Stop was, so a double click stops nothing. */}
    {state === 'stop' && <div role="group" aria-label={`Stop ${name}?`}>
      <p class="sm mute">Stop {name}?</p>
      <button onClick={() => run('kill')}>Yes, stop it</button>
      <button onClick={() => setState('open')}>Cancel</button>
    </div>}
  </div>
}

/** How long the step named beside it has run: drawn again each minute, alone. */
function For({ since }: { since: number | undefined }) {
  const [, tick] = useState(0)
  useEffect(() => {
    const again = setInterval(() => tick(n => n + 1), 60_000)
    return () => clearInterval(again)
  }, [])
  return since === undefined ? null : <span class="mute sm">· {ago(new Date(since).toISOString())}</span>
}

export function SessionHeader({ place, name, emoji, title, cur, kin, star, others, open, show, questions, panel, preview, command, mute, move }: {
  /** Absent where the chat has nothing for Preview. */
  preview: { open: boolean; fresh: boolean; toggle: () => void } | undefined
  /** Whose session, where the page shows another hydra: two can both have a main. */
  place: string
  name: string; emoji: string | undefined; title: string; cur: Row | undefined
  kin: (readonly [string, Row])[]
  /** Absent where the chat has no row in the sidebar. */
  star: { on: boolean; toggle: () => void } | undefined
  /** How many other sessions need the operator: the one thing a phone's session screen still says about them. */
  others: number
  open: (row: Row) => void; show: () => void; questions: () => void
  panel: { open: boolean; /** It lies over the chat, so its button reads as closing it. */ covers: boolean; toggle: () => void }
  /** Absent where a command would reach no session, or bring an ended one back. */
  command: ((text: string) => void) | undefined
  mute: Mute
  /** Absent where the chat can't be moved between groups. */
  move: Move | undefined
}) {
  const now = cur?.mark === 'working' && cur.s.progress?.inFlight
  return <header class="bar">
    <MenuButton show={show} asks={others} questions={questions} />
    <div class="ttl">
      {/* A phone hides the line under the title that says who this is, so its emoji leads the title there. */}
      <h1 title={title}>{emoji && <span class="htag" aria-hidden="true">{emoji} </span>}{mute.until !== undefined && <span class="htag"><Muted /> </span>}{place}{title}</h1>
      {/* A phone shows the mark alone: its shape says the state, and the question or the step over the box says it in words. */}
      {cur && <span class="now-at" title={cur.status} data-idle={cur.mark === 'others' && cur.status === 'Idle' ? '' : undefined}><i class="dot" data-s={cur.mark} /><span>{cur.status}</span></span>}
      <div class="kin sm">
        <span class="mute">{cur ? `${cur.s.emoji} ${name}` : name}</span>
        {cur && <PrStates s={cur.s} />}
        {mute.until !== undefined && <><span class="mute">Alerts off{mute.until !== null && ` until ${clock(mute.until)}`}</span><button onClick={() => mute.set(undefined)}>Turn on</button></>}
        {kin.map(([label, r]) => <><span class="mute">{label}</span><button onClick={() => open(r)}>{r.s.emoji} {r.s.name}</button></>)}
      </div>
    </div>
    <div class="hr">
      {cur && now && <div class="next"><span class="step"><span class="mute sm" title={now}>Now: {now}</span><For since={cur.s.progress!.inFlightSeen} /></span></div>}
      {star && <button class="ico star" aria-label="Star: keep at the top" aria-pressed={star.on} title={star.on ? 'Starred: kept at the top' : 'Keep at the top'} onClick={star.toggle}>
        <Star on={star.on} />
      </button>}
      {preview && <button class="ico pvbtn" aria-label="Preview" title="Preview" aria-pressed={preview.open} onClick={preview.toggle}>{EYE}{preview.fresh && <NewMark />}</button>}
      <button class="ico flip" aria-label={panel.open ? 'Close panel' : 'Open panel'} aria-pressed={panel.open} onClick={panel.toggle}>
        <svg width="18" height="18" viewBox="0 0 18 18" aria-hidden="true"><path d={panel.open && panel.covers ? 'M4.5 4.5l9 9M13.5 4.5l-9 9' : 'M2.5 3.5h13v11h-13zM11 3.5v11'} fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" /></svg>
        {/* A phone has no button of Preview's own. */}
        {preview?.fresh && panel.covers && !panel.open && <NewMark />}
      </button>
      {command && <Menu name={name} command={command} mute={mute} move={move} />}
    </div>
  </header>
}
