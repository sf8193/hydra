// Files in a chat: the ones a message carries, and the ones waiting to go with the next.

import { touch } from './keyboard.js'
import { useContext, useEffect, useRef, useState } from 'preact/hooks'
import type { ChatMessage } from '../shared/chat-entry.js'
import type { UploadResponse } from '../shared/web-api.js'
import { MAX_ATTACHMENT_BYTES } from '../shared/constants.js'
import { imageType, MAX_FILES, previewKind } from '../shared/web-files.js'
import { useFlash } from './copy.js'
import { useHydra } from './hydra.js'
import type { Key } from './stored.js'
import { OpenPreview } from './to-preview.js'

/** A picture opens large, what Preview can show opens there, and any other file downloads. No picture drags: the chat would take its own back as a new file. */
export function Files({ thread, message }: { thread: string; message: ChatMessage }) {
  const [large, setLarge] = useState<number>()
  /** The ones that did not load: no signal, from before hydra kept files, or past its history. */
  const [gone, setGone] = useState<ReadonlySet<number>>(new Set())
  useEffect(() => { const again = () => setGone(new Set()); addEventListener('online', again); return () => removeEventListener('online', again) }, [])
  const hydra = useHydra(), opens = useContext(OpenPreview), preview = message.from.who === 'operator' ? undefined : opens
  const url = (i: number) => hydra.url(`/api/chats/${encodeURIComponent(thread)}/files/${encodeURIComponent(message.id)}/${i}`)
  if (!message.files.length) return null
  const pictures = message.files.flatMap((f, i) => imageType(f) && !gone.has(i) ? [i] : [])
  const step = (by: number) => setLarge(was => pictures[(pictures.indexOf(was!) + by + pictures.length) % pictures.length])
  return <div class="files">
    {message.files.map((f, i) => gone.has(i) ? <div key={i} class="file mute">{f} couldn't be loaded</div>
      : imageType(f) ? <button key={i} class="pic" aria-label={`Open ${f}`} onClick={() => setLarge(i)}><img draggable={false} src={url(i)} crossOrigin="anonymous" alt={f} onError={() => setGone(was => new Set(was).add(i))} /></button>
      : preview && previewKind(f) ? <button key={i} class="file" title="Show it beside the chat" onClick={() => preview(message.id, i)}><b>{f}</b><span class="mute sm">Preview</span></button>
      : <a key={i} class="file" href={url(i)} download={f} target={hydra.home ? undefined : '_blank'}><b>{f}</b>{/\.hei[cf]$/i.test(f) && <span class="mute">HEIC photo, can't be shown here</span>}</a>)}
    {large !== undefined && <Large src={url(large)} name={message.files[large]!} step={pictures.length > 1 ? step : undefined} close={() => setLarge(undefined)} />}
  </div>
}

function Large({ src, name, step, close }: { src: string; name: string; step?: (by: number) => void; close: () => void }) {
  const box = useRef<HTMLDialogElement>(null)
  useEffect(() => box.current!.showModal(), [])
  /** Where one finger went down. */
  const from = useRef<Touch | undefined>(undefined)
  const shut = () => box.current!.close()
  return <dialog ref={box} class="large" aria-label={name} onClose={close}
    onClick={e => { if (!(e.target as Element).closest('button')) shut() }}
    onKeyDown={e => { const by = e.key === 'ArrowLeft' ? -1 : e.key === 'ArrowRight' ? 1 : 0; if (by) step?.(by) }}
    onTouchStart={e => { e.stopPropagation() /* or the side panel behind takes the swipe */; from.current = e.touches.length === 1 ? e.touches[0] : undefined }}
    onTouchEnd={e => {
      const down = from.current, up = e.changedTouches[0]!
      // A finger on a zoomed picture is moving around it.
      if (!down || (visualViewport?.scale ?? 1) > 1) return
      const by = up.clientX - down.clientX
      if (Math.abs(by) > 50 && Math.abs(by) > Math.abs(up.clientY - down.clientY)) step?.(by < 0 ? 1 : -1)
    }}
    // No file lands on a picture: it would be attached out of sight.
    onDragOver={e => { e.preventDefault(); e.stopPropagation(); e.dataTransfer!.dropEffect = 'none' }}>
    <img draggable={false} src={src} crossOrigin="anonymous" alt={name} />
    <div class="acts">
      {/* Fetched, since a browser ignores `download` on another hydra's address and would only open it. */}
      <Act label="Download" run={() => picture(src).then(blob => save(blob, name))} />
      {/* Safari allows a write only straight from the tap, so it gets the promise of the picture. */}
      {copies && <Act label="Copy image" done="Copied" run={() => navigator.clipboard.write([new ClipboardItem({ 'image/png': png(src) })])} />}
      <button class="btn" autofocus onClick={shut}>Close</button>
    </div>
    {step && <><button class="btn prev" aria-label="Previous picture" onClick={() => step(-1)}>‹</button><button class="btn next" aria-label="Next picture" onClick={() => step(1)}>›</button></>}
  </dialog>
}

const picture = (src: string) => fetch(src).then(r => r.ok ? r.blob() : Promise.reject(new Error(`${r.status}`)))

function save(blob: Blob, name: string) {
  const a = Object.assign(document.createElement('a'), { href: URL.createObjectURL(blob), download: name })
  a.click()
  // Not at once: some browsers read it after the click returns.
  setTimeout(() => URL.revokeObjectURL(a.href), 60_000)
}

const copies = !!(globalThis.ClipboardItem && globalThis.navigator?.clipboard?.write)

/** A clipboard takes pictures only as PNG. */
async function png(src: string): Promise<Blob> {
  const blob = await picture(src)
  if (blob.type === 'image/png') return blob
  const bitmap = await createImageBitmap(blob)
  const canvas = Object.assign(document.createElement('canvas'), { width: bitmap.width, height: bitmap.height })
  canvas.getContext('2d')!.drawImage(bitmap, 0, 0)
  return new Promise((done, failed) => canvas.toBlob(b => b ? done(b) : failed(new Error('not drawn')), 'image/png'))
}

/** A button that says for a moment what came of it. */
function Act({ label, done, run }: { label: string; done?: string; run: () => Promise<unknown> }) {
  const [said, say] = useFlash<string>()
  return <>
    <button class="btn" aria-label={label} onClick={() => { say(undefined); void run().then(() => say(done), () => say("Didn't work")) }}>{said ?? label}</button>
    <span class="vh" role="status">{said}</span>
  </>
}

export type Held = { key: number; name: string; preview?: string; /** Once hydra has it. */ id?: string; error?: string; /** Sends it once more. Absent where that can't help. */ again?: () => void }
/** By hydra and chat, so going to another and back keeps them. */
const waiting = new Map<Key, Held[]>()
/** The chat on screen's, to draw it again: an upload can end after leaving a chat and coming back. */
const redraws = new Map<Key, () => void>()
let made = 0

/** The files to go with a chat's next message: each is sent to hydra as soon as it is picked. */
export function useHeld(thread: string) {
  const [, drawn] = useState(0)
  const hydra = useHydra(), chat = hydra.key(`files.${thread}`)
  const held = waiting.get(chat) ?? []
  useEffect(() => { redraws.set(chat, () => drawn(n => n + 1)); return () => { redraws.delete(chat) } }, [])
  const set = (next: (was: Held[]) => Held[]) => { waiting.set(chat, next(waiting.get(chat) ?? [])); redraws.get(chat)?.() }
  const forget = (gone: Held[]) => { for (const h of gone) if (h.preview) URL.revokeObjectURL(h.preview) }
  const upload = (file: File) => {
    const key = ++made
    const error = (waiting.get(chat) ?? []).filter(h => !h.error || h.again).length >= MAX_FILES ? `only ${MAX_FILES} files fit in one message` : file.size > MAX_ATTACHMENT_BYTES ? 'larger than 25 MB' : undefined
    set(was => [...was, { key, name: file.name, error, ...(imageType(file.name) && { preview: URL.createObjectURL(file) }) }])
    if (error) return
    const done = (what: Partial<Held>) => set(was => was.map(h => h.key === key ? { ...h, ...what } : h))
    const send = () => {
      done({ error: undefined, again: undefined })
      hydra.call<UploadResponse>(`/api/chats/${encodeURIComponent(thread)}/files?name=${encodeURIComponent(file.name)}`, file)
        .then(({ id }) => done({ id }), (err: Error) => done({ error: err.message, again: send }))
    }
    send()
  }
  return {
    held,
    /** Some are still on their way, or did not get there. */
    unready: held.some(h => !h.id),
    add: (files: Iterable<File>) => { for (const f of files) upload(f) },
    drop: (h: Held) => { forget([h]); set(was => was.filter(x => x.key !== h.key)) },
    clear: () => { forget(held); set(() => []) },
  }
}

/** A file dropped anywhere on what this is spread on is added, and `over` while one is held there. */
export function useDrop(add: (files: Iterable<File>) => void) {
  const [over, setOver] = useState(false)
  /** Files, and not over a session's answer box, which takes none. */
  const takes = (e: DragEvent) => dragsFiles(e) && !(e.target as Element).closest?.('.peek')
  return {
    over,
    on: {
      onDragOver: (e: DragEvent) => setOver(takes(e)),
      onDragLeave: (e: DragEvent) => { if (!(e.currentTarget as Node).contains(e.relatedTarget as Node | null)) setOver(false) },
      onDrop: (e: DragEvent) => { setOver(false); if (takes(e)) add(e.dataTransfer!.files) },
    },
  }
}

export function HeldFiles({ held, drop }: { held: Held[]; drop: (h: Held) => void }) {
  return held.length ? <div class="files held">{held.map(h => <div key={h.key} class="file">
    {h.preview && <img draggable={false} src={h.preview} alt="" />}
    <span><b>{h.name}</b> <span class="mute" role="status">{h.error ? `Not attached: ${h.error}` : h.id ? '' : 'Attaching…'}</span></span>
    {h.again && <button class="btn" onClick={h.again}>Try again</button>}
    <button aria-label={`Remove ${h.name}`} onClick={() => drop(h)}>×</button>
  </div>)}</div> : null
}

/**
 * An iPhone gives a photo as JPEG only when the types asked for name some pictures and not all of them; otherwise it can be HEIC, which
 * only Safari shows. The last type is any file at all there. A desk's chooser would grey out most files by this list, so it gets none.
 */
const IPHONE = 'image/jpeg,image/png,image/gif,image/webp,video/mp4,video/quicktime,application/octet-stream'
const accept = globalThis.CSS?.supports('-webkit-touch-callout', 'none') ? IPHONE : undefined

export function Attach({ add }: { add: (files: Iterable<File>) => void }) {
  // A phone's keyboard steps between fields with its arrows: the hidden file field is left out of them, and the paperclip itself takes the
  // Tab key in its place.
  const finger = touch()
  return <label class="clip" tabIndex={finger ? 0 : undefined} onKeyDown={e => { if (finger && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); e.currentTarget.querySelector('input')!.click() } }}><input type="file" multiple accept={accept} aria-label="Attach files" tabIndex={finger ? -1 : undefined} onChange={e => { add([...e.currentTarget.files ?? []]); e.currentTarget.value = '' }} />
    {finger && <span class="vh">Attach files</span>}
    <svg width="18" height="18" viewBox="0 0 18 18" aria-hidden="true"><path d="M9 3.5v11M3.5 9h11" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" /></svg></label>
}

/** Copied cells and text come styled, and with a picture of themselves: then the words are what was meant. A copied file comes with its name as plain text. */
export function takePasted(e: ClipboardEvent, add: (files: Iterable<File>) => void) {
  const data = e.clipboardData
  const files = data?.getData('text/plain') && data.getData('text/html') ? [] : [...data?.files ?? []]
  if (files.length) { e.preventDefault(); add(files) }
}
export const dragsFiles = (e: DragEvent) => !!e.dataTransfer?.types.includes('Files')
// A file dropped beside a chat would replace the page with itself.
for (const type of ['dragover', 'drop'] as const) globalThis.document?.addEventListener(type, e => { if (dragsFiles(e)) e.preventDefault() })
