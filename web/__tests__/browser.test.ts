// The page in a real browser against the fake server: what main.tsx and chat.tsx do, which no unit test reaches.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { startFake } from '../../scripts/web-fake.js'

const chrome = [process.env.CHROME, '/usr/bin/google-chrome', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'].find(p => p && existsSync(p))
// CI's runner has Chrome, so there its absence is a failure; a machine without it skips.
if (!chrome && process.env.CI) throw new Error('no Chrome found: set CHROME')

describe.skipIf(!chrome)('the page in a browser', () => {
  const profile = mkdtempSync(join(tmpdir(), 'hydra-page-'))
  let fake: Awaited<ReturnType<typeof startFake>>
  let browser: Bun.Subprocess<'ignore', 'ignore', 'pipe'>
  let socket: WebSocket
  let calls = 0
  const waiting = new Map<number, (result: any) => void>()
  const thrown: string[] = []
  const cdp = (method: string, params: object = {}) => new Promise<any>(done => { waiting.set(++calls, done); socket.send(JSON.stringify({ id: calls, method, params })) })
  const js = async (expression: string) => (await cdp('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })).result?.value
  /** Waits for the page to reach a state; the failure names it. */
  const until = async (expression: string) => {
    for (let waited = 0; waited < 8000; waited += 50) { if (await js(expression)) return; await Bun.sleep(50) }
    throw new Error(`never true: ${expression}`)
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
  const make = (what: string) => fetch(`${fake.url}/_fake/${what}`, { method: 'POST' })
  const open = async () => {
    await cdp('Page.navigate', { url: `${fake.url}/#/s/web-otter` })
    await until(`${log}?.querySelectorAll('.m').length > 10`)
  }

  beforeAll(async () => {
    fake = await startFake(0)
    browser = Bun.spawn([chrome!, '--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`, ...(process.env.CI ? ['--no-sandbox'] : []), 'about:blank'], { stdin: 'ignore', stdout: 'ignore', stderr: 'pipe' })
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
      if (m.method === 'Runtime.exceptionThrown') thrown.push(m.params.exceptionDetails.exception?.description)
    }
    await cdp('Runtime.enable')
    await cdp('Emulation.setDeviceMetricsOverride', { width: 1100, height: 700, deviceScaleFactor: 1, mobile: false })
    await open()
  }, 30_000)
  afterAll(async () => {
    socket?.close()
    browser?.kill()
    await browser?.exited
    fake?.stop()
    rmSync(profile, { recursive: true, force: true, maxRetries: 3 })
  })

  // Guards: a refused send looking sent, a retry sending twice, or the page forgetting a failed message on reload.
  test('a refused send says so, survives a reload, and is tried again under the same key', async () => {
    await make('fail')
    await send('refused once')
    await until(`${log}.textContent.includes('Not sent: the session could not be reached')`)
    await js(`location.reload()`)
    await until(`${log}?.textContent.includes('Not sent')`)
    await click('.msgs .btn', 'Try again')
    await until(`!${log}.textContent.includes('Not sent') && ${mine('refused once')} === 1`)
    expect(fake.keys).toEqual([fake.keys[0]!, fake.keys[0]!])
    expect(await js(`document.activeElement === ${log}`)).toBe(true)
  }, 20_000)

  // Guards: a message hydra took showing as not sent, or twice, when only the answer was lost.
  test('a send whose answer is lost is settled by the echo under its key', async () => {
    await make('lose')
    await send('answer lost')
    await until(`${mine('answer lost')} === 1 && !${log}.textContent.includes('Sending…')`)
    await Bun.sleep(500)
    expect(await js(`${log}.textContent.includes('Not sent') || ${log}.textContent.includes("Couldn't confirm")`)).toBe(false)
  }, 20_000)

  // Guards: a new message yanking someone who is reading further up.
  test('does not move a reader who scrolled up, and offers the new messages', async () => {
    await js(`${log}.scrollTop = 0`)
    await Bun.sleep(100)
    await make('reply')
    await until(`!!document.querySelector('.newer')`)
    expect(await js(`${log}.scrollTop`)).toBe(0)
    await click('.newer')
    await until(`!document.querySelector('.newer') && ${log}.scrollHeight - ${log}.scrollTop - ${log}.clientHeight < 40`)
  }, 20_000)

  // Guards: what arrived while the stream was down never showing.
  test('says when the connection is lost, and catches up when it is back', async () => {
    await make('drop')
    await until(`document.querySelector('.lost').textContent.includes('Connection lost')`)
    await until(`document.querySelector('.lost').textContent === '' && ${log}.textContent.includes('while you were disconnected')`)
  }, 20_000)

  // Guards: a start whose answer is lost starting a second session when tried again.
  test('tries a start again under the same key', async () => {
    await click('.tab .t', 'Home')
    await until(`!!document.querySelector('input.box')`)
    await make('lose')
    const enter = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 }
    const press = async () => { await cdp('Input.dispatchKeyEvent', { type: 'keyDown', text: '\r', ...enter }); await cdp('Input.dispatchKeyEvent', { type: 'keyUp', ...enter }) }
    await js(`document.querySelector('input.box').focus()`)
    await cdp('Input.insertText', { text: 'count the ducks' })
    fake.keys.length = 0
    await press()
    await until(`document.querySelector('.home [role=alert]')?.textContent.includes("Couldn't confirm")`)
    await press()
    await until(`document.querySelector('h1')?.textContent === 'count the ducks'`)
    expect(fake.keys).toEqual([fake.keys[0]!, fake.keys[0]!])
  }, 20_000)

  // Guards: a ring around the whole chat for someone who clicked into it, or none for someone at the keyboard.
  test('marks the focused messages for a keyboard only', async () => {
    const ring = `getComputedStyle(${log}).boxShadow !== 'none' || getComputedStyle(${log}).outlineStyle !== 'none'`
    const point = { x: 5, y: 300, button: 'left', clickCount: 1 }
    await cdp('Input.dispatchMouseEvent', { type: 'mousePressed', ...point })
    await cdp('Input.dispatchMouseEvent', { type: 'mouseReleased', ...point })
    await js(`${log}.blur(); ${log}.focus()`)
    expect(await js(ring)).toBe(false)
    const tab = { key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 }
    await cdp('Input.dispatchKeyEvent', { type: 'keyDown', ...tab })
    await cdp('Input.dispatchKeyEvent', { type: 'keyUp', ...tab })
    await js(`${log}.focus()`)
    expect(await js(ring)).toBe(true)
  }, 20_000)

  // Guards: the box not finding a session because its parent is folded, and a send too long reading as maybe sent.
  test('searches under folded parents, and says a send past the limit was refused', async () => {
    await click('.tab .t', 'Home')
    await until(`!!document.querySelector('[aria-label="Hide sessions under lead"]')`)
    await js(`document.querySelector('[aria-label="Hide sessions under lead"]').click(); document.querySelector('input.box').focus()`)
    await cdp('Input.insertText', { text: 'maple' })
    await until(`[...document.querySelectorAll('.list .nm b')].some(b => b.textContent === 'maple')`)
    await open()
    // The chat takes focus just after it draws; type once it has.
    await until(`document.activeElement === ${log}`)
    await make('toolong')
    await send('far too long')
    await until(`${log}.textContent.includes('Not sent: it is too long')`)
  }, 20_000)

  // Guards: a crashed session's question being a dead end.
  test('opens the chat of a need that has no session row', async () => {
    await click('.tab .t', 'Home')
    await until(`!!document.querySelector('.list')`)
    await click('button.open', 'birch crashed')
    await until(`location.hash === '#/s/web-birch' && document.querySelector('h1')?.textContent === 'birch'`)
  }, 20_000)

  // Guards: hidden tabs holding every connection the browser has to hydra.
  test('gives the stream up while hidden and takes it again when shown', async () => {
    const hide = (hidden: boolean) => js(`Object.defineProperty(document, 'hidden', { configurable: true, get: () => ${hidden} }); document.dispatchEvent(new Event('visibilitychange'))`)
    const listeners = async (n: number) => { for (let i = 0; i < 100 && fake.listeners() !== n; i++) await Bun.sleep(50); return fake.listeners() }
    await hide(true)
    expect(await listeners(0)).toBe(0)
    await hide(false)
    expect(await listeners(1)).toBe(1)
    expect(thrown).toEqual([])
  }, 20_000)
})
