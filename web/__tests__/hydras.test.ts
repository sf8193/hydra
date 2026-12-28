// One page, two hydras: what is written for one, and what is kept of it, never reaches the other.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { startFake } from '../../scripts/web-fake.js'
import { WAITING_MS } from '../outbox.js'
import { hydraAt, placeOf } from '../hydra.js'
import { keep } from '../stored.js'

// Guards: a full browser losing a message the other hydra has yet to get, or one hydra's kept chats pushing out the other's.
test('a full storage gives up kept chats for a message, and never one hydra\'s for the other\'s', () => {
  const home = hydraAt('Home'), work = hydraAt('Work', 'https://work.tail1.ts.net')
  const full = (...held: string[]) => {
    const has = new Map(held.map(k => [k, '1']))
    // Room for two.
    const store = { setItem: (k: string, v: string) => { if (!has.has(k) && has.size >= 2) throw new Error('full'); has.set(k, v) }, removeItem: (k: string) => { has.delete(k) } }
    return { has, store: () => Object.defineProperties(Object.fromEntries(has), { setItem: { value: store.setItem }, removeItem: { value: store.removeItem } }) as unknown as Storage }
  }
  const one = full(home.key('off.chats'), home.key('outbox'))
  keep(work.key('outbox'), 1, one.store)
  expect([...one.has.keys()]).toEqual([home.key('outbox'), work.key('outbox')])
  const two = full(home.key('off.chats'), home.key('outbox'))
  keep(work.key('off.chats'), 1, two.store)
  keep(work.key('off.board'), 1, two.store)
  expect([...two.has.keys()]).toEqual([home.key('off.chats'), home.key('outbox')])
})

// Guards: the page's own hydra losing what a phone kept before there were others, and two mains, whose chats have one id, sharing a place.
test('each hydra keeps its own under its address, and the first keeps the names it had', () => {
  const home = hydraAt('Home'), work = hydraAt('Work', 'https://work.tail1.ts.net')
  expect([home.key('outbox'), home.key('seen.web-main')] as string[]).toEqual(['hydra.outbox', 'hydra.seen.web-main'])
  expect(work.key('seen.web-main')).not.toBe(home.key('seen.web-main'))
  expect(hydraAt('Office', 'https://work.tail1.ts.net').key('outbox')).toBe(work.key('outbox'))
  const place = (hash: string) => { const { hydra, path } = placeOf(hash, [home, work]); return [hydra.name, path] }
  expect([place('#/s/web-main'), place(work.hash('/s/web-main')), place('#/at/Gone/s/web-main')]).toEqual([['Home', '/s/web-main'], ['Work', '/s/web-main'], ['Home', '']])
})

const chrome = [process.env.CHROME, '/usr/bin/google-chrome', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'].find(p => p && existsSync(p))
if (!chrome && process.env.CI) throw new Error('no Chrome found: set CHROME')

describe.skipIf(!chrome)('two hydras in a browser', () => {
  type Fake = Awaited<ReturnType<typeof startFake>>
  const profile = mkdtempSync(join(tmpdir(), 'hydra-two-'))
  let home: Fake, work: Fake, shut: Fake, odd: Fake, browser: Bun.Subprocess<'ignore', 'ignore', 'pipe'>, socket: WebSocket
  let calls = 0
  const waiting = new Map<number, (result: any) => void>()
  const cdp = (method: string, params: object = {}) => new Promise<any>(done => { waiting.set(++calls, done); socket.send(JSON.stringify({ id: calls, method, params })) })
  const js = async (expression: string) => (await cdp('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })).result?.value
  const until = async (expression: string) => {
    for (let waited = 0; waited < 10_000; waited += 20) { if (await js(expression)) return; await Bun.sleep(20) }
    throw new Error(`never true: ${expression}\n${await js('document.body.innerText')}`)
  }
  /** Works on requests to one hydra only, as when that computer sleeps. */
  const sleep = async (on: boolean) => { await cdp('Network.setBlockedURLs', { urls: on ? [`${work.url}/*`] : [] }) }
  const open = async (hash: string) => { await cdp('Page.navigate', { url: 'about:blank' }); await cdp('Page.navigate', { url: `${home.url}/${hash}` }); await until(`!!document.querySelector('.hydras')`) }
  const send = async (text: string) => {
    // A chat takes the focus once it is drawn: typing before that goes nowhere.
    await until(`document.activeElement.className === 'msgs'`)
    await js(`document.querySelector('textarea').focus()`)
    await cdp('Input.insertText', { text })
    for (const type of ['keyDown', 'keyUp']) await cdp('Input.dispatchKeyEvent', { type, key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, ...(type === 'keyDown' && { text: '\r' }) })
  }
  const choice = `[...document.querySelectorAll('.hydras button')].map(b => b.innerText.replace(/\\s+/g, ' ').trim()).join(' | ')`

  beforeAll(async () => {
    const pages = () => [home.url]
    work = await startFake(0, { pages, alertKey: 'BAEC' })
    odd = await startFake(0, { pages, alertKey: 'BAMD' })
    shut = await startFake(0, { pages, refuses: true })
    home = await startFake(0, { alertKey: 'BAEC', hydras: { Work: work.url, Shut: shut.url, Odd: odd.url } })
    browser = Bun.spawn([chrome!, '--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`, ...(process.env.CI ? ['--no-sandbox'] : []), 'about:blank'], { stdin: 'ignore', stdout: 'ignore', stderr: 'pipe' })
    let said = ''
    for await (const chunk of browser.stderr) { said += new TextDecoder().decode(chunk); if (/DevTools listening on \S+/.test(said)) break }
    const port = /127\.0\.0\.1:(\d+)/.exec(said)![1]
    const tabs = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json() as { type: string; webSocketDebuggerUrl: string }[]
    socket = new WebSocket(tabs.find(p => p.type === 'page')!.webSocketDebuggerUrl)
    await new Promise(done => { socket.onopen = done })
    socket.onmessage = ({ data }) => { const m = JSON.parse(data as string); if (m.id) waiting.get(m.id)!(m.result) }
    await cdp('Runtime.enable')
    await cdp('Network.enable')
    await cdp('Page.enable')
    await cdp('Emulation.setDeviceMetricsOverride', { width: 1100, height: 700, deviceScaleFactor: 1, mobile: false })
  }, 30_000)
  afterAll(async () => {
    socket?.close()
    browser?.kill()
    await browser?.exited
    for (const f of [home, work, shut, odd]) f?.stop()
    rmSync(profile, { recursive: true, force: true, maxRetries: 3 })
  })

  // Guards: looking at one hydra reading the other's chats ahead.
  test('reads ahead only the chats of the hydra on screen', async () => {
    const chats = (f: Fake) => f.reads.filter(p => p.startsWith('/api/chats/')).length
    const reached = async (f: Fake, count: number) => { for (let waited = 0; chats(f) < count && waited < 10_000; waited += 20) await Bun.sleep(20) }
    const before = [chats(home), chats(work)] as const
    await open('#/home')
    // Its board is read, so it too could begin.
    await until(`performance.getEntriesByType('resource').some(e => e.name.startsWith('${work.url}/api/board'))`)
    // All three, the last 300 ms after the first: the other hydra's would have begun beside them.
    await reached(home, before[0] + 3)
    expect([chats(home) - before[0], chats(work) - before[1]]).toEqual([3, 0])
    await js(`location.hash = '#/at/Work/home'`)
    await reached(work, before[1] + 1)
    expect(chats(work)).toBeGreaterThan(before[1])
  }, 20_000)

  // Guards: a message held for one hydra's main going to the other's, whose chat has the same id; one asleep holding the other up; and a
  // hydra that refuses this device staying in the switch, or making the page load itself again and again.
  test('a held message goes only to the hydra it was written for, once that one is back', async () => {
    // Hold the page's 5 s waiting-retry interval and fire its own callback once Work is back, checking the real interval is WAITING_MS.
    const { identifier } = await cdp('Page.addScriptToEvaluateOnNewDocument', { source: `
      const _si = window.setInterval, _ci = window.clearInterval;
      const _retries = new Map();
      let _nextId = 2_000_000;
      window.setInterval = (fn, ms, ...a) => {
        if (ms === ${WAITING_MS}) { const id = _nextId++; _retries.set(id, () => fn(...a)); window.__retryMs = ms; return id }
        return _si(fn, ms, ...a);
      };
      window.clearInterval = (id) => { if (_retries.delete(id)) return; return _ci(id) };
      window.__retryCount = () => _retries.size;
      window.__fireRetry = () => { for (const fn of [..._retries.values()]) fn() };
    ` })
    try {
      await open('#/home')
      await js(`window.sameLoad = true`)
      // Wait for Work to appear and Shut's 403 to remove it from the switch (web/live.ts noteOff runs before any reload).
      await until(`${choice}.includes('Work') && !${choice}.includes('Shut')`)
      await Bun.sleep(50)
      expect([await js(`window.sameLoad`), await js(choice).then((c: string) => c.includes('Shut'))]).toEqual([true, false])
      await sleep(true)
      await open('#/at/Work/s/web-main')
      await until(`${choice}.includes('Offline')`)
      await send('for work')
      await until(`document.body.innerText.includes('Waiting for signal')`)
      await js(`location.hash = '#/s/web-main'`)
      await until(`!document.body.innerText.includes('for work')`)
      await send('for home')
      await until(`[...document.querySelectorAll('.m.mine')].some(e => e.textContent.includes('for home') && !e.textContent.includes('Sending'))`)
      expect([home.posts, work.posts]).toEqual([[{ thread: 'web-main', text: 'for home' }], []])
      // It wakes after the app was closed and opened again, while Home is the one on screen.
      await open('#/home')
      await sleep(false)
      await until(`window.__retryCount() > 0`)
      expect(await js(`window.__retryMs`)).toBe(WAITING_MS)
      await js(`window.__fireRetry()`)
      // Waiting for the retry interval to clear proves Work's response settled and useOutbox ran setTimeout(pump).
      await until(`window.__retryCount() === 0`)
      await Bun.sleep(50)
      expect([home.posts, work.posts]).toEqual([[{ thread: 'web-main', text: 'for home' }], [{ thread: 'web-main', text: 'for work' }]])
    } finally {
      await cdp('Page.removeScriptToEvaluateOnNewDocument', { identifier })
    }
  })

  // Guards: another hydra's alerts failing in silence because it signs with another key, and one with the right key called wrong.
  test('says on a hydra\'s own Home that its alerts can\'t arrive, and only there', async () => {
    // A Home Screen app on a phone, with alerts already on under the first hydra's key.
    const { identifier } = await cdp('Page.addScriptToEvaluateOnNewDocument', { source: `
      const real = matchMedia; window.matchMedia = q => q.includes('standalone') ? { matches: true } : real(q)
      Object.defineProperty(screen, 'width', { value: 390 })
      window.pushManager = { getSubscription: async () => ({ options: { /* as a browser that does not say its key */ }, toJSON: () => ({ endpoint: 'https://web.push.apple.com/a' }) }) }` })
    const line = `document.querySelector('.alerts')?.textContent ?? ''`
    await open('#/at/Odd/home')
    await until(`(${line}).includes("Odd's alerts won't arrive")`)
    for (let i = 0; i < 100 && !(home.subscribed.length && work.subscribed.length); i++) await Bun.sleep(50)
    for (const hash of ['#/at/Work/home', '#/home']) { await js(`location.hash = '${hash}'`); await Bun.sleep(200); expect([hash, await js(line)]).toEqual([hash, '']) }
    expect([home.subscribed.at(-1)?.as, work.subscribed.at(-1)?.as, odd.subscribed]).toEqual(['Home', 'Work', []])
    await cdp('Page.removeScriptToEvaluateOnNewDocument', { identifier })
  }, 20_000)

  // Guards: Android, where push is the service worker's and not the window's, being told its alerts need an iPhone.
  test('a phone whose push is the service worker\'s turns alerts on', async () => {
    const { identifier } = await cdp('Page.addScriptToEvaluateOnNewDocument', { source: `
      const real = matchMedia; window.matchMedia = q => q.includes('standalone') ? { matches: true } : real(q)
      Object.defineProperty(screen, 'width', { value: 390 })
      PushManager.prototype.getSubscription = async () => null
      PushManager.prototype.subscribe = async ({ applicationServerKey }) => ({ unsubscribe: async () => { window.unsubscribed = true }, toJSON: () => ({ endpoint: 'https://fcm.googleapis.com/fcm/send/' + applicationServerKey.join('-') }) })` })
    await open('#/home')
    await until(`!!document.querySelector('.alerts .pri')`)
    await js(`document.querySelector('.alerts .pri').click()`)
    await until(`!document.querySelector('.alerts')`)
    expect(home.subscribed.at(-1)?.endpoint).toBe(`https://fcm.googleapis.com/fcm/send/${[...Buffer.from('BAEC', 'base64url')].join('-')}`)
    // Blocked in the phone's settings while the app stays open: it is not said to be on any more.
    const onOff = `[...document.querySelectorAll('section')].find(s => s.innerText.includes('Alerts on this phone'))?.querySelector('.line2 span')?.textContent`
    await js(`location.hash = '#/settings'`)
    await until(`${onOff} === 'On'`)
    await js(`document.dispatchEvent(new Event('visibilitychange'))`)
    await until(`${onOff} === 'Off'`)
    // One whose push service hydra does not send to is told so, and not that it is on.
    await open('#/home')
    await until(`!!document.querySelector('.alerts .pri')`)
    await js(`(real => { window.fetch = (url, init) => init?.method === 'POST' && url.endsWith('/api/push') ? Promise.resolve(Response.json({ error: 'not taken' }, { status: window.answer })) : real(url, init) })(fetch); window.answer = 403`)
    const line = `document.querySelector('.alerts')?.textContent ?? ''`
    await js(`document.querySelector('.alerts .pri').click()`)
    await until(`(${line}).includes('Try again')`)
    expect(await js(`window.unsubscribed`)).toBeUndefined()
    await js(`window.answer = 400; document.querySelector('.alerts .pri').click()`)
    await until(`window.unsubscribed && (${line}).includes('Alerts need Chrome on Android')`)
    await js(`location.hash = '#/settings'`)
    await until(`${onOff} === 'Off'`)
    await cdp('Page.removeScriptToEvaluateOnNewDocument', { identifier })
  }, 20_000)

  // Guards: an iPhone from before 18.4, which has the service worker's push too, being offered what was never tried there.
  test('an older iPhone is told what alerts need', async () => {
    const { identifier } = await cdp('Page.addScriptToEvaluateOnNewDocument', { source: `
      const real = matchMedia; window.matchMedia = q => q.includes('standalone') ? { matches: true } : real(q)
      Object.defineProperty(screen, 'width', { value: 390 })
      CSS.supports = name => name === '-webkit-touch-callout'` })
    await open('#/home')
    await until(`document.querySelector('.alerts')?.textContent.includes('iOS 18.4 or later')`)
    await cdp('Page.removeScriptToEvaluateOnNewDocument', { identifier })
  }, 20_000)

  // Guards: an alert Android is sent and nothing shows, or one whose tap leaves the app where it was.
  test('the service worker shows an alert, and a tap opens its screen', async () => {
    await open('#/home')
    await js(`navigator.serviceWorker.ready.then(() => 0)`)
    // An open app asks once a hydra which banners to take down, and Chrome forgets one it draws meanwhile: waited out.
    const { identifier } = await cdp('Page.addScriptToEvaluateOnNewDocument', { source: `
      const list = ServiceWorkerRegistration.prototype.getNotifications
      ServiceWorkerRegistration.prototype.getNotifications = async function (...all) { const got = await list.apply(this, all); window.asked = (window.asked ?? 0) + 1; return got }` })
    await open('#/home')
    await until(`window.asked >= 2`)
    await cdp('Page.removeScriptToEvaluateOnNewDocument', { identifier })
    await cdp('Browser.grantPermissions', { origin: home.url, permissions: ['notifications'] })
    const registered = new Promise<string>(done => socket.addEventListener('message', ({ data }) => {
      const { method, params } = JSON.parse(data as string)
      const own = method === 'ServiceWorker.workerRegistrationUpdated' && params.registrations.find((r: { scopeURL: string }) => r.scopeURL === `${home.url}/`)
      if (own) done(own.registrationId)
    }))
    await cdp('ServiceWorker.enable')
    const registrationId = await registered
    const targets = await (await fetch(`http://${new URL(socket.url).host}/json/list`)).json() as { url: string; webSocketDebuggerUrl: string }[]
    const worker = new WebSocket(targets.find(t => t.url === `${home.url}/sw.js`)!.webSocketDebuggerUrl)
    await new Promise(done => { worker.onopen = done })
    const inWorker = (expression: string) => new Promise<any>(done => {
      worker.onmessage = ({ data }) => { const m = JSON.parse(data as string); if (m.id) done(m.result.result.value) }
      worker.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression, returnByValue: true, awaitPromise: true } }))
    })
    // Waited for in the worker: Chrome forgets an alert it is still drawing when it is asked for the list meanwhile.
    await inWorker(`self.shown = new Promise(done => { const show = registration.showNotification; registration.showNotification = (...all) => show.apply(registration, all).then(done) }); 0`)
    const navigate = `${home.url}/#/turn`
    await cdp('ServiceWorker.deliverPushMessage', { origin: home.url, registrationId, data: JSON.stringify({ web_push: 8030, notification: { title: 'acorn', body: 'ship it?', navigate } }) })
    // The tap comes from inside too. Only a real one may focus a window, so that call is stood in for.
    expect(await inWorker(`(async () => {
      await self.shown
      const [notification] = await registration.getNotifications()
      WindowClient.prototype.focus = async function () { self.focused = true; return this }
      self.dispatchEvent(new NotificationEvent('notificationclick', { notification }))
      return [notification.title, notification.body, notification.data]
    })()`)).toEqual(['acorn', 'ship it?', navigate])
    await until(`location.hash === '#/turn'`)
    expect(await inWorker(`registration.getNotifications().then(left => [self.focused, left.length])`)).toEqual([true, 0])
    // With the app closed there is no window to take: it opens one.
    expect(await inWorker(`(async () => {
      Clients.prototype.matchAll = async () => []
      const opened = new Promise(done => { Clients.prototype.openWindow = async url => done(url) })
      await registration.showNotification('acorn', { data: '${navigate}' })
      const [notification] = await registration.getNotifications()
      self.dispatchEvent(new NotificationEvent('notificationclick', { notification }))
      return opened
    })()`)).toBe(navigate)
    worker.close()
  }, 20_000)

  // Guards: the files' same-origin rule, or the page's policy, keeping another hydra's pictures out.
  test('a picture sent on the other hydra is drawn', async () => {
    await open('#/at/Work/s/web-otter')
    // What is said before the page's stream is taken is not pushed to it.
    for (let i = 0; i < 200 && !work.listeners(); i++) await Bun.sleep(20)
    await fetch(`${work.url}/_fake/files`, { method: 'POST' })
    await until(`document.querySelector('.pic img')?.naturalWidth > 0`)
  }, 20_000)

  // Guards: the hydra behind the one on screen keeping its alerts from the phone, where nobody sees its question.
  test('each hydra knows whether it is the one on screen', async () => {
    const fronts = async (...want: boolean[]) => { for (let i = 0; i < 60 && String([home.front(), work.front()]) !== String(want); i++) await Bun.sleep(50); expect([home.front(), work.front()]).toEqual(want) }
    await open('#/home')
    await fronts(true, false)
    await js(`location.hash = '#/at/Work/home'`)
    await fronts(false, true)
  }, 20_000)

  // Guards: a computer that went to sleep looking connected for good, since its stream stays open and says nothing.
  test('a hydra that stops answering is marked offline while its stream stays open, and comes back', async () => {
    // The page's 20 s and 10 s, in a twentieth of the time.
    const { identifier } = await cdp('Page.addScriptToEvaluateOnNewDocument', { source: `const every = setInterval; window.setInterval = (f, ms) => every(f, ms === 20000 ? 1000 : ms); const limit = AbortSignal.timeout; AbortSignal.timeout = ms => limit.call(AbortSignal, ms === 10000 ? 500 : ms)` })
    // Asleep since before this page first asked, with nothing kept of it: listed all the same, and its screen has a way out.
    work.sleep()
    await js(`localStorage.clear()`)
    await open('#/at/Work/home')
    expect(await js(choice)).toContain('Home')
    await js(`location.hash = '#/home'`)
    await until(`/Work.*Offline/.test(${choice})`)
    work.wake()
    await until(`!${choice}.includes('Offline')`)
    work.sleep()
    await until(`/Work.*Offline/.test(${choice}) && !/Home.*Offline.*Work/.test(${choice})`)
    work.wake()
    await until(`!${choice}.includes('Offline')`)
    await cdp('Page.removeScriptToEvaluateOnNewDocument', { identifier })
  }, 20_000)

  // Guards: another version's answer, which this page cannot draw, taking Home down with it.
  test('a hydra whose answers can\'t be drawn takes only itself down', async () => {
    work.broken()
    await open('#/home')
    await until(`document.querySelectorAll('.side .row').length > 3`)
    await Bun.sleep(500)
    expect(await js(`[document.querySelectorAll('.side .row').length > 3, ${choice}.includes('Work')]`)).toEqual([true, true])
    // And it is whole again once that one is.
    work.broken(false)
    await open('#/at/Work/home')
    await until(`document.querySelectorAll('.item').length > 3`)
  }, 20_000)
  // Guards: another hydra's previews blank in this one's page, by either's policy.
  test('shows a page a session of the other hydra sent', async () => {
    await cdp('Emulation.setDeviceMetricsOverride', { width: 1920, height: 800, deviceScaleFactor: 1, mobile: false })
    await fetch(`${work.url}/_fake/file?thread=web-pixel&name=mock.html`, { method: 'POST', body: '<script>parent.postMessage("ran", "*")</script>' })
    await open('#/at/Work/s/web-pixel')
    await until(`!!document.querySelector('.pvn button')`)
    await js(`window.told = []; window.onmessage = e => told.push(e.data); document.querySelector('.pvn button').click()`)
    await until(`told.includes('ran')`)
  }, 20_000)

  // Guards: a name saved on another hydra going unsaid, or its note outliving the next thing the person does.
  test('a name saved on the other hydra says Saved until the next action', async () => {
    await open('#/at/Work/settings')
    const input = `[...document.querySelectorAll('section')].find(x => x.querySelector('h2')?.textContent === 'Name and icon, on Work')?.querySelector('input')`
    await until(`!!${input}`)
    await js(`${input}.focus()`)
    await cdp('Input.insertText', { text: ' two' })
    await until(`!!${input}.nextElementSibling.disabled === false`)
    const before = work.looks.length
    await js(`${input}.nextElementSibling.click()`)
    const status = `${input}.closest('section').querySelector('[role=status]')`
    await until(`${status}?.innerText === 'Saved.'`)
    expect(work.looks.length).toBe(before + 1)
    expect(work.looks.at(-1)).toEqual({ name: 'hydra two' })
    await js(`${input}.focus()`)
    await cdp('Input.insertText', { text: '!' })
    await until(`!${status}`)
  }, 20_000)
})
