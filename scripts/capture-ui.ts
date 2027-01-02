// Captures phone/desktop dark/light PNG screenshots of web screens via scripts/web-fake.ts and scripts/web-browser.ts.
// Usage: bun scripts/capture-ui.ts <outDir> [routes...]   (default routes: home chat turn fleet decisions settings)
import { mkdirSync, writeFileSync } from 'fs'
import { join, resolve } from 'path'
import { findChrome, openBrowserPage, UI_VIEWPORTS } from './web-browser.js'
import { startFake, UI_SCREENS } from './web-fake.js'

const [outArg, ...routeArgs] = process.argv.slice(2)
if (!outArg) { console.error('usage: bun scripts/capture-ui.ts <outDir> [routes...]'); process.exit(2) }
const byName = new Map(UI_SCREENS.map(s => [s.name, s]))
const requested = routeArgs.length ? routeArgs : UI_SCREENS.map(s => s.name)
const screens = requested.map(name => {
  const screen = byName.get(name as typeof UI_SCREENS[number]['name'])
  if (!screen) { console.error(`unknown route "${name}". expected: ${UI_SCREENS.map(s => s.name).join(', ')}`); process.exit(2) }
  return screen
})
const chrome = findChrome()
if (!chrome) { console.error('no Chrome found: set CHROME'); process.exit(1) }

const outDir = resolve(outArg)
mkdirSync(outDir, { recursive: true })
const fake = await startFake(0)
// What the boards of a day hold: a merge to choose, a card, an item to do, and one to answer.
for (const what of ['merge', 'ask?id=pixel&text=Paste%20the%20API%20key&key=Key', 'ask?id=lead&text=Ship%20the%20smaller%20size%20today%3F&card&since=-5']) await fetch(`${fake.url}/_fake/${what}`, { method: 'POST' })
let page: Awaited<ReturnType<typeof openBrowserPage>> | undefined
try {
  page = await openBrowserPage({ chrome })
  await page.cdp('Page.navigate', { url: `${fake.url}/${screens[0]!.hash}` })
  await page.until(`location.href.startsWith(${JSON.stringify(fake.url)}) && document.readyState === 'complete'`, 10_000)
  for (const vp of UI_VIEWPORTS) {
    await page.cdp('Emulation.setDeviceMetricsOverride', { width: vp.width, height: vp.height, deviceScaleFactor: vp.deviceScaleFactor, mobile: vp.mobile })
    for (const mode of ['dark', 'light'] as const) {
      await page.cdp('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: mode }, { name: 'prefers-reduced-motion', value: 'reduce' }] })
      for (const screen of screens) {
        await page.js(`location.hash = ${JSON.stringify(screen.hash)}`)
        await page.until(screen.ready)
        await page.js(`document.fonts.ready`)
        await page.frames(4)
        const shot = await page.cdp('Page.captureScreenshot', { format: 'png' })
        const dest = join(outDir, `${screen.name}-${vp.name}-${mode}.png`)
        writeFileSync(dest, Buffer.from(shot.data as string, 'base64'))
        console.log(dest)
      }
    }
  }
} finally {
  await page?.close()
  fake.stop()
}
