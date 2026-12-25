// The panel beside a chat: what the session is (Summary) and what its screen shows (Terminal).

import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks'
import { parsePrUrl } from '../shared/pr-url.js'
import type { PanelResponse, ScreenResponse } from '../shared/web-api.js'
import { ago } from './age.js'
import { ansiRuns } from './ansi.js'
import { AT_END_PX } from './chat.js'
import type { Row } from './tree.js'

/** Between one answer and the next ask for the screen. */
const SCREEN_MS = 1000
/** Before the summary is asked for again after it could not be read. */
const RETRY_MS = 3000
/** A screen ask unanswered for this long is given up and made again. */
const SCREEN_TIMEOUT_MS = 15_000
const GONE = 'No running session.'
const VIEWS = [['sum', 'Summary'], ['term', 'Terminal']] as const
export type View = typeof VIEWS[number][0]

/** `noSession`: hydra answered that none runs here. */
type Read = <T>(path: string, body?: undefined, signal?: AbortSignal) => Promise<T>
type NoSession = (err: unknown) => boolean

/** Its caller keys it by thread, so nothing read for one chat is ever drawn in another. */
export function Panel({ thread, name, view, setView, board, kids, open, read, noSession }: {
  thread: string; name: string; view: View; setView: (view: View) => void
  /** The board as last read: a new one reads the summary again. */
  board: unknown
  kids: Row[]; open: (row: Row) => void; read: Read; noSession: NoSession
}) {
  const path = `/api/chats/${encodeURIComponent(thread)}`
  return <aside class="work" aria-label="Panel">
    <div class="ptabs">{VIEWS.map(([id, label]) => <button key={id} class={view === id ? 'on' : ''} aria-pressed={view === id} onClick={() => setView(id)}>{label}</button>)}</div>
    {view === 'term'
      ? <Terminal path={`${path}/screen`} name={name} read={read} noSession={noSession} />
      : <Summary path={`${path}/panel`} board={board} kids={kids} open={open} read={read} noSession={noSession} />}
  </aside>
}

function Summary({ path, board, kids, open, read, noSession }: { path: string; board: unknown; kids: Row[]; open: (row: Row) => void; read: Read; noSession: NoSession }) {
  const [panel, setPanel] = useState<PanelResponse>()
  const [problem, setProblem] = useState<string>()
  useEffect(() => {
    // Only the newest read counts: an older one can answer last.
    let old = false, timer: ReturnType<typeof setTimeout> | undefined
    const ask = () => void read<PanelResponse>(path).then(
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

/** Asks only while it is on screen and the page is visible, and never again before the last answer. */
function Terminal({ path, name, read, noSession }: { path: string; name: string; read: Read; noSession: NoSession }) {
  const [text, setText] = useState<string>()
  const [problem, setProblem] = useState<string>()
  const pre = useRef<HTMLPreElement>(null)
  const atEnd = useRef(true)
  useEffect(() => {
    let closed = false, asking = false, timer: ReturnType<typeof setTimeout> | undefined
    const gone = new AbortController()
    const ask = () => {
      clearTimeout(timer)
      if (closed || asking || document.hidden) return
      asking = true
      read<ScreenResponse>(path, undefined, AbortSignal.any([gone.signal, AbortSignal.timeout(SCREEN_TIMEOUT_MS)]))
        .then(
          res => { if (!closed) { setText(res.text); setProblem(undefined) } },
          // A session handed off has none for a moment, so it is asked for still.
          // Any other failure keeps the last screen.
          (err: Error) => { if (closed) return; if (noSession(err)) setText(undefined); setProblem(noSession(err) ? GONE : `Not updating: ${err.message}`) })
        .finally(() => { asking = false; if (!closed) timer = setTimeout(ask, SCREEN_MS) })
    }
    document.addEventListener('visibilitychange', ask)
    ask()
    return () => { closed = true; gone.abort(); clearTimeout(timer); document.removeEventListener('visibilitychange', ask) }
  }, [path])
  const toEnd = () => { if (atEnd.current && pre.current) pre.current.scrollTop = pre.current.scrollHeight }
  useLayoutEffect(toEnd, [text])
  const shown = text !== undefined
  useEffect(() => {
    if (!shown) return
    // A panel or keyboard that changes size leaves a reader at the bottom there.
    const resized = new ResizeObserver(toEnd)
    resized.observe(pre.current!)
    return () => resized.disconnect()
  }, [shown])
  // The blank rows under a short screen are not its bottom.
  const runs = useMemo(() => ansiRuns((text ?? '').trimEnd()), [text])
  /** The widest line, in characters: page.css sizes the text by it. */
  const cols = useMemo(() => Math.max(1, ...runs.map(r => r.text).join('').split('\n').map(l => l.trimEnd().length)), [runs])
  return <div class="term">
    <div class="sm" role="status">{problem ?? `Live view of ${name}'s screen. Read-only.`}</div>
    {shown && <pre class="mono" ref={pre} style={{ '--_cols': cols }} tabIndex={0} aria-label={`${name}'s screen`}
      onScroll={e => { const el = e.currentTarget; atEnd.current = el.scrollHeight - el.scrollTop - el.clientHeight < AT_END_PX }}>
      {runs.map(r => <span style={r.look}>{r.text}</span>)}
    </pre>}
  </div>
}
