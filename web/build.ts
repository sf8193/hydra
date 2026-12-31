// The page as one HTML file: script, styles and fonts inline, so serving it is one route and it loads nothing from anywhere else.

import { join } from 'path'
import { DEFAULT_WEB_NAME } from '../shared/constants.js'
import { versioned } from '../shared/web-look.js'
import { PREVIEW_PATH } from '../shared/web-files.js'
import { deviceKey } from './stored.js'

/** The look in use: a file in style/themes/. */
const THEME = 'warm'

const FONTS = [
  ['Figtree', 'figtree'], ['Geist Mono', 'geist-mono'], ['Atkinson Hyperlegible Next', 'atkinson-hyperlegible-next'],
  ['Atkinson Hyperlegible Mono', 'atkinson-hyperlegible-mono'], ['Instrument Sans', 'instrument-sans'],
] as const

/** Sets the chosen look (look.tsx) before anything is drawn, and again when another tab changes it. */
const LOOK = `{const look=()=>{try{document.documentElement.dataset.theme=JSON.parse(localStorage.getItem('${deviceKey('look')}'))}catch{}};look();addEventListener('storage',look)}`

const file = (path: string) => Bun.file(join(import.meta.dir, path))

/** The Home Screen: what a phone needs to open the page like an app. */
export const ICON = join(import.meta.dir, 'icon.png')
export const manifestOf = ({ name, iconVersion, iconSize = 512 }: { name: string; iconVersion: string; iconSize?: number }) => JSON.stringify({ name, short_name: name, start_url: '/', display: 'standalone', icons: [{ src: versioned('/icon.png', iconVersion), sizes: `${iconSize}x${iconSize}`, type: 'image/png' }] })
/** The browser tab's: heavier, on its own dark tile, to read at 16 px on a light tab and a dark one. */
export const FAVICON = join(import.meta.dir, 'favicon.png')

/** Keeps the page for when there is no signal. */
export const WORKER = join(import.meta.dir, 'sw.js')

/** The page under the name and icon set on the settings screen. Its mark changes with them, so an open page loads again. */
export function withLook(html: string, { name, iconVersion, nameVersion = '' }: { name: string; iconVersion: string; nameVersion?: string }): string {
  if (name === DEFAULT_WEB_NAME && !iconVersion) return html
  const mark = new Bun.CryptoHasher('sha256').update(`${name}\n${nameVersion}\n${iconVersion}`).digest('hex').slice(0, 8)
  return html.replace(/(<meta name="hydra-page" content="\w+)">/, (_, at) => `${at}${mark}">\n<meta name="hydra-name" content="${Bun.escapeHTML(name)}">`)
    .replace(`<title>${DEFAULT_WEB_NAME}</title>`, () => `<title>${Bun.escapeHTML(name)}</title>`)
    .replace('href="/icon.png"', () => `href="${versioned('/icon.png', iconVersion)}"`).replace('href="/favicon.png"', () => `href="${versioned('/favicon.png', iconVersion)}"`)
}

/** The page of a hydra that also shows others: it is told who they are, and may reach them and no one else. */
export function withHydras(html: string, hydras: Readonly<Record<string, string>>): string {
  const origins = Object.values(hydras)
  if (!origins.length) return html
  const said = JSON.stringify(hydras)
  // Its own mark, so an open page loads again when the list changes.
  return html.replace(/(<meta name="hydra-page" content="\w+)">/, (_, mark) => `${mark}${new Bun.CryptoHasher('sha256').update(said).digest('hex').slice(0, 8)}">\n<meta name="hydra-others" content="${Bun.escapeHTML(said)}">`)
    .replace("img-src 'self'", `img-src 'self' ${origins.join(' ')}`).replace("connect-src 'self'", `connect-src 'self' ${origins.join(' ')}`)
    .replace("frame-src 'self'", `frame-src 'self' ${origins.map(o => o + PREVIEW_PATH).join(' ')}`)
}

/**
 * The page's own header beside the policy in it, which can't name the address it is served from: a frame shows a preview and nothing else,
 * so a shown page that sends its frame on gets nowhere, hydra's own addresses included. And no other site frames the page to steal clicks.
 */
export const framePolicy = (own: string, hydras: Readonly<Record<string, string>> = {}): string =>
  `frame-ancestors 'none'; frame-src ${[own, ...Object.values(hydras)].map(o => o + PREVIEW_PATH).join(' ')}`

export async function buildPage(): Promise<string> {
  const built = await Bun.build({ entrypoints: [join(import.meta.dir, 'main.tsx')], target: 'browser', minify: true, throw: false })
  if (!built.success) throw new Error(`the page did not build: ${built.logs.join('; ')}`)
  // A literal closing tag inside the script would end it early.
  const script = (await built.outputs[0]!.text()).replaceAll('</script', '<\\/script')
  const styles = await Promise.all(['style/contract.css', `style/themes/${THEME}.css`, 'style/components.css', 'style/page.css', 'style/decisions.css', 'style/files.css', 'style/preview.css', 'style/switch.css', 'style/merge.css', 'style/settings.css', 'style/finder.css', 'style/chat.css', 'style/interrupt.css', 'style/small.css', 'style/layout.css'].map(p => file(p).text()))
  const used = styles[1]!
  // Only the fonts the theme names are sent.
  const fonts = await Promise.all(FONTS.filter(([family]) => used.includes(family)).map(async ([family, name]) =>
    `@font-face{font-family:'${family}';font-weight:100 900;font-display:swap;src:url(data:font/woff2;base64,${Buffer.from(await file(`fonts/${name}-latin-wght-normal.woff2`).arrayBuffer()).toString('base64')}) format('woff2')}`))
  const hashOf = (code: string) => `'sha256-${new Bun.CryptoHasher('sha256').update(code).digest('base64')}'`
  // The second guard behind markdown.tsx and cited blob SVGs (web/cited.tsx): only these two scripts run, nothing loads from another origin, and same-origin blob: URLs opened top-level inherit this policy.
  const policy = `default-src 'none'; script-src ${hashOf(script)} ${hashOf(LOOK)}; style-src 'unsafe-inline'; font-src data:; img-src 'self' data: blob:; manifest-src 'self'; worker-src 'self'; connect-src 'self'; frame-src 'self'; base-uri 'none'; form-action 'none'`
  const mark = new Bun.CryptoHasher('sha256').update(LOOK + script + styles.join()).digest('hex').slice(0, 16)
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="hydra-page" content="${mark}">
<meta http-equiv="Content-Security-Policy" content="${policy}">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover,interactive-widget=resizes-content">
<title>${DEFAULT_WEB_NAME}</title>
<link rel="manifest" href="/manifest.webmanifest" crossorigin="use-credentials">
<link rel="apple-touch-icon" href="/icon.png">
<link rel="icon" href="/favicon.png">
<meta name="apple-mobile-web-app-capable" content="yes">
<script>${LOOK}</script>
<style>${fonts.join('')}${styles.join('\n')}</style>
</head>
<body>
<div id="root"></div>
<script type="module">${script}</script>
</body>
</html>
`
}
