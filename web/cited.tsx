// A file a session names in chat: which of the names open, and the file as Preview shows it.

import { createContext } from 'preact'
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks'
import { citedIn, type CitedFileResponse, type CitedResponse } from '../shared/cited.js'
import { MAX_DIAGRAM } from '../shared/web-api.js'
import { previewKind } from '../shared/web-files.js'
import { linesOf, MAX_WORDS } from './highlight.js'
import { chatPath, useHydra } from './hydra.js'
import { Text } from './markdown.js'
import { MermaidFile } from './mermaid.js'
import type { Entry } from './store.js'
import { Zoom } from './zoom.js'

/** The names of each message that open, and the way to open one. */
export const Cited = createContext<{ open: CitedResponse['open']; show: (message: string, n: number) => void } | undefined>(undefined)

/**
 * Asked when a message that names a file comes, and again as the chat is re-read while hydra's answer leaves one out: a message reaches the
 * page before the log hydra reads holds it. A name that opens nothing stays plain words.
 */
export function useCited(thread: string, entries: readonly Entry[]): CitedResponse['open'] {
  const hydra = useHydra()
  const [got, setGot] = useState<{ thread: string; open: CitedResponse['open'] }>()
  const naming = entries.flatMap(e => 'from' in e && e.from.who === 'session' && citedIn(e.text).length ? [e.id] : [])
  const unseen = got?.thread !== thread || naming.some(id => !(id in got.open))
  useEffect(() => {
    if (!naming.length || !unseen) return
    let left = false
    hydra.call<CitedResponse>(chatPath(thread, '/cited')).then(r => { if (!left) setGot({ thread, open: r.open }) }, () => {})
    return () => { left = true }
  }, [thread, naming.join(), unseen && entries])
  return got?.thread === thread ? got.open : {}
}

/** Draws a cited SVG snapshot via a blob URL inside Zoom's <img> so scripts/fetches stay off and Rendered matches Source; if opened in a new tab, it inherits web/build.ts's CSP (no scripts, default-src 'none'). */
function SvgPreview({ text, name }: { text: string; name: string }) {
  const [url, setUrl] = useState<string>()
  useEffect(() => {
    const next = URL.createObjectURL(new Blob([text], { type: 'image/svg+xml' }))
    setUrl(next)
    return () => URL.revokeObjectURL(next)
  }, [text])
  return url ? <Zoom src={url} name={name} /> : null
}

/** The file as it is now: rendered by default for unpinned Markdown/SVG/Mermaid, else source scrolled to the named line. */
export function CitedFile({ thread, message, n, close }: { thread: string; message: string; n: number; close: () => void }) {
  const hydra = useHydra()
  const [got, setGot] = useState<CitedFileResponse | { refused: string }>()
  const [mode, setMode] = useState<'source' | 'rendered'>()
  const line = useRef<HTMLSpanElement>(null)
  useEffect(() => {
    let left = false
    hydra.call<CitedFileResponse>(chatPath(thread, `/cited/${encodeURIComponent(message)}/${n}`))
      .then(r => { if (!left) setGot(r) }, e => { if (!left) setGot({ refused: e instanceof Error ? e.message : 'it could not be loaded' }) })
    return () => { left = true }
  }, [thread, message, n])
  const file = got && 'text' in got ? got : undefined
  const kind = file ? previewKind(file.name) : undefined
  const renderable = !!file && ((kind === 'words' && file.text.length <= MAX_WORDS) || (kind === 'diagram' && file.text.length <= MAX_DIAGRAM) || kind === 'drawing')
  const view: 'source' | 'rendered' = !renderable ? 'source' : mode ?? (file?.line !== undefined ? 'source' : 'rendered')
  useLayoutEffect(() => { if (view === 'source') line.current?.scrollIntoView({ block: 'center' }) }, [got, view])
  const lines = useMemo(() => file && view === 'source' ? linesOf(file.text.replace(/\n$/, ''), file.name) : undefined, [file, view])
  return <section class="pv" aria-label="Preview">
    <header class="pvh pvhc">
      <b title={file?.name}>{file?.name ?? 'File'}</b>
      <div class="pva">
        {renderable && <button class="btn" onClick={() => setMode(view === 'rendered' ? 'source' : 'rendered')}>{view === 'rendered' ? 'Source' : 'Rendered'}</button>}
        {/* Only for a file of the hydra this page came from, on its own computer: hydra says so by sending the address. */}
        {file?.cursor && hydra.home && <a class="btn" href={file.cursor}>Open in Cursor</a>}
        <button class="btn" onClick={close}>Close</button>
      </div>
    </header>
    {!got ? <p class="pvs mute" role="status">Loading…</p>
      : 'refused' in got ? <p class="pvs mute" role="status">Not shown: {got.refused}.</p>
      : <>
        <p class="pvs mute sm">As it is now.{lines && got.line !== undefined && got.line > lines.length && ` It has ${lines.length} lines, not ${got.line}.`}</p>
        {lines
          ? <div class="pvc"><pre>{lines.map((l, i) => <span key={i} ref={i + 1 === got.line ? line : undefined} class={i + 1 === got.line ? 'ln at' : 'ln'}><i aria-hidden="true">{i + 1}</i>{l}{'\n'}</span>)}</pre></div>
          : kind === 'drawing'
            ? <SvgPreview text={got.text} name={got.name} />
            : kind === 'diagram'
              ? <MermaidFile text={got.text} name={got.name} />
              : <div class="pvw"><Text text={got.text} diagrams /></div>}
      </>}
  </section>
}
