// The phone's keyboard in a chat. Chrome has none, so the screen is made short, which is all the page is told of one.
import { expect, test } from 'bun:test'
import { describeBrowser } from './browser-harness.js'

describeBrowser('the page in a browser: a phone\'s keyboard', (h) => {
  const { cdp, js, until, settledRect, log, click, make, fresh, hurry } = h
  const box = `document.querySelector('.send textarea')`
  const typing = `document.activeElement === ${box}`
  const screen = (height: number, width = 390) => cdp('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: true })
  const frames = () => js(`new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => done(1))))`)
  const touch = (type: string, ...at: [number, number][]) => cdp('Input.dispatchTouchEvent', { type, touchPoints: at.map(([x, y]) => ({ x, y })) })
  const tap = async (x: number, y: number) => { await touch('touchStart', [x, y]); await touch('touchEnd'); await Bun.sleep(100) }
  const middle = async (selector: string): Promise<[number, number]> => { const r = await settledRect(selector); return [r.x + r.width / 2, r.y + r.height / 2] }
  const tapOn = async (selector: string) => tap(...await middle(selector))

  /** A phone on `thread`, the box being written in and the keyboard up. */
  async function writing(thread: string, draft = '') {
    await cdp('Emulation.setTouchEmulationEnabled', { enabled: true })
    await screen(780)
    // Focus as a page in front has it, or `:focus` matches nothing in a Chrome with no window.
    await cdp('Emulation.setFocusEmulationEnabled', { enabled: true })
    // No draft from the spec before.
    await js(`Object.keys(localStorage).filter(k => k.includes('reader')).forEach(k => localStorage.removeItem(k))`)
    await make('forget')
    await fresh(`#/s/web-${thread}`)
    await until(`!!${box} && ${log}.getAttribute('aria-busy') === 'false'`)
    await js(`${box}.focus()`)
    if (draft) await cdp('Input.insertText', { text: draft })
    await screen(430)
    await until(`document.documentElement.hasAttribute('data-keyboard')`)
    await frames()
  }
  /** The next page loaded takes itself to be on an iPhone. Returns an idempotent undo. */
  const asIos = async () => {
    const { identifier } = await cdp('Page.addScriptToEvaluateOnNewDocument', {
      source: `{ const orig = CSS.supports.bind(CSS); CSS.supports = (...a) => a[0] === '-webkit-touch-callout' && a[1] === 'none' ? true : orig(...a) }`,
    })
    let undone = false
    return async () => { if (undone) return; undone = true; await cdp('Page.removeScriptToEvaluateOnNewDocument', { identifier }) }
  }
  const desk = async () => {
    await cdp('Emulation.setTouchEmulationEnabled', { enabled: false })
    await cdp('Emulation.setDeviceMetricsOverride', { width: 1100, height: 700, deviceScaleFactor: 1, mobile: false })
  }

  // Guards: a keyboard that only the box can put away, one that goes on a tap meant for something else, and a draft lost with it.
  test('a tap or a drag down on the messages puts the keyboard away, and nothing else there does', async () => {
    try {
      await writing('otter', 'half a thought')
      // Taller than the other specs' screen, still with the keyboard up: a shorter one can show no message clear of the question and the box.
      await screen(600)
      await frames()
      // Words of a message in the upper part of the chat, and nothing there to press. Asked just before each use: the drags here scroll the
      // chat, by more on one machine than another, and a button or a fold can then be where the words were.
      const find = async (): Promise<[number, number]> => {
        // Until the chat has stopped moving: a drag's scroll can land late, and the words are then not where they were measured.
        await js(`new Promise(done => { const quiet = () => { clearTimeout(timer); timer = setTimeout(() => { ${log}.removeEventListener('scroll', quiet); done(1) }, 300) }; let timer; ${log}.addEventListener('scroll', quiet); quiet() })`)
        // A session's message with nothing to press on it: only there would a tap that leaks through open its time. If none is in view, say so.
        const at = await js(`(() => { const view = ${log}.getBoundingClientRect(), x = 30; for (let y = view.top + 8; y < view.bottom; y += 8) { const e = document.elementFromPoint(x, y); if (e?.closest('.m.session') && !e.closest('a, button, summary, img, video, input, label')) return [x, y] } return 'no session message under ' + document.elementFromPoint(x, view.top + 8)?.className })()`)
        expect(at).toBeArray()
        return at
      }
      let words = await find()
      // A link keeps it.
      await js(`const a = Object.assign(document.createElement('a'), { id: 'link', textContent: 'a link', href: location.hash }); a.style.cssText = 'position:fixed;left:40px;top:120px;z-index:3'; ${log}.append(a)`)
      await tapOn('#link')
      expect(await js(typing)).toBe(true)
      // A finger going up, or a little way down, keeps it.
      for (const to of [-100, 30]) {
        await touch('touchStart', [200, words[1] + 60])
        await touch('touchMove', [200, words[1] + 60 + to])
        await touch('touchEnd')
      }
      await Bun.sleep(100)
      expect(await js(typing)).toBe(true)
      words = await find()
      await touch('touchStart', [200, words[1]])
      await touch('touchMove', [200, words[1] + 90])
      expect(await js(typing)).toBe(false)
      await touch('touchEnd')
      await js(`${box}.focus()`)
      words = await find()
      await tap(...words)
      expect(await js(`[${typing}, ${box}.value, !!document.querySelector('.m.timed')]`)).toEqual([false, 'half a thought', false])
    } finally { await desk() }
  }, 30_000)

  // Guards: the question's one line leading nowhere with the keyboard up, and the tap that opens it choosing an answer.
  test('a tap on the question\'s line puts the keyboard away and opens the whole question', async () => {
    try {
      await make(`ask?id=pixel&text=${encodeURIComponent('Ship the board grouping now, or wait for the holder column that the review asked for?')}&card`)
      await writing('pixel')
      const sent = h.fake.keys.length
      await tapOn('.pin h2')
      expect(await js(`[${typing}, document.querySelector('.pin').classList.contains('full')]`)).toEqual([false, true])
      expect(h.fake.keys.length).toBe(sent)
      // Its own button folds it with the keyboard up, and opens it the same way.
      const card = () => js(`[${typing}, document.querySelector('.pin').classList.contains('full')]`)
      await screen(780)
      await js(`${box}.focus()`)
      await screen(430)
      await until(`document.documentElement.hasAttribute('data-keyboard')`)
      // The open card scrolls inside itself on a short screen.
      const unfold = async () => { await js(`document.querySelector('.pin .unfold').scrollIntoView({ block: 'nearest' })`); await frames(); await tapOn('.pin .unfold') }
      await unfold()
      expect((await card())[1]).toBe(false)
      await js(`${box}.focus()`)
      await frames()
      // As on an iPhone, where a tapped button takes no focus: only the button itself can put the keyboard away.
      await js(`document.querySelector('.pin .unfold').addEventListener('mousedown', e => e.preventDefault())`)
      await unfold()
      expect(await card()).toEqual([false, true])
      // Minimized, it opens as it was before the keyboard came up, and no answer is under the finger.
      await js(`document.querySelector('.pin .hide').click(); ${box}.focus()`)
      await until(`!!document.querySelector('.pin.min')`)
      await tapOn('.pin h2')
      expect(await js(`[${typing}, document.querySelector('.pin').className, !!document.querySelector('.tapped .unsent')]`)).toEqual([false, expect.not.stringMatching(/min|full/), false])
    } finally { await desk() }
  }, 30_000)

  // Guards: a question short enough to fit its one line left with no button to open it, on a phone or a tablet.
  test('a short question on its one line has a button that opens it', async () => {
    try {
      await make('ask?id=pixel&text=Ship+it%3F&card&context=Two+days+more')
      await cdp('Emulation.setTouchEmulationEnabled', { enabled: true })
      for (const width of [390, 1024]) {
        await screen(780, width)
        await fresh('#/s/web-pixel')
        await until(`!!document.querySelector('.pin .card')`)
        await js(`${box}.focus()`)
        await screen(430, width)
        await until(`document.documentElement.hasAttribute('data-keyboard')`)
        await frames()
        expect(await js(`[...document.querySelectorAll('.pin button')].filter(b => b.checkVisibility()).map(b => [b.textContent, b.offsetHeight >= 44])`)).toEqual([['Show more', true]])
        await tapOn('.pin .unfold')
        expect(await js(`[${typing}, document.querySelector('.pin .card .btn').checkVisibility()]`)).toEqual([false, true])
      }
    } finally { await make('answered?id=pixel'); await desk() }
  }, 30_000)

  // Guards: the chat left halfway down a black screen while an iPhone's keyboard slides away (stale viewport readings, the touch hold),
  // and a field taken up again not followed.
  test('leaving the keyboard puts the chat back at once, whatever iOS still says on the way', async () => {
    const state = `[...['--_top', '--_view'].map(p => document.documentElement.style.getPropertyValue(p)), document.documentElement.hasAttribute('data-keyboard'), scrollY]`
    const open = ['380px', '460px', true, 380], shut = ['0px', '780px', false, 0]
    const stale = () => js(`visualViewport.dispatchEvent(new Event('resize')); visualViewport.dispatchEvent(new Event('scroll'))`)
    // As iOS has it: the visual viewport slid down and shortened, the page scrolled behind.
    const up = async () => {
      await js(`${box}.focus({ preventScroll: true }); window.__vv = { top: 380, h: 460 }; document.body.style.minHeight = '2000px'; scrollTo(0, 380); visualViewport.dispatchEvent(new Event('resize'))`)
      await frames()
      expect(await js(state)).toEqual(open)
    }
    // The page's own waits put out of reach: what passes here did not wait for one.
    const unhurry = await hurry({ 50: 20_000, 400: 20_000, 1000: 20_000 })
    let soon: () => Promise<unknown> = async () => {}
    const notIos = await asIos()
    try {
      const faked = async () => {
        await writing('otter')
        await screen(780)
        await js(`window.__vv = { top: 0, h: 780 }; for (const [k, v] of [['offsetTop', 'top'], ['height', 'h']]) Object.defineProperty(visualViewport, k, { configurable: true, get: () => window.__vv[v] })`)
        await up()
      }
      await faked()
      await js(`${box}.blur()`)
      await frames()
      expect(await js(state)).toEqual(shut)
      await stale()
      await frames()
      expect(await js(state)).toEqual(shut)
      await touch('touchStart', [200, 200])
      await stale()
      await frames()
      expect(await js(state)).toEqual(shut)
      await touch('touchEnd')
      // That later touch still has its own hold before the page is put back.
      await js(`scrollTo(0, 380)`)
      await stale()
      await frames()
      expect(await js('scrollY')).toBe(380)
      // Taken up again at once: followed, not held shut.
      await up()
      await js(`${box}.blur(); ${box}.focus({ preventScroll: true })`)
      await frames()
      expect(await js(state)).toEqual(open)
      // The messages take the focus and are not a field: still shut.
      await js(`${box}.blur(); ${log}.focus({ preventScroll: true })`)
      await frames()
      expect(await js(state)).toEqual(shut)
      // The app put away ends the hold: iOS is believed again.
      await js(`dispatchEvent(new Event('pagehide'))`)
      await stale()
      await frames()
      expect((await js(state)).slice(0, 3)).toEqual(open.slice(0, 3))
      await up()
      // A tap: the finger's lift has begun its hold before the click leaves the box.
      await touch('touchStart', [200, 200])
      await touch('touchEnd')
      await js(`${box}.blur()`)
      await frames()
      expect(await js(state)).toEqual(shut)
      // A drag down leaves the box under the finger: nothing moves until it lifts, and then at once.
      await up()
      await touch('touchStart', [200, 200])
      await js(`${box}.blur()`)
      await frames()
      expect(await js(state)).toEqual(open)
      await touch('touchEnd')
      await frames()
      expect(await js(state)).toEqual(shut)
      // Once iOS has caught up, it is listened to again.
      await js(`window.__vv = { top: 0, h: 780 }; visualViewport.dispatchEvent(new Event('resize'))`)
      await frames()
      await js(`window.__vv = { top: 0, h: 700 }; visualViewport.dispatchEvent(new Event('resize'))`)
      await frames()
      expect((await js(state))[1]).toBe('700px')
      // iOS never says it has gone: the screen is not held shut for good.
      soon = await hurry({ 1000: 25 })
      await faked()
      await js(`${box}.blur()`)
      // Past the frame that shuts it, so the height read next is not the one from before.
      await frames()
      await until(`document.documentElement.style.getPropertyValue('--_view') === '460px'`)
      await soon()
      // Not an iPhone: the viewport is believed, so a screen that stayed short keeps the box on it.
      await notIos()
      await writing('otter')
      await js(`${box}.blur()`)
      await frames()
      expect(await js(`document.documentElement.style.getPropertyValue('--_view')`)).toBe('430px')
    } finally { await soon(); await unhurry(); await notIos(); await desk() }
  }, 30_000)

  // Guards: a screen laid out again for every word iOS has about its keyboard, and the newest reply left under it.
  test('takes one update a frame, and a chat at its end stays there as the keyboard opens', async () => {
    try {
      await writing('otter')
      const told = await js(`new Promise(done => { const style = document.documentElement.style, real = style.setProperty; let n = 0; style.setProperty = function (name, value) { if (name === '--_view') n++; real.call(this, name, value) }; for (let i = 0; i < 5; i++) visualViewport.dispatchEvent(new Event('resize')); requestAnimationFrame(() => requestAnimationFrame(() => { style.setProperty = real; done(n) })) })`)
      expect(told).toBe(1)
      await screen(780)
      await js(`${log}.scrollTop = ${log}.scrollHeight`)
      await Bun.sleep(200)
      await screen(430)
      await until(`${log}.scrollHeight - ${log}.scrollTop - ${log}.clientHeight < 2`)
    } finally { await desk() }
  }, 30_000)

  // Guards: a command or a name three layers into the phone's keyboard, a button that closes it, and a `/` that cannot start a command.
  test('offers / and @ a tap away while writing on a phone, and not on a desk', async () => {
    const shown = `[...document.querySelectorAll('.qk')].filter(b => b.checkVisibility()).map(b => b.textContent).join('')`
    try {
      await writing('otter')
      expect(await js(shown)).toBe('/@')
      await tapOn('.qk[aria-label="Commands"]')
      expect(await js(`[${box}.value, ${typing}, !!document.querySelector('.suggest'), ${shown}]`)).toEqual(['/', true, true, '@'])
      await js(`${box}.select()`)
      await cdp('Input.insertText', { text: 'ask' })
      await tapOn('.qk[aria-label="Name a session"]')
      expect(await js(`[${box}.value, ${typing}]`)).toEqual(['ask @', true])
      await js(`${box}.blur()`)
      expect(await js(shown)).toBe('')
    } finally { await desk() }
    await fresh('#/s/web-otter')
    await until(`!!${box}`)
    await js(`${box}.focus()`)
    expect(await js(shown)).toBe('')
  }, 30_000)

  // Guards: the whole screen jumping on Backspace in an empty box, and a Backspace with something to delete, or to compose, swallowed.
  test('only a Backspace with nothing to delete is cancelled', async () => {
    const stopped = (more = '') => js(`!${box}.dispatchEvent(new KeyboardEvent('keydown', { key: 'Backspace', bubbles: true, cancelable: true${more} }))`)
    try {
      await writing('otter')
      expect([await stopped(), await stopped(', isComposing: true')]).toEqual([true, false])
      await cdp('Input.insertText', { text: 'a' })
      expect(await stopped()).toBe(false)
    } finally { await desk() }
  }, 30_000)

  // Guards: an iPhone's caret left where the box was before the keyboard moved it, and a repaint that touches the words or the selection,
  // fires for every step of the keyboard's way or after the box is left, or reaches a browser that has no such fault.
  test('an iPhone has the caret drawn again, once, after the keyboard has settled', async () => {
    // Every offset the box is given from here on, and whether it was painted before being taken back.
    const watch = () => js(`(() => { const el = ${box}; window.__moves = []; window.__watch?.disconnect(); let frames = 0; const tick = () => { frames++; requestAnimationFrame(tick) }; tick()
      let kicked; (window.__watch = new MutationObserver(() => { const p = el.style.position + el.style.top; if (p !== (window.__moves.at(-1)?.[0] ?? '')) { window.__moves.push([p, p ? 0 : frames - kicked]); kicked = frames } })).observe(el, { attributeFilter: ['style'] }) })()`)
    const moves = () => js(`window.__moves`)
    const drawnAgain = () => until(`window.__moves.length >= 2`)
    // The keyboard moves to `height`, and `act` runs as soon as the page has heard, before any timer can.
    const stepThen = async (height: number, act: string) => {
      await js(`new MutationObserver((_, o) => { o.disconnect(); ${act} }).observe(document.documentElement, { attributeFilter: ['style'] })`)
      await screen(height)
      await frames()
      await Bun.sleep(50)
    }
    const notIos = await asIos()
    let unhurry = async () => {}
    try {
      await writing('otter', 'half a thought')
      await js(`${box}.setSelectionRange(2, 6)`)
      // With whatever draft an earlier spec left.
      const words = await js(`${box}.value`)
      await watch()
      for (const height of [470, 450, 420]) { await screen(height); await frames() }
      await drawnAgain()
      // Long enough for a second one, had the earlier steps not been dropped.
      await Bun.sleep(50)
      const seen = await moves()
      expect(seen.map((p: [string, number]) => p[0])).toEqual(['relative1px', ''])
      expect(seen[1][1]).toBeGreaterThanOrEqual(2)
      expect(await js(`[${typing}, ${box}.value, ${box}.selectionStart, ${box}.selectionEnd]`)).toEqual([true, words, 2, 6])
      // From here the wait is short enough to see out, and a shut screen is held however slow the machine is.
      unhurry = await hurry({ 250: 25, 1000: 20_000 })
      await writing('otter')
      await Bun.sleep(50)
      // Left and taken up again at the height it had: the screen was laid out shut between, so the caret is drawn again.
      await js(`${box}.blur()`)
      await frames()
      await watch()
      await js(`${box}.focus()`)
      await drawnAgain()
      // Before it settles: the box left and taken up again, or the app put away. Nothing is drawn for a keyboard step that is past.
      for (const [height, act] of [[440, `${box}.blur(); ${box}.focus()`], [425, `dispatchEvent(new Event('pagehide'))`]] as const) {
        await watch()
        await stepThen(height, act)
        expect(await moves()).toEqual([])
      }
      // The keyboard starts its way a moment before the box has the focus, which the messages then give up.
      await js(`${box}.blur(); ${log}.focus()`)
      await screen(780)
      await frames()
      await watch()
      await stepThen(410, `${box}.focus()`)
      await drawnAgain()
      expect((await moves()).map((m: [string, number]) => m[0])).toEqual(['relative1px', ''])
    } finally {
      await unhurry()
      await notIos()
      await desk()
    }
    const undo = await hurry({ 250: 25 })
    try {
      await writing('otter')
      await watch()
      await screen(400)
      await frames()
      await Bun.sleep(50)
      expect(await moves()).toEqual([])
    } finally { await undo(); await desk() }
  }, 30_000)
})
