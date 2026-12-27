// Tapping an answer in a real browser against the fake server: the wait, Undo, a page put away, and a lost answer.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { startFake } from '../../scripts/web-fake.js'
import { UNDO_MS, WAITING_MS } from '../outbox.js'

const chrome = [process.env.CHROME, '/usr/bin/google-chrome', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'].find(p => p && existsSync(p))
if (!chrome && process.env.CI) throw new Error('no Chrome found: set CHROME')

describe.skipIf(!chrome)('a tapped answer in a browser', () => {
  const profile = mkdtempSync(join(tmpdir(), 'hydra-tap-'))
  let fake: Awaited<ReturnType<typeof startFake>>
  let browser: Bun.Subprocess<'ignore', 'ignore', 'pipe'>
  let socket: WebSocket
  let calls = 0
  const waiting = new Map<number, { done: (result: any) => void; fail: (err: Error) => void }>()
  const cdp = (method: string, params: object = {}) => new Promise<any>((done, fail) => { waiting.set(++calls, { done, fail }); socket.send(JSON.stringify({ id: calls, method, params })) })
  const js = async (expression: string) => (await cdp('Runtime.evaluate', { expression, returnByValue: true })).result?.value
  const until = async (expression: string) => {
    for (let waited = 0; waited < 12_000; waited += 15) { if (await js(expression)) return; await Bun.sleep(15) }
    throw new Error(`never true: ${expression}`)
  }
  const button = (text: string) => `[...document.querySelectorAll('button')].find(b => b.textContent.includes('${text}'))`
  const ask = async () => {
    // Navigate to about:blank and wait until it commits so the previous page (and its pagehide / useStored effects) is gone before clearing storage and acts.
    await cdp('Page.navigate', { url: 'about:blank' })
    await until(`location.href === 'about:blank'`)
    await cdp('Storage.clearDataForOrigin', { origin: new URL(fake.url).origin, storageTypes: 'local_storage' })
    fake.acts.length = 0
    await fetch(`${fake.url}/_fake/card?thread=web-otter`, { method: 'POST' })
    await cdp('Page.navigate', { url: `${fake.url}/#/s/web-otter` })
    await until(button('Wait until Monday'))
  }

  beforeAll(async () => {
    fake = await startFake(0)
    browser = Bun.spawn([chrome!, '--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`, ...(process.env.CI ? ['--no-sandbox'] : []), 'about:blank'], { stdin: 'ignore', stdout: 'ignore', stderr: 'pipe' })
    let said = ''
    for await (const chunk of browser.stderr) { said += new TextDecoder().decode(chunk); if (/DevTools listening on \S+/.test(said)) break }
    const pages = await (await fetch(`http://127.0.0.1:${/127\.0\.0\.1:(\d+)/.exec(said)![1]}/json/list`)).json() as { type: string; webSocketDebuggerUrl: string }[]
    socket = new WebSocket(pages.find(p => p.type === 'page')!.webSocketDebuggerUrl)
    await new Promise(done => { socket.onopen = done })
    socket.onmessage = ({ data }) => {
      const m = JSON.parse(data as string)
      const w = waiting.get(m.id)
      if (!w) return
      waiting.delete(m.id)
      if (m.error) w.fail(new Error(m.error.message ?? JSON.stringify(m.error)))
      else w.done(m.result)
    }
    // Hold the page's 3 s Undo timers and 5 s waiting-retry intervals instead of racing real time; clearTimeout cancels them and __flushHeld / __fireRetry invoke the page's own callbacks.
    await cdp('Page.enable')
    await cdp('Page.addScriptToEvaluateOnNewDocument', { source: `
      const _st = window.setTimeout, _ct = window.clearTimeout;
      const _si = window.setInterval, _ci = window.clearInterval;
      const _held = new Map(), _retries = new Map();
      let _nextId = 1_000_000;
      window.setTimeout = (fn, ms, ...a) => {
        if (ms >= ${UNDO_MS - 500} && ms <= ${UNDO_MS}) { const id = _nextId++; _held.set(id, () => fn(...a)); return id }
        return _st(fn, ms, ...a);
      };
      window.clearTimeout = (id) => { if (_held.delete(id)) return; return _ct(id) };
      window.__heldCount = () => _held.size;
      window.__flushHeld = () => { const fns = [..._held.values()]; _held.clear(); for (const fn of fns) fn() };
      window.setInterval = (fn, ms, ...a) => {
        if (ms === ${WAITING_MS}) { const id = _nextId++; _retries.set(id, () => fn(...a)); window.__retryMs = ms; return id }
        return _si(fn, ms, ...a);
      };
      window.clearInterval = (id) => { if (_retries.delete(id)) return; return _ci(id) };
      window.__retryCount = () => _retries.size;
      window.__fireRetry = () => { for (const fn of [..._retries.values()]) fn() };
    ` })
  }, 30_000)
  afterAll(async () => { browser?.kill(); await browser?.exited; fake?.stop(); rmSync(profile, { recursive: true, force: true }) })

  // Guards against Undo sending anyway.
  test('Undo sends nothing', async () => {
    await ask()
    await js(`${button('Wait until Monday')}.click()`)
    await until(`window.__heldCount() > 0`)
    await until(button('Undo'))
    await js(`${button('Undo')}.click()`)
    await js(`window.__flushHeld()`)
    // Allow any in-flight HTTP /act POST to reach the fake server before asserting nothing was sent.
    await Bun.sleep(200)
    expect(fake.acts).toEqual([])
  }, 20_000)
  // Guards against a tap waiting in a pocketed phone until the app is next opened.
  test('a page put away during the wait sends at once', async () => {
    await ask()
    await js(`${button('Wait until Monday')}.click()`)
    await until(button('Undo'))
    await js(`Object.defineProperty(document, 'hidden', { get: () => true, configurable: true }); document.dispatchEvent(new Event('visibilitychange'))`)
    // Held Undo timers are never flushed: the answer must go out by itself.
    for (let i = 0; i < 400 && fake.acts.length < 1; i++) await Bun.sleep(15)
    expect(fake.acts.map(a => a.split(' ')[1])).toEqual(['b'])
  }, 20_000)
  // Guards against a lost answer leaving the tap unsent, or sending it under a new key.
  test('a lost answer is tried again under the same key', async () => {
    await ask()
    await fetch(`${fake.url}/_fake/lose`, { method: 'POST' })
    await js(`${button('Merge today')}.click()`)
    await until(`window.__heldCount() > 0`)
    await js(`window.__flushHeld()`)
    await until(`window.__retryCount() > 0`)
    expect(await js(`window.__retryMs`)).toBe(WAITING_MS)
    for (let i = 0; i < 200 && fake.acts.length < 1; i++) await Bun.sleep(15)
    await js(`window.__fireRetry()`)
    for (let i = 0; i < 200 && fake.acts.length < 2; i++) await Bun.sleep(15)
    const why = `acts=${JSON.stringify(fake.acts)} outbox=${await js(`localStorage.getItem('hydra.outbox')`)} hidden=${await js(`document.hidden`)}`
    expect(fake.acts, why).toEqual([fake.acts[0]!, fake.acts[0]!])
    expect(fake.acts[0]?.split(' ')[1], why).toBe('a')
  })
  // Guards against a letter typed in the message box, or a second press, answering a question.
  test('a letter answers the card on screen, never while typing', async () => {
    await ask()
    const press = async (key: string) => { for (const type of ['keyDown', 'keyUp']) await cdp('Input.dispatchKeyEvent', { type, key, code: `Key${key.toUpperCase()}`, ...(type === 'keyDown' && { text: key }) }) }
    await js(`document.querySelector('textarea').focus()`)
    await press('b')
    expect(await js(`!!${button('Undo')}`)).toBe(false)
    await js(`document.querySelector('textarea').blur()`)
    await press('b')
    await until(button('Undo'))
    await press('a')
    await until(`window.__heldCount() > 0`)
    // Drain chained Undo timers too: if a second press queued a later goAt, its effect registers only after the first fires.
    for (let i = 0; i < 3; i++) { await js(`window.__flushHeld()`); await Bun.sleep(50) }
    for (let i = 0; i < 200 && fake.acts.length < 1; i++) await Bun.sleep(15)
    // Wait past any second HTTP /act POST triggered by the ignored second key press.
    await Bun.sleep(200)
    expect(fake.acts.map(a => a.split(' ')[1])).toEqual(['b'])
  }, 20_000)
  // Guards against Later leaving the count as it was, or hiding the question from its chat.
  test('Later takes a question off the count and keeps it in its chat', async () => {
    await ask()
    const count = `Number(/^\\((\\d+)\\)/.exec(document.title)?.[1] ?? 0)`
    await until(`${count} > 0`)
    const was = await js(count)
    await js(`${button('Later')}.click()`)
    await until(button('In 2 hours'))
    await js(`${button('In 2 hours')}.click()`)
    await until(button('Bring back'))
    await until(`${count} === ${was - 1}`)
    expect(await js(`!!${button('Wait until Monday')}`)).toBe(true)
    await js(`${button('Bring back')}.click()`)
    await until(`${count} === ${was}`)
  }, 30_000)
})
