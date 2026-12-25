// The page as one HTML file: script, styles and fonts inline, so serving it is one route and it loads nothing from anywhere else.

import { join } from 'path'

/** The look in use: a file in style/themes/. */
const THEME = 'tuned'

const FONTS = [
  ['Figtree', 'figtree'], ['Geist Mono', 'geist-mono'], ['Atkinson Hyperlegible Next', 'atkinson-hyperlegible-next'],
  ['Atkinson Hyperlegible Mono', 'atkinson-hyperlegible-mono'], ['Instrument Sans', 'instrument-sans'],
] as const

const file = (path: string) => Bun.file(join(import.meta.dir, path))

export async function buildPage(): Promise<string> {
  const built = await Bun.build({ entrypoints: [join(import.meta.dir, 'main.tsx')], target: 'browser', minify: true, throw: false })
  if (!built.success) throw new Error(`the page did not build: ${built.logs.join('; ')}`)
  // A literal closing tag inside the script would end it early.
  const script = (await built.outputs[0]!.text()).replaceAll('</script', '<\\/script')
  const styles = await Promise.all(['style/contract.css', `style/themes/${THEME}.css`, 'style/components.css', 'style/page.css', 'style/layout.css'].map(p => file(p).text()))
  const used = styles[1]!
  // Only the fonts the theme names are sent.
  const fonts = await Promise.all(FONTS.filter(([family]) => used.includes(family)).map(async ([family, name]) =>
    `@font-face{font-family:'${family}';font-weight:100 900;font-display:swap;src:url(data:font/woff2;base64,${Buffer.from(await file(`fonts/${name}-latin-wght-normal.woff2`).arrayBuffer()).toString('base64')}) format('woff2')}`))
  const hash = new Bun.CryptoHasher('sha256').update(script).digest('base64')
  // The second guard behind markdown.tsx: only this script runs, and nothing is loaded from another origin.
  const policy = `default-src 'none'; script-src 'sha256-${hash}'; style-src 'unsafe-inline'; font-src data:; img-src data:; connect-src 'self'; base-uri 'none'; form-action 'none'`
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${policy}">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover,interactive-widget=resizes-content">
<title>hydra</title>
<style>${fonts.join('')}${styles.join('\n')}</style>
</head>
<body>
<div id="root"></div>
<script type="module">${script}</script>
</body>
</html>
`
}
