// The page as one HTML file: script, styles and fonts inline, so serving it is one route and it loads nothing from anywhere else.

import { readFileSync, renameSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import { DEFAULT_WEB_NAME } from '../shared/constants.js'
import { BUILT_IN_ICONS, choicePath, DEFAULT_ICON, versioned, type BuiltInIcon } from '../shared/web-look.js'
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

/** Each address an icon is asked for at, and the brand's file made for that place. */
const ICON_FILES: Readonly<Record<string, string>> = {
  // The tab's: the whole mark, larger in its tile than the rest and without the finest lines, to read at 16 px on a light tab and a dark one. Browsers ask for the .ico on their own.
  '/favicon.png': 'tab-icon.png', '/favicon.ico': 'tab-icon.png',
  '/icon.png': 'icon-512.png', '/icon-192.png': 'icon-192.png', '/icon-maskable.png': 'maskable-512.png', '/icon-maskable-192.png': 'maskable-192.png',
  '/apple-touch-icon.png': 'apple-touch-icon.png',
}
const brandFile = (icon: BuiltInIcon, file: string) => join(import.meta.dir, '../brand/icons', icon, 'web', file)
/** A built-in icon's file for an address. Undefined: not an icon's address. */
export const iconFile = (path: string, icon: BuiltInIcon = DEFAULT_ICON): string | undefined => ICON_FILES[path] && brandFile(icon, ICON_FILES[path])
/** The file the settings screen shows a built-in icon as, for its address. */
export const choiceFile = (path: string): string | undefined => { const icon = BUILT_IN_ICONS.find(i => choicePath(i) === path); return icon && brandFile(icon, 'icon-192.png') }

const versions = new Map<BuiltInIcon, string>()
/** Differs for each built-in icon and changes when its files do, so that a browser that kept another asks again. */
function builtInVersion(icon: BuiltInIcon): string {
  const known = versions.get(icon)
  if (known) return known
  const hash = new Bun.CryptoHasher('sha256')
  for (const path of new Set(Object.keys(ICON_FILES).map(p => iconFile(p, icon)))) hash.update(readFileSync(path!))
  const version = hash.digest('hex').slice(0, 8)
  versions.set(icon, version)
  return version
}
/** The icon in use: `builtIn`, or an uploaded one of this `iconVersion`. */
type IconInUse = { iconVersion: string; builtIn: BuiltInIcon | null }
const addressVersion = ({ iconVersion, builtIn }: IconInUse): string => builtIn ? builtInVersion(builtIn) : iconVersion

/** The kit's obsidian, the background of the built-in maskable and Apple icons, so an installed app opens on its icon's colour. An uploaded icon may be any colour, so it names none. */
const TILE = '#14130F'
/** What a browser needs to install the page as an app. `iconSize`: the width of an uploaded icon, which is one picture for every place. */
export function manifestOf({ name, iconSize, ...inUse }: { name: string; iconSize?: number } & IconInUse): string {
  const icon = (path: string, size: number, purpose: 'any' | 'maskable' = 'any') => ({ src: versioned(path, addressVersion(inUse)), sizes: `${size}x${size}`, type: 'image/png', purpose })
  const icons = iconSize ? [icon('/icon.png', iconSize)] : [icon('/icon-192.png', 192), icon('/icon.png', 512), icon('/icon-maskable-192.png', 192, 'maskable'), icon('/icon-maskable.png', 512, 'maskable')]
  return JSON.stringify({ name, short_name: name, start_url: '/', display: 'standalone', ...(!iconSize && { theme_color: TILE, background_color: TILE }), icons })
}

/** Keeps the page for when there is no signal. */
export const WORKER = join(import.meta.dir, 'sw.js')

/** The page under the name and icon set on the settings screen. Its mark changes with them, so an open page loads again. */
export function withLook(html: string, { name, iconVersion, builtIn, nameVersion = '' }: { name: string; nameVersion?: string } & IconInUse): string {
  if (name === DEFAULT_WEB_NAME && builtIn === DEFAULT_ICON && !iconVersion) return html
  const address = addressVersion({ iconVersion, builtIn })
  const mark = new Bun.CryptoHasher('sha256').update(`${name}\n${nameVersion}\n${iconVersion}\n${address}`).digest('hex').slice(0, 8)
  return html.replace(/(<meta name="hydra-page" content="\w+)">/, (_, at) => `${at}${mark}">\n<meta name="hydra-name" content="${Bun.escapeHTML(name)}">`)
    .replace(`<title>${DEFAULT_WEB_NAME}</title>`, () => `<title>${Bun.escapeHTML(name)}</title>`)
    .replaceAll(/(<(?:link rel="(?:icon|apple-touch-icon)" href|meta name="hydra-icon" content)="[^"?]+)\?v=\w+"/g, (_, at) => `${at}?v=${address}"`)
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
  const cachePath = process.env.HYDRA_TEST_PAGE_CACHE
  if (cachePath) {
    try { return readFileSync(cachePath, 'utf8') } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
    }
  }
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
  const mark = new Bun.CryptoHasher('sha256').update(LOOK + script + styles.join() + builtInVersion(DEFAULT_ICON)).digest('hex').slice(0, 16)
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="hydra-page" content="${mark}">
<meta http-equiv="Content-Security-Policy" content="${policy}">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover,interactive-widget=resizes-content">
<title>${DEFAULT_WEB_NAME}</title>
<meta name="hydra-icon" content="${versioned('/icon-192.png', builtInVersion(DEFAULT_ICON))}">
<link rel="manifest" href="/manifest.webmanifest" crossorigin="use-credentials">
<link rel="apple-touch-icon" href="${versioned('/apple-touch-icon.png', builtInVersion(DEFAULT_ICON))}">
<link rel="icon" href="${versioned('/favicon.png', builtInVersion(DEFAULT_ICON))}">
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
  if (cachePath) {
    const tmp = `${cachePath}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`
    try { writeFileSync(tmp, html); renameSync(tmp, cachePath) } catch { rmSync(tmp, { force: true }) }
  }
  return html
}
