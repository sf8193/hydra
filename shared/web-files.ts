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

/** What Preview shows of a file: a page in a shut-off frame, a drawing as a picture, words, or a source file's or diagram's own text. */
export type PreviewKind = 'page' | 'drawing' | 'words' | 'source'
/** The extensions coloured as code (web/highlight.tsx), and the language of each. */
const CODE = {
  ts: 'js', tsx: 'js', js: 'js', jsx: 'js', mjs: 'js', cjs: 'js', go: 'go', py: 'python', rs: 'rust', rb: 'ruby', sh: 'shell', bash: 'shell', zsh: 'shell', sql: 'sql',
  css: 'css', scss: 'scss', json: 'json', toml: 'toml', yaml: 'yaml', yml: 'yaml', html: 'markup', htm: 'markup', xml: 'markup', svg: 'markup', plist: 'markup', diff: 'diff', patch: 'diff',
} as const
export type CodeLanguage = (typeof CODE)[keyof typeof CODE]
const extension = (path: string): string | undefined => /\.([a-z]+)$/i.exec(path)?.[1]?.toLowerCase()
export const codeLanguage = (path: string): CodeLanguage | undefined => {
  const ext = extension(path)
  return ext && Object.hasOwn(CODE, ext) ? CODE[ext as keyof typeof CODE] : undefined
}
// A code file is shown as its source; a page and a drawing are shown as what they draw.
const PREVIEWS: Readonly<Record<string, PreviewKind>> = { ...Object.fromEntries(Object.keys(CODE).map(ext => [ext, 'source'])), html: 'page', htm: 'page', svg: 'drawing', md: 'words', mmd: 'source' }
export const previewKind = (path: string): PreviewKind | undefined => {
  const ext = extension(path)
  return ext && Object.hasOwn(PREVIEWS, ext) ? PREVIEWS[ext] : undefined
}

/** Where a page or a drawing is served to be shown. The app may frame this path and nothing else of hydra's (web/build.ts, framePolicy). */
export const PREVIEW_PATH = '/preview/'

/** The thread, message and place of the file such an address names. */
export const previewAt = (path: string): [thread: string, message: string, index: number] | undefined => {
  const [, thread, message, index] = new RegExp(`^${PREVIEW_PATH}([^/]+)/([^/]+)/(\\d+)$`).exec(path) ?? []
  return index === undefined ? undefined : [thread!, message!, Number(index)]
}

/**
 * How one is served: apart from hydra. Its scripts run only where the app asked, in its own frame: the browser says what it is loading for,
 * which no link can set. Undefined for any other file, and in a tab of its own, where the app's policy would not hold it (web/build.ts, framePolicy). No policy
 * stops a running page's WebRTC, so it can send out what it holds itself. `framedBy`: the other hydras' pages that may show it.
 */
export function previewHeaders(req: Request, name: string, framedBy: readonly string[] = []): Record<string, string> | undefined {
  const kind = previewKind(name), loadedFor = req.headers.get('sec-fetch-dest')
  if ((kind !== 'page' && kind !== 'drawing') || loadedFor === 'document') return undefined
  const run = kind === 'page' && loadedFor === 'iframe' && new URL(req.url).searchParams.has('run')
  return {
    'content-type': kind === 'page' ? 'text/html; charset=utf-8' : 'image/svg+xml',
    'content-security-policy': `sandbox${run ? ' allow-scripts' : ''}; default-src 'none'; ${run ? "script-src 'unsafe-inline'; " : ''}style-src 'unsafe-inline'; img-src data:; font-src data:; form-action 'none'; base-uri 'none'; frame-ancestors ${["'self'", ...framedBy].join(' ')}`,
    'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', 'cache-control': 'private, max-age=3600', 'vary': 'sec-fetch-dest',
  }
}
