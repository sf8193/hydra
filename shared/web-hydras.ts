// How a page that shows several hydras tells them apart: in the browser's storage, and in the address of a screen.

/** A hydra's own name for something kept. The page's own hydra (no `origin`) keeps the names from before there were others. */
export const keptAs = (origin: string | undefined, name: string): string => `hydra${origin ? `@${origin}` : ''}.${name}`
/** What was only read from a hydra, any of them: a copy, which can go. */
export const COPIES = /^hydra(@.*)?\.off\./

/** A screen of another hydra, by the name the page calls it. */
export const hashOf = (name: string | undefined, path: string): string => `#${name ? `/at/${encodeURIComponent(name)}` : ''}${path}`

/** The screen that shows a chat. */
export const chatScreen = (thread: string) => `/s/${encodeURIComponent(thread)}`
