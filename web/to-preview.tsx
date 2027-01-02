// What leads to Preview from the rest of the page: its icon, the mark for something new, and the way to open a file there.

import { createContext } from 'preact'
import type { ChatMessage } from '../shared/chat-entry.js'
import { previewKind, type PreviewKind } from '../shared/web-files.js'

export const icon = (d: string) => <svg width="18" height="18" viewBox="0 0 18 18" aria-hidden="true"><path d={d} fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" /></svg>
export const FULL = icon('M3 7V3h4M11 3h4v4M15 11v4h-4M7 15H3v-4')
export const EYE = icon('M1.8 9S4.300 4.200 9 4.200 16.200 9 16.200 9 13.700 13.800 9 13.800 1.800 9 1.800 9zM9 11.200a2.200 2.200 0 1 0 0-4.400 2.200 2.200 0 0 0 0 4.400z')

/** What Preview shows of a message's file. The operator's own stay downloads. */
export const kindIn = (m: ChatMessage, name: string): PreviewKind | undefined => m.from.who === 'operator' ? undefined : previewKind(name)

/** On what leads there, while a file has not been looked at. */
export const NewMark = () => <span class="newmark" role="img" aria-label=", something new" />

/** Opens a message's file in Preview. */
export const OpenPreview = createContext<((message: string, index: number) => void) | undefined>(undefined)
