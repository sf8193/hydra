import { expect, test } from 'bun:test'
import { describeBrowser } from './browser-harness.js'

describeBrowser('the page in a browser: phone', (h) => {
  const { thrown, cdp, js, until, waitFor, log, click, press, make, open, type, fresh } = h
  // Guards: a phone with no way to send, or one whose Return sends half a message.
  test('sends from a phone with a button, and Return there is a new line', async () => {
    await cdp('Emulation.setTouchEmulationEnabled', { enabled: true })
    await cdp('Emulation.setDeviceMetricsOverride', { width: 390, height: 780, deviceScaleFactor: 1, mobile: true })
    try {
      await fresh('#/s/web-pixel')
      await until(`!!document.querySelector('.send textarea')`)
      // Pressed with nothing to send, it leaves the box its focus.
      expect(await js(`(() => { const t = document.querySelector('.send textarea'), b = document.querySelector('.send .btn'); t.focus(); const kept = !b.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true })); b.click(); return [b.ariaDisabled, kept] })()`)).toEqual(['true', true])
      const before = h.fake.keys.length
      await type('.send textarea', 'one')
      const enter = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 }
      await cdp('Input.dispatchKeyEvent', { type: 'keyDown', text: '\r', ...enter })
      await cdp('Input.dispatchKeyEvent', { type: 'keyUp', ...enter })
      await cdp('Input.insertText', { text: 'two' })
      await until(`document.querySelector('.send textarea').value === 'one\\ntwo'`)
      expect(h.fake.keys.length).toBe(before)
      await click('.send .btn', 'Send')
      await until(`[...document.querySelectorAll('.m.mine')].at(-1)?.textContent.includes('two') && document.querySelector('.send textarea').value === ''`)
      await waitFor(() => h.fake.keys.length > before, 'phone send')
      expect(h.fake.keys.length).toBe(before + 1)
      await js(`location.hash = '#/home'`)
      await until(`!!document.querySelector('.home .box')`)
      await type('.home .box', 'count the geese')
      await click('.home .go button', 'Start')
      await until(`location.hash.startsWith('#/s/')`)
    } finally {
      await cdp('Emulation.setTouchEmulationEnabled', { enabled: false })
      await cdp('Emulation.setDeviceMetricsOverride', { width: 1100, height: 700, deviceScaleFactor: 1, mobile: false })
    }
  }, 20_000)

  // Guards: the message box stuck in its tall shape, a target too small for a finger, and a phone's header that says its state by colour alone.
  test('gives the words the whole box from the second line on, and back, with the header still naming the state', async () => {
    await cdp('Emulation.setTouchEmulationEnabled', { enabled: true })
    await cdp('Emulation.setDeviceMetricsOverride', { width: 390, height: 780, deviceScaleFactor: 1, mobile: true })
    try {
      await fresh('#/s/web-otter')
      await until(`!!document.querySelector('.send textarea') && !!document.querySelector('.bar .now-at')`)
      const tall = () => js(`(() => { const [t, plus, send] = ['textarea', '.clip', '.btn'].map(s => document.querySelector('.send ' + s).getBoundingClientRect()); return [t.bottom <= plus.top, t.left < plus.right, t.right > send.left] })()`)
      expect(await tall()).toEqual([false, false, false])
      await type('.send textarea', 'one\ntwo')
      expect(await tall()).toEqual([true, true, true])
      // 21px from the middle of each, straight up, is still the button.
      expect(await js(`['.clip', '.btn'].map(s => { const b = document.querySelector('.send ' + s), r = b.getBoundingClientRect(); return b.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2 - 21)) })`)).toEqual([true, true])
      await type('.send textarea', 'one')
      expect(await tall()).toEqual([false, false, false])
      // Which one depends on the specs before this.
      // The same words at a new width.
      await type('.send textarea', 'a line that fits a wide box and not a narrow one')
      expect(await tall()).toEqual([true, true, true])
      await cdp('Emulation.setDeviceMetricsOverride', { width: 780, height: 390, deviceScaleFactor: 1, mobile: true })
      await until(`!document.querySelector('.send').hasAttribute('data-tall')`)
      await cdp('Emulation.setDeviceMetricsOverride', { width: 390, height: 780, deviceScaleFactor: 1, mobile: true })
      await until(`document.querySelector('.send').hasAttribute('data-tall')`)
      expect(await js(`document.querySelector('.bar .now-at .dot').checkVisibility() && document.querySelector('.bar .now-at .dot').offsetWidth > 8`)).toBe(true)
      expect(await js(`document.querySelector('.bar .now-at').innerText`)).toMatch(/^(Needs you|Working)$/)
    } finally {
      await cdp('Emulation.setTouchEmulationEnabled', { enabled: false })
      await cdp('Emulation.setDeviceMetricsOverride', { width: 1100, height: 700, deviceScaleFactor: 1, mobile: false })
    }
  }, 20_000)

  // Guards: a thing to do called a call, a card's question said again under the heading, and a "Show less" as wide as the screen.
  test('calls a task an action and a card a call, says the question once, and keeps Show less small', async () => {
    await cdp('Emulation.setDeviceMetricsOverride', { width: 390, height: 780, deviceScaleFactor: 1, mobile: true })
    const ask = (text: string, card = '') => make(`ask?id=pixel&text=${encodeURIComponent(text)}${card}`)
    const task = 'Run `hydra --daemon web slack connect` on the box, then paste the token it prints into the thread here'
    try {
      await make('answered?id=pixel')
      await ask(task)
      await fresh('#/s/web-pixel')
      await until(`!!document.querySelector('.pin.long .unfold')`)
      expect(await js(`document.querySelector('.pin .eyebrow').textContent`)).toBe('Action needed')
      await click('.pin .unfold')
      expect(await js(`document.querySelector('.pin .unfold').offsetWidth < document.querySelector('.pin').clientWidth / 2`)).toBe(true)
      await ask('Merge or hold?', '&card')
      await until(`!!document.querySelector('.pin .card')`)
      expect(await js(`[document.querySelector('.pin .eyebrow').textContent, document.querySelector('.pin').textContent.split('Merge or hold?').length - 1]`)).toEqual(['Needs your call', 1])
    } finally {
      await make('answered?id=pixel')
      await cdp('Emulation.setDeviceMetricsOverride', { width: 1100, height: 700, deviceScaleFactor: 1, mobile: false })
    }
  }, 20_000)

  // Guards: a phone's header saying "Idle", which says nothing there.
  test('shows no state in a phone\'s header for an idle session', async () => {
    await cdp('Emulation.setDeviceMetricsOverride', { width: 390, height: 780, deviceScaleFactor: 1, mobile: true })
    try {
      await make('idle')
      await fresh('#/s/web-quince')
      await until(`document.querySelector('.bar .now-at')?.title === 'Idle'`)
      expect(await js(`document.querySelector('.bar .now-at').checkVisibility()`)).toBe(false)
      await cdp('Emulation.setDeviceMetricsOverride', { width: 1100, height: 700, deviceScaleFactor: 1, mobile: false })
      expect(await js(`document.querySelector('.bar .now-at').checkVisibility()`)).toBe(true)
    } finally {
      await cdp('Emulation.setDeviceMetricsOverride', { width: 1100, height: 700, deviceScaleFactor: 1, mobile: false })
    }
  }, 20_000)

  // Guards: a phone's panel listing something other than the desk's sidebar, staying over the chat picked from it, or costing the chat its
  // draft and place; focus lost on Escape; New task not opening the keyboard; and a swipe that blocks a scroll, takes a sideways one, leaves
  // the panel half open, or moves the page behind.
  test('slides the sessions over a phone\'s screen, and leaves the chat as it was', async () => {
    const names = `[...document.querySelectorAll('.side .row:not(.newtask) .sid')].map(e => e.textContent).join()`
    const shown = `getComputedStyle(document.querySelector('.side')).visibility === 'visible'`
    const at = (width: number) => cdp('Emulation.setDeviceMetricsOverride', { width, height: 700, deviceScaleFactor: 1, mobile: false })
    await at(1100)
    await cdp('Page.navigate', { url: 'about:blank' })
    await open()
    await until(`${names}.includes('otter')`)
    const desk = await js(names)
    await at(390)
    await cdp('Page.navigate', { url: 'about:blank' })
    // A chat opened is read twice, once more as the event stream comes up; a scroll made before that lands is taken back to the end.
    const reads = () => h.fake.reads.filter(p => p === '/api/chats/web-otter').length
    const before = reads()
    await open()
    await waitFor(() => reads() >= before + 2, 'two chat reads on open')
    await until(`${log}.getAttribute('aria-busy') === 'false'`)
    await Bun.sleep(100)
    expect(await js(shown)).toBe(false)
    await type('.send textarea', 'half a thought')
    await js(`${log}.scrollTop = 0`)
    await Bun.sleep(200)
    // The keyboard is up: the screen is short until the panel takes the focus.
    await cdp('Emulation.setDeviceMetricsOverride', { width: 390, height: 420, deviceScaleFactor: 1, mobile: false })
    await Bun.sleep(200)
    await click('.menubtn')
    await until(shown)
    await at(390)
    await until(`document.querySelector('.side').contains(document.activeElement)`)
    expect(await js(`[${names}, document.querySelector('main').inert, document.querySelector('.side').contains(document.activeElement)]`)).toEqual([desk, true, true])
    await press('Escape', 27)
    await until(`!(${shown}) && document.activeElement.classList.contains('menubtn')`)
    expect(await js(`[document.querySelector('.send textarea').value, ${log}.scrollTop, document.activeElement.className]`)).toEqual(['half a thought', 0, 'ico menubtn'])
    await click('.menubtn')
    await until(shown)
    // The box has the focus within the tap itself: nothing is awaited between it and the look.
    expect(await js(`document.querySelector('.newtask').click(); document.activeElement.className`)).toBe('box')
    await click('.menubtn')
    await until(shown)
    await click('.side .row', 'pixel')
    await until(`!(${shown}) && ${log}.getAttribute('aria-label') === 'Messages with pixel'`)
    // A rightward swipe past the left bezel opens it, a leftward one shuts it, and bezel/vertical/leftward-when-closed swipes stay put.
    const settled = (want: 'open' | 'closed' | 'stay') => want === 'stay'
      ? Bun.sleep(400) // past the 200 ms CSS transition on a busy runner so a stray open would show
      : until(`${want === 'open' ? '' : '!'}(${shown}) && document.querySelector('.side').style.transform === ''`)
    const swipe = async (from: [number, number], to: [number, number], want: 'open' | 'closed' | 'stay') => {
      await cdp('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: from[0], y: from[1] }] })
      for (let i = 1; i <= 5; i++) await cdp('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: from[0] + (to[0] - from[0]) * i / 5, y: from[1] + (to[1] - from[1]) * i / 5 }] })
      await cdp('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
      await settled(want)
    }
    await cdp('Emulation.setTouchEmulationEnabled', { enabled: true })
    try {
      await swipe([120, 300], [140, 500], 'stay')
      // Left bezel stays with iOS Back; right outside it opens the drawer.
      await swipe([10, 300], [250, 310], 'stay')
      await swipe([24, 300], [250, 310], 'stay')
      // Leftward swipe when closed must not take the gesture even mid-drag.
      const touches = (type: string, ...points: [number, number][]) => cdp('Input.dispatchTouchEvent', { type, touchPoints: points.map(([x, y], id) => ({ x, y, id })) })
      await touches('touchStart', [200, 300])
      await touches('touchMove', [40, 300])
      expect(await js(`[${shown}, document.querySelector('.side').style.transform]`)).toEqual([false, ''])
      await touches('touchEnd')
      await settled('stay')
      expect(await js(`[${shown}, document.querySelector('.side').style.transform]`)).toEqual([false, ''])
      // Rightward swipe just past the bezel opens it.
      await swipe([25, 300], [250, 310], 'open')
      expect(await js(shown)).toBe(true)
      await swipe([250, 300], [20, 310], 'closed')
      expect(await js(shown)).toBe(false)
      // Rightward swipe from the middle of chat also opens it.
      await swipe([120, 300], [320, 310], 'open')
      expect(await js(shown)).toBe(true)
      await swipe([250, 300], [20, 310], 'closed')
      expect(await js(shown)).toBe(false)
      // A second finger mid-swipe puts it back.
      await touches('touchStart', [120, 300])
      await touches('touchMove', [240, 300])
      await touches('touchStart', [240, 300], [300, 400])
      await touches('touchEnd')
      await settled('stay')
      expect(await js(`[${shown}, document.querySelector('.side').style.transform]`)).toEqual([false, ''])
      // What is touched may leave the page before the finger does.
      await js(`const gone = document.createElement('div'); gone.id = 'gone'; gone.style.cssText = 'position:fixed;left:80px;top:250px;width:100px;height:100px;z-index:2'; document.querySelector('.msgs').append(gone)`)
      await touches('touchStart', [120, 300])
      await touches('touchMove', [280, 300])
      await js(`document.querySelector('#gone').remove()`)
      await touches('touchEnd')
      await settled('open')
      expect(await js(`[${shown}, document.querySelector('.side').style.transform]`)).toEqual([true, ''])
      await swipe([250, 300], [20, 310], 'closed')
      // A guest's row leads to the chat already open: nothing changes but the panel, which shuts.
      await make('guest')
      await click('.menubtn')
      await until(`[...document.querySelectorAll('.side .row')].some(e => e.textContent.includes('wasp'))`)
      await click('.side .row', 'wasp')
      await until(`!(${shown})`)
      // Something scrolled sideways (auto or scroll) keeps a rightward swipe; un-scrolled or overflow-x:hidden still opens it.
      await js(`const tx = document.querySelector('.msgs'); const wide = document.createElement('div'); wide.id = 'wide'; wide.style.cssText = 'position:fixed;left:0;top:200px;width:240px;height:200px;overflow-x:auto;z-index:2'; wide.innerHTML = '<div style="width:900px;height:200px"></div>'; tx.append(wide); wide.scrollLeft = 300`)
      await swipe([100, 300], [320, 300], 'stay')
      expect(await js(shown)).toBe(false)
      await js(`(() => { const w = document.querySelector('#wide'); w.style.overflowX = 'scroll'; w.scrollLeft = 300 })()`)
      await swipe([100, 300], [320, 300], 'stay')
      expect(await js(shown)).toBe(false)
      await js(`(() => { const w = document.querySelector('#wide'); w.style.overflowX = 'hidden'; w.scrollLeft = 300 })()`)
      await swipe([100, 300], [320, 300], 'open')
      expect(await js(shown)).toBe(true)
      await swipe([250, 300], [20, 300], 'closed')
      await js(`(() => { const w = document.querySelector('#wide'); w.style.overflowX = 'auto'; w.scrollLeft = 0 })()`)
      await swipe([100, 300], [320, 300], 'open')
      expect(await js(shown)).toBe(true)
      await swipe([250, 300], [20, 300], 'closed')
      await js(`document.querySelector('#wide').remove()`)
      // Real Finder dialog keeps rightward swipes when closed and leftward swipes when open.
      const k = `dispatchEvent(new KeyboardEvent('keydown', { key: 'k', code: 'KeyK', [/Mac/.test(navigator.platform) ? 'metaKey' : 'ctrlKey']: true }))`
      await js(k)
      await until(`document.querySelector('.finder').open`)
      await swipe([100, 300], [320, 300], 'stay')
      expect(await js(shown)).toBe(false)
      await js(`document.querySelector('.finder').close()`)
      await until(`!document.querySelector('.finder').open`)
      await click('.menubtn')
      await until(shown)
      await js(k)
      await until(`document.querySelector('.finder').open`)
      await swipe([250, 300], [20, 300], 'stay')
      expect(await js(shown)).toBe(true)
      await js(`document.querySelector('.finder').close()`)
      await until(`!document.querySelector('.finder').open`)
      await swipe([250, 300], [20, 300], 'closed')
      // Selected text, message box, input, and open session menu keep rightward swipes.
      await js(`const p = document.createElement('p'); p.id = 'sel'; p.textContent = 'selectable text here'; p.style.cssText = 'position:fixed;left:60px;top:260px;z-index:2'; document.querySelector('.msgs').append(p); const r = document.createRange(); r.selectNodeContents(p); const s = getSelection(); s.removeAllRanges(); s.addRange(r)`)
      await swipe([100, 270], [320, 270], 'stay')
      expect(await js(shown)).toBe(false)
      await js(`getSelection().removeAllRanges(); document.querySelector('#sel').remove()`)
      const ta = await js(`(() => { const r = document.querySelector('.send textarea').getBoundingClientRect(); return [r.left + 40, r.top + r.height / 2] })()`)
      await swipe([ta[0], ta[1]], [ta[0] + 200, ta[1]], 'stay')
      expect(await js(shown)).toBe(false)
      await js(`const inp = document.createElement('input'); inp.id = 'tmp-inp'; inp.style.cssText = 'position:fixed;left:40px;top:260px;width:240px;height:40px;z-index:2'; document.querySelector('.msgs').append(inp)`)
      await swipe([100, 280], [320, 280], 'stay')
      expect(await js(shown)).toBe(false)
      await js(`document.querySelector('#tmp-inp').remove()`)
      // Open session menu keeps rightward swipes.
      await click('.more button')
      await until(`!!document.querySelector('.more > div')`)
      const menu = await js(`(() => { const r = document.querySelector('.more > div').getBoundingClientRect(); return [r.left + 30, r.top + 30] })()`)
      await swipe([menu[0], menu[1]], [menu[0] + 180, menu[1]], 'stay')
      expect(await js(shown)).toBe(false)
      await press('Escape', 27)
      // Pinch-zoomed page keeps rightward pans for itself.
      await cdp('Emulation.setPageScaleFactor', { pageScaleFactor: 2 })
      expect(await js(`visualViewport.scale`)).toBeGreaterThan(1.5)
      await swipe([100, 300], [320, 300], 'stay')
      expect(await js(shown)).toBe(false)
      await cdp('Emulation.setPageScaleFactor', { pageScaleFactor: 1 })
      // A Home scrolled down stays there through a swipe open and shut.
      await cdp('Emulation.setDeviceMetricsOverride', { width: 390, height: 300, deviceScaleFactor: 1, mobile: false })
      await js(`location.hash = '#/home'`)
      await until(`!!document.querySelector('.home')`)
      await js(`scrollTo(0, 150)`)
      const down = await js(`scrollY`)
      expect(down).toBeGreaterThan(0)
      await swipe([120, 150], [320, 150], 'open')
      expect(await js(shown)).toBe(true)
      await swipe([250, 150], [20, 150], 'closed')
      expect(await js(`[${shown}, scrollY]`)).toEqual([false, down])
    } finally {
      await cdp('Emulation.setPageScaleFactor', { pageScaleFactor: 1 })
      await cdp('Emulation.setTouchEmulationEnabled', { enabled: false })
      await js(`sessionStorage.clear()`)
      await at(1100)
      await cdp('Page.navigate', { url: 'about:blank' })
    }
    expect(thrown).toEqual([])
  }, 40_000)

  // Guards: every button on a phone's chat dead until the app is restarted. iOS leaves the page scrolled once its keyboard is gone, and
  // judges taps by that. Chrome has no such keyboard, so the page is made tall and scrolled by hand.
  test('a phone chat puts a page left scrolled back once nothing is typed in, and leaves it while there is', async () => {
    await cdp('Emulation.setDeviceMetricsOverride', { width: 390, height: 780, deviceScaleFactor: 1, mobile: true })
    await fresh('#/s/web-otter')
    await until(`!!document.querySelector('.send textarea')`)
    await js(`document.body.style.minHeight = '2000px'; document.querySelector('.send textarea').focus({ preventScroll: true }); void scrollTo(0, 80)`)
    await Bun.sleep(150)
    expect(await js('scrollY')).toBe(80)
    // A Chrome with no window sends no focusout of its own.
    await js(`(() => { const t = document.querySelector('.send textarea'); t.blur(); t.dispatchEvent(new FocusEvent('focusout', { bubbles: true })) })()`)
    await until('scrollY === 0')
    await cdp('Emulation.setDeviceMetricsOverride', { width: 1100, height: 700, deviceScaleFactor: 1, mobile: false })
  }, 20_000)
})
