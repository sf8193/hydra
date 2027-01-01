import { afterAll, describe, expect, test } from 'bun:test'
import { readFileSync } from 'fs'
import { findChrome, openBrowserPage } from '../../scripts/web-browser.js'
import { startFake } from '../../scripts/web-fake.js'
import { buildPage, iconFile, withLook } from '../build.js'

const chrome = findChrome()
/** Two pictures that can be told apart by their width. */
const UPLOADS = { first: readFileSync(iconFile('/apple-touch-icon.png')!), second: readFileSync(iconFile('/icon.png')!) }

describe.if(!!chrome)('the icon beside the name, with hydra down', () => {
  const stops: (() => unknown)[] = []
  afterAll(async () => { for (const stop of [...stops].reverse()) await stop() })

  /** A hydra that wears an icon and can go down and come back at one address: the fake one behind it answers the rest. */
  async function wearing() {
    const fake = await startFake(0), html = await buildPage()
    let upload: keyof typeof UPLOADS | undefined, port = 0
    const up = () => {
      const server = Bun.serve({ port, hostname: '127.0.0.1', idleTimeout: 0, fetch: async req => {
        const { pathname, search } = new URL(req.url)
        if (pathname === '/') return new Response(withLook(html, { name: 'hydra', iconVersion: upload ?? '', builtIn: upload ? null : 'minimal' }), { headers: { 'content-type': 'text/html; charset=utf-8' } })
        if (pathname === '/icon-192.png') return new Response(upload ? new Uint8Array(UPLOADS[upload]) : Bun.file(iconFile(pathname)!), { headers: { 'content-type': 'image/png' } })
        return fetch(`${fake.url}${pathname}${search}`, { method: req.method, headers: { 'content-type': req.headers.get('content-type') ?? '' }, body: req.body })
      } })
      port = server.port!
      return () => server.stop(true)
    }
    let down = up()
    const page = await openBrowserPage({ chrome: chrome! })
    // A phone draws no icon there.
    await page.cdp('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false })
    stops.push(() => down(), () => fake.stop(), () => page.close())
    const open = async () => { await page.cdp('Page.navigate', { url: 'about:blank' }); await page.cdp('Page.navigate', { url: `http://127.0.0.1:${port}/#/home` }) }
    const width = (px: number) => page.until(`document.querySelector('.brand img')?.complete && document.querySelector('.brand img').naturalWidth === ${px}`, 10_000)
    const kept = (count: number, named: string) => page.until(`caches.open('hydra-page').then(c => c.keys()).then(all => all.map(r => new URL(r.url)).filter(u => u.pathname === '/icon-192.png')).then(all => all.length === ${count} && all[0].search.includes(${JSON.stringify(named)}))`, 10_000)
    return { open, width, kept, wear: (now: typeof upload) => { upload = now }, down: () => down(), up: () => { down = up() } }
  }

  // Guards: a broken picture in the sidebar when the app opens while hydra is down, still broken once it is back.
  test('stays, built in or uploaded, and a changed one takes its place', async () => {
    const h = await wearing()
    // Opened once: the worker that comes with that first page keeps the icon too.
    await h.open()
    await h.width(192)
    await h.kept(1, 'v=')
    h.down()
    await h.open()
    await h.width(192)
    h.up()
    h.wear('first')
    await h.open()
    await h.kept(1, 'v=first')
    h.down()
    await h.open()
    await h.width(180)
    h.up()
    h.wear('second')
    await h.open()
    await h.kept(1, 'v=second')
    h.down()
    await h.open()
    await h.width(512)
  }, 60_000)
})
