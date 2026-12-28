// Shared Chrome + fake-server harness for the split web/__tests__/browser-*.test.ts files.
// Each file calling describeBrowser() spawns its own headless Chrome, profile dir, and fake server on a random port.
import { afterAll, afterEach, beforeAll, describe, expect } from 'bun:test'
import { existsSync, mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { startFake } from '../../scripts/web-fake.js'

const chrome = [process.env.CHROME, '/usr/bin/google-chrome', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'].find(p => p && existsSync(p))
// CI's runner has Chrome, so there its absence is a failure; a machine without it skips.
if (!chrome && process.env.CI) throw new Error('no Chrome found: set CHROME')

/**
 * `unpaced`: frames drawn as soon as asked for, not at a screen's rate, so every touch Chrome answers is that much sooner. Opt-in: specs
 * written for a screen's pace fail under it.
 */
export function describeBrowser(name: string, register: (h: BrowserHarness) => void, { unpaced = false } = {}): void {
  describe.skipIf(!chrome)(name, () => {
    const profile = mkdtempSync(join(tmpdir(), 'hydra-page-'))
    let fake: Awaited<ReturnType<typeof startFake>>
    let browser: Bun.Subprocess<'ignore', 'ignore', 'pipe'>
    let socket: WebSocket
    let calls = 0
    const waiting = new Map<number, (result: any) => void>()
    const thrown: string[] = []
    const cdp = (method: string, params: object = {}) => new Promise<any>(done => { waiting.set(++calls, done); socket.send(JSON.stringify({ id: calls, method, params })) })
    const js = async (expression: string) => (await cdp('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }))?.result?.value
    /** Waits for the page to reach a state; the failure names it. */
    const until = async (expression: string) => {
      for (let waited = 0; waited < 8000; waited += 50) { if (await js(expression)) return; await Bun.sleep(50) }
      throw new Error(`never true: ${expression}`)
    }
    /** Waits for a fake-server condition (a request reaching a recorded list); the failure names it. */
    const waitFor = async (ready: () => boolean, what: string, timeoutMs = 8000) => {
      for (let waited = 0; waited < timeoutMs; waited += 20) { if (ready()) return; await Bun.sleep(20) }
      throw new Error(`never true: ${what}`)
    }
    /** Waits out `n` drawn frames: what an event already handled changes (state, layout, a new width) is on the page by then. */
    const frames = (n = 2) => js(`new Promise(done => { let n = ${n}; const step = () => n-- ? requestAnimationFrame(step) : done(1); step() })`)
    /**
     * One finger from `from` to `to`, by Chrome's own touch input. Sent without waiting on each other, which would cost a frame or more
     * apiece: Chrome keeps their order, and may join the moves into the last one, as it does for a quick finger.
     */
    const flick = (from: readonly [number, number], to: readonly [number, number]) => Promise.all([
      cdp('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: from[0], y: from[1] }] }),
      ...[1, 2].map(i => cdp('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: from[0] + (to[0] - from[0]) * i / 2, y: from[1] + (to[1] - from[1]) * i / 2 }] })),
      cdp('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] }),
    ])
    /** From the next page load, the page's timeouts and intervals of exactly these lengths (ms) run sooner: `{ 2000: 300 }`. Returns the undo. */
    const hurry = async (timeouts: Record<number, number>, intervals: Record<number, number> = {}) => {
      const { identifier } = await cdp('Page.addScriptToEvaluateOnNewDocument', { source: `for (const [name, waits] of ${JSON.stringify([['setTimeout', timeouts], ['setInterval', intervals]])}) { const real = window[name].bind(window); window[name] = (f, ms, ...rest) => real(f, waits[ms] ?? ms, ...rest) }` })
      return () => cdp('Page.removeScriptToEvaluateOnNewDocument', { identifier })
    }
    const log = `document.querySelector('.msgs')`
    const mine = (text: string) => `[...document.querySelectorAll('.m.mine')].filter(e => e.textContent.includes(${JSON.stringify(text)})).length`
    const send = async (text: string) => {
      await js(`document.querySelector('textarea').focus()`)
      await cdp('Input.insertText', { text })
      const enter = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 }
      await cdp('Input.dispatchKeyEvent', { type: 'keyDown', text: '\r', ...enter })
      await cdp('Input.dispatchKeyEvent', { type: 'keyUp', ...enter })
    }
    const click = (selector: string, text = '') => js(`[...document.querySelectorAll(${JSON.stringify(selector)})].find(e => e.textContent.includes(${JSON.stringify(text)})).focus(); [...document.querySelectorAll(${JSON.stringify(selector)})].find(e => e.textContent.includes(${JSON.stringify(text)})).click()`)
    const press = async (key: string, code: number) => {
      const k = { key, code: key, windowsVirtualKeyCode: code }
      await cdp('Input.dispatchKeyEvent', { type: 'keyDown', ...(key === 'Enter' && { text: '\r' }), ...k })
      await cdp('Input.dispatchKeyEvent', { type: 'keyUp', ...k })
    }
    const say = (text: string) => make(`reply?text=${encodeURIComponent(text)}`)
    const make = (what: string) => fetch(`${fake.url}/_fake/${what}`, { method: 'POST' })
    const open = async () => {
      await cdp('Page.navigate', { url: `${fake.url}/#/s/web-otter` })
      await until(`${log}?.querySelectorAll('.m').length > 10`)
    }
    const show = (n: string) => js(`document.querySelector('[aria-label="Show details for ${n}"]')?.click()`)
    const type = async (selector: string, text: string) => {
      await js(`(() => { const i = document.querySelector(${JSON.stringify(selector)}); i.focus(); i.select() })()`)
      await cdp('Input.insertText', { text })
    }
    const fresh = async (hash: string) => {
      await js(`sessionStorage.clear(); ['hydra.outbox', 'hydra.off.board', 'hydra.off.chats'].forEach(k => localStorage.removeItem(k))`)
      await cdp('Page.navigate', { url: `${fake.url}/?${Math.random()}${hash}` })
    }
    const hide = (hidden: boolean) => js(`Object.defineProperty(document, 'hidden', { configurable: true, get: () => ${hidden} }); document.dispatchEvent(new Event('visibilitychange'))`)
    const asked = (what: string) => fake.reads.filter(p => p.endsWith(what)).length
    const panel = `document.querySelector('.work')`
    const term = `document.querySelector('.term pre')`
    const chat = async (n: string) => {
      await js(`location.hash = '#/s/web-${n}'`)
      await until(`document.querySelector('.msgs')?.getAttribute('aria-label') === 'Messages with ${n}'`)
    }
    const size = (width: number, mobile = false) => cdp('Emulation.setDeviceMetricsOverride', { width, height: 700, deviceScaleFactor: 1, mobile })
    const wide = (selector: string) => js(`Math.round(document.querySelector('${selector}').getBoundingClientRect().width)`) as Promise<number>
    /** Waits until `selector` is rendered with non-zero size and holds the same position across two animation frames. */
    const settledRect = async (selector: string): Promise<{ x: number; y: number; width: number; height: number; right: number; bottom: number }> => {
      const rect = await js(`new Promise(done => {
        const deadline = performance.now() + 8000
        let prev = ''
        const step = () => {
          const el = document.querySelector(${JSON.stringify(selector)})
          if (el) {
            const r = el.getBoundingClientRect()
            const key = r.width > 0 && r.height > 0 ? [r.x, r.y, r.width, r.height].map(Math.round).join(',') : ''
            if (key && key === prev) return done({ x: r.x, y: r.y, width: r.width, height: r.height, right: r.right, bottom: r.bottom })
            prev = key
          } else prev = ''
          if (performance.now() > deadline) return done(null)
          requestAnimationFrame(step)
        }
        requestAnimationFrame(step)
      })`)
      if (!rect) throw new Error(`never settled: ${selector}`)
      return rect
    }
    /** Presses on the line and lets go at `x`, which may be off the window. */
    const dragTo = async (x: number) => {
      const r = await settledRect('.divide')
      const at = { x: r.x, y: r.y + r.height / 2 }
      const mouse = (type: string, to: number) => cdp('Input.dispatchMouseEvent', { type, x: to, y: at.y, button: 'left', buttons: 1, clickCount: 1 })
      await mouse('mousePressed', at.x)
      // In steps, as a hand moves: one jump selects nothing even where a drag would.
      for (let i = 1; i <= 8; i++) await mouse('mouseMoved', at.x + (x - at.x) * i / 8)
      await mouse('mouseReleased', x)
    }
    const reopen = async (width: number) => {
      await size(width)
      await cdp('Page.navigate', { url: 'about:blank' })
      await open()
      await until(`!!${panel}`)
    }
    const hit = async (key: string, modifiers = 0) => {
      const k = { key, modifiers, windowsVirtualKeyCode: ({ Enter: 13, Tab: 9, ArrowDown: 40, Escape: 27 } as Record<string, number>)[key] ?? key.toUpperCase().charCodeAt(0) }
      await cdp('Input.dispatchKeyEvent', { type: 'keyDown', ...(key.length === 1 && !modifiers && { text: key }), ...k })
      await cdp('Input.dispatchKeyEvent', { type: 'keyUp', ...k })
    }
    const clickIn = async (selector: string) => {
      const r = await settledRect(selector)
      const [x, y] = [r.x + 20, r.y + 20]
      for (const t of ['mousePressed', 'mouseReleased']) await cdp('Input.dispatchMouseEvent', { type: t, x, y, button: 'left', clickCount: 1 })
    }
    const focused = `document.activeElement === ${term}`
    /** What arrived, characters joined and named keys in brackets. */
    const typed = () => fake.typedKeys.map(k => 'text' in k ? k.text : `<${k.key}>`.repeat(k.times ?? 1)).join('')
    const arrived = async (ms = 400) => { await Bun.sleep(ms); return typed() }
    const waitTyped = async (want: string, quietMs = 200) => {
      for (let w = 0; w < 8000 && typed() !== want; w += 15) await Bun.sleep(15)
      if (quietMs) await Bun.sleep(quietMs)
      return typed()
    }
    const terminal = async (n: string) => {
      await chat(n)
      if (!await js(`!!${panel}`)) await click('.ico.flip')
      await click('.ptabs button', 'Terminal')
      await until(`!!${term}?.textContent`)
      fake.typedKeys.length = 0
    }

    beforeAll(async () => {
      fake = await startFake(0)
      // A mouse on every machine: a CI runner has none, and Chrome would tell the page so (a hover card is then never shown).
      const mouse = '--blink-settings=primaryHoverType=2,availableHoverTypes=2,primaryPointerType=4,availablePointerTypes=4'
      browser = Bun.spawn([chrome!, '--headless=new', mouse, ...(unpaced ? ['--disable-frame-rate-limit', '--disable-gpu-vsync'] : []), '--remote-debugging-port=0', `--user-data-dir=${profile}`, ...(process.env.CI ? ['--no-sandbox', '--disable-gpu'] : []), 'about:blank'], { stdin: 'ignore', stdout: 'ignore', stderr: 'pipe' })
      // Chrome prints the port it took.
      let said = ''
      for await (const chunk of browser.stderr) { said += new TextDecoder().decode(chunk); if (/DevTools listening on \S+/.test(said)) break }
      const port = /127\.0\.0\.1:(\d+)/.exec(said)![1]
      const pages = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json() as { type: string; webSocketDebuggerUrl: string }[]
      socket = new WebSocket(pages.find(p => p.type === 'page')!.webSocketDebuggerUrl)
      await new Promise(done => { socket.onopen = done })
      socket.onmessage = ({ data }) => {
        const m = JSON.parse(data as string)
        if (m.id) waiting.get(m.id)!(m.result)
        if (m.method === 'Runtime.exceptionThrown') thrown.push(m.params.exceptionDetails.exception?.description ?? m.params.exceptionDetails.text)
      }
      await cdp('Runtime.enable')
      // Every load starts with no kept board or chats. A kept one is on screen before hydra has answered, so "loaded" would no longer
      // mean the read is done, which these specs wait on (offline.test.ts has the rules of what is kept).
      await cdp('Page.enable')
      await cdp('Page.addScriptToEvaluateOnNewDocument', { source: `try { localStorage.removeItem('hydra.off.board'); localStorage.removeItem('hydra.off.chats') } catch {}` })
      await cdp('Emulation.setDeviceMetricsOverride', { width: 1100, height: 700, deviceScaleFactor: 1, mobile: false })
      await open()
    }, 30_000)
    afterEach(() => {
      expect(thrown.splice(0)).toEqual([])
    })
    afterAll(async () => {
      socket?.close()
      browser?.kill()
      await browser?.exited
      fake?.stop()
      rmSync(profile, { recursive: true, force: true, maxRetries: 3 })
    })

    register({ get fake() { return fake }, thrown, cdp, js, until, waitFor, settledRect, log, mine, send, click, press, say, make, open, show, type, fresh, hide, asked, panel, term, chat, size, wide, dragTo, reopen, hit, clickIn, focused, arrived, waitTyped, terminal, frames, flick, hurry })
  })
}

export type BrowserHarness = {
  readonly fake: Awaited<ReturnType<typeof startFake>>
  thrown: string[]
  cdp: (method: string, params?: object) => Promise<any>
  js: (expression: string) => Promise<any>
  until: (expression: string) => Promise<void>
  waitFor: (ready: () => boolean, what: string, timeoutMs?: number) => Promise<void>
  settledRect: (selector: string) => Promise<{ x: number; y: number; width: number; height: number; right: number; bottom: number }>
  log: string
  mine: (text: string) => string
  send: (text: string) => Promise<void>
  click: (selector: string, text?: string) => Promise<any>
  press: (key: string, code: number) => Promise<void>
  say: (text: string) => Promise<Response>
  make: (what: string) => Promise<Response>
  open: () => Promise<void>
  show: (name: string) => Promise<any>
  type: (selector: string, text: string) => Promise<void>
  fresh: (hash: string) => Promise<void>
  hide: (hidden: boolean) => Promise<any>
  asked: (what: string) => number
  panel: string
  term: string
  chat: (name: string) => Promise<void>
  size: (width: number, mobile?: boolean) => Promise<any>
  wide: (selector: string) => Promise<number>
  dragTo: (x: number) => Promise<void>
  reopen: (width: number) => Promise<void>
  hit: (key: string, modifiers?: number) => Promise<void>
  clickIn: (selector: string) => Promise<void>
  focused: string
  arrived: (ms?: number) => Promise<string>
  waitTyped: (want: string, quietMs?: number) => Promise<string>
  terminal: (name: string) => Promise<void>
  frames: (n?: number) => Promise<any>
  flick: (from: readonly [number, number], to: readonly [number, number]) => Promise<any>
  hurry: (timeouts: Record<number, number>, intervals?: Record<number, number>) => Promise<() => Promise<any>>
}
