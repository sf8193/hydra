import { expect, test } from 'bun:test'
import { describeBrowser } from './browser-harness.js'

describeBrowser('the page in a browser: what it shows and keeps before hydra answers', (h) => {
  const { thrown, cdp, js, until, frames, click, make, fresh, hide, say, hurry, chat } = h
  /** The page's SAVE_CHATS_MS and WARM_STAGGER_MS. */
  const SAVE_MS = 400, STAGGER_MS = 150
  const remind = `document.querySelector('.remind')`
  const kept = (text: string) => `(localStorage.getItem('hydra.off.chats') ?? '').includes(${JSON.stringify(text)})`
  const drawn = (text: string) => `document.querySelector('.msgs')?.textContent.includes(${JSON.stringify(text)})`

  // Guards: a tap that waits for hydra to move the board, an older board read undoing it, and a refused one staying.
  test('shows Later and Done before hydra answers, and takes a refused one back', async () => {
    await make('answered?id=pixel')
    await make('ask?id=pixel&text=Look+at+the+logs')
    await fresh('#/s/web-pixel')
    await until(`!!${remind}`)
    await js(`(() => { const real = fetch; window.alert = m => { window.alerted = m }
      window.boards = 0; window.posts = 0
      window.fetch = (u, o) => !String(u).includes('/api/quiet') ? real(u, o).then(r => { if (String(u).includes('/api/board')) boards++; return r })
        : new Promise(done => { posts++; window.answer = ok => done(ok ? real(u, o) : new Response('{"error":"disk full"}', { status: 500 })) }) })()`)
    await click('.remind .btn', 'Later')
    await click('.remind .btn', 'In 2 hours')
    await until(`${remind}?.dataset.s === 'later'`)
    await make('board')
    await until(`boards > 0`)
    await frames(3)
    expect(await js(`${remind}.dataset.s`)).toBe('later')
    // Pressed again before hydra answered: shown at once, sent after, so hydra takes them in that order.
    await click('.remind .btn', 'Bring back')
    await until(`${remind}?.dataset.s === 'you'`)
    expect(await js(`posts`)).toBe(1)
    await js(`answer(false)`)
    await until(`posts === 2 && window.alerted === 'Not saved: disk full'`)
    await js(`boards = 0; answer(true)`)
    await until(`boards > 0 && ${remind}?.dataset.s === 'you'`)
    const title = await js(`document.title`)
    await click('.remind .btn', 'Done')
    await until(`!${remind} && document.title !== ${JSON.stringify(title)}`)
    await js(`boards = 0; answer(true)`)
    await until(`boards > 0 && !${remind}`)
    // Taken, the change is hydra's to show: what is asked afterwards is not hidden by it.
    await make('ask?id=pixel&text=And+the+traces')
    await until(`!!${remind}`)
    await make('answered?id=pixel')
  }, 20_000)

  // Guards: every event writing all kept chats; what came just before the page was put away being lost; a revoked device's chats written back.
  test('keeps chats once they are still, at once when put away, and never after it is turned off', async () => {
    await fresh('#/s/web-otter')
    await until(drawn(''))
    await until(kept('web-otter'))
    await say('still now')
    await until(kept('still now'))
    const undo = await hurry({ [SAVE_MS]: 600_000 })
    try {
      await cdp('Page.navigate', { url: 'about:blank' })
      await fresh('#/s/web-otter')
      await until(drawn('still now'))
      await js(`(() => { window.writes = 0; const real = Storage.prototype.setItem; Storage.prototype.setItem = function (k, v) { if (k === 'hydra.off.chats') writes++; real.call(this, k, v) } })()`)
      // The save timer is armed after the text is drawn: note what was on screen when it last was.
      await js(`(() => { window.armed = ''; const real = window.setTimeout; window.setTimeout = (f, ms, ...rest) => { if (ms === ${SAVE_MS}) armed = document.querySelector('.msgs')?.textContent ?? ''; return real(f, ms, ...rest) } })()`)
      const waiting = (text: string) => until(`armed.includes(${JSON.stringify(text)})`)
      // A closed stream is still counted until hydra sees it go, so the old one is seen gone before the new one is waited for.
      const back = async () => {
        await hide(true)
        await h.waitFor(() => h.fake.listeners() === 0, 'the stream given up')
        await hide(false)
        // What is said before hydra has the new stream is not pushed to it.
        await h.waitFor(() => h.fake.listeners() === 1, 'the stream taken again')
      }
      for (const text of ['burst one', 'burst two', 'burst three']) await say(text)
      await waiting('burst three')
      // Shown again is not put away.
      await hide(false)
      expect(await js(`writes`)).toBe(0)
      await js(`dispatchEvent(new Event('pagehide'))`)
      expect(await js(`writes`)).toBe(1)
      await back()
      for (const [text, away] of [['put away hidden', () => hide(true)], ['put away closing', () => js(`dispatchEvent(new Event('pagehide'))`)]] as const) {
        await say(text)
        await waiting(text)
        expect(await js(kept(text))).toBe(false)
        await away()
        expect(await js(kept(text))).toBe(true)
        await back()
      }
      await say('never kept')
      await waiting('never kept')
      // Heard after the page's own listener, so it reads what that one left.
      await js(`(() => { addEventListener('pagehide', () => { sessionStorage.setItem('left', localStorage.getItem('hydra.off.chats')) })
        const real = fetch; window.fetch = (u, o) => String(u).includes('/api/board') ? Promise.resolve(new Response('{"error":"off","off":true}', { status: 403 })) : real(u, o) })()`)
      await make('board')
      await until(`sessionStorage.getItem('left') !== null`)
      expect(await js(`sessionStorage.getItem('left').includes('never kept')`)).toBe(false)
    } finally { await undo() }
    expect(thrown).toEqual([])
  }, 20_000)

  // Guards: a long chat drawn whole; earlier entries or new ones moving what is being read.
  test('draws the newest 50 of a long chat, and earlier ones without moving the reader', async () => {
    for (let i = 1; i <= 120; i++) await make(`reply?thread=web-maple&text=Note+${i}.`)
    await fresh('#/s/web-maple')
    const count = `document.querySelectorAll('.msgs > .m').length`
    const earlier = `document.querySelector('.msgs > .earlier')?.textContent`
    const note = (n: number) => `[...document.querySelectorAll('.msgs > .m')].find(m => m.querySelector('.tx').textContent.trim() === 'Note ${n}.')`
    const topOf = (n: number) => js(`${note(n)}.getBoundingClientRect().top`) as Promise<number>
    /** Still, to the pixel a scroll position is kept in. */
    const unmoved = async (from: number) => expect(Math.abs(await topOf(80) - from)).toBeLessThanOrEqual(1)
    const scrollTo = async (top: number) => { await js(`document.querySelector('.msgs').scrollTop = ${top}`); await frames(3) }
    await until(`${count} === 50`)
    await frames(3)
    // As Safari, which does not move the log itself to keep the text on screen in place.
    await js(`document.head.insertAdjacentHTML('beforeend', '<style>.msgs{overflow-anchor:none!important}</style>')`)
    expect(await js(earlier)).toBe('Show earlier (70 more)')
    await scrollTo(300)
    const was = await topOf(80)
    await make('reply?thread=web-maple&text=Note+121.')
    await until(`!!${note(121)}`)
    await frames(3)
    // What came in widens the window: nothing goes from above the reader.
    expect(await js(count)).toBe(51)
    await unmoved(was)
    await js(`document.querySelector('.msgs > .earlier').click()`)
    await until(`${count} === 101`)
    await frames(3)
    expect(await js(earlier)).toBe('Show earlier (20 more)')
    await unmoved(was)
    // Near the top, the rest comes by itself.
    await scrollTo(60)
    await until(`${count} === 121`)
    await frames(3)
    expect([await js(earlier), await js(`document.querySelector('.msgs').scrollTop > 120`)]).toEqual([undefined, true])
  }, 30_000)

  // Guards: iOS momentum or a finger at the top drawing batch after batch (a blank screen, and the reader hundreds of messages back).
  test('draws one earlier batch, only once the scroll is still and the finger up', async () => {
    for (let i = 1; i <= 170; i++) await make(`reply?thread=web-maple&text=Early+${i}.`)
    const count = `document.querySelectorAll('.msgs > .m').length`
    // Far longer than the page's own, so a slow machine's gap between two scrolls is not taken for stillness.
    const SETTLE_MS = 150, SLOW_MS = 500
    const undo = await hurry({ [SETTLE_MS]: SLOW_MS })
    try {
      await cdp('Page.navigate', { url: 'about:blank' })
      await fresh('#/s/web-maple')
      await until(`${count} === 50`)
      await frames(3)
      const pause = () => js(`new Promise(done => setTimeout(done, ${SLOW_MS + 200}))`)
      /** A scroll near the top every 30ms, for longer than the settle. */
      const momentum = () => js(`new Promise(done => { let n = 30; const step = () => { document.querySelector('.msgs').scrollTop = 10 + n % 2; n-- ? setTimeout(step, 30) : done(1) }; step() })`)
      await momentum()
      expect(await js(count)).toBe(50)
      await until(`${count} === 100`)
      await pause()
      expect(await js(count)).toBe(100)
      // On something that leaves the page under the finger, as a row replaced by a newer read does. Sticky, so it is on screen wherever the log is.
      const [x, y] = await js(`(() => { const d = Object.assign(document.createElement('div'), { id: 'gone' }); d.style.cssText = 'position:sticky;top:0;flex:none;height:40px;z-index:99'
        document.querySelector('.msgs').prepend(d); document.querySelector('.msgs').scrollTop = 10; const r = d.getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2] })()`)
      expect(await js(`document.elementFromPoint(${x}, ${y}).id`)).toBe('gone')
      await cdp('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] })
      await js(`(window.gone = document.getElementById('gone')).remove()`)
      await momentum()
      await pause()
      expect(await js(count)).toBe(100)
      // One of two fingers on it lifted, the other still down: made here, as Chrome's input lifts them all at once.
      await js(`gone.dispatchEvent(new TouchEvent('touchend', { targetTouches: [new Touch({ identifier: 9, target: gone })] }))`)
      await momentum()
      await pause()
      expect(await js(count)).toBe(100)
      // Lifted with no momentum: no scroll follows.
      // A still finger also clicks what is under it once the row is gone, which can be the button: that is not what draws here.
      await js(`addEventListener('click', e => e.stopPropagation(), { capture: true, once: true })`)
      await cdp('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
      await until(`${count} === 150`)
      // Stretched past the top, which Chrome cannot be scrolled to.
      await js(`(el => { el.scrollTop = 300; Object.defineProperty(el, 'scrollTop', { configurable: true, get: () => -20, set: () => {} }); el.dispatchEvent(new Event('scroll')) })(document.querySelector('.msgs'))`)
      await pause()
      expect(await js(count)).toBe(150)
    } finally { await undo() }
  }, 30_000)

  // Guards: an unread line placed late drawing more above a reader who is already up the chat.
  test('a late unread line adds nothing above a reader up the chat', async () => {
    const says = async (from: number, to: number) => { for (let i = from; i <= to; i++) await make(`reply?thread=web-sparrow&text=Late+${i}.`) }
    const count = `document.querySelectorAll('.msgs > .m:not(.new)').length`
    await says(1, 10)
    await fresh('#/s/web-sparrow')
    await until(drawn('Late 10.'))
    await until(`(localStorage.getItem('hydra.reader') ?? '').includes('web-sparrow')`)
    await chat('otter')
    await says(11, 100)
    // Read ahead, so it is drawn at once; the read that opening starts is held.
    await js(`(() => { const real = fetch; window.fetch = (u, o) => { if (!/\\/api\\/chats\\/web-sparrow(\\?|$)/.test(String(u))) return real(u, o)
      if (!window.ahead) return window.ahead = real(u, o).then(r => { window.got = true; return r })
      return new Promise(done => { window.release = () => real(u, o).then(r => { window.released = true; done(r) }) }) } })()`)
    await js(`[...document.querySelectorAll('.side .srow > .row')].find(b => b.textContent.includes('sparrow')).dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerType: 'touch' }))`)
    await until(`window.got`)
    await frames(3)
    await js(`location.hash = '#/s/web-sparrow'`)
    await until(`!!window.release && ${drawn('Late 100.')}`)
    await frames(3)
    await js(`document.querySelector('.msgs').scrollTop = 300`)
    await frames(3)
    expect(await js(count)).toBe(50)
    await js(`release()`)
    await until(`window.released`)
    await frames(10)
    expect(await js(count)).toBe(50)
    // Back at the end the line is reached for, and the reader stays there.
    await js(`document.querySelector('.msgs').scrollTop = 1e9`)
    await until(`${count} === 90`)
    await frames(3)
    expect(await js(`(el => el.scrollHeight - el.scrollTop - el.clientHeight < 2)(document.querySelector('.msgs'))`)).toBe(true)
  }, 30_000)

  // Guards: cold open fetching whole history instead of ?limit=60, or ?before= paging jumping the scroll position.
  test('opens a long chat with ?limit=60 and fetches ?before= on demand without jumping', async () => {
    await make('forget')
    for (let i = 1; i <= 140; i++) await make(`reply?thread=web-birch&text=Paged+${i}.`)
    // Install fetch spy on new document so the very first cold open request is captured.
    const { identifier } = await cdp('Page.addScriptToEvaluateOnNewDocument', { source: `(() => { const real = fetch; window.chatUrls = []
      window.fetch = (u, o) => { const s = String(u); if (/\\/api\\/chats\\/web-birch(\\?|$)/.test(s)) window.chatUrls.push(s); return real(u, o) } })()` })
    try {
      await js(`localStorage.removeItem('hydra.reader')`)
      await fresh('#/s/web-birch')
      const count = `document.querySelectorAll('.msgs > .m').length`
      const earlier = `document.querySelector('.msgs > .earlier')?.textContent`
      await until(`${count} === 50`)
      await frames(3)
      const firstUrl = await js(`window.chatUrls[0]`) as string
      expect(firstUrl).toContain('?limit=60')
      expect(await js(earlier)).toBe('Show earlier (90 more)')
      const paged = (n: number) => `[...document.querySelectorAll('.msgs > .m')].find(m => m.querySelector('.tx')?.textContent.trim() === 'Paged ${n}.')`
      await js(`document.head.insertAdjacentHTML('beforeend', '<style>.msgs{overflow-anchor:none!important}</style>')`)
      await js(`document.querySelector('.msgs').scrollTop = 250`)
      await frames(3)
      const beforeTop = await js(`${paged(100)}.getBoundingClientRect().top`) as number
      await js(`document.querySelector('.msgs > .earlier').click()`)
      await until(`${count} === 100 && window.chatUrls.some(u => u.includes('before='))`)
      await frames(3)
      const afterTop = await js(`${paged(100)}.getBoundingClientRect().top`) as number
      expect(Math.abs(afterTop - beforeTop)).toBeLessThanOrEqual(1)
      expect(await js(earlier)).toBe('Show earlier (40 more)')
      expect(await js(`document.querySelector('.newer')?.textContent`)).toBe('Latest ↓')
      expect(await js(`window.chatUrls.some(u => u.includes('before=') && u.includes('limit=60'))`)).toBe(true)
      // Clicking again still advances when another page is needed (no anchor deadlock).
      await js(`document.querySelector('.msgs > .earlier').click()`)
      await until(`${count} === 140 && !document.querySelector('.msgs > .earlier')`)
    } finally { await cdp('Page.removeScriptToEvaluateOnNewDocument', { identifier }) }
  }, 30_000)

  // Guards: a tap waiting for its click to read; a hover losing the peek card; every pass of the mouse reading again; a changed chat taken for
  // fresh; and a read ahead that fails marking the chat on screen.
  test('reads a session ahead on hover or press, once while nothing changes', async () => {
    await fresh('#/s/web-otter')
    await until(drawn(''))
    const row = (name: string) => `[...document.querySelectorAll('.side .srow > .row')].find(b => b.textContent.includes('${name}'))`
    const reads = () => h.asked('/api/chats/web-maple')
    const press = async () => { await js(`${row('maple')}.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerType: 'touch' }))`); await frames(3) }
    await until(`!!${row('maple')}`)
    const before = reads()
    // A mouse only passing over reads nothing, and neither does a finger that has not pressed, nor a right button.
    await js(`[['pointerenter', 'mouse'], ['pointerleave', 'mouse'], ['pointerenter', 'touch']].forEach(([t, pointerType]) => ${row('maple')}.dispatchEvent(new PointerEvent(t, { pointerType })))`)
    await js(`${row('maple')}.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerType: 'mouse', button: 2 }))`)
    await frames(10)
    expect(reads()).toBe(before)
    /** Says something on maple and waits for the page to have heard: the stream is in order, so what follows on the open chat is drawn after. */
    const tell = async (text: string) => {
      await make(`reply?thread=web-maple&text=${text}.`)
      await say(`${text} heard.`)
      await until(drawn(`${text} heard.`))
    }
    const rest = async (name: string) => {
      const [x, y] = await js(`(() => { const r = ${row(name)}.getBoundingClientRect(); return [r.x + 30, r.y + r.height / 2] })()`)
      await cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y })
    }
    await rest('maple')
    await h.waitFor(() => reads() === before + 1, 'the hovered chat read')
    // The card of a row the mouse rests on still comes. Its wait also lets maple's read land before the page is put away.
    await rest('otter')
    await until(`!!document.querySelector('.glance')`)
    await cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 600, y: 5 })
    await press()
    expect(reads()).toBe(before + 1)
    expect(await js(`location.hash`)).toBe('#/s/web-otter')
    // Read ahead and never opened, it is not kept.
    await js(`dispatchEvent(new Event('pagehide'))`)
    expect(await js(`[${kept('"web-otter"')}, ${kept('"web-maple"')}]`)).toEqual([true, false])
    /** The next read of maple is sent, and its answer kept from the page until `release()`. */
    const holdMaple = () => js(`(() => { const real = fetch; window.fetch = (u, o) => { const got = real(u, o); if (!/\\/api\\/chats\\/web-maple(\\?|$)/.test(String(u))) return got; window.fetch = real; return new Promise(done => { window.release = () => done(got) }) } })()`)
    // Said on a chat not on screen: what was read is behind.
    await tell('More')
    await press()
    await h.waitFor(() => reads() === before + 2, 'read again once it has more')
    // Said while a read ahead is out: what that brings is behind too.
    await tell('And')
    await holdMaple()
    await press()
    await h.waitFor(() => reads() === before + 3, 'the held read asked')
    await tell('Still')
    await js(`release()`)
    await frames(10)
    // What was heard meanwhile is still held: opened with its read failing, the chat shows it.
    await js(`(() => { const real = fetch; window.fetch = (u, o) => { if (!/\\/api\\/chats\\/web-maple(\\?|$)/.test(String(u))) return real(u, o); window.fetch = real; return Promise.reject(new TypeError()) } })()`)
    await js(`location.hash = '#/s/web-maple'`)
    await until(`!!document.querySelector('.msgs .failed')`)
    expect(await js(drawn('Still.'))).toBe(true)
    await chat('otter')
    /** Pressed until the held read has ended: none is sent beside one still out. */
    const readsAgain = async (count: number) => { for (let i = 0; i < 40 && reads() < count; i++) await press(); expect(reads()).toBe(count) }
    await readsAgain(before + 4)
    // A stream given up hears nothing.
    await hide(true)
    await h.waitFor(() => h.fake.listeners() === 0, 'the stream given up')
    await hide(false)
    await h.waitFor(() => h.fake.listeners() === 1, 'the stream taken again')
    await readsAgain(before + 5)
    // Told to read again while its read was out, and left before it could.
    await tell('Once')
    await holdMaple()
    await js(`location.hash = '#/s/web-maple'`)
    await h.waitFor(() => reads() === before + 6, 'the opened chat read')
    await make('reread?thread=web-maple')
    await make('reply?thread=web-maple&text=Heard+there.')
    await until(drawn('Heard there.'))
    await chat('otter')
    await js(`release()`)
    await readsAgain(before + 7)
    await tell('Again')
    await js(`(() => { const real = fetch; window.tried = []; window.fetch = (u, o) => { const id = /\\/api\\/chats\\/web-(maple|otter)(\\?|$)/.exec(String(u))?.[1]; return id ? (tried.push(id), Promise.reject(new TypeError())) : real(u, o) } })()`)
    // The chat on screen says its read failed, and one read ahead that fails too leaves that as it was.
    await make('reread?thread=web-otter')
    await until(`!!document.querySelector('.msgs .failed')`)
    await press()
    await until(`tried.includes('maple')`)
    // One that failed is asked again at once.
    await press()
    await until(`tried.filter(id => id === 'maple').length === 2`)
    await frames(3)
    expect(await js(`!!document.querySelector('.msgs .failed')`)).toBe(true)
  }, 20_000)

  // Guards: a 304 shown as a failed read; a delta replacing the chat with its tail alone; a 304 leaving up what only a live event said.
  test('reads an unchanged chat as 304, and a changed one as what is new', async () => {
    await fresh('#/s/web-otter')
    await until(drawn('Is it safe to merge?'))
    // Wait for the initial SSE open and its post-open re-read to settle before stubbing fetch (onopen strips rev).
    await until(`performance.getEntriesByType('resource').filter(e => e.name.split('?')[0].endsWith('/api/chats/web-otter') && e.responseEnd).length >= 2`)
    await js(`(() => { const real = fetch; window.reads = []
      window.fetch = async (u, o) => { const r = await real(u, o); if (/\\/api\\/chats\\/web-otter(\\?|$)/.test(String(u))) reads.push(r.status === 200 ? ((await r.clone().json()).incremental ? 'delta' : 'whole') : r.status); return r } })()`)
    const again = async (n: number) => {
      await js(`document.dispatchEvent(new Event('visibilitychange'))`)
      await until(`reads.length >= ${n}`)
      await frames(3)
    }
    // The page was shown again: read at once, and once more as its stream opens.
    await again(2)
    expect(await js(`reads[0]`)).toBe(304)
    await say('only the new one')
    await until(drawn('only the new one'))
    await again(4)
    expect(await js(`reads.includes('delta') && !reads.includes('whole')`)).toBe(true)
    expect(await js(`${drawn('Is it safe to merge?')} && ${drawn('only the new one')} && !document.querySelector('.failed')`)).toBe(true)
    await js(`window.shown = false; new MutationObserver(() => { shown ||= ${drawn('No log has this.')} }).observe(document.body, { subtree: true, childList: true })`)
    await make('unkept')
    await until(`shown && !${drawn('No log has this.')}`)
  })

  // Guards: a read ahead putting back what was heard after a failed read, which every later 304 would then leave up.
  test('drops what only a live event said, also when a read failed before the chat was read ahead', async () => {
    await fresh('#/s/web-otter')
    await until(drawn('Is it safe to merge?'))
    await js(`(() => { const real = fetch; window.done = 0; window.answers = []; window.fetch = (u, o) => !/\\/api\\/chats\\/web-otter(\\?|$)/.test(String(u)) ? real(u, o)
      : (window.failing ? Promise.reject(new TypeError('offline')) : real(u, o).then(r => { answers.push(r.status); return r })).finally(() => done++) })()`)
    await js(`window.failing = true`)
    await make('reread')
    await until(`done === 1`)
    await make('unkept?alone')
    await until(drawn('No log has this.'))
    await js(`location.hash = '#/s/web-pixel'`)
    await until(`!${drawn('Is it safe to merge?')}`)
    await js(`window.failing = false; done = 0; [...document.querySelectorAll('.side .srow > .row')].find(b => b.textContent.includes('otter')).dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerType: 'touch' }))`)
    await until(`done === 1`)
    await frames(3)
    await js(`location.hash = '#/s/web-otter'`)
    await until(`done === 2`)
    await frames(3)
    // The read ahead brought the chat, and opening it found that unchanged.
    expect(await js(`answers`)).toEqual([200, 304])
    expect(await js(`${drawn('Is it safe to merge?')} && !${drawn('No log has this.')}`)).toBe(true)
  }, 20_000)

  // Guards: a page opened in a background tab never reading ahead, and home's reads ahead still going out after the question screen is up.
  test('reads ahead once a background tab is shown, and nothing more once the question screen is up', async () => {
    // The two reads ahead still waiting on the stagger are held off for good, and counted until they are cleared.
    const { identifier } = await cdp('Page.addScriptToEvaluateOnNewDocument', { source: `{
      window.due = new Set(); const set = setTimeout.bind(window), clear = clearTimeout.bind(window)
      window.setTimeout = (f, ms, ...rest) => {
        const stagger = ms === ${STAGGER_MS} || ms === ${2 * STAGGER_MS}
        const id = set(f, stagger ? 600000 : ms, ...rest)
        if (stagger) due.add(id)
        return id
      }
      window.clearTimeout = id => { due.delete(id); clear(id) }
      Object.defineProperty(document, 'hidden', { configurable: true, get: () => true })
    }` })
    try {
      // More waiting chats than the three read ahead; the question screen reads the one it shows (birch, the longest wait) and the next, no other.
      for (const id of ['lead', 'pixel', 'sparrow']) {
        await make(`answered?id=${id}`)
        await make(`ask?id=${id}&text=Which+way%3F`)
      }
      h.fake.reads.length = 0
      await fresh('#/home')
      await until(`!!document.querySelector('.side .srow')`)
      await frames(3)
      expect(await js(`due.size`)).toBe(0)
      await hide(false)
      await until(`due.size === 2`)
      await js(`location.hash = '#/turn'`)
      await until(`due.size === 0`)
      const reads = () => h.fake.reads.filter(p => /^\/api\/chats\/[^/]+$/.test(p))
      await h.waitFor(() => new Set(reads()).size >= 2, 'the question screen read its two chats')
      await frames(3)
      // The one read ahead is read again as it is shown.
      expect([reads().length <= 3, [...new Set(reads())].sort()]).toEqual([true, ['/api/chats/web-birch', '/api/chats/web-lead']])
    } finally { await cdp('Page.removeScriptToEvaluateOnNewDocument', { identifier }) }
  }, 20_000)

  // Guards: a woken page waiting for its stream before it reads; a hidden one reading; and losing what came between a read and its stream.
  test('reads beside a waking stream, and again once it is open', async () => {
    const { identifier } = await cdp('Page.addScriptToEvaluateOnNewDocument', { source: `{
      window.streams = []; window.reads = []
      window.EventSource = class { static CLOSED = 2; readyState = 0; constructor() { streams.push(this) } close() { this.readyState = 2 } }
      const real = fetch
      window.fetch = (u, o) => {
        const what = /\\/api\\/(board|chats\\/web-otter)(\\?|$)/.exec(String(u))?.[1]
        if (what) reads.push(what === 'board' ? 'board' : 'chat')
        return what && window.hold ? new Promise(() => {}) : real(u, o)
      }
    }` })
    try {
      await cdp('Page.navigate', { url: 'about:blank' })
      await fresh('#/s/web-otter')
      await until(`${drawn('')} && streams.length === 1`)
      const read = async () => { await frames(3); return await js(`reads.splice(0).sort().join()`) as string }
      const open = () => js(`streams.at(-1).onopen()`)
      await read()
      await open()
      expect(await read()).toBe('board,chat')
      await hide(true)
      await js(`dispatchEvent(new Event('online'))`)
      expect(await read()).toBe('')
      // No stream has opened: these are the wake's own.
      await hide(false)
      expect(await read()).toBe('board,chat')
      await js(`dispatchEvent(new Event('online'))`)
      expect(await read()).toBe('board,chat')
      // The wake's reads stay unanswered. What is said meanwhile is pushed to nobody, so only the opening can bring it.
      await js(`window.hold = true`)
      await hide(true)
      await hide(false)
      expect(await read()).toBe('board,chat')
      await js(`window.hold = false`)
      await say('in between')
      await open()
      expect(await read()).toBe('board,chat')
      await until(drawn('in between'))
      // Nor do the wake's unanswered reads, their place taken by the opening's, hold back hydra's word that the chat has more.
      await js(`streams.at(-1).onmessage({ data: JSON.stringify({ type: 'reread', thread: 'web-otter' }) })`)
      await until(`reads.includes('chat')`)
      expect(await read()).toBe('chat')
    } finally {
      await cdp('Page.removeScriptToEvaluateOnNewDocument', { identifier })
      await cdp('Page.navigate', { url: 'about:blank' })
    }
    expect(thrown).toEqual([])
  }, 20_000)

  // Guards: banners that came and were answered while the board was behind staying up, since what waits reads as it did.
  test('asks for the banners again once the board is read after a failure', async () => {
    const { identifier } = await cdp('Page.addScriptToEvaluateOnNewDocument', {
      source: `window.lists = 0
        if (navigator.serviceWorker) navigator.serviceWorker.getRegistration = async () => ({ getNotifications: async () => { window.lists++; return [] } })
        const real = window.fetch; window.fetch = (u, o) => !String(u).includes('/api/board') ? real(u, o) : window.down ? Promise.resolve(new Response('{}', { status: 500 })) : real(u, o)`,
    })
    try {
      await fresh('#/home')
      await until(`!!document.querySelector('.side') && lists > 0`)
      await js(`window.down = true`)
      await make('board')
      await until(`!!document.querySelector('p.lost')`)
      await frames(3)
      await js(`window.down = false; lists = 0`)
      await make('board')
      await until(`lists > 0`)
    } finally {
      await cdp('Page.removeScriptToEvaluateOnNewDocument', { identifier })
      await cdp('Page.navigate', { url: 'about:blank' })
    }
  }, 20_000)

  // Guards: a pushed board asked for again, and one pushed during a read drawn over it, which would take back what the read brings.
  test('draws a pushed board without asking, and asks once after a read it came during', async () => {
    await fresh('#/home')
    const named = (text: string) => `document.body.textContent.includes('${text}')`
    await until(`!!document.querySelector('.side .row')`)
    await js(`(() => { const real = fetch; window.boards = window.answered = 0; window.fetch = (u, o) => { if (!String(u).includes('/api/board')) return real(u, o)
      boards++; const got = window.hold ? new Promise(done => { window.release = () => { window.hold = false; done(real(u, o)) } }) : real(u, o)
      return got.then(r => { answered++; return r }) } })()`)
    // The stream reads the board again as it opens, which may be after the page is first drawn.
    await frames(20)
    await js(`boards = answered = 0`)
    await make('pushboard?text=Pushed+alone')
    await until(named('Pushed alone'))
    expect(await js(`boards`)).toBe(0)
    await js(`window.hold = true`)
    await make('board')
    await until(`!!window.release`)
    await make('pushboard?text=Pushed+during')
    await frames(5)
    expect(await js(named('Pushed during'))).toBe(false)
    expect(await js(`boards`)).toBe(1)
    await js(`release()`)
    await until(`boards === 2 && ${named('Pushed during')}`)
    // A read that hangs, and a newer one that is answered: only the newest holds a pushed board back.
    await js(`window.release = undefined; window.hold = true`)
    await make('board')
    await until(`!!window.release`)
    await js(`window.hung = window.release; window.hold = false`)
    await make('board')
    await until(`boards === 4 && answered === 3`)
    await frames(5)
    await make('pushboard?text=Pushed+past')
    await until(named('Pushed past'))
    expect(await js(`boards`)).toBe(4)
    await js(`hung()`)
  }, 20_000)
})
