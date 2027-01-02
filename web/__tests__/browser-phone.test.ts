import { expect, test } from 'bun:test'
import { startFake } from '../../scripts/web-fake.js'
import { describeBrowser } from './browser-harness.js'

describeBrowser('the page in a browser: phone', (h) => {
  const { thrown, cdp, js, until, waitFor, log, click, press, make, open, type, fresh, frames, flick } = h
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
      // Guards: a column off a wide table's side squeezed to a word a line, so its header row fills the screen.
      await make(`reply?text=${encodeURIComponent('| Run | Passed | Failed | Took | Machine | Commit | Notes about the run |\n|---|---|---|---|---|---|---|\n| before | 46 | 4 | 212 s | mac-mini | 1a2b3c4d | flaky on the slow runner |')}`)
      await until(`!!document.querySelector('.msgs .scrolls th')`)
      expect(await js(`document.querySelector('.msgs .scrolls thead tr').getBoundingClientRect().height`)).toBeLessThan(50)
      // Guards: a row staying lit after a finger taps it, as a touch screen's hover does.
      expect(await js(`(() => { const all = (rules, hover) => [...rules].flatMap(r => r.selectorText ? (r.selectorText.split(',').some(s => s.trim() === '.line:hover') ? [hover] : []) : r.cssRules ? all(r.cssRules, hover || !!r.media?.mediaText.includes('(hover: hover)')) : [])
        return [...document.styleSheets].flatMap(s => all(s.cssRules, false)) })()`)).toEqual([true])
      // Guards: the panel's tabs, the relatives' names and a folded line too small for a finger.
      await make('work?thread=web-otter')
      await until(`!!document.querySelector('.msgs summary')`)
      await click('.ico.flip')
      await until(`!!document.querySelector('.paneled .kin button') && !!document.querySelector('.ptabs button')`)
      expect(await js(`['.ptabs button', '.kin button', 'summary:not(.ico)'].map(s => { const all = [...document.querySelectorAll(s)].filter(e => e.checkVisibility()); return all.length ? Math.min(...all.map(e => e.getBoundingClientRect().height)) >= 44 : s })`)).toEqual([true, true, true])
      await click('.ico.flip')
    } finally {
      await cdp('Emulation.setTouchEmulationEnabled', { enabled: false })
      await cdp('Emulation.setDeviceMetricsOverride', { width: 1100, height: 700, deviceScaleFactor: 1, mobile: false })
    }
  }, 20_000)

  // Guards: a card's question said again under the heading, and a "Show less" as wide as the screen.
  test('calls a card a call, says the question once, and keeps Show less small', async () => {
    await cdp('Emulation.setDeviceMetricsOverride', { width: 390, height: 780, deviceScaleFactor: 1, mobile: true })
    const task = 'Run `hydra --daemon web slack connect` on the box, then paste the token it prints into the thread here'
    try {
      await make('answered?id=pixel')
      await make(`ask?id=pixel&text=${encodeURIComponent(task)}&card&context=${encodeURIComponent('A line of why.\n'.repeat(6))}`)
      await fresh('#/s/web-pixel')
      await until(`!!document.querySelector('.pin.long .unfold')`)
      expect(await js(`[document.querySelector('.pin .eyebrow').textContent, document.querySelector('.pin').textContent.split(${JSON.stringify(task)}).length - 1]`)).toEqual(['Needs your call', 1])
      await click('.pin .unfold')
      expect(await js(`document.querySelector('.pin .unfold').offsetWidth < document.querySelector('.pin').clientWidth / 2`)).toBe(true)
    } finally {
      await make('answered?id=pixel')
      await cdp('Emulation.setDeviceMetricsOverride', { width: 1100, height: 700, deviceScaleFactor: 1, mobile: false })
    }
  }, 20_000)

  // Guards: every open card stacked over the message box, a question said twice, answers behind an unfold, "pick" broken over two lines, a
  // double tap answering the next card, a read of the board sending the operator back to the first, and plain asks as headings over a card.
  test('shows one decision card at a time, and steps through the rest', async () => {
    await cdp('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true })
    const question = (n: number) => `Which of the two should number ${n} use from now on?`
    const shown = `[[...document.querySelectorAll('.pin h2')].map(h => h.textContent).join('|'), document.querySelector('.pin .cardnav span')?.textContent]`
    const on = (n: number, at: string) => until(`JSON.stringify(${shown}) === ${JSON.stringify(JSON.stringify([question(n), at]))}`)
    try {
      await make('answered?id=pixel')
      for (let n = 1; n <= 8; n++) await make(`ask?id=pixel&since=${n}&text=${encodeURIComponent(question(n))}&card&context=Why+${n}&label=${encodeURIComponent('Keep the limit as it is today and look at it again once the release is out')}`)
      await make('ask?id=pixel&since=9&text=Read+the+notes')
      await make('ask?id=pixel&since=10&text=Check+the+page')
      await fresh('#/s/web-pixel')
      await on(1, '1 of 8')
      expect(await js(`(() => {
        const pin = document.querySelector('.pin'), box = pin.getBoundingClientRect(), pick = pin.querySelector('.pick')
        const buttons = [...pin.querySelectorAll('.card .btn')].map(b => b.getBoundingClientRect())
        return {
          cards: pin.querySelectorAll('.card').length, said: pin.textContent.split(${JSON.stringify(question(1))}).length - 1, context: pin.querySelector('.context').textContent,
          inSight: buttons.length === 2 && buttons.every(r => r.height >= 44 && r.top >= box.top && r.bottom <= box.bottom),
          unfold: pin.querySelector('.unfold').checkVisibility(),
          pickLines: Math.round(pick.clientHeight / parseFloat(getComputedStyle(pick).lineHeight)), pickCut: pick.scrollWidth > pick.clientWidth,
          steps: [...pin.querySelectorAll('.cardnav button')].every(b => b.offsetWidth >= 44 && b.offsetHeight >= 44),
          others: [pin.querySelector('.others').open, pin.querySelector('.others summary').textContent],
          wide: document.documentElement.scrollWidth > 390 || pin.scrollWidth > pin.clientWidth,
        }
      })()`)).toEqual({ cards: 1, said: 1, context: 'Why 1', inSight: true, unfold: false, pickLines: 1, pickCut: false, steps: true, others: [false, '+ 2 other items'], wide: false })
      await click('[aria-label="Previous decision"]')
      await on(8, '8 of 8')
      await click('[aria-label="Next decision"]')
      await on(1, '1 of 8')
      await click('[aria-label="Next decision"]')
      await on(2, '2 of 8')
      const before = h.fake.acts.length
      await click('.pin .card .btn', 'Monday')
      await on(3, '2 of 7')
      // The second of a double tap.
      await click('.pin .card .btn', 'Monday')
      await frames()
      expect(await js(shown)).toEqual([question(3), '2 of 7'])
      // Sent, and the board read again without it: still on the third.
      await waitFor(() => h.fake.acts.length > before, 'the answer arrived')
      await until(`!document.querySelector('.tapped .unsent')`)
      await make('ask?id=pixel&since=11&text=One+more')
      await until(`document.querySelector('.pin .others summary').textContent === '+ 3 other items'`)
      expect([await js(shown), h.fake.acts.length - before]).toEqual([[question(3), '2 of 7'], 1])
      // The last answered: its question goes with it, and the rest are reminders at once, not headings, before the board is read again.
      await make('answered?id=pixel')
      await make(`ask?id=pixel&since=1&text=${encodeURIComponent(question(1))}&card`)
      await make('ask?id=pixel&since=9&text=Read+the+notes')
      await fresh('#/s/web-pixel')
      await until(`!!document.querySelector('.pin .card')`)
      await click('.pin .card .btn', 'Monday')
      await until(`!!document.querySelector('.tapped .unsent')`)
      expect(await js(`[!!document.querySelector('.pin'), [...document.querySelectorAll('.remind li a, .remind li>span')].map(e => e.textContent)]`)).toEqual([false, ['Read the notes']])
    } finally {
      await make('answered?id=pixel')
      await cdp('Emulation.setDeviceMetricsOverride', { width: 1100, height: 700, deviceScaleFactor: 1, mobile: false })
    }
  }, 20_000)

  const threeCards = async (hash: string) => {
    await make('answered?id=pixel')
    for (const [i, q] of ['First?', 'Second?', 'Third?'].entries()) await make(`ask?id=pixel&since=${i - 99}&text=${encodeURIComponent(q)}&card`)
    await fresh(hash)
  }
  const onCard = (box: string, question: string, at: string) => until(`JSON.stringify([document.querySelector('${box} h2')?.textContent, document.querySelector('${box} .cardnav span')?.textContent]) === ${JSON.stringify(JSON.stringify([question, at]))}`)

  // Guards: a card hydra refused the answer to taking the screen back, so that a press meant for the next one answers it again.
  test('a refused answer\'s card rejoins the count and leaves the one on screen', async () => {
    try {
      await threeCards('#/s/web-pixel')
      await onCard('.pin', 'First?', '1 of 3')
      await make('fail')
      const before = h.fake.acts.length
      await click('.pin .card .btn', 'Today')
      await onCard('.pin', 'Second?', '1 of 2')
      await waitFor(() => h.fake.acts.length > before, 'the refused answer')
      await onCard('.pin', 'Second?', '2 of 3')
      await click('.pin .card .btn', 'Monday')
      await onCard('.pin', 'Third?', '2 of 2')
      // Taken back, its own card comes up, and takes a press at once.
      await click('.tapped .btn', 'Undo')
      await onCard('.pin', 'Second?', '2 of 3')
      await click('.pin .card .btn', 'Monday')
      await onCard('.pin', 'Third?', '2 of 2')
    } finally { await make('answered?id=pixel') }
  }, 20_000)

  // Guards: words typed under one card standing for cards not yet seen, or reaching the session with nothing to say which they answer.
  test('words typed under a card answer that card alone, by name', async () => {
    try {
      for (const [hash, box, input] of [['#/turn', '.qa', '.turn input.reply'], ['#/s/web-pixel', '.pin', '.send textarea']] as const) {
        await threeCards(hash)
        await onCard(box, 'First?', '1 of 3')
        const before = h.fake.posts.length
        await type(input, 'the blue one')
        await press('Enter', 13)
        await waitFor(() => h.fake.posts.length > before, 'the reply')
        expect([h.fake.posts.at(-1)!.text, h.fake.writtenTo.at(-1)!.asks]).toEqual(['You asked "First?" I say: the blue one', [expect.stringMatching(/^c\d+$/)]])
        // Words close no card, so the chat still shows it; the question screen goes on.
        await (hash === '#/turn' ? onCard(box, 'Second?', '1 of 2') : onCard(box, 'First?', '1 of 3'))
      }
      await make('answered?id=pixel')
      await make('ask?id=pixel&since=-99&text=First%3F&card')
      await make('ask?id=pixel&since=-98&text=Read+it')
      await fresh('#/turn')
      await until(`document.querySelector('.qa h2')?.textContent === 'First?'`)
      const before = h.fake.posts.length
      await type('.turn input.reply', 'yes')
      await press('Enter', 13)
      await waitFor(() => h.fake.posts.length > before, 'the reply beside a reminder')
      expect(h.fake.posts.at(-1)!.text).toBe('You asked "First?" I say: yes')
      await until(`document.querySelector('.qa h2')?.textContent === 'Read it'`)
    } finally { await make('answered?id=pixel') }
  }, 20_000)

  // Guards: the answer to one card refused, or taken for the other's, because another in the same words was answered first.
  test('two cards in the same words are two questions, each with its own answer', async () => {
    try {
      await make('answered?id=pixel')
      for (const since of [-99, -98]) await make(`ask?id=pixel&since=${since}&text=Which%3F&card`)
      await fresh('#/s/web-pixel')
      await onCard('.pin', 'Which?', '1 of 2')
      const before = h.fake.keys.length
      await type('.send textarea', 'red')
      await press('Enter', 13)
      await waitFor(() => h.fake.keys.length > before, 'the first answer')
      await click('[aria-label="Next decision"]')
      await onCard('.pin', 'Which?', '2 of 2')
      await type('.send textarea', 'blue')
      await press('Enter', 13)
      await waitFor(() => h.fake.keys.length > before + 1, 'the second answer')
      const [first, second] = h.fake.writtenTo.slice(-2)
      expect([first!.asks!.length, second!.asks!.length, second!.asks![0] === first!.asks![0]]).toEqual([1, 1, false])
    } finally { await make('answered?id=pixel') }
  }, 20_000)

  // Guards: Later under one card putting off cards not yet seen.
  test('Later under a card puts off that card alone, and the next comes up', async () => {
    const clearLater = () => fetch(`${h.fake.url}/api/quiet`, { method: 'POST', body: JSON.stringify({ kind: 'snooze', askIds: Object.keys(h.fake.later()), until: 0 }) })
    try {
      for (const [hash, box, later] of [['#/turn', '.qa', '.rest'], ['#/s/web-pixel', '.pin', '.pin']] as const) {
        await threeCards(hash)
        await onCard(box, 'First?', '1 of 3')
        await click(`${later} .btn`, 'Later')
        await until(`document.querySelector('${later}').textContent.includes('In 2 hours')`)
        await click(`${later} .btn`, 'In 2 hours')
        await onCard(box, 'Second?', '1 of 2')
        await waitFor(() => Object.keys(h.fake.later()).length > 0, 'Later to reach the server')
        expect(Object.keys(h.fake.later())).toEqual([expect.stringMatching(/^c\d+$/)])
        await clearLater()
      }
    } finally { await clearLater(); await make('answered?id=pixel') }
  }, 20_000)

  // Guards: an answer by keyboard dropping the focus to the page, or onto an answer the next Enter would give.
  test('Enter on an answer moves the focus to the next card\'s question', async () => {
    try {
      for (const [hash, box] of [['#/turn', '.qa'], ['#/s/web-pixel', '.pin']] as const) {
        await threeCards(hash)
        await onCard(box, 'First?', '1 of 3')
        await until(`!document.querySelector('.picks')?.inert`)
        await js(`document.querySelector('.card .btn').focus()`)
        await press('Enter', 13)
        await onCard(box, 'Second?', '1 of 2')
        expect(await js(`[document.activeElement.tagName, document.activeElement.textContent]`)).toEqual(['H2', 'Second?'])
      }
    } finally { await make('answered?id=pixel') }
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

  // Guards: iOS rubber-band bounces shifting a fixed chat or fighting a finger drag, while keeping --_top tracking and unshift for the keyboard.
  test('contains chat overscroll, aligns --_top with keyboard/typing state, and holds unshift through post-touch settle', async () => {
    await cdp('Emulation.setDeviceMetricsOverride', { width: 390, height: 780, deviceScaleFactor: 1, mobile: true })
    await cdp('Emulation.setTouchEmulationEnabled', { enabled: true })
    await cdp('Emulation.setFocusEmulationEnabled', { enabled: true })
    // Simulate iOS CSS capability before watchKeyboard() runs so its iOS-only touchmove guard attaches.
    const { identifier: iosScript } = await cdp('Page.addScriptToEvaluateOnNewDocument', {
      source: `{ const orig = CSS.supports.bind(CSS); CSS.supports = (...a) => a[0] === '-webkit-touch-callout' && a[1] === 'none' ? true : orig(...a) }`,
    })
    const frame = () => js(`new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => done(1))))`)
    try {
      await fresh('#/s/web-otter')
      await until(`!!document.querySelector('.msgs')`)
      expect(await js(`[getComputedStyle(document.querySelector('.msgs')).overscrollBehaviorY, getComputedStyle(document.querySelector('.send textarea')).overscrollBehaviorY, getComputedStyle(document.documentElement).overscrollBehaviorY, getComputedStyle(document.body).overscrollBehaviorY]`)).toEqual(['contain', 'contain', 'none', 'none'])
      // Probe the layout.css containment rule on overlay/panel/turn scrollers inside .insession without altering rendered layout.
      expect(await js(`(() => {
        const host = document.querySelector('.app.insession')
        const probe = (html) => { const d = document.createElement('div'); d.innerHTML = html; const el = d.firstElementChild; host.append(el); const v = getComputedStyle(el.matches('.term,.finder,.reason,.dock') ? el.firstElementChild : el).overscrollBehaviorY; el.remove(); return v }
        return [
          '<div class="term"><pre></pre></div>', '<dialog class="finder"><ul></ul></dialog>', '<div id="hydras"></div>',
          '<div class="pvw"></div>', '<div class="pvc"></div>', '<div class="deck"></div>', '<div class="wgrid"></div>',
          '<div class="pin"></div>', '<div class="reason"><div class="files"></div></div>',
          '<div class="dock"><div class="suggest"></div></div>', '<div class="dock"><div class="held"></div></div>',
        ].map(probe)
      })()`)).toEqual(Array(11).fill('contain'))
      await js(`(() => {
        window.__vv = { top: 0, h: 780, scale: 1 }
        Object.defineProperty(visualViewport, 'offsetTop', { configurable: true, get: () => window.__vv.top })
        Object.defineProperty(visualViewport, 'height', { configurable: true, get: () => window.__vv.h })
        Object.defineProperty(visualViewport, 'scale', { configurable: true, get: () => window.__vv.scale })
      })()`)
      // Idle (keyboard closed, not typing): rubber-band offsetTop bounce leaves --_top at 0px.
      await js(`window.__vv.top = 60; visualViewport.dispatchEvent(new Event('scroll'))`)
      await frame()
      expect(await js(`document.documentElement.style.getPropertyValue('--_top')`)).toBe('0px')
      // Typing with keyboard closed (hardware/floating keyboard): focusin alone tracks offsetTop, and stays aligned on blur while a touch holds unshift.
      await js(`document.body.style.minHeight = '2000px'; document.querySelector('.send textarea').focus({ preventScroll: true })`)
      await frame()
      expect(await js(`[document.documentElement.hasAttribute('data-keyboard'), document.documentElement.style.getPropertyValue('--_top')]`)).toEqual([false, '60px'])
      await cdp('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: 200, y: 300 }] })
      await js(`scrollTo(0, 80); document.querySelector('.send textarea').blur(); document.querySelector('.send textarea').dispatchEvent(new FocusEvent('focusout', { bubbles: true })); visualViewport.dispatchEvent(new Event('scroll'))`)
      expect(await js(`new Promise(done => setTimeout(() => done([document.documentElement.style.getPropertyValue('--_top'), scrollY]), 80))`)).toEqual(['60px', 80])
      // Post-touchEnd hold survives a concurrent focusout past 50 ms; --_top tracks offsetTop until offsetTop itself settles to 0.
      await cdp('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
      await js(`document.querySelector('.send textarea').dispatchEvent(new FocusEvent('focusout', { bubbles: true })); window.dispatchEvent(new Event('scroll'))`)
      expect(await js(`new Promise(done => setTimeout(() => done(scrollY), 80))`)).toBe(80)
      await until('scrollY === 0')
      expect(await js(`document.documentElement.style.getPropertyValue('--_top')`)).toBe('60px')
      await js(`window.__vv.top = 0; visualViewport.dispatchEvent(new Event('scroll'))`)
      await frame()
      expect(await js(`document.documentElement.style.getPropertyValue('--_top')`)).toBe('0px')
      // Touch starting inside a stopPropagation() subtree is still tracked via capture; visibilitychange(hidden -> visible) clears and unshifts.
      await js(`(() => {
        const stop = document.createElement('div')
        stop.id = 'stop-touch'
        stop.addEventListener('touchstart', e => e.stopPropagation())
        document.querySelector('.msgs').append(stop)
        window.__vv.top = 0
        const t = new Touch({ identifier: 77, target: stop, clientX: 50, clientY: 50 })
        stop.dispatchEvent(new TouchEvent('touchstart', { bubbles: true, touches: [t], changedTouches: [t] }))
        scrollTo(0, 80)
        window.dispatchEvent(new Event('scroll'))
      })()`)
      await frame()
      expect(await js('scrollY')).toBe(80)
      await js(`(() => {
        Object.defineProperty(document, 'hidden', { configurable: true, get: () => true })
        document.dispatchEvent(new Event('visibilitychange'))
        Object.defineProperty(document, 'hidden', { configurable: true, get: () => false })
        document.dispatchEvent(new Event('visibilitychange'))
        document.querySelector('#stop-touch')?.remove()
      })()`)
      await until('scrollY === 0')
      // pagehide clears a wedged touch so unshift works again.
      await js(`(() => {
        const el = document.querySelector('.msgs')
        const t = new Touch({ identifier: 66, target: el, clientX: 50, clientY: 50 })
        el.dispatchEvent(new TouchEvent('touchstart', { bubbles: true, touches: [t], changedTouches: [t] }))
        scrollTo(0, 80)
        window.dispatchEvent(new Event('scroll'))
      })()`)
      await frame()
      expect(await js('scrollY')).toBe(80)
      await js(`window.dispatchEvent(new Event('pagehide')); window.dispatchEvent(new Event('scroll'))`)
      await until('scrollY === 0')
      // Reconciles a dropped touchcancel on the next touchstart, and a detached target ending via touchcancel still clears active state.
      await js(`(() => {
        const el = document.createElement('div')
        document.querySelector('.msgs').append(el)
        const dropped = new Touch({ identifier: 88, target: el, clientX: 40, clientY: 40 })
        el.dispatchEvent(new TouchEvent('touchstart', { bubbles: true, touches: [dropped], changedTouches: [dropped] }))
        const t = new Touch({ identifier: 99, target: el, clientX: 50, clientY: 50 })
        el.dispatchEvent(new TouchEvent('touchstart', { bubbles: true, touches: [t], changedTouches: [t] }))
        scrollTo(0, 80)
        el.remove()
        el.dispatchEvent(new TouchEvent('touchcancel', { bubbles: true, touches: [], changedTouches: [t] }))
      })()`)
      await frame()
      expect(await js('scrollY')).toBe(80)
      await until('scrollY === 0')
      // Keyboard open without focus (closing animation): --_top keeps tracking offsetTop while unshift runs.
      await js(`document.body.style.minHeight = '2000px'; scrollTo(0, 80); window.__vv.h = 430; window.__vv.top = 60; visualViewport.dispatchEvent(new Event('resize'))`)
      await frame()
      expect(await js(`[document.documentElement.hasAttribute('data-keyboard'), document.documentElement.style.getPropertyValue('--_top'), scrollY]`)).toEqual([true, '60px', 0])
      // Keyboard closed and offsetTop cleared: data-keyboard drops and --_top returns to 0px.
      await js(`window.__vv.h = 780; window.__vv.top = 0; visualViewport.dispatchEvent(new Event('resize'))`)
      await frame()
      expect(await js(`[document.documentElement.hasAttribute('data-keyboard'), document.documentElement.style.getPropertyValue('--_top')]`)).toEqual([false, '0px'])
      // Leaving a session clears any wedged touch so returning to a session unshifts normally.
      await js(`(() => {
        const el = document.querySelector('.msgs')
        const t = new Touch({ identifier: 55, target: el, clientX: 50, clientY: 50 })
        el.dispatchEvent(new TouchEvent('touchstart', { bubbles: true, touches: [t], changedTouches: [t] }))
        location.hash = '#/home'
      })()`)
      await until(`!!document.querySelector('.home .box')`)
      await frame()
      await js(`location.hash = '#/s/web-otter'`)
      await until(`!!document.querySelector('.app.insession')`)
      await js(`document.body.style.minHeight = '2000px'; scrollTo(0, 80); window.dispatchEvent(new Event('scroll'))`)
      await until('scrollY === 0')
      // Non-scrollable vertical drags (even with keyboard open) cancel touchmove after SLOP_PX so iOS WebKit cannot bounce visualViewport;
      // horizontal drags with early vertical wobble, overflowing vertical scrolls, mid-drag reversals, and textarea selections pass through.
      await js(`window.__vv.h = 430; window.__vv.top = 0; visualViewport.dispatchEvent(new Event('resize'))`)
      await frame()
      expect(await js(`(() => {
        const host = document.querySelector('.app.insession')
        const drag = (el, id, pts) => {
          const t0 = new Touch({ identifier: id, target: el, clientX: pts[0][0], clientY: pts[0][1] })
          el.dispatchEvent(new TouchEvent('touchstart', { bubbles: true, cancelable: true, touches: [t0], changedTouches: [t0] }))
          const prevented = pts.slice(1).map(([x, y]) => {
            const t = new Touch({ identifier: id, target: el, clientX: x, clientY: y })
            const mv = new TouchEvent('touchmove', { bubbles: true, cancelable: true, touches: [t], changedTouches: [t] })
            el.dispatchEvent(mv)
            return mv.defaultPrevented
          })
          const end = new Touch({ identifier: id, target: el, clientX: pts.at(-1)[0], clientY: pts.at(-1)[1] })
          el.dispatchEvent(new TouchEvent('touchend', { bubbles: true, cancelable: true, touches: [], changedTouches: [end] }))
          return prevented
        }
        const short = document.createElement('div')
        short.style.cssText = 'overflow-y:auto;height:100px'
        short.innerHTML = '<div style="height:40px">short</div>'
        // A leftward drag is the chat panel's swipe, which cancels moves of its own: kept from the app, the keyboard's still hears it.
        short.addEventListener('touchstart', e => e.stopPropagation())
        host.append(short)
        const tall = document.createElement('div')
        tall.style.cssText = 'overflow-y:auto;height:100px'
        tall.innerHTML = '<div style="height:300px">tall</div>'
        host.append(tall)
        const ta = document.querySelector('.send textarea')
        ta.value = 'abc'; ta.selectionStart = 0; ta.selectionEnd = 3
        const res = [
          drag(short.firstChild, 101, [[50, 50], [50, 30]]),                        // non-scrollable down -> prevented
          drag(short.firstChild, 102, [[65, 50], [65, 51], [50, 51], [50, 70]]),     // early wobble then horizontal lock -> stays allowed
          drag(tall.firstChild, 103, [[50, 50], [50, 30]]),                          // scrollable down from top -> allowed
          drag(tall.firstChild, 104, [[50, 20], [50, 40], [50, 21], [51, 21]]),      // upward at top prevented, reversal down allowed, pure-X jitter keeps lastDir (-1)
          drag(ta, 106, [[50, 50], [50, 30]]),                                       // textarea selection -> allowed
        ]
        tall.scrollTop = 200
        res.push(drag(tall.firstChild, 105, [[50, 50], [50, 30]]))                   // scrollable down at bottom -> prevented
        // Multi-touch tap (no 2-finger touchmove) resets origin/axis/lastDir so lifting f2 can lock horizontally.
        const s = short.firstChild
        const f1a = new Touch({ identifier: 107, target: s, clientX: 50, clientY: 50 })
        const f1b = new Touch({ identifier: 107, target: s, clientX: 50, clientY: 10 })
        const f2 = new Touch({ identifier: 108, target: s, clientX: 80, clientY: 80 })
        const f1c = new Touch({ identifier: 107, target: s, clientX: 80, clientY: 10 })
        s.dispatchEvent(new TouchEvent('touchstart', { bubbles: true, cancelable: true, touches: [f1a], changedTouches: [f1a] }))
        const mv1 = new TouchEvent('touchmove', { bubbles: true, cancelable: true, touches: [f1b], changedTouches: [f1b] })
        s.dispatchEvent(mv1)
        s.dispatchEvent(new TouchEvent('touchstart', { bubbles: true, cancelable: true, touches: [f1b, f2], changedTouches: [f2] }))
        s.dispatchEvent(new TouchEvent('touchend', { bubbles: true, cancelable: true, touches: [f1b], changedTouches: [f2] }))
        const mv2 = new TouchEvent('touchmove', { bubbles: true, cancelable: true, touches: [f1c], changedTouches: [f1c] })
        s.dispatchEvent(mv2)
        s.dispatchEvent(new TouchEvent('touchend', { bubbles: true, cancelable: true, touches: [], changedTouches: [f1c] }))
        res.push([mv1.defaultPrevented, mv2.defaultPrevented])
        ta.value = ''
        short.remove(); tall.remove()
        return res
      })()`)).toEqual([[true], [false, false, false], [false], [true, false, false], [false], [true], [true, false]])
      // Leaving a session while data-keyboard is set clears data-keyboard on Home.
      expect(await js(`document.documentElement.hasAttribute('data-keyboard')`)).toBe(true)
      await js(`location.hash = '#/home'`)
      await until(`!!document.querySelector('.home .box')`)
      await frame()
      expect(await js(`document.documentElement.hasAttribute('data-keyboard')`)).toBe(false)
      await js(`location.hash = '#/s/web-otter'`)
      await until(`!!document.querySelector('.app.insession')`)
      await js(`window.__vv.h = 780; visualViewport.dispatchEvent(new Event('resize'))`)
      await frame()
      // Leaving a session while pinch-zoomed still clears following and any active touch.
      await js(`(() => {
        window.__vv.scale = 1; window.__vv.top = 60
        document.querySelector('.send textarea').focus({ preventScroll: true })
      })()`)
      await frame()
      expect(await js(`document.documentElement.style.getPropertyValue('--_top')`)).toBe('60px')
      await js(`(() => {
        const el = document.querySelector('.msgs')
        const t = new Touch({ identifier: 44, target: el, clientX: 50, clientY: 50 })
        el.dispatchEvent(new TouchEvent('touchstart', { bubbles: true, touches: [t], changedTouches: [t] }))
        window.__vv.scale = 2
        document.querySelector('.send textarea').blur()
        location.hash = '#/home'
      })()`)
      await until(`!!document.querySelector('.home .box')`)
      await frame()
      await js(`location.hash = '#/s/web-otter'`)
      await until(`!!document.querySelector('.app.insession')`)
      await js(`window.__vv.scale = 1; window.__vv.top = 60; document.body.style.minHeight = '2000px'; scrollTo(0, 80); visualViewport.dispatchEvent(new Event('resize'))`)
      await frame()
      await until('scrollY === 0')
      expect(await js(`document.documentElement.style.getPropertyValue('--_top')`)).toBe('0px')
      // Home scrolls normally without the session overscroll lock, and focusing Home's box does not leak following into a session.
      await js(`location.hash = '#/home'`)
      await until(`!!document.querySelector('.home .box')`)
      expect(await js(`[getComputedStyle(document.documentElement).overscrollBehaviorY, getComputedStyle(document.body).overscrollBehaviorY]`)).toEqual(['auto', 'auto'])
      await js(`window.__vv.top = 60; document.querySelector('.home .box').focus({ preventScroll: true })`)
      await frame()
      expect(await js(`document.documentElement.style.getPropertyValue('--_top')`)).toBe('0px')
      await js(`location.hash = '#/s/web-otter'`)
      await until(`!!document.querySelector('.app.insession')`)
      await frame()
      expect(await js(`document.documentElement.style.getPropertyValue('--_top')`)).toBe('0px')
    } finally {
      await js(`(() => {
        if (window.__vv) {
          delete visualViewport.offsetTop
          delete visualViewport.height
          delete visualViewport.scale
          delete window.__vv
        }
        delete document.hidden
        document.body.style.minHeight = ''
      })()`)
      await cdp('Page.removeScriptToEvaluateOnNewDocument', { identifier: iosScript })
      await cdp('Page.navigate', { url: 'about:blank' })
      await cdp('Emulation.setFocusEmulationEnabled', { enabled: false })
      await cdp('Emulation.setTouchEmulationEnabled', { enabled: false })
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
    await open()
    await until(`performance.getEntriesByType('resource').filter(e => e.name.split('?')[0].endsWith('/api/chats/web-otter') && e.responseEnd).length >= 2 && ${log}.getAttribute('aria-busy') === 'false'`)
    // The answer's body is read after its end is timed.
    await js(`new Promise(done => setTimeout(done, 50))`)
    await frames()
    expect(await js(shown)).toBe(false)
    await type('.send textarea', 'half a thought')
    await js(`${log}.scrollTop = 0`)
    await frames()
    // The keyboard is up: the screen is short until the panel takes the focus.
    await cdp('Emulation.setDeviceMetricsOverride', { width: 390, height: 420, deviceScaleFactor: 1, mobile: false })
    await frames()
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
    // With motion reduced (below) the panel has no transition, so a stray open or shut is on the page as soon as it is drawn.
    const settled = (want: 'open' | 'closed' | 'stay') => want === 'stay'
      ? frames()
      : until(`${want === 'open' ? '' : '!'}(${shown}) && document.querySelector('.side').style.transform === ''`)
    const swipe = async (from: [number, number], to: [number, number], want: 'open' | 'closed' | 'stay') => {
      await flick(from, to)
      await settled(want)
    }
    await cdp('Emulation.setTouchEmulationEnabled', { enabled: true })
    try {
      await cdp('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] })
      await swipe([120, 300], [140, 500], 'stay')
      // Left bezel stays with iOS Back; right outside it opens the drawer.
      await swipe([10, 300], [250, 310], 'stay')
      await swipe([24, 300], [250, 310], 'stay')
      // A leftward swipe when closed is the chat panel's, never the sessions'; let go short, the panel goes back.
      const touches = (type: string, ...points: [number, number][]) => cdp('Input.dispatchTouchEvent', { type, touchPoints: points.map(([x, y], id) => ({ x, y, id })) })
      await touches('touchStart', [200, 300])
      await touches('touchMove', [150, 300])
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
      // After two fingers at once, Chrome drops every touch of the next page navigated to. A reload, with touch still on, clears that.
      try {
        await js(`window.__beforeReload = 1`)
        await cdp('Page.reload')
        await until(`!window.__beforeReload && document.readyState === 'complete'`)
      } finally {
        await cdp('Emulation.setPageScaleFactor', { pageScaleFactor: 1 })
        await cdp('Emulation.setEmulatedMedia', { features: [] })
        await cdp('Emulation.setTouchEmulationEnabled', { enabled: false })
        await js(`sessionStorage.clear()`)
        await at(1100)
        await cdp('Page.navigate', { url: 'about:blank' })
      }
    }
    expect(thrown).toEqual([])
  }, 40_000)

  // Guards: a phone's chat panel that a swipe does not bring or send away, that takes the sessions' swipe or iOS Back, takes a scroll from
  // wide code, shows or takes taps while shut, or is left half way by a second finger, Escape, another chat or another width.
  test('slides a chat\'s panel in from the right under a finger, and back', async () => {
    const at = (width: number) => cdp('Emulation.setDeviceMetricsOverride', { width, height: 700, deviceScaleFactor: 1, mobile: false })
    // Made in the page, and heard at once: what a move did is there to read on the next line. `on` is what the first finger landed on.
    const touch = (type: string, ...x: number[]) => js(`(() => { const all = ${JSON.stringify(x)}.map((x, i) => new Touch({ identifier: i, target: window.on, clientX: x, clientY: 300 }));
      window.on.dispatchEvent(new TouchEvent('${type}', { bubbles: true, cancelable: true, touches: all })) })()`)
    const press = (selector: string) => js(`window.on = document.querySelector('${selector}'); 1`)
    const swipe = async (selector: string, from: number, to: number) => { await press(selector); await touch('touchstart', from); await touch('touchmove', to); await touch('touchend') }
    const state = () => js(`[!!document.querySelector('.paneled'), !!document.querySelector('.sessions-open'), document.querySelector('.work')?.style.transform ?? null]`)
    const open = () => until(`!!document.querySelector('.paneled .work') && getComputedStyle(document.querySelector('.work')).transform === 'none'`)
    const gone = () => until(`!document.querySelector('.paneled') && !document.querySelector('.work')`)
    try {
      await at(390)
      await fresh('#/s/web-otter')
      await until(`!!document.querySelector('.msgs') && !document.querySelector('.work')`)
      // Under the finger it is drawn, over a chat still to be seen.
      await press('.msgs')
      await touch('touchstart', 300)
      await touch('touchmove', 100)
      expect(await js(`[document.querySelector('.work').style.transform, getComputedStyle(document.querySelector('.chat')).visibility]`)).toEqual(['translateX(190px)', 'visible'])
      await touch('touchend')
      await open()
      expect(await state()).toEqual([true, false, ''])
      // The bezel is iOS Back's.
      await swipe('.work', 24, 300)
      expect(await state()).toEqual([true, false, ''])
      // Code scrolled sideways keeps the finger.
      await js(`(() => { const w = document.createElement('div'); w.id = 'wide'; w.style.cssText = 'width:200px;overflow-x:auto;flex:none'; w.innerHTML = '<div style="width:900px;height:20px"></div>'; document.querySelector('.work').append(w); w.scrollLeft = 300 })()`)
      await swipe('#wide > div', 100, 320)
      expect(await state()).toEqual([true, false, ''])
      await js(`document.querySelector('#wide').remove()`)
      // Too short puts it back; far enough shuts it, and does not bring the sessions.
      await press('.work')
      await touch('touchstart', 100)
      await touch('touchmove', 180)
      expect(await js(`getComputedStyle(document.querySelector('.chat')).visibility`)).toBe('visible')
      await touch('touchend')
      expect(await state()).toEqual([true, false, ''])
      await swipe('.work', 100, 320)
      expect(await js(`document.querySelector('.work')?.inert`)).toBe(true)
      await gone()
      expect(await state()).toEqual([false, false, null])
      await swipe('.msgs', 300, 250)
      await gone()
      await js(`(() => { const w = document.createElement('div'); w.id = 'wide'; w.style.cssText = 'width:200px;overflow-x:auto;flex:none'; w.innerHTML = '<div style="width:900px;height:20px"></div>'; document.querySelector('.msgs').append(w) })()`)
      await swipe('#wide > div', 300, 80)
      expect(await state()).toEqual([false, false, null])
      // Scrolled to its end, the same code gives the finger up.
      await js(`document.querySelector('#wide').scrollLeft = 900`)
      await swipe('#wide > div', 300, 80)
      await open()
      await click('.ico.flip')
      await gone()
      await js(`document.querySelector('#wide').remove()`)
      for (const [stop, back] of [
        [() => touch('touchstart', 100, 200), async () => {}],
        [() => h.press('Escape', 27), async () => {}],
        [() => js(`location.hash = '#/s/web-pixel'`), () => js(`location.hash = '#/s/web-otter'`)],
        [() => at(1100), () => at(390)],
      ] as const) {
        await until(`document.querySelector('.msgs')?.getAttribute('aria-label') === 'Messages with otter' && !document.querySelector('.work')`)
        await press('.msgs')
        await touch('touchstart', 300)
        await touch('touchmove', 100)
        await stop()
        // A desk has its panel beside the chat: only where the finger left it must be gone.
        await until(`!document.querySelector('.work[data-dragged]') && !document.querySelector('.work')?.style.transform`)
        await touch('touchmove', 50)
        await touch('touchend')
        expect(await js(`[document.querySelector('.work')?.style.transform ?? '', !!document.querySelector('.sessions-open')]`)).toEqual(['', false])
        await back()
      }
    } finally {
      await js(`sessionStorage.clear()`)
      await at(1100)
      await cdp('Page.navigate', { url: 'about:blank' })
    }
    expect(thrown).toEqual([])
  }, 20_000)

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

  // Guards: a swipe under way that outlives its screen (it throws with another hydra shown, drags the desk's sidebar, or opens what the new
  // screen shut), and a second finger on what keeps its touch from the app (a row's star) left dragging, or the first one's lift counted.
  test('ends a swipe on the sessions when they shut, the screen under it goes, or a second finger lands on a star', async () => {
    const at = (width: number) => cdp('Emulation.setDeviceMetricsOverride', { width, height: 700, deviceScaleFactor: 1, mobile: false })
    // Made in the page: Chrome's own touches do not reach a page loaded from another address. `down` is the fingers still on the screen, [element, x], the one that moves first.
    const touch = (type: string, target: string, ...down: [string, number][]) => js(`(() => { const of = (name, x, i) => new Touch({ identifier: i, target: window[name], clientX: x, clientY: 300 })
      window['${target}'].dispatchEvent(new TouchEvent('${type}', { bubbles: true, cancelable: true, touches: ${JSON.stringify(down)}.map(([n, x], i) => of(n, x, i)) })) })()`)
    const openPanel = async () => {
      await until(`!!document.querySelector('.menubtn')`)
      await click('.menubtn')
      // Focus inside it: it hears Escape only from then on.
      await until(`document.querySelector('.side').getBoundingClientRect().left === 0 && document.querySelector('.side').contains(document.activeElement) && !!document.querySelector('.side .starbtn')`)
    }
    /** A finger on a row, dragged toward shutting the panel: not so far that a lift would shut it. */
    const drag = async () => {
      await js(`window.row = document.querySelector('.side .srow .row'); window.star = document.querySelector('.side .starbtn'); 1`)
      await touch('touchstart', 'row', ['row', 200])
      await touch('touchmove', 'row', ['row', 150])
      expect((await left())[1]).toStartWith('translateX(')
    }
    /** By its class: a panel on its way out is still visible. */
    const left = () => js(`[!!document.querySelector('.sessions-open'), document.querySelector('.side')?.style.transform ?? '']`)
    let home: Awaited<ReturnType<typeof startFake>> | undefined, work: typeof home
    try {
      work = await startFake(0, { pages: () => [home!.url] })
      home = await startFake(0, { hydras: { Work: work.url } })
      await at(390)
      await cdp('Page.navigate', { url: `${home.url}/#/s/web-otter` })
      // The first finger goes far enough to shut it, and lifts: before the second, or after.
      for (const secondFirst of [false, true]) {
        await openPanel()
        await drag()
        await touch('touchstart', 'star', ['row', 150], ['star', 250])
        expect(await left()).toEqual([true, ''])
        if (secondFirst) await touch('touchend', 'star', ['row', 150])
        const second: [string, number][] = secondFirst ? [] : [['star', 250]]
        await touch('touchmove', 'row', ['row', 20], ...second)
        await touch('touchend', 'row', ...second)
        expect(await left()).toEqual([true, ''])
        await press('Escape', 27)
        await until(`!document.querySelector('.sessions-open')`)
      }
      // Shut by a key mid-swipe, it stays shut.
      await openPanel()
      await drag()
      await press('Escape', 27)
      await until(`!document.querySelector('.sessions-open')`)
      await touch('touchend', 'row')
      expect(await left()).toEqual([false, ''])
      for (const [gone, back] of [
        [() => js(`location.hash = '#/home'`), async () => {}],
        // Two frames: the page hears of its new width with the next one, and would shut a panel opened before.
        [() => at(1100), async () => { await at(390); await js(`new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)))`) }],
        // And back: a throw as the panel left would have taken the first hydra's screens down.
        [() => js(`location.hash = '#/at/Work/s/web-main'`), async () => { await js(`location.hash = '#/s/web-otter'`); await until(`!!document.querySelector('.app .menubtn') && !document.querySelector('.lost[role=alert]')`) }],
      ] as const) {
        await openPanel()
        await drag()
        await gone()
        await until(`!document.querySelector('.sessions-open') && !document.querySelector('.side')?.style.transform`)
        await touch('touchmove', 'row', ['row', 140])
        await touch('touchend', 'row')
        expect(await left()).toEqual([false, ''])
        await back()
      }
      // A swipe opening a shut panel ends with its screen too.
      for (const [gone, back] of [
        [() => js(`location.hash = '#/s/web-pixel'`), async () => {}],
        [() => at(1100), () => at(390)],
      ] as const) {
        await until(`!!document.querySelector('.msgs')`)
        await js(`window.msgs = document.querySelector('.msgs'); 1`)
        await touch('touchstart', 'msgs', ['msgs', 100])
        await touch('touchmove', 'msgs', ['msgs', 250])
        expect((await left())[1]).toStartWith('translateX(')
        await gone()
        await until(`!document.querySelector('.side').style.transform`)
        await touch('touchmove', 'msgs', ['msgs', 260])
        await touch('touchend', 'msgs')
        expect(await left()).toEqual([false, ''])
        await back()
      }
    } finally {
      await js(`sessionStorage.clear()`)
      await at(1100)
      await cdp('Page.navigate', { url: 'about:blank' })
      home?.stop()
      work?.stop()
    }
    expect(thrown).toEqual([])
  }, 30_000)
}, { unpaced: true })
