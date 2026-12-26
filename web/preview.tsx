// Preview: the pages, plans and drawings a chat's messages carry, shown beside it. On a wide screen it has a column of its own, left of
// the chat; elsewhere it is a view of the panel. What a page holds can come from anywhere, so it is shown shut off (shared/web-files.ts).

import { createContext } from 'preact'
import type { RefObject } from 'preact'
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks'
import { previewKind, PREVIEW_PATH, type PreviewKind } from '../shared/web-files.js'
import { ago } from './age.js'
import { Text } from './chat.js'
import { chatPath, useHydra } from './hydra.js'
import type { Entry } from './store.js'
import { useStored } from './stored.js'
import { Zoom } from './zoom.js'

/** One version of a file: the same name sent again is the next one. */
export type Shown = { key: string; message: string; index: number; name: string; at: string; kind: PreviewKind }

/** Every version of every file a chat has for Preview, the newest first. The operator's own files stay downloads. */
export const previewsIn = (entries: readonly Entry[]): Shown[] => entries.flatMap(e => 'from' in e && e.from.who !== 'operator'
  ? e.files.flatMap((name, index) => { const kind = previewKind(name); return kind ? [{ key: `${e.id}/${index}`, message: e.id, index, name, at: e.at, kind }] : [] }) : []).reverse()

/** The newest version of each, the newest first. */
export const newestOf = (all: readonly Shown[]): Shown[] => all.filter((f, i) => all.findIndex(o => o.name === f.name) === i)

/** The chat's words with their padding (preview.css). They stay in the middle, so Preview has half of what is left. */
const CHAT_PX = 756
/** What Preview needs to be of use: a window of 1728 with the sidebar folded has it, and one of 1920 with it open. */
const PREVIEW_PX = 456
/** The least the chat is squeezed to (preview.css). */
const CHAT_LEAST_PX = 560
/** How much narrower than it came in at the column goes, so that a window being resized does not flicker between the two. */
const SLACK_PX = 40
/** Chats whose choices are kept. */
const KEPT = 200

/** Is there room for the column in a row this wide? `panel`: what a panel dragged by hand takes of it. `was`: the column is there now. */
export const hasRoom = (row: number, panel: number, was: boolean): boolean =>
  row >= CHAT_PX + 2 * PREVIEW_PX - (was ? SLACK_PX : 0) && row - panel >= CHAT_LEAST_PX + PREVIEW_PX - (was ? SLACK_PX : 0)

/** `cols`: what the chat, the panel and Preview share. `panel`: the width it was dragged to, while it is open beside the chat. */
export function usePreview(thread: string, entries: readonly Entry[], cols: RefObject<HTMLElement | null>, panel: number, showPanel: () => void) {
  const hydra = useHydra()
  const [wide, setWide] = useState(false)
  useLayoutEffect(() => {
    const el = cols.current!
    const measure = () => setWide(was => hasRoom(el.clientWidth, panel, was))
    measure()
    const sized = new ResizeObserver(measure)
    sized.observe(el)
    return () => sized.disconnect()
  }, [panel])
  /** By chat: closed by hand, and the newest file seen. */
  const [kept, setKept] = useStored<Record<string, { shut?: boolean; seen?: string }>>(hydra.key('previews'), {}, all => Object.fromEntries(Object.entries(all).slice(-KEPT)), () => localStorage)
  const note = (what: { shut?: boolean; seen?: string }) => setKept(({ [thread]: was, ...rest }) => ({ ...rest, [thread]: { ...was, ...what } }))
  // Each with its chat: this outlives a change of chat. None is kept over a reload, a page's leave to run its scripts least of all.
  const [tab, setTab] = useState<string>()
  const [picked, setPicked] = useState<{ thread: string; name: string; /** Absent: its newest version, whichever that is. */ key?: string }>()
  const [running, setRunning] = useState<string>()

  const all = previewsIn(entries), files = newestOf(all), newest = files[0]
  const pick = picked?.thread === thread ? picked : undefined
  const shown = (pick && all.find(f => pick.key ? f.key === pick.key : f.name === pick.name)) ?? newest
  const place = !newest ? undefined : wide ? kept[thread]?.shut ? undefined : 'column' as const : tab === thread ? 'tab' as const : undefined
  useEffect(() => {
    if (!place || !shown) return
    // Another file sent meanwhile must not take this one's place under the reader.
    if (!pick) setPicked({ thread, name: shown.name })
    if (shown === newest && kept[thread]?.seen !== newest!.key) note({ seen: newest!.key })
  }, [place, shown?.key, newest?.key])

  const open = () => { if (wide) note({ shut: false }); else { setTab(thread); showPanel() } }
  const choose = (f: Shown) => { setRunning(undefined); setPicked({ thread, name: f.name, ...(files.includes(f) ? {} : { key: f.key }) }) }
  return {
    /** Where it shows now. Undefined: nowhere. */
    place, wide, files, shown, choose, open,
    /** A file came that has not been looked at. */
    fresh: !!newest && kept[thread]?.seen !== newest.key,
    close: () => { setRunning(undefined); if (wide) note({ shut: true }); else setTab(undefined) },
    /** Another view of the panel was picked. */
    leaveTab: () => setTab(undefined),
    /** Shows a message's file, as tapped in the chat. */
    show: (message: string, index: number) => { const f = all.find(f => f.message === message && f.index === index); if (f) { choose(f); open() } },
    running: !!shown && running === `${thread} ${shown.key}`,
    run: () => setRunning(`${thread} ${shown!.key}`),
  }
}

/** Opens a file of the chat on screen in Preview. */
export const OpenPreview = createContext<((message: string, index: number) => void) | undefined>(undefined)

const icon = (d: string) => <svg width="18" height="18" viewBox="0 0 18 18" aria-hidden="true"><path d={d} fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" /></svg>
export const EYE = icon('M1.8 9S4.300 4.200 9 4.200 16.200 9 16.200 9 13.700 13.800 9 13.800 1.800 9 1.800 9zM9 11.200a2.200 2.200 0 1 0 0-4.400 2.200 2.200 0 0 0 0 4.400z')
const FULL = icon('M3 7V3h4M11 3h4v4M15 11v4h-4M7 15H3v-4'), SAVE = icon('M9 3v8M5.500 8L9 11.500 12.500 8M3.500 14.500h11'), CLOSE = icon('M4.500 4.500l9 9M13.500 4.500l-9 9')

export function Preview({ thread, preview: { files, shown, choose, running, run, close, place } }: { thread: string; preview: ReturnType<typeof usePreview> }) {
  const [full, setFull] = useState(false)
  const box = useRef<HTMLDialogElement>(null), hydra = useHydra()
  useLayoutEffect(() => { if (full) box.current!.showModal() }, [full])
  if (!shown) return null
  const at = hydra.url(chatPath(thread, `/files/${encodeURIComponent(shown.message)}/${shown.index}`))
  const listed = files.includes(shown) ? files : [shown, ...files]
  const body = <Body key={shown.key} thread={thread} file={shown} at={at} running={running} run={run} />
  return <section class={place === 'column' ? 'pv pcol' : 'pv'} aria-label="Preview">
    <header class="pvh">
      <select aria-label="File shown" value={shown.key} onChange={e => choose(listed.find(f => f.key === e.currentTarget.value)!)}>{listed.map(f =>
        <option key={f.key} value={f.key}>{f.name} · {ago(f.at)}{files.includes(f) ? '' : ', older'}</option>)}</select>
      <button class="ico" aria-label="Full screen" title="Full screen" onClick={() => setFull(true)}>{FULL}</button>
      <a class="ico" href={at} download={shown.name} target={hydra.home ? undefined : '_blank'} aria-label={`Download ${shown.name}`} title="Download">{SAVE}</a>
      {place === 'column' && <button class="ico" aria-label="Close Preview" title="Close Preview" onClick={close}>{CLOSE}</button>}
    </header>
    {/* One of it at a time: a page would run twice. */}
    {full ? <dialog ref={box} class="large pv" aria-label={shown.name} onClose={() => setFull(false)} onKeyDown={e => { if (e.key === 'Escape') e.stopPropagation() }} onTouchStart={e => e.stopPropagation()}>
      <header class="pvh"><b>{shown.name}</b><button class="btn" autofocus onClick={() => box.current!.close()}>Close</button></header>{body}
    </dialog> : body}
  </section>
}

/** Past this a file is not drawn as words, in characters: the page would stall. */
const MAX_WORDS = 400_000

function Body({ thread, file, at, running, run }: { thread: string; file: Shown; at: string; running: boolean; run: () => void }) {
  const hydra = useHydra()
  const [text, setText] = useState<string>(), [gone, setGone] = useState(false)
  useEffect(() => {
    let left = false
    const read = () => fetch(at).then(r => r.ok ? r.text() : Promise.reject(new Error(`${r.status}`))).then(t => { if (!left) { setText(t); setGone(false) } }, () => { if (!left) setGone(true) })
    void read()
    addEventListener('online', read)
    return () => { left = true; removeEventListener('online', read) }
  }, [at])
  if (gone && text === undefined) return <p class="pvs mute" role="status">{file.name} couldn't be loaded.</p>
  if (text === undefined) return <p class="pvs mute" role="status">Loading…</p>
  const served = hydra.url(`${PREVIEW_PATH}${encodeURIComponent(thread)}/${encodeURIComponent(file.message)}/${file.index}`)
  if (file.kind === 'drawing') return <Zoom src={served} name={file.name} />
  if (file.kind === 'page') return <>
    {/* Shut off twice, here and by how it is served: a link in the page to its own running address runs nothing. */}
    <iframe key={String(running)} sandbox={running ? 'allow-scripts' : ''} src={running ? `${served}?run` : served} title={file.name} />
    {!running && /<script|\son\w+\s*=/i.test(text) && <div class="pvn sm"><span class="mute">Its scripts are off.</span><button onClick={run}>Run them</button></div>}
  </>
  if (text.length > MAX_WORDS) return <p class="pvs mute">{file.name} is too long to show here. Download it to read it.</p>
  return <div class="pvw">{file.kind === 'words' ? <Text text={text} /> : <pre>{text}</pre>}</div>
}
