import { afterAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { liveSettings, webSettings } from '../../app/web-settings.js'
import { liveDeps, startWebServer } from '../../app/web-server.js'
import { WebGateway } from '../../gateways/web.js'
import { pngWidth, readLook, writeLook } from '../../infra/web-look.js'
import { DEFAULT_WEB_NAME } from '../../shared/constants.js'
import { buildPage, iconFile, manifestOf, withLook } from '../../web/build.js'

const dir = mkdtempSync(join(tmpdir(), 'hydra-look-'))
afterAll(() => rmSync(dir, { recursive: true, force: true }))
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('pixels')])
const PAGE = '<!doctype html><meta name="hydra-page" content="abc123">\n<title>hydra</title><link rel="icon" href="/favicon.png?v=built1n"><link rel="apple-touch-icon" href="/apple-touch-icon.png?v=built1n">'
const PLACES = ['/favicon.png', '/favicon.ico', '/icon.png', '/icon-192.png', '/icon-maskable.png', '/icon-maskable-192.png', '/apple-touch-icon.png']

describe('the name and icon files', () => {
  test('are hydra and the built-in mark until set, and set and cleared one at a time', () => {
    expect(readLook(dir)).toMatchObject({ name: 'hydra', iconVersion: '' })
    expect(readLook(dir).icon()).toBeUndefined()
    expect(writeLook(dir, { name: '  Russell ' })).toBeUndefined()
    expect(writeLook(dir, { icon: PNG })).toBeUndefined()
    expect(readLook(dir).name).toBe('Russell')
    expect(readLook(dir).icon()).toEqual(PNG)
    expect(readLook(dir).iconVersion).not.toBe('')
    expect(writeLook(dir, { name: null })).toBeUndefined()
    expect([readLook(dir).name, readLook(dir).icon()]).toEqual(['hydra', PNG])
    expect(writeLook(dir, { icon: null })).toBeUndefined()
    expect(readLook(dir).icon()).toBeUndefined()
  })

  // Guards: a refused change still writing half of itself, and a file that is not a PNG being served as one.
  test.each([
    ['an empty name', { name: '' }], ['a blank name', { name: '   ' }], ['a line break', { name: 'a\nb' }], ['a long name', { name: 'x'.repeat(31) }],
    ['an icon that is not a PNG', { name: 'Ok', icon: Buffer.from('<svg></svg>') }], ['an icon over the limit', { name: 'Ok', icon: Buffer.concat([PNG, Buffer.alloc(512 * 1024)]) }],
  ])('refuses %s and changes nothing', (_, change) => {
    writeLook(dir, { name: 'Before', icon: PNG })
    expect(writeLook(dir, change)).toBeString()
    expect([readLook(dir).name, readLook(dir).icon()]).toEqual(['Before', PNG])
  })

  // Guards: the name counted in UTF-16 units so a short emoji name is refused, and the size limit off by one.
  test('counts characters, and takes an icon of exactly the limit', () => {
    expect(writeLook(dir, { name: '🏕️'.repeat(15) })).toBeUndefined()
    expect(writeLook(dir, { name: '🏕'.repeat(31) })).toBeString()
    expect(writeLook(dir, { icon: Buffer.concat([PNG, Buffer.alloc(512 * 1024 - PNG.length)]) })).toBeUndefined()
  })

  // Guards: readLook returning no name version, so a name saved again would keep the page's mark.
  test('the name version follows the name file', () => {
    writeLook(dir, { name: 'Russell' })
    const before = readLook(dir).nameVersion
    expect(before).not.toBe('')
    utimesSync(join(dir, 'web-name.txt'), new Date(), new Date(Date.now() + 5000))
    expect(readLook(dir).nameVersion).not.toBe(before)
    writeLook(dir, { name: null })
    expect(readLook(dir).nameVersion).toBe('')
  })

  test('the icon version follows the file', () => {
    writeLook(dir, { icon: PNG })
    const before = readLook(dir).iconVersion
    utimesSync(join(dir, 'web-icon.png'), new Date(), new Date(Date.now() + 5000))
    expect(readLook(dir).iconVersion).not.toBe(before)
  })
})

describe('the page under a name and icon', () => {
  // Guards: the mark missing either half of the look, so an open page would not load again after that change alone.
  test('moves the mark for a new name alone and for a new icon alone', () => {
    const mark = (look: { name: string; iconVersion: string }) => /content="(\w+)">/.exec(withLook(PAGE, look))![1]
    expect(new Set([mark({ name: 'A', iconVersion: '' }), mark({ name: 'B', iconVersion: '' }), mark({ name: 'A', iconVersion: '1' }), mark({ name: 'hydra', iconVersion: '1' })]).size).toBe(4)
    expect(withLook(PAGE, { name: 'hydra', iconVersion: '1' })).toContain('href="/favicon.png?v=1"')
  })

  // Guards: the built page's title drifting from the default name, so the name replace stops matching and a custom name never reaches the tab.
  test('finds the title of the page that is built', async () => {
    expect(await buildPage()).toContain(`<title>${DEFAULT_WEB_NAME}</title>`)
    expect(withLook(await buildPage(), { name: 'Russell', iconVersion: '' })).toContain('<title>Russell</title>')
  })

  // Guards: a name set again after a reset getting the mark it had before, so a tab that already loaded that mark would not load the page again.
  test('moves the mark when the same name is saved again', () => {
    const mark = (nameVersion: string) => /content="(\w+)">/.exec(withLook(PAGE, { name: 'A', iconVersion: '', nameVersion }))![1]
    expect(mark('1')).not.toBe(mark('2'))
  })

  // Guards: the manifest naming 512 px for an icon that was kept smaller.
  test('declares the size of the icon that was kept', () => {
    expect(JSON.parse(manifestOf({ name: 'A', iconVersion: '1', iconSize: 256 })).icons[0].sizes).toBe('256x256')
    expect(pngWidth(Buffer.concat([PNG.subarray(0, 8), Buffer.alloc(8), Buffer.from([0, 0, 1, 0]), Buffer.alloc(4)]))).toBe(256)
    expect([pngWidth(PNG), pngWidth(PNG.subarray(0, 8)), pngWidth(Buffer.concat([PNG.subarray(0, 8), Buffer.alloc(16)]))]).toEqual([512, 512, 512])
  })

  test('is untouched by the defaults', () => {
    expect(withLook(PAGE, { name: 'hydra', iconVersion: '' })).toBe(PAGE)
  })

  // Guards: a browser keeping the last built-in icon after an update, since the address stayed the same; and a name set alone losing the version.
  test('names the built-in icon by its version, in the page and the manifest alike', async () => {
    const page = await buildPage()
    const version = /href="\/favicon\.png\?v=(\w{8})"/.exec(page)![1]
    for (const html of [page, withLook(page, { name: 'Russell', iconVersion: '' })]) for (const link of [`<link rel="icon" href="/favicon.png?v=${version}">`, `<link rel="apple-touch-icon" href="/apple-touch-icon.png?v=${version}">`, `<meta name="hydra-icon" content="/icon-192.png?v=${version}">`]) expect(html).toContain(link)
    expect(manifestOf({ name: 'hydra', iconVersion: '' })).toContain(`/icon.png?v=${version}`)
  })

  // Guards: the manifest offering a picture under a size or a purpose it does not have, so an installed app is blurred or has its heads cut off.
  test('offers the built-in icon at 192 and 512 px, plain and maskable, each a file of that size', () => {
    const { icons, theme_color } = JSON.parse(manifestOf({ name: 'hydra', iconVersion: '' })) as { icons: { src: string; sizes: string; purpose: string }[]; theme_color: string }
    expect(icons.map(i => `${i.sizes} ${i.purpose}`)).toEqual(['192x192 any', '512x512 any', '192x192 maskable', '512x512 maskable'])
    for (const { src, sizes, purpose } of icons) {
      const path = src.split('?')[0]!
      expect([path, pngWidth(readFileSync(iconFile(path)!))]).toEqual([path, Number(sizes.split('x')[0])])
      expect([path, path.includes('maskable')]).toEqual([path, purpose === 'maskable'])
    }
    expect(theme_color).toBe('#14130F')
    // Guards: someone's own pale icon opening on the built-in one's near-black.
    expect(manifestOf({ name: 'hydra', iconVersion: '1', iconSize: 512 })).not.toContain('_color')
  })

  // Guards: a name written into the HTML as markup or as a replacement pattern, and an open page not loading again.
  test('carries the name as text, the icon as a versioned link, and a new mark', () => {
    const html = withLook(PAGE, { name: '<b>$&Rus</b>', iconVersion: '77' })
    expect(html).toContain('<title>&lt;b&gt;$&amp;Rus&lt;/b&gt;</title>')
    expect(html).toContain('<meta name="hydra-name" content="&lt;b&gt;$&amp;Rus&lt;/b&gt;">')
    expect(html).toContain('href="/favicon.png?v=77"')
    expect(html).toContain('href="/apple-touch-icon.png?v=77"')
    expect(/content="(\w+)">/.exec(html)![1]).not.toBe('abc123')
    expect(JSON.parse(manifestOf({ name: 'Russell', iconVersion: '77', iconSize: 512 }))).toMatchObject({ name: 'Russell', short_name: 'Russell', icons: [{ src: '/icon.png?v=77' }] })
  })
})

describe('the settings request', () => {
  const set: unknown[] = []
  const handle = webSettings({}, async () => undefined, { ...liveSettings, setLook: c => void set.push(c) })
  const post = (body: unknown) => handle('POST /api/settings/look', new Request('http://localhost/', { method: 'POST', body: JSON.stringify(body) }), undefined)

  // Guards: a body of the wrong shape reaching the writer, and the icon arriving as text instead of bytes.
  test('takes a name and a base64 PNG, or null for the default, and nothing else', async () => {
    expect((await post({ name: 'Russell', icon: PNG.toString('base64') }))!.status).toBe(200)
    expect((await post({ name: null, icon: null }))!.status).toBe(200)
    expect(set).toEqual([{ name: 'Russell', icon: PNG }, { name: null, icon: null }])
    for (const bad of [{}, { name: 5 }, { icon: 5 }, null]) expect((await post(bad))!.status).toBe(400)
    expect(set).toHaveLength(2)
  })

  test('tells the screen the name and icon version', async () => {
    const res = (await webSettings({}, async () => undefined, { ...liveSettings, look: () => ({ name: 'Russell', nameVersion: '8', iconVersion: '9', icon: () => undefined }) })('GET /api/settings', new Request('http://localhost/'), undefined))!
    expect(((await res.json()) as { look: unknown }).look).toEqual({ name: 'Russell', iconVersion: '9' })
  })

  test('says why a change was refused', async () => {
    const refuse = webSettings({}, async () => undefined, { ...liveSettings, setLook: () => 'too long' })
    const res = (await refuse('POST /api/settings/look', new Request('http://localhost/', { method: 'POST', body: '{"name":"x"}' }), undefined))!
    expect([res.status, await res.json()]).toEqual([422, { error: 'too long' }])
  })
})

describe('what the server answers', () => {
  test('names the page, the manifest, and both icons from what was set, and the built-in ones before', async () => {
    let look = readLook(mkdtempSync(join(dir, 'x-')))
    const web = Object.assign(new WebGateway('/unused'), { operators: () => ['sam'] })
    web.onMessage(async () => {})
    const server = startWebServer(web.page, 0, PAGE, { ...liveDeps, board: async () => ({}) as never, look: () => look })
    try {
      const base = `http://127.0.0.1:${server.port}`
      expect(await (await fetch(`${base}/`)).text()).toContain('<title>hydra</title>')
      expect((await (await fetch(`${base}/favicon.png`)).arrayBuffer()).byteLength).toBeGreaterThan(PNG.length)
      for (const path of PLACES) {
        const res = await fetch(`${base}${path}`)
        expect([path, res.headers.get('content-type'), Buffer.from(await res.arrayBuffer()).equals(readFileSync(iconFile(path)!))]).toEqual([path, 'image/png', true])
      }
      expect(new Set(PLACES.map(iconFile)).size).toBe(PLACES.length - 1)
      const set = mkdtempSync(join(dir, 'y-'))
      writeLook(set, { name: 'Russell', icon: PNG })
      look = readLook(set)
      const html = await (await fetch(`${base}/`)).text()
      expect(html).toContain('<title>Russell</title>')
      // The settings screen is told the same look the page was given.
      expect(((await (await fetch(`${base}/api/settings`)).json()) as { look: { name: string } }).look.name).toBe('Russell')
      // The board names the page it came with: another mark would load the page again at every poll.
      expect((await (await fetch(`${base}/api/board`)).json() as { page: string }).page).toBe(/hydra-page" content="(\w+)"/.exec(html)![1])
      expect((await (await fetch(`${base}/favicon.png`)).headers.get('x-content-type-options'))).toBe('nosniff')
      expect(JSON.parse(await (await fetch(`${base}/manifest.webmanifest`)).text())).toMatchObject({ name: 'Russell', icons: [{ src: `/icon.png?v=${look.iconVersion}` }] })
      for (const path of PLACES) {
        const res = await fetch(`${base}${path}?v=1`)
        expect([res.headers.get('content-type'), Buffer.from(await res.arrayBuffer())]).toEqual(['image/png', PNG])
      }
    } finally { server.stop() }
  })
})

describe('a write that fails', () => {
  // Guards: the request answering 500 with no reason when the state folder cannot be written.
  test('says why instead of throwing', () => {
    expect(writeLook(join(dir, 'no', 'such', 'folder'), { name: 'Russell' })).toMatch(/^could not save it: /)
  })
})
