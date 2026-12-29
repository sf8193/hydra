// Browser tests for <Mic> dictation UI, Work→Home fallback, typing race safety, cancel/unmount cleanup, and error display.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { findChrome, openBrowserPage } from '../../scripts/web-browser.js'
import { startFake } from '../../scripts/web-fake.js'

const chrome = findChrome()

const MOCK_RECORDER = `(() => {
  const realNow = Date.now.bind(Date)
  let offset = 0
  Date.now = () => realNow() + offset
  window.__mic = { tracksStopped: 0, starts: 0, stops: 0, timeslices: [], rec: null, aborts: 0 }
  const realFetch = window.fetch.bind(window)
  window.fetch = (input, init) => {
    const url = typeof input === 'string' ? input : input.url
    if (String(url).includes('/api/transcribe') && init?.signal) {
      init.signal.addEventListener('abort', () => { window.__mic.aborts++ })
    }
    return realFetch(input, init)
  }
  const makeStream = () => ({ getTracks: () => [{ onended: null, stop() { window.__mic.tracksStopped++ } }] })
  Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia: async () => makeStream() } })
  class FakeRecorder {
    static isTypeSupported(t) { return t === 'audio/mp4' }
    constructor(stream, opts) {
      this.stream = stream
      this.mimeType = opts?.mimeType || 'audio/mp4'
      this.state = 'inactive'
      this.ondataavailable = null
      this.onstop = null
      this.onerror = null
      window.__mic.rec = this
    }
    start(...args) {
      window.__mic.starts++
      window.__mic.timeslices.push(args.length)
      this.state = 'recording'
    }
    stop() {
      if (this.state === 'inactive') return
      window.__mic.stops++
      this.state = 'inactive'
      offset += 1000
      queueMicrotask(() => {
        this.ondataavailable?.({ data: new Blob([new Uint8Array(64)], { type: this.mimeType }) })
        this.onstop?.()
      })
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

  afterAll(async () => {
    await page?.close()
    home?.stop()
    work?.stop()
  })

  beforeEach(async () => {
    thrown.length = 0
    home.transcriptions.length = 0
    work.transcriptions.length = 0
    await fetch(`${home.url}/_fake/voice?off`, { method: 'POST' })
    await fetch(`${work.url}/_fake/voice?off`, { method: 'POST' })
  })

  const load = async (hash: string) => {
    await page.cdp('Page.navigate', { url: `${home.url}/?${Math.random()}${hash}` })
    await until(`location.href.startsWith(${JSON.stringify(home.url)}) && document.readyState === 'complete'`)
    await page.frames(3)
  }

  // Guards: mic leaking onto Chat/Home/Reply when no hydra advertises voice: true.
  test('hides Mic when voice is off and shows it on Chat, Home, and Reply when voice is on', async () => {
    await load('#/s/web-otter')
    await until(`!!document.querySelector('.send textarea')`)
    expect(await js(`!!document.querySelector('.mic')`)).toBe(false)

    await load('#/home')
    await until(`!!document.querySelector('.home .go .box')`)
    expect(await js(`!!document.querySelector('.mic')`)).toBe(false)

    await load('#/turn')
    await until(`!!document.querySelector('.turn .go .reply')`)
    expect(await js(`!!document.querySelector('.mic')`)).toBe(false)

    await fetch(`${home.url}/_fake/voice?text=hello+dictated`, { method: 'POST' })
    await until(`!!document.querySelector('.turn .go .mic')`)

    await js(`location.hash = '#/home'`)
    await until(`!!document.querySelector('.home .go .mic')`)

    await js(`location.hash = '#/s/web-otter'`)
    await until(`!!document.querySelector('.send .mic')`)
    expect(thrown).toEqual([])
  })

  // Guards: Work without [voice] losing dictation, falling back before its board loads, or misordering hints.
  test('Work falls back to Home only after reporting no voice, with behind=1 and active name first', async () => {
    await fetch(`${home.url}/_fake/voice?text=from+home&delay=0`, { method: 'POST' })
    work.sleep()
    await load('#/at/Work/s/web-otter')
    await page.frames(4)
    expect(await js(`!!document.querySelector('.send .mic')`)).toBe(false)
    work.wake()
    await until(`!!document.querySelector('.send .mic')`)
    await js(`document.querySelector('.send .mic').click()`)
    await until(`!!document.querySelector('.mic[data-s=rec]')`)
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
    expect(thrown).toEqual([])
  })

  // Guards: transcription overwriting words the user typed while waiting for /api/transcribe.
  test('appends transcription onto live draft without overwriting words typed while transcribing', async () => {
    await fetch(`${home.url}/_fake/voice?text=spoken+words&delay=350`, { method: 'POST' })
    await load('#/s/web-otter')
    await until(`!!document.querySelector('.send .mic')`)
    await js(`document.querySelector('.send .mic').click()`)
    await until(`!!document.querySelector('.mic[data-s=rec]')`)
    await js(`document.querySelector('[aria-label="Stop recording"]').click()`)
    await until(`!!document.querySelector('.mic[data-s=busy]')`)

    await js(`document.querySelector('.send textarea').focus()`)
    await page.cdp('Input.insertText', { text: 'typed first' })
    await until(`document.querySelector('.send textarea').value === 'typed first spoken words'`)
    expect(await js(`document.querySelector('.send .mic').getAttribute('data-s')`)).toBeNull()
    expect(thrown).toEqual([])
  })

  // Guards: cancel button or Escape leaking microphone tracks or uploading discarded audio.
  test('cancel stops tracks and discards audio without calling /api/transcribe', async () => {
    await fetch(`${home.url}/_fake/voice?text=ignored&delay=0`, { method: 'POST' })
    await load('#/s/web-otter')
    await until(`!!document.querySelector('.send .mic')`)
    await js(`document.querySelector('.send .mic').click()`)
    await until(`!!document.querySelector('.mic[data-s=rec]')`)
    await js(`document.querySelector('[aria-label="Cancel recording"]').click()`)
    await until(`!document.querySelector('.mic[data-s=rec]')`)
    expect(await js(`window.__mic.tracksStopped`)).toBe(1)
    expect(home.transcriptions.length).toBe(0)

    await js(`document.querySelector('.send .mic').click()`)
    await until(`!!document.querySelector('.mic[data-s=rec]')`)
    await page.frames(2)
    await page.cdp('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 })
    await page.cdp('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 })
    await until(`!document.querySelector('.mic[data-s=rec]')`)
    expect(await js(`window.__mic.tracksStopped`)).toBe(2)
    expect(home.transcriptions.length).toBe(0)
    expect(thrown).toEqual([])
  })

  // Guards: disabling voice mid-recording hiding the button without unmounting or stopping the stream.
  test('disabling voice mid-recording unmounts Mic and stops tracks', async () => {
    await fetch(`${home.url}/_fake/voice?text=late&delay=0`, { method: 'POST' })
    await load('#/s/web-otter')
    await until(`!!document.querySelector('.send .mic')`)
    await js(`document.querySelector('.send .mic').click()`)
    await until(`!!document.querySelector('.mic[data-s=rec]')`)
    await fetch(`${home.url}/_fake/voice?off`, { method: 'POST' })
    await until(`!document.querySelector('.send .mic')`)
    expect(await js(`window.__mic.tracksStopped`)).toBe(1)
    expect(home.transcriptions.length).toBe(0)
    expect(thrown).toEqual([])
  })

  // Guards: switching chats mid-transcription leaving an in-flight request or mic stream open.
  test('unmounting / switching chats aborts in-flight transcription and stops tracks', async () => {
    await fetch(`${home.url}/_fake/voice?text=late&delay=1500`, { method: 'POST' })
    await load('#/s/web-otter')
    await until(`!!document.querySelector('.send .mic')`)
    await js(`document.querySelector('.send .mic').click()`)
    await until(`!!document.querySelector('.mic[data-s=rec]')`)
    await js(`document.querySelector('[aria-label="Stop recording"]').click()`)
    await until(`!!document.querySelector('.mic[data-s=busy]')`)
    await js(`location.hash = '#/home'`)
    await until(`!!document.querySelector('.home .go .mic')`)
    await page.frames(2)
    expect(await js(`window.__mic.aborts`)).toBe(1)
    expect(await js(`window.__mic.tracksStopped`)).toBe(1)
    expect(thrown).toEqual([])
  })

  // Guards: server errors trapping Mic in busy state or hiding the error message.
  test('shows error from /api/transcribe and returns button to idle', async () => {
    await fetch(`${home.url}/_fake/voice?error=whisper+timed+out&status=502&delay=0`, { method: 'POST' })
    await load('#/s/web-otter')
    await until(`!!document.querySelector('.send .mic')`)
    await js(`document.querySelector('.send .mic').click()`)
    await until(`!!document.querySelector('.mic[data-s=rec]')`)
    await js(`document.querySelector('[aria-label="Stop recording"]').click()`)
    await until(`document.querySelector('.mic-err')?.textContent === 'whisper timed out'`)
    expect(await js(`document.querySelector('.send .mic').getAttribute('data-s')`)).toBeNull()
    expect(thrown).toEqual([])
  })
})
