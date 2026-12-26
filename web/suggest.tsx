// What the message box offers as it is typed: hydra's commands after a `/` that starts the message, session names after an `@`.

import { useState } from 'preact/hooks'
import { chatCommands } from '../shared/chat-help.js'

const COMMANDS = chatCommands()

type Choice = { label: string; about: string; /** The draft once chosen. */ draft: string }

export function choicesFor(draft: string, names: readonly string[]): Choice[] {
  // One word and nothing after it: a path has a second slash, and a command already written has a space.
  const command = /^\/([a-z-]*)$/i.exec(draft)
  if (command) return COMMANDS.filter(c => c.word.startsWith(command[1]!.toLowerCase())).map(c => ({ label: c.syntax, about: c.about.replace(/`/g, ''), draft: `${c.word} ` }))
  const at = /(^|\s)@([\w-]*)$/.exec(draft)
  if (!at) return []
  const before = draft.slice(0, draft.length - at[2]!.length)
  return names.filter(n => n.startsWith(at[2]!.toLowerCase()) && n !== at[2]).map(n => ({ label: `@${n}`, about: '', draft: `${before}${n} ` }))
}

/** `key` takes what the list uses and says so. Nothing is chosen until an arrow is pressed, so Enter still sends what was typed. */
export function useSuggest(draft: string, setDraft: (text: string) => void, names: readonly string[]) {
  const [at, setAt] = useState<{ draft: string; row: number }>()
  const [shut, setShut] = useState<string>()
  const choices = shut === draft ? [] : choicesFor(draft, names)
  // Typed further, or typed again, nothing is chosen.
  if (at && at.draft !== draft) setAt(undefined)
  const row = at?.draft === draft ? at.row : -1
  const pick = (c: Choice) => setDraft(c.draft)
  const key = (e: KeyboardEvent): boolean => {
    if (!choices.length || e.isComposing) return false
    const step = e.key === 'ArrowDown' ? 1 : e.key === 'ArrowUp' ? -1 : 0
    const chosen = choices[row] ?? (e.key === 'Tab' && !e.shiftKey ? choices[0] : undefined)
    if (step) setAt({ draft, row: row < 0 && step < 0 ? choices.length - 1 : (row + step + choices.length) % choices.length })
    else if (e.key === 'Escape') setShut(draft)
    else if (chosen && (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey))) pick(chosen)
    else return false
    e.preventDefault()
    e.stopPropagation()
    return true
  }
  const list = choices.length > 0 && <div class="suggest" role="listbox" aria-label={draft.startsWith('/') ? 'Commands' : 'Sessions'}>
    {choices.map((c, i) => <button key={c.label} role="option" aria-selected={i === row} ref={i === row ? el => el?.scrollIntoView({ block: 'nearest' }) : undefined}
      // Not to take the focus, or a phone's keyboard would close.
      onMouseDown={e => e.preventDefault()} onClick={() => pick(c)}><b>{c.label}</b> <span class="mute sm">{c.about}</span></button>)}
  </div>
  return { key, list }
}

/** `/` and `@` a tap away while writing on a phone (chat.css). A command must start the message, so `/` is there only while it is empty. */
export function Quick({ draft, setDraft, box }: { draft: string; setDraft: (text: string) => void; box: { current: HTMLTextAreaElement | null } }) {
  const put = (mark: '/' | '@') => {
    const el = box.current!
    const gap = mark === '@' && /\S$/.test(el.value.slice(0, el.selectionStart)) ? ' ' : ''
    el.setRangeText(gap + mark, el.selectionStart, el.selectionEnd, 'end')
    setDraft(el.value)
  }
  const key = (mark: '/' | '@', label: string) => <button type="button" class="qk" aria-label={label}
    // Not to take the focus, or the keyboard would close.
    onMouseDown={e => e.preventDefault()} onClick={() => put(mark)}>{mark}</button>
  return <span class="quick">{!draft && key('/', 'Commands')}{key('@', 'Name a session')}</span>
}
