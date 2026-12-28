// The panel beside a chat: what the session is (Summary) and what its screen shows (Terminal).

import type { ComponentChildren, RefObject } from 'preact'
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks'
import { parsePrUrl } from '../shared/pr-url.js'
import type { KeyName, KeysRequest, PanelResponse, ScreenResponse, TerminalRef } from '../shared/web-api.js'
import { since } from './age.js'
import { ansiRuns } from './ansi.js'
import { noSession, Refused, request, type Url } from './call.js'
import { AT_END_PX } from './chat.js'
import { Copy } from './copy.js'
import { chatPath, useHydra } from './hydra.js'
import { terminalKeys, typed } from './keys.js'
import { usePaper } from './paper.js'
import { useRead } from './read.js'
import { Refs } from './refs.js'
import { NewMark } from './to-preview.js'
import type { Row } from './tree.js'

/** Between one answer and the next ask for the screen. */
const SCREEN_MS = 1000
/** Before the summary is asked for again after it could not be read. */
const RETRY_MS = 3000
/** A screen ask unanswered for this long is given up and made again. */
const SCREEN_TIMEOUT_MS = 15_000
/** A phone types nothing, and answers a menu with these. */
const BUTTONS: [KeyName, string][] = [['Up', '↑'], ['Down', '↓'], ['Enter', 'Enter'], ['Escape', 'Esc']]
/** How many steps show before the rest is asked for. */
const STEPS = 12
const GONE = 'No running session.'
const VIEWS = [['sum', 'Summary'], ['term', 'Terminal']] as const
export type View = typeof VIEWS[number][0]

/** Its caller keys it by thread, so nothing read for one chat is ever drawn in another. */
export function Panel({ thread, name, mark, view, setView, board, kids, open, phone, handOff, preview, box, inert }: {
  box: RefObject<HTMLElement | null>
  /** Shut, and only in the page while it moves. */
  inert: boolean
  /** Where the chat has something for it: its tab, and what it shows. */
  preview: { on: boolean; fresh: boolean; pick: () => void; body: ComponentChildren } | undefined
  /** Absent where a command would reach no session. */
  handOff: (() => void) | undefined
  /** The session's state, whose colour shows through a glass terminal. */
  mark: Row['mark'] | undefined
  /** It lies over the chat: keys are buttons there. */
  phone: boolean
  thread: string; name: string; view: View; setView: (view: View) => void
  /** The board as last read: a new one reads the summary again. */
  board: unknown
  kids: Row[]; open: (row: Row) => void
}) {
  const hydra = useHydra()
  return <aside ref={box} class="work" inert={inert} data-s={mark} aria-label="Panel">
    <div class="ptabs">{VIEWS.map(([id, label]) => <button key={id} class={view === id && !preview?.on ? 'on' : ''} aria-pressed={view === id && !preview?.on} onClick={() => setView(id)}>{label}</button>)}
      {preview && <button class={preview.on ? 'on' : ''} aria-pressed={preview.on} onClick={preview.pick}>Preview{preview.fresh && <NewMark />}</button>}</div>
    {preview?.on ? preview.body : view === 'term'
      ? <Terminal screenAt={hydra.url(chatPath(thread, '/screen'))} keysAt={hydra.url(chatPath(thread, '/keys'))} name={name} phone={phone} />
      : <Summary path={chatPath(thread, '/panel')} name={name} handOff={handOff} board={board} kids={kids} open={open} />}
  </aside>
}

function Summary({ path, name, handOff, board, kids, open }: { path: string; name: string; handOff: (() => void) | undefined; board: unknown; kids: Row[]; open: (row: Row) => void }) {
  const { data: panel, error } = useRead<PanelResponse>(path, { again: board, every: ({ error }) => error && !noSession(error) ? RETRY_MS : undefined })
  return <div class="wgrid">
    {error && <p class="sum mute" role="status">{noSession(error) ? GONE : `Not updating: ${error.message}`}</p>}
    {panel && <>
      <section class="sum">{panel.plan ? <Checklist plan={panel.plan} past={panel.steps} next={panel.next} /> : <Steps steps={panel.steps} next={panel.next} />}<dl>
        <div><dt>Started</dt><dd>{since(panel.startedAt)}</dd></div>
        {panel.model && <div><dt>Model</dt><dd>{panel.model}</dd></div>}
        {panel.memory !== undefined && <Memory percent={panel.memory} name={name} handOff={handOff} />}
      </dl></section>
      <section class="links"><h2>Links</h2>
        {panel.links.length ? <ul>{panel.links.map(l => <li key={l.url}>
          <span class="mute sm">{parsePrUrl(l.url) ? 'PR' : 'Link'}</span>
          {/* Only a web address is followed: a link can come from anywhere a session read it. */}
          <span>{/^https?:/i.test(l.url) ? <a href={l.url} target="_blank" rel="noreferrer noopener">{l.title}</a> : l.title}{l.repo && <span class="mute"> ({l.repo})</span>}</span>
          <span class="mute sm">{l.state}</span>
        </li>)}</ul> : !panel.tickets && !panel.threads && <p class="mute">No links yet.</p>}
        <Refs panel={panel} />
      </section>
    </>}
    {kids.length > 0 && <section class="tile wide">
      <div class="th"><h2>{kids.length > 1 ? 'Its sessions' : 'Its session'}</h2></div>
      <div>{kids.map(r => <button key={r.s.sessionId} class="mate" onClick={() => open(r)}>
        <span class="em" aria-hidden="true">{r.s.emoji}</span><b>{r.s.name}</b><span class="now">{r.s.description}</span>
        <span class="st"><i class="dot" data-s={r.mark} />{r.status}</span>
      </button>)}</div>
    </section>}
  </div>
}

/** From here a session's memory is worth handing off, and from the second it is nearly out. */
const FILLING = 75, FULL = 90

function Memory({ percent, name, handOff }: { percent: number; name: string; handOff: (() => void) | undefined }) {
  const [asked, setAsked] = useState(false)
  const level = percent >= FULL ? 'stuck' : percent >= FILLING ? 'you' : undefined
  return <div><dt>Memory</dt><dd>
    <span class="level">{level && <i class="dot" data-s={level} />}{percent}% used{level && (level === 'stuck' ? ', almost full' : ', getting full')}</span>
    {level && handOff && (asked
      ? <div class="hand" role="group" aria-label={`Hand off ${name}?`}>Hand off {name}?<div><button class="btn" onClick={() => { setAsked(false); handOff() }}>Yes, hand off</button><button class="btn" onClick={() => setAsked(false)}>Cancel</button></div></div>
      : <button class="btn hand" onClick={() => setAsked(true)}>Hand off</button>)}
  </dd></div>
}

/** The session's checklist, over what it has worked on. */
function Checklist({ plan: { steps, count, at }, past, next }: { plan: NonNullable<PanelResponse['plan']>; past: PanelResponse['steps']; next: PanelResponse['next'] }) {
  return <>
    <h2>{count} <span class="mute sm">{since(at)}</span></h2>
    <ol aria-label="Checklist">
      {steps.map(s => <li class={s.state === 'left' ? 'later' : s.state} aria-current={s.state === 'now' ? 'step' : undefined}><span>{s.step}</span><span class="vh">{s.state}</span></li>)}
    </ol>
    {/* Apart from the list, or it reads as one more step; under a finished list only a wait on the operator says anything. */}
    {next && (next.holder === 'you' || steps.some(s => s.state !== 'done')) && <p class="sm">{upper(whose(next.holder))}: {next.text}</p>}
    {/* Under a finished list what it is on now is new work, so it is not folded away. */}
    {past.length > 0 && <details open={steps.every(s => s.state === 'done')}><summary class="sm mute">Earlier</summary><Steps steps={past} /></details>}
  </>
}

/** Who the next step waits on, in words. */
const whose = (holder: NonNullable<PanelResponse['next']>['holder']): string => holder === 'you' ? 'waiting for you' : typeof holder === 'object' ? `waiting for ${holder.external}` : 'next'
const upper = (words: string): string => `${words[0]!.toUpperCase()}${words.slice(1)}`

/** What it has worked on, and what it said comes next. */
function Steps({ steps, next }: Pick<PanelResponse, 'steps' | 'next'>) {
  const [all, setAll] = useState(false)
  const earlier = steps.length - STEPS
  const waits = next?.holder === 'you'
  if (!steps.length && !next) return null
  return <>
    {earlier > 0 && <button class="sm" aria-expanded={all} onClick={() => setAll(!all)}>{all ? `Show the last ${STEPS}` : `${earlier} earlier`}</button>}
    <ol aria-label="What it has worked on">
      {steps.slice(all ? 0 : -STEPS).map(s => {
        // Waiting on the operator, it is not at work on the last one.
        const now = s.now && !waits
        return <li key={`${s.at} ${s.text}`} class={now ? 'now' : 'done'} aria-current={now ? 'step' : undefined}><span>{s.text}</span><span class="mute sm">{since(s.at)}</span></li>
      })}
      {next && <li class={waits ? 'wait' : 'later'}><span>{next.text}</span><span class="mute sm">{whose(next.holder)}</span></li>}
    </ol>
  </>
}

/** The terminal the operator chose in each chat, by its screen's address, while the page is open; '' is the chat's own session. */
const chosen = new Map<Url, string>()

/**
 * The screen, asked for only while it is on screen and the page is visible, and never again before the last answer. What is typed while it
 * has focus, or tapped under it on a phone, goes to the session it shows.
 */
function Terminal({ screenAt, keysAt, name, phone }: { screenAt: Url; keysAt: Url; name: string; phone: boolean }) {
  const [screen, setScreen] = useState<ScreenResponse>()
  const [terminals, setTerminals] = useState<TerminalRef[]>([])
  /** The one shown where it is not the chat's own session. */
  const [pick, setPick] = useState(() => chosen.get(screenAt) ?? '')
  /** Until the first answer, with nothing chosen: a held guest is shown in place of a session that is not. */
  const opening = useRef(!chosen.has(screenAt))
  const show = (id: string) => { setPick(id); setScreen(undefined); setProblem(undefined); setFocused(false); atEnd.current = true }
  const [problem, setProblem] = useState<string>()
  const [focused, setFocused] = useState(false)
  const keys = terminalKeys(keysAt)
  const [lost, setLost] = useState(keys.lost)
  const pre = useRef<HTMLPreElement>(null)
  const atEnd = useRef(true)
  /** Asks for the screen now, or as soon as the ask that is out answers. */
  const soon = useRef(() => {})
  useEffect(() => {
    let closed = false, asking = false, again = false, timer: ReturnType<typeof setTimeout> | undefined
    let asked: AbortController | undefined
    const ask = () => {
      clearTimeout(timer)
      if (closed || asking || document.hidden) return
      asking = true
      // Not AbortSignal.any: an iPhone before iOS 17.4 has none.
      const ctl = asked = new AbortController()
      const late = setTimeout(() => ctl.abort(), SCREEN_TIMEOUT_MS)
      /** Takes the chat's terminals from an answer; true when it opens on a held guest in place of the one answered (`shown`). */
      const listed = (list: TerminalRef[], shown?: string): boolean => {
        setTerminals(list)
        // A choice made among one run's guests does not carry to the next run's.
        if (!list.some(t => t.role === 'guest')) chosen.delete(screenAt)
        const held = opening.current && !list.some(t => t.role === 'owner' && t.blocked) ? list.find(t => t.blocked) : undefined
        opening.current = false
        if (!held || held.id === shown) return false
        show(held.id)
        return true
      }
      request<ScreenResponse>(pick ? `${screenAt}?session=${encodeURIComponent(pick)}` as Url : screenAt, undefined, ctl.signal)
        .then(
          res => {
            if (closed) return
            if (listed(res.terminals ?? [], res.session)) return
            setScreen(res); setProblem(undefined)
          },
          // A session handed off has none for a moment, so it is asked for still. Any other failure keeps the last screen.
          (err: Error) => {
            if (closed) return
            // A guest that ended gives way to the chat's own session.
            if (noSession(err) && pick) { chosen.delete(screenAt); return show('') }
            if (noSession(err)) { setScreen(undefined); setTerminals([]); setFocused(false); atEnd.current = true }
            // A terminal that cannot be read still says which others there are.
            if (err instanceof Refused && err.status === 503 && Array.isArray(err.body?.terminals) && listed(err.body.terminals as TerminalRef[])) return
            setProblem(noSession(err) ? GONE : `Not updating: ${err.message}`)
          })
        .finally(() => {
          clearTimeout(late)
          asking = false
          if (closed) return
          if (again) { again = false; ask() }
          else timer = setTimeout(ask, SCREEN_MS)
        })
    }
    soon.current = () => { if (asking) again = true; else ask() }
    document.addEventListener('visibilitychange', ask)
    ask()
    return () => { closed = true; asked?.abort(); clearTimeout(timer); document.removeEventListener('visibilitychange', ask) }
  }, [screenAt, pick])

  useEffect(() => {
    const told = () => { setLost(keys.lost); soon.current() }
    setLost(keys.lost)
    return keys.watch(told)
  }, [keys])
  // At once, not after the paint: a click made in between would lose the focus it just took.
  useLayoutEffect(() => { pre.current?.blur() }, [screen?.session])

  const toEnd = () => { if (atEnd.current && pre.current) pre.current.scrollTop = pre.current.scrollHeight }
  useLayoutEffect(toEnd, [screen?.text])
  const shown = screen !== undefined
  useEffect(() => {
    if (!shown) return
    // A panel or keyboard that changes size leaves a reader at the bottom there.
    const resized = new ResizeObserver(toEnd)
    resized.observe(pre.current!)
    return () => resized.disconnect()
  }, [shown])
  // The blank rows under a short screen are not its bottom.
  const [box, paper] = usePaper()
  const runs = useMemo(() => paper ? ansiRuns((screen?.text ?? '').trimEnd(), paper) : [], [screen?.text, paper])
  /** The widest line, in characters: page.css sizes the text by it. */
  const cols = useMemo(() => Math.max(1, ...runs.map(r => r.text).join('').split('\n').map(l => l.trimEnd().length)), [runs])
  const typing = focused && !phone
  const on = (t: TerminalRef) => pick ? t.id === pick : screen ? t.id === screen.session : t.role === 'owner'
  // Whose screen it is, which is who the keys go to.
  const shownName = terminals.find(on)?.name ?? name
  return <>
    {/* One not on screen is offered too: main with no terminal of its own still has its guests. */}
    {(terminals.length > 1 || terminals.some(t => !on(t))) && <div class="terms" role="group" aria-label="Terminals">
      {terminals.map(t => <button key={t.id} class="btn" aria-pressed={on(t)} onClick={() => {
        const id = t.role === 'owner' ? '' : t.id
        chosen.set(screenAt, id)
        // The one already shown is only pinned, its screen kept.
        if (on(t)) setPick(id); else show(id)
      }}>{t.emoji} {t.name}{t.blocked && ' '}{t.blocked && <span class="sm mute"><i class="dot" data-s="stuck" />blocked</span>}</button>)}
    </div>}
    <div class="term" ref={box}>
      {screen && <Copy what="the screen's text" text={() => runs.map(r => r.text).join('').split('\n').map(l => l.trimEnd()).join('\n')} />}
      {(shown || !problem) && <div class="sm" role="status">{typing ? `Typing into ${shownName}'s terminal. Shift+Tab leaves.` : `Live view of ${shownName}'s screen.${phone ? '' : ' Click it to type.'}`}</div>}
      {problem && <div class="sm" role="status">{problem}</div>}
      {lost && <div class="sm failed" role="alert">{lost}</div>}
      {screen && <pre class="mono" ref={pre} style={{ '--_cols': cols }} tabIndex={0} aria-label={`${shownName}'s screen`}
        onScroll={e => { const el = e.currentTarget; atEnd.current = el.scrollHeight - el.scrollTop - el.clientHeight < AT_END_PX }}
        onFocus={e => {
          setFocused(true)
          // Text selected elsewhere would take the paste.
          const selected = getSelection()
          if (selected && !e.currentTarget.contains(selected.anchorNode)) selected.removeAllRanges()
        }}
        onBlur={() => setFocused(false)}
        // The click that takes focus does only that: no selection, no scroll. After it, dragging selects as anywhere.
        onMouseDown={e => {
          keys.resume()
          if (phone || document.activeElement === e.currentTarget) return
          e.preventDefault()
          e.currentTarget.focus({ preventScroll: true })
        }}
        onKeyDown={e => {
          // Select all means the terminal here: the whole page selected would take the next paste.
          if ((e.metaKey || e.ctrlKey) && e.key === 'a') { e.preventDefault(); getSelection()?.selectAllChildren(e.currentTarget); return }
          const what = phone ? undefined : typed(e)
          if (!what) return
          e.preventDefault()
          e.stopPropagation()
          keys.press({ session: screen.session, ...what }, 'text' in what)
        }}
        onPaste={e => {
          const text = phone ? '' : e.clipboardData?.getData('text')
          if (!text) return
          e.preventDefault()
          keys.resume()
          keys.press({ session: screen.session, text })
        }}>
        {runs.map(r => <span style={r.look}>{r.text}</span>)}
      </pre>}
    </div>
    {phone && screen && <div class="keys" role="group" aria-label={`Keys for ${shownName}'s terminal`}>
      {BUTTONS.map(([key, label]) => <button key={key} class="btn" aria-label={key} onClick={() => keys.press({ session: screen.session, key }, false, true)}>{label}</button>)}
    </div>}
  </>
}
