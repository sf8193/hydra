// What the page and the server both know of a chat's files.

/** The only kinds shown in the page. Everything else is a download, whatever it says it is. */
const IMAGES: Readonly<Record<string, string>> = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp' }
export const imageType = (path: string): string | undefined => {
  const ext = /\.([a-z]+)$/i.exec(path)?.[1]?.toLowerCase()
  return ext && Object.hasOwn(IMAGES, ext) ? IMAGES[ext] : undefined
}

export const MAX_FILES = 10
/** Where a file for a session not started yet is sent, in a chat's place. */
export const NEW_CHAT = 'new'

/** What Preview shows of a file: a page in a shut-off frame, a drawing as a picture, words, or a diagram's source as it is. */
export type PreviewKind = 'page' | 'drawing' | 'words' | 'source'
const PREVIEWS: Readonly<Record<string, PreviewKind>> = { html: 'page', htm: 'page', svg: 'drawing', md: 'words', mmd: 'source' }
export const previewKind = (path: string): PreviewKind | undefined => {
  const ext = /\.([a-z]+)$/i.exec(path)?.[1]?.toLowerCase()
  return ext && Object.hasOwn(PREVIEWS, ext) ? PREVIEWS[ext] : undefined
}

/** Where a page or a drawing is served to be shown. The app may frame this path and nothing else of hydra's (web/build.ts, framePolicy). */
export const PREVIEW_PATH = '/preview/'

/**
 * How one is served: apart from hydra, whoever opens the address. `run`: its scripts may run, which only the operator asks for. No policy
 * stops their WebRTC, so they can send out what the page itself holds. `framedBy`: the other hydras' pages that may show it.
 */
export const previewHeaders = (kind: 'page' | 'drawing', run: boolean, framedBy: readonly string[] = []): Record<string, string> => ({
  'content-type': kind === 'page' ? 'text/html; charset=utf-8' : 'image/svg+xml',
  'content-security-policy': `sandbox${run && kind === 'page' ? ' allow-scripts' : ''}; default-src 'none'; ${run && kind === 'page' ? "script-src 'unsafe-inline'; " : ''}style-src 'unsafe-inline'; img-src data:; font-src data:; form-action 'none'; base-uri 'none'; frame-ancestors ${["'self'", ...framedBy].join(' ')}`,
  'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', 'cache-control': 'private, max-age=3600',
})
