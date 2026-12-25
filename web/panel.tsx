// The panel beside a chat: what the session is (Summary) and what its screen shows (Terminal).

import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks'
import type { PanelResponse, ScreenResponse } from '../shared/web-api.js'
import { ago } from './age.js'
import { ansiRuns } from './ansi.js'
import type { Row } from './tree.js'

/** Between one answer and the next ask for the screen. */
const SCREEN_MS = 1000
const GONE = 'No running session.'
const VIEWS = [['sum', 'Summary'], ['term', 'Terminal']] as const
export type View = typeof VIEWS[number][0]

/** `refused`: hydra answered that it will not, which here means no session runs. */
type Read = <T>(path: string) => Promise<T>
type Refusal = (err: unknown) => boolean

/** Its caller keys it by thread, so nothing read for one chat is ever drawn in another. */
export function Panel({ thread, name, view, setView, board, kids, open, read, refused }: {
  thread: string; name: string; view: View; setView: (view: View) => void
  /** The board as last read: a new one reads the summary again. */
  board: unknown
  kids: Row[]; open: (row: Row) => void; read: Read; refused: Refusal
}) {
  const path = `/api/chats/${encodeURIComponent(thread)}`
  return <aside class="work" aria-label="Panel">
    <div class="ptabs">{VIEWS.map(([id, label]) => <button key={id} class={view === id ? 'on' : ''} aria-pressed={view === id} onClick={() => setView(id)}>{label}</button>)}</div>
    {view === 'term'
      ? <Terminal path={`${path}/screen`} name={name} read={read} refused={refused} />
      : <Summary path={`${path}/panel`} board={board} kids={kids} open={open} read={read} refused={refused} />}
  </aside>
}

function Summary({ path, board, kids, open, read, refused }: { path: string; board: unknown; kids: Row[]; open: (row: Row) => void; read: Read; refused: Refusal }) {
  const [panel, setPanel] = useState<PanelResponse>()
  const [problem, setProblem] = useState<string>()
  useEffect(() => {
    // Only the newest read counts: an older one can answer last.
    let old = false
    read<PanelResponse>(path).then(
      res => { if (!old) { setPanel(res); setProblem(undefined) } },
      err => { if (old) return; if (refused(err)) setPanel(undefined); setProblem(refused(err) ? GONE : "Couldn't read the summary.") })
    return () => { old = true }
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
          <span class="mute sm">{/^https?:\/\/github\.com\/[^?#]*\/pull\/\d/.test(l.url) ? 'PR' : 'Link'}</span>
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
function Terminal({ path, name, read, refused }: { path: string; name: string; read: Read; refused: Refusal }) {
  const [text, setText] = useState<string>()
  const [problem, setProblem] = useState<string>()
  const pre = useRef<HTMLPreElement>(null)
  const atEnd = useRef(true)
  useEffect(() => {
    let closed = false, asking = false, timer: ReturnType<typeof setTimeout> | undefined
    const ask = () => {
      clearTimeout(timer)
      if (closed || asking || document.hidden) return
      asking = true
      read<ScreenResponse>(path)
        .then(
          res => { if (!closed) { setText(res.text); setProblem(undefined) } },
          // A session handed off has none for a moment, so it is asked for still.
          err => { if (closed) return; if (refused(err)) setText(undefined); setProblem(refused(err) ? GONE : "Couldn't read the screen.") })
        .finally(() => { asking = false; if (!closed) timer = setTimeout(ask, SCREEN_MS) })
    }
    document.addEventListener('visibilitychange', ask)
    ask()
    return () => { closed = true; clearTimeout(timer); document.removeEventListener('visibilitychange', ask) }
  }, [path])
  useLayoutEffect(() => { if (atEnd.current && pre.current) pre.current.scrollTop = pre.current.scrollHeight }, [text])
  const runs = useMemo(() => ansiRuns(text ?? ''), [text])
  return <div class="term">
    <div class="sm" role="status">{problem ?? `Live view of ${name}'s screen. Read-only.`}</div>
    {text !== undefined && <pre class="mono" ref={pre} tabIndex={0} aria-label={`${name}'s screen`}
      onScroll={e => { const el = e.currentTarget; atEnd.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40 }}>
      {runs.map(r => <span style={r.look}>{r.text}</span>)}
    </pre>}
  </div>
}
