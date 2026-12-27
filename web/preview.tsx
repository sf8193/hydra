// Preview: the pages, plans, drawings and code a chat's messages carry, shown in the panel beside it. What a page holds can come from
// anywhere, so it is shown shut off (shared/web-files.ts).

import type { ComponentChildren, RefObject } from 'preact'
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks'
import type { ChatMessage } from '../shared/chat-entry.js'
import { PREVIEW_PATH, type PreviewKind } from '../shared/web-files.js'
import { ago } from './age.js'
import { CitedFile } from './cited.js'
import { Text } from './chat.js'
import { linesOf, MAX_WORDS } from './highlight.js'
import { filePath, useHydra } from './hydra.js'
import type { Entry } from './store.js'
import { useStored } from './stored.js'
import { icon, kindIn } from './to-preview.js'
import { Zoom } from './zoom.js'

/** One version of a file: the same name sent again is the next one. */
export type Shown = { key: string; message: string; index: number; name: string; at: string; kind: PreviewKind }

/** Every version of every file a chat has for Preview, the newest first. */
export const previewsIn = (entries: readonly Entry[]): Shown[] => entries.flatMap(e => 'from' in e
  ? e.files.flatMap((name, index) => { const kind = kindIn(e, name); return kind ? [{ key: `${e.id}/${index}`, message: e.id, index, name, at: e.at, kind }] : [] }) : []).reverse()

/** The newest version of each, the newest first. */
export const newestOf = (all: readonly Shown[]): Shown[] => all.filter((f, i) => all.findIndex(o => o.name === f.name) === i)

/** A row this wide has the chat's words in full and most of what Preview starts at beside them (preview.css), so it may open by itself. */
const ROOM_PX = 1440
/** Chats whose choices are kept. */
const KEPT = 200

/** What the reader is in the middle of, which Preview must not take the place of. */
const busy = () => !!document.activeElement?.closest('.term') || !!getSelection()?.toString()

/** `row`: what the chat and the panel share. `phone`: whether the panel shows, where it lies over the chat, and what opens it; undefined beside one. */
export function usePreview(thread: string, entries: readonly Entry[], row: RefObject<HTMLElement | null>, phone: { open: boolean; show: () => void; hide: () => void } | undefined) {
  const hydra = useHydra()
  /** By chat: shut by hand, and the newest file seen. */
  const [kept, setKept] = useStored<Record<string, { shut?: boolean; seen?: string }>>(hydra.key('previews'), {}, all => Object.fromEntries(Object.entries(all).slice(-KEPT)), () => localStorage)
  const note = (what: { shut?: boolean; seen?: string }) => setKept(({ [thread]: was, ...rest }) => ({ ...rest, [thread]: { ...was, ...what } }))
  // Each with its chat, since this outlives a change of chat.
  const [on, setOn] = useState<string>()
  const [picked, setPicked] = useState<{ thread: string; name: string; /** Absent: its newest version, whichever that is. */ key?: string }>()

  /** A file a session named, which lies over the chat's own files until closed or one of those is picked. */
  const [named, setNamed] = useState<{ thread: string; message: string; n: number }>()
  const cited = named?.thread === thread ? named : undefined

  const all = previewsIn(entries), files = newestOf(all), newest = files[0]
  const pick = picked?.thread === thread ? picked : undefined
  const shown = (pick && all.find(f => pick.key ? f.key === pick.key : f.name === pick.name)) ?? newest
  /** It is what the panel shows, whether or not the panel is out. */
  const there = !!(newest || cited) && on === thread
  const open = there && phone?.open !== false
  // Opened by a file, never by the window growing: that would take the panel from under the reader.
  useLayoutEffect(() => {
    if (newest && on !== thread && !phone && !kept[thread]?.shut && row.current!.clientWidth >= ROOM_PX && !busy()) setOn(thread)
  }, [thread, newest?.key])
  useEffect(() => {
    if (!open || !newest) return
    // Another file sent meanwhile must not take this one's place under the reader.
    setPicked(was => was?.thread === thread ? was : { thread, name: shown!.name })
    if (shown === newest && kept[thread]?.seen !== newest!.key) note({ seen: newest!.key })
  }, [open, shown?.key, newest?.key])

  const leave = () => { if (on === thread) { note({ shut: true }); setOn(undefined); setPicked(undefined); setNamed(undefined) } }
  // Over the chat, Escape shuts the panel (session.tsx), and this with it. Heard first, since shutting takes this away; a dialog's is its own.
  useLayoutEffect(() => {
    if (!phone || !open) return
    const escape = (e: KeyboardEvent) => { if (e.key === 'Escape' && !document.querySelector('dialog[open]')) leave() }
    document.addEventListener('keydown', escape, true)
    return () => document.removeEventListener('keydown', escape, true)
  }, [!phone, open])

  const choose = (f: Shown) => { setNamed(undefined); setPicked({ thread, name: f.name, ...(files.includes(f) ? {} : { key: f.key }) }) }
  const show = () => { note({ shut: false }); setOn(thread); phone?.show() }
  const showNamed = (message: string, n: number) => { setNamed({ thread, message, n }); show() }
  return {
    files, shown, choose, there, open, show, cited, showNamed,
    /** Back to the chat's own files, or shut where it has none. */
    closeNamed: () => { setNamed(undefined); if (!newest) { setOn(undefined); phone?.hide() } },
    /** Shut, or left for another view: in this chat it opens by itself no more. */
    leave,
    /** A file came that has not been looked at. */
    fresh: !!newest && kept[thread]?.seen !== newest.key,
    /** A message's file, as tapped in the chat. */
    showFile: (message: string, index: number) => { const f = all.find(f => f.message === message && f.index === index); if (f) { choose(f); show() } },
  }
}

const FULL = icon('M3 7V3h4M11 3h4v4M15 11v4h-4M7 15H3v-4'), SAVE = icon('M9 3v8M5.500 8L9 11.500 12.500 8M3.500 14.500h11')

export function Preview({ thread, preview }: { thread: string; preview: ReturnType<typeof usePreview> }) {
  const { files, shown, choose, cited, closeNamed } = preview
  const [full, setFull] = useState(false)
  /** The version whose scripts were asked for, until another is shown. */
  const [ran, setRan] = useState<string>()
  useLayoutEffect(() => setRan(undefined), [shown?.key])
  const hydra = useHydra()
  if (cited) return <CitedFile key={`${cited.message}/${cited.n}`} thread={thread} message={cited.message} n={cited.n} close={closeNamed} />
  if (!shown) return null
  const at = hydra.url(filePath(thread, shown.message, shown.index))
  const listed = files.includes(shown) ? files : [shown, ...files]
  const body = <Body key={shown.key} thread={thread} file={shown} at={at} running={ran === shown.key} run={() => setRan(shown.key)} />
  return <section class="pv" aria-label="Preview">
    <header class="pvh">
      <select aria-label="File shown" value={shown.key} onChange={e => choose(listed.find(f => f.key === e.currentTarget.value)!)}>{listed.map(f =>
        <option key={f.key} value={f.key}>{f.name} · {ago(f.at)}{files.includes(f) ? '' : ', older'}</option>)}</select>
      <button class="ico" aria-label="Full screen" title="Full screen" onClick={() => setFull(true)}>{FULL}</button>
      <Save at={at} name={shown.name} />
    </header>
    {/* One of it at a time: a page would run twice. */}
    {full ? <Full name={shown.name} close={() => setFull(false)}>{body}</Full> : body}
  </section>
}

function Save({ at, name }: { at: string; name: string }) {
  return <a class="ico" href={at} download={name} target={useHydra().home ? undefined : '_blank'} aria-label={`Download ${name}`} title="Download">{SAVE}</a>
}

/** A file over the whole screen. Its Escape and its touches stay here, or what is behind takes them. */
function Full({ name, close, actions, children }: { name: string; close: () => void; actions?: ComponentChildren; children: ComponentChildren }) {
  const box = useRef<HTMLDialogElement>(null)
  useLayoutEffect(() => box.current!.showModal(), [])
  return <dialog ref={box} class="large pv" aria-label={name} onClose={close} onKeyDown={e => { if (e.key === 'Escape') e.stopPropagation() }} onTouchStart={e => e.stopPropagation()}>
    <header class="pvh"><b>{name}</b>{actions}<button class="btn" autofocus onClick={() => box.current!.close()}>Close</button></header>{children}
  </dialog>
}

/** One file of a message, where there is no panel to show it in. Only for a file Preview can show (kindIn). */
export function Over({ thread, message, index, close }: { thread: string; message: ChatMessage; index: number; close: () => void }) {
  const [running, setRunning] = useState(false)
  const name = message.files[index]!, at = useHydra().url(filePath(thread, message.id, index))
  return <Full name={name} close={close} actions={<Save at={at} name={name} />}>
    <Body thread={thread} file={{ message: message.id, index, name, kind: kindIn(message, name)! }} at={at} running={running} run={() => setRunning(true)} />
  </Full>
}

function Body({ thread, file, at, running, run }: { thread: string; file: Pick<Shown, 'message' | 'index' | 'name' | 'kind'>; at: string; running: boolean; run: () => void }) {
  const hydra = useHydra()
  const [text, setText] = useState<string>(), [gone, setGone] = useState(false)
  useEffect(() => {
    let left = false
    const read = () => fetch(at).then(r => r.ok ? r.text() : Promise.reject(new Error(`${r.status}`))).then(t => { if (!left) { setText(t); setGone(false) } }, () => { if (!left) setGone(true) })
    void read()
    addEventListener('online', read)
    return () => { left = true; removeEventListener('online', read) }
  }, [at])
  const code = useMemo(() => file.kind === 'source' && text !== undefined && linesOf(text, file.name).flatMap((line, i) => i ? ['\n', ...line] : line), [text])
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
  return <div class="pvw">{file.kind === 'words' ? <Text text={text} /> : <pre>{code}</pre>}</div>
}
