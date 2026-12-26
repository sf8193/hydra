// The panel beside a chat: what the session is (Summary) and what its screen shows (Terminal).

import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks'
import { parsePrUrl } from '../shared/pr-url.js'
import { nowMs } from '../shared/clock.js'
import type { KeyName, KeysRequest, PanelResponse, ScreenResponse } from '../shared/web-api.js'
import { ago } from './age.js'
import { ansiRuns } from './ansi.js'
import { call, noSession, Refused } from './call.js'
import { AT_END_PX } from './chat.js'
import { keyQueue, typed } from './keys.js'
import { usePaper } from './paper.js'
import type { Row } from './tree.js'

/** Between one answer and the next ask for the screen. */
const SCREEN_MS = 1000
/** Before the summary is asked for again after it could not be read. */
const RETRY_MS = 3000
/** A screen ask unanswered for this long is given up and made again. */
const SCREEN_TIMEOUT_MS = 15_000
/** Keys unanswered for this long are called unsure. */
const KEYS_TIMEOUT_MS = 15_000
/** After a failure, keys still coming are dropped until this long passes without one: a fast typist has not seen it yet. */
const PAUSE_MS = 1000
/** A phone types nothing, and answers a menu with these. */
const BUTTONS: [KeyName, string][] = [['Up', '↑'], ['Down', '↓'], ['Enter', 'Enter'], ['Escape', 'Esc']]
const GONE = 'No running session.'
const VIEWS = [['sum', 'Summary'], ['term', 'Terminal']] as const
export type View = typeof VIEWS[number][0]

/** Its caller keys it by thread, so nothing read for one chat is ever drawn in another. */
export function Panel({ thread, name, mark, view, setView, board, kids, open, phone }: {
  /** The session's state, whose colour shows through a glass terminal. */
  mark: Row['mark'] | undefined
  /** It lies over the chat: keys are buttons there. */
  phone: boolean
  thread: string; name: string; view: View; setView: (view: View) => void
  /** The board as last read: a new one reads the summary again. */
  board: unknown
  kids: Row[]; open: (row: Row) => void
}) {
  const path = `/api/chats/${encodeURIComponent(thread)}`
  return <aside class="work" data-s={mark} aria-label="Panel">
    <div class="ptabs">{VIEWS.map(([id, label]) => <button key={id} class={view === id ? 'on' : ''} aria-pressed={view === id} onClick={() => setView(id)}>{label}</button>)}</div>
    {view === 'term'
      ? <Terminal path={path} name={name} phone={phone} />
      : <Summary path={`${path}/panel`} board={board} kids={kids} open={open} />}
  </aside>
}

function Summary({ path, board, kids, open }: { path: string; board: unknown; kids: Row[]; open: (row: Row) => void }) {
  const [panel, setPanel] = useState<PanelResponse>()
  const [problem, setProblem] = useState<string>()
  useEffect(() => {
    // Only the newest read counts: an older one can answer last.
    let old = false, timer: ReturnType<typeof setTimeout> | undefined
    const ask = () => void call<PanelResponse>(path).then(
      res => { if (!old) { setPanel(res); setProblem(undefined) } },
      (err: Error) => {
        if (old) return
        if (noSession(err)) setPanel(undefined)
        else timer = setTimeout(ask, RETRY_MS)
        setProblem(noSession(err) ? GONE : `Not updating: ${err.message}`)
      })
    ask()
    return () => { old = true; clearTimeout(timer) }
  }, [path, board])
  return <div class="wgrid">
    {problem && <p class="sum mute" role="status">{problem}</p>}
    {panel && <>
      <section class="sum"><dl>
        <div><dt>Started</dt><dd>{ago(new Date(panel.startedAt).toISOString())} ago</dd></div>
        {panel.memory !== undefined && <div><dt>Memory</dt><dd>{panel.memory}% used</dd></div>}
      </dl></section>
      <section class="links"><h2>Links</h2>
        {panel.links.length ? <ul>{panel.links.map(l => <li key={l.url}>
          <span class="mute sm">{parsePrUrl(l.url) ? 'PR' : 'Link'}</span>
          {/* Only a web address is followed: a link can come from anywhere a session read it. */}
          <span>{/^https?:/i.test(l.url) ? <a href={l.url} target="_blank" rel="noreferrer noopener">{l.title}</a> : l.title}{l.repo && <span class="mute"> ({l.repo})</span>}</span>
          <span class="mute sm">{l.state}</span>
        </li>)}</ul> : <p class="mute">No links yet.</p>}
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

/**
 * The screen, asked for only while it is on screen and the page is visible, and never again before the last answer. While it has focus, what
 * is typed goes to the session it shows.
 */
function Terminal({ path, name, phone }: { path: string; name: string; phone: boolean }) {
  const [screen, setScreen] = useState<ScreenResponse>()
  const [problem, setProblem] = useState<string>()
  const [focused, setFocused] = useState(false)
  /** Why the last keys did not go in; it stays until some do. */
  const [lost, setLost] = useState<string>()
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
      call<ScreenResponse>(`${path}/screen`, undefined, ctl.signal)
        .then(
          res => { if (!closed) { setScreen(res); setProblem(undefined) } },
          // A session handed off has none for a moment, so it is asked for still. Any other failure keeps the last screen.
          (err: Error) => { if (closed) return; if (noSession(err)) { setScreen(undefined); setFocused(false); atEnd.current = true }; setProblem(noSession(err) ? GONE : `Not updating: ${err.message}`) })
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
  }, [path])

  const halted = useRef(false)
  const pressedAt = useRef(0)
  // It goes on sending what was typed after the panel closes; hydra refuses what is for a session no longer there.
  const [push] = useState(() => keyQueue(
    req => {
      const ctl = new AbortController()
      const late = setTimeout(() => ctl.abort(), KEYS_TIMEOUT_MS)
      return call(`${path}/keys`, req, ctl.signal).finally(() => clearTimeout(late))
    },
    () => { setLost(undefined); soon.current() },
    err => {
      halted.current = true
      setLost(err instanceof Refused ? `Not typed: ${err.message}` : 'The keys may not have gone in; look at the screen.')
      soon.current()
    }))
  const press = (what: { text: string } | { key: KeyName }, joins = false) => push({ session: screen!.session, ...what } as KeysRequest, joins)
  // Another session's screen is never typed into by the focus the last one had.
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
  return <>
    <div class="term" ref={box}>
      <div class="sm" role="status">{problem ?? (typing ? `Typing into ${name}'s terminal. Shift+Tab leaves.` : `Live view of ${name}'s screen.${phone ? '' : ' Click it to type.'}`)}</div>
      {lost && <div class="sm failed" role="alert">{lost}</div>}
      {shown && <pre class="mono" ref={pre} style={{ '--_cols': cols }} tabIndex={0} aria-label={`${name}'s screen`}
        onScroll={e => { const el = e.currentTarget; atEnd.current = el.scrollHeight - el.scrollTop - el.clientHeight < AT_END_PX }}
        onFocus={() => setFocused(true)} onBlur={() => setFocused(false)}
        // The click that takes focus does only that: no selection, no scroll. After it, dragging selects as anywhere.
        onMouseDown={e => {
          halted.current = false
          if (phone || document.activeElement === e.currentTarget) return
          e.preventDefault()
          e.currentTarget.focus({ preventScroll: true })
        }}
        onKeyDown={e => {
          const what = phone ? undefined : typed(e)
          if (!what) return
          e.preventDefault()
          e.stopPropagation()
          const paused = nowMs() - pressedAt.current > PAUSE_MS
          pressedAt.current = nowMs()
          if (halted.current && !paused) return
          halted.current = false
          press(what, 'text' in what)
        }}
        onPaste={e => {
          const text = phone ? '' : e.clipboardData?.getData('text')
          if (!text) return
          e.preventDefault()
          halted.current = false
          press({ text })
        }}>
        {runs.map(r => <span style={r.look}>{r.text}</span>)}
      </pre>}
    </div>
    {phone && shown && <div class="keys" role="group" aria-label={`Keys for ${name}'s terminal`}>
      {BUTTONS.map(([key, label]) => <button key={key} class="btn" aria-label={key} onClick={() => press({ key })}>{label}</button>)}
    </div>}
  </>
}
