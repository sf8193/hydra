// Browser tests for <Mic> dictation UI, Work→Home fallback, typing race safety, cancel/unmount cleanup, and error display.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { findChrome, openBrowserPage } from '../../scripts/web-browser.js'
import { startFake } from '../../scripts/web-fake.js'

const chrome = findChrome()

const MOCK_RECORDER = `(() => {
  const realNow = Date.now.bind(Date)
  let offset = 0
  Date.now = () => realNow() + offset
  window.__mic = { tracksStopped: 0, timeslices: [], aborts: 0, esOpen: {}, boardDone: {}, voiceByOrigin: {} }
  const openEs = new Map()
  const setEs = (origin, delta) => {
    const next = Math.max(0, (openEs.get(origin) ?? 0) + delta)
    openEs.set(origin, next)
    window.__mic.esOpen[origin] = next > 0
  }
  const RealES = window.EventSource
  window.EventSource = class extends RealES {
    constructor(url, init) {
      super(url, init)
      const origin = new URL(String(url), location.href).origin
      let isOpen = false
      const mark = up => { if (up === isOpen) return; isOpen = up; setEs(origin, up ? 1 : -1) }
      this.addEventListener('open', () => mark(true))
      this.addEventListener('error', () => mark(false))
      const realClose = this.close.bind(this)
      this.close = () => { mark(false); return realClose() }
    }
  }
  const realFetch = window.fetch.bind(window)
  window.fetch = (input, init) => {
    const url = String(input instanceof Request ? input.url : input)
    const parsed = new URL(url, location.href)
    if (parsed.pathname === '/api/transcribe' && init?.signal) init.signal.addEventListener('abort', () => { window.__mic.aborts++ })
    const p = realFetch(input, init)
    if (parsed.pathname === '/api/board') {
      // Attached before returning p so res.clone() runs before the caller consumes the body.
      p.then(res => res.ok && res.clone().json().then(body => {
        window.__mic.voiceByOrigin[parsed.origin] = !!body?.voice
        window.__mic.boardDone[parsed.origin] = (window.__mic.boardDone[parsed.origin] ?? 0) + 1
      })).catch(() => {})
    }
    return p
  }
  const makeStream = () => ({ getTracks: () => [{ onended: null, stop() { window.__mic.tracksStopped++ } }] })
  Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia: async () => makeStream() } })
  class FakeRecorder {
    static isTypeSupported(t) { return t === 'audio/mp4' }
    constructor(_stream, opts) { this.mimeType = opts?.mimeType || 'audio/mp4'; this.state = 'inactive'; this.ondataavailable = null; this.onstop = null; this.onerror = null }
    start(...args) { window.__mic.timeslices.push(args.length); this.state = 'recording' }
    stop() {
      if (this.state === 'inactive') return
      this.state = 'inactive'
      offset += 1000
      queueMicrotask(() => { this.ondataavailable?.({ data: new Blob([new Uint8Array(64)], { type: this.mimeType }) }); this.onstop?.() })
    }
  }
  window.MediaRecorder = FakeRecorder
})()`

describe.skipIf(!chrome)('browser mic dictation', () => {
  let home: Awaited<ReturnType<typeof startFake>>
  let work: Awaited<ReturnType<typeof startFake>>
  let page: Awaited<ReturnType<typeof openBrowserPage>>
  const thrown: string[] = []
  const js = (expr: string) => page.js(expr)
  const until = (expr: string) => page.until(expr)

  beforeAll(async () => {
    work = await startFake(0, { voice: false, pages: () => [home.url] })
    home = await startFake(0, { voice: false, hydras: { Work: work.url } })
    page = await openBrowserPage({ chrome: chrome!, onException: msg => thrown.push(msg) })
    await page.cdp('Runtime.enable')
    await page.cdp('Page.enable')
    await page.cdp('Page.addScriptToEvaluateOnNewDocument', { source: MOCK_RECORDER })
    await page.cdp('Emulation.setDeviceMetricsOverride', { width: 1100, height: 700, deviceScaleFactor: 1, mobile: false })
  }, 30_000)

  afterAll(async () => { await page?.close(); home?.stop(); work?.stop() })

  beforeEach(async () => {
    thrown.length = 0
    home.transcriptions.length = 0
    work.transcriptions.length = 0
    await fetch(`${home.url}/_fake/voice?off`, { method: 'POST' })
    await fetch(`${work.url}/_fake/voice?off`, { method: 'POST' })
  })

  afterEach(() => { expect(thrown).toEqual([]) })

  const load = async (hash: string) => {
    await page.cdp('Page.navigate', { url: `${home.url}/?${Math.random()}${hash}` })
    await until(`location.href.startsWith(${JSON.stringify(home.url)}) && document.readyState === 'complete'`)
    await page.frames(3)
  }
  const esOpen = (origin: string) => until(`window.__mic.esOpen[${JSON.stringify(origin)}] === true`)
  const boardDone = async (origin: string) => (await js(`window.__mic.boardDone[${JSON.stringify(origin)}] ?? 0`)) as number
  // Preact 11 schedules useEffect via rAF(() => setTimeout(flush)); step through that turn so voiceRef.current updates.
  const flushVoice = () => js(`new Promise(done => requestAnimationFrame(() => setTimeout(() => requestAnimationFrame(done), 0)))`)
  const waitVoice = async (origin: string, on: boolean, after = -1) => {
    await until(`(window.__mic.boardDone[${JSON.stringify(origin)}] ?? 0) > ${after} && window.__mic.voiceByOrigin[${JSON.stringify(origin)}] === ${on}`)
    await flushVoice()
  }
  const startRec = async (sel = '.send .mic') => {
    await until(`!!document.querySelector(${JSON.stringify(sel)})`)
    await js(`document.querySelector(${JSON.stringify(sel)}).click()`)
    await until(`!!document.querySelector('.mic[data-s=rec]')`)
  }
  const pressEscape = async () => {
    await page.cdp('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 })
    await page.cdp('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 })
  }

  // Guards: mic leaking onto Chat/Home/Reply when no hydra advertises voice: true.
  test('hides Mic when voice is off and shows it on Chat, Home, and Reply when voice is on', async () => {
    await load('#/s/web-otter')
    await until(`!!document.querySelector('.send textarea')`)
    await waitVoice(home.url, false)
    expect(await js(`!!document.querySelector('.mic')`)).toBe(false)
    await load('#/home')
    await until(`!!document.querySelector('.home .go .box')`)
    await waitVoice(home.url, false)
    expect(await js(`!!document.querySelector('.mic')`)).toBe(false)
    await load('#/turn')
    await until(`!!document.querySelector('.turn .go .reply')`)
    await waitVoice(home.url, false)
    expect(await js(`!!document.querySelector('.mic')`)).toBe(false)
    await esOpen(home.url)
    await fetch(`${home.url}/_fake/voice?text=hello+dictated`, { method: 'POST' })
    await until(`!!document.querySelector('.turn .go .mic')`)
    await js(`location.hash = '#/home'`)
    await until(`!!document.querySelector('.home .go .mic')`)
    await js(`location.hash = '#/s/web-otter'`)
    await until(`!!document.querySelector('.send .mic')`)
  }, 20_000)

  // Guards: Work without [voice] losing dictation, falling back before its board loads, or misordering hints.
  test('Work falls back to Home only after reporting no voice, with behind=1 and active name first', async () => {
    await fetch(`${home.url}/_fake/voice?text=from+home&delay=0`, { method: 'POST' })
    work.sleep()
    try {
      await load('#/at/Work/s/web-otter')
      await waitVoice(home.url, true)
      await page.frames(2)
      expect(await js(`!!document.querySelector('.send .mic')`)).toBe(false)
    } finally {
      work.wake()
    }
    await startRec()
    expect(await js(`window.__mic.timeslices`)).toEqual([0])
    await js(`document.querySelector('[aria-label="Stop recording"]').click()`)
    await until(`document.querySelector('.send textarea').value === 'from home'`)
    expect(work.transcriptions.length).toBe(0)
    expect(home.transcriptions.length).toBe(1)
    expect(home.transcriptions[0]!.behind).toBe(true)
    expect(home.transcriptions[0]!.type).toBe('audio/mp4')
    const hints = (home.transcriptions[0]!.hints ?? '').split(',')
    expect(hints[0]).toBe('otter')
    expect(new Set(hints.map(h => h.toLowerCase())).size).toBe(hints.length)
  }, 20_000)

  // Guards: transcription overwriting words the user typed while waiting for /api/transcribe.
  test('appends transcription onto live draft without overwriting words typed while transcribing', async () => {
    await fetch(`${home.url}/_fake/voice?text=spoken+words&delay=350`, { method: 'POST' })
    await load('#/s/web-otter')
    await startRec()
    await js(`document.querySelector('[aria-label="Stop recording"]').click()`)
    await until(`!!document.querySelector('.mic[data-s=busy]')`)
    await js(`document.querySelector('.send textarea').focus()`)
    await page.cdp('Input.insertText', { text: 'typed first' })
    await until(`document.querySelector('.send textarea').value === 'typed first spoken words'`)
    expect(await js(`document.querySelector('.send .mic').getAttribute('data-s')`)).toBeNull()
  }, 20_000)

  // Guards: cancel button or Escape leaking microphone tracks or uploading discarded audio.
  test('cancel stops tracks and discards audio without calling /api/transcribe', async () => {
    await fetch(`${home.url}/_fake/voice?text=ignored&delay=0`, { method: 'POST' })
    await load('#/s/web-otter')
    await startRec()
    await js(`document.querySelector('[aria-label="Cancel recording"]').click()`)
    await until(`!document.querySelector('.mic[data-s=rec]')`)
    expect(await js(`window.__mic.tracksStopped`)).toBe(1)
    expect(home.transcriptions.length).toBe(0)
    await startRec()
    await page.frames(2)
    await pressEscape()
    await until(`!document.querySelector('.mic[data-s=rec]')`)
    expect(await js(`window.__mic.tracksStopped`)).toBe(2)
    expect(home.transcriptions.length).toBe(0)
  }, 20_000)

  // Guards: disabling voice mid-recording hiding the button without unmounting or stopping the stream.
  test('disabling voice mid-recording unmounts Mic and stops tracks', async () => {
    await fetch(`${home.url}/_fake/voice?text=late&delay=0`, { method: 'POST' })
    await load('#/s/web-otter')
    await startRec()
    await esOpen(home.url)
    await fetch(`${home.url}/_fake/voice?off`, { method: 'POST' })
    await until(`!document.querySelector('.send .mic')`)
    expect(await js(`window.__mic.tracksStopped`)).toBe(1)
    expect(home.transcriptions.length).toBe(0)
  }, 20_000)

  // Guards: switching chats mid-transcription leaving an in-flight request or mic stream open.
  test('unmounting / switching chats aborts in-flight transcription and stops tracks', async () => {
    await fetch(`${home.url}/_fake/voice?text=late&delay=1500`, { method: 'POST' })
    await load('#/s/web-otter')
    await startRec()
    await js(`document.querySelector('[aria-label="Stop recording"]').click()`)
    await until(`!!document.querySelector('.mic[data-s=busy]')`)
    await js(`location.hash = '#/home'`)
    await until(`!!document.querySelector('.home .go .mic')`)
    await page.frames(2)
    expect(await js(`window.__mic.aborts`)).toBe(1)
    expect(await js(`window.__mic.tracksStopped`)).toBe(1)
  }, 20_000)

  // Guards: server errors trapping Mic in busy state or hiding the error message (including JSON 413).
  test('shows error from /api/transcribe (including JSON 413) and returns button to idle', async () => {
    await fetch(`${home.url}/_fake/voice?error=audio+exceeds+10+MB&status=413&delay=0`, { method: 'POST' })
    await load('#/s/web-otter')
    await startRec()
    await js(`document.querySelector('[aria-label="Stop recording"]').click()`)
    await until(`document.querySelector('.mic-err')?.textContent === 'audio exceeds 10 MB'`)
    expect(await js(`document.querySelector('.send .mic').getAttribute('data-s')`)).toBeNull()
  }, 20_000)

  // Guards: crushed Home recording pill on 390px phone clipping Cancel off-screen.
  test('Home recording pill stays uncrushed with Cancel inside 390px phone viewport', async () => {
    await page.cdp('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true })
    try {
      await fetch(`${home.url}/_fake/voice?text=ok&delay=0`, { method: 'POST' })
      await load('#/home')
      await startRec('.home .go .mic')
      const box = await js(`(() => { const p = document.querySelector('.home .mic[data-s=rec]').getBoundingClientRect(), c = document.querySelector('[aria-label="Cancel recording"]').getBoundingClientRect(); return { pw: Math.round(p.width), cr: Math.round(c.right), pr: Math.round(p.right), vw: window.innerWidth } })()`) as { pw: number; cr: number; pr: number; vw: number }
      expect(box.pw).toBeGreaterThanOrEqual(120)
      expect(box.cr).toBeLessThanOrEqual(box.pr)
      expect(box.pr).toBeLessThanOrEqual(box.vw)
      await js(`document.querySelector('[aria-label="Cancel recording"]').click()`)
    } finally {
      await page.cdp('Emulation.setDeviceMetricsOverride', { width: 1100, height: 700, deviceScaleFactor: 1, mobile: false })
    }
  }, 20_000)

  // Guards: recording Escape listener stealing Escape from an open dialog (⌘K Finder / Preview).
  test('Escape does not cancel recording when a dialog is open', async () => {
    await fetch(`${home.url}/_fake/voice?text=ok&delay=0`, { method: 'POST' })
    await load('#/s/web-otter')
    await startRec()
    await page.frames(2)
    await js(`const d = document.createElement('dialog'); d.id = 'test-dlg'; document.body.appendChild(d); d.showModal()`)
    await pressEscape()
    await page.frames(2)
    expect(await js(`!!document.querySelector('.mic[data-s=rec]')`)).toBe(true)
    await js(`document.getElementById('test-dlg')?.remove()`)
    await js(`document.querySelector('[aria-label="Cancel recording"]').click()`)
  }, 20_000)

  // Guards: stale voice target closure when Work disables voice mid-recording and falls back to Home.
  test('switching voice target mid-recording uploads to the latest target', async () => {
    await fetch(`${work.url}/_fake/voice?text=from+work&delay=0`, { method: 'POST' })
    await fetch(`${home.url}/_fake/voice?text=from+home&delay=0`, { method: 'POST' })
    await load('#/at/Work/s/web-otter')
    await waitVoice(work.url, true)
    await waitVoice(home.url, true)
    await esOpen(work.url)
    await startRec()
    const before = await boardDone(work.url)
    const draft = await js(`document.querySelector('.send textarea').value`) as string
    await fetch(`${work.url}/_fake/voice?off`, { method: 'POST' })
    await waitVoice(work.url, false, before)
    await js(`document.querySelector('[aria-label="Stop recording"]').click()`)
    await until(`document.querySelector('.send textarea').value === ${JSON.stringify(`${draft} from home`.trim())}`)
    expect(work.transcriptions.length).toBe(0)
    expect(home.transcriptions.length).toBe(1)
    expect(home.transcriptions[0]!.behind).toBe(true)
  }, 20_000)
})
