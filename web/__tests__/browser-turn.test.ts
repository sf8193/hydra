import { expect, test } from 'bun:test'
import { describeBrowser } from './browser-harness.js'

describeBrowser('the question screen in a browser', (h) => {
  const { cdp, js, until, make, click, press, hit, fresh, type } = h
  const who = `document.querySelector('.qa .who span:nth-child(2)')?.textContent`
  const asks = `[...document.querySelectorAll('.qa .ask h2')].map(e => e.textContent).join('|')`
  const ready = `!!document.querySelector('.ans') && !document.querySelector('.ans').inert`
  const ask = (id: string, text: string, more = '') => make(`ask?id=${id}&text=${encodeURIComponent(text)}${more}`)
  /** Skips by the key until this session is up. */
  const skipTo = async (name: string) => {
    for (let was; (was = await js(who)) !== name;) { await hit('s'); await until(`${who} !== ${JSON.stringify(was)}`) }
  }
  const jump = async () => {
    const k = { key: 'j', code: 'KeyJ', modifiers: process.platform === 'darwin' ? 4 : 2, windowsVirtualKeyCode: 74 }
    await cdp('Input.dispatchKeyEvent', { type: 'keyDown', ...k })
    await cdp('Input.dispatchKeyEvent', { type: 'keyUp', ...k })
  }

  // Guards: an answer given to a question not yet seen by a double press, one that can't be taken back once the next is up, a second question
  // that looks like a failed answer, a letter typed in a reply answering a card, and a key that merges.
  test('goes through what waits by keys, one after another, and takes an answer back', async () => {
    await ask('pixel', 'Ship it when?', '&since=-9&card')
    await ask('pixel', 'Tell the docs when?', '&since=-8&card')
    await ask('lead', 'Which name?', '&since=-7')
    await js(`location.hash = '#/s/web-pixel'`)
    await until(`!!document.querySelector('.send textarea') && document.querySelector('.tab .count')?.textContent === '5'`)
    await jump()
    await until(`${who} === 'pixel' && ${ready}`)
    expect(await js(`[${asks}, [...document.querySelectorAll('.nth')].map(e => e.textContent).join()]`)).toEqual(['Ship it when?|Tell the docs when?', '1 of 2,2 of 2'])
    const before = h.fake.acts.length
    await hit('a')
    await until(`${asks} === 'Tell the docs when?' && document.querySelector('.nth').textContent === '2 of 2'`)
    await hit('b')
    expect(await js(`document.querySelectorAll('.undo .unsent').length`)).toBe(1)
    await click('.undo .btn', 'Undo')
    await until(`${asks} === 'Ship it when?|Tell the docs when?' && !document.querySelector('.undo .unsent') && ${ready}`)
    expect(h.fake.acts.length).toBe(before)
    // Each answered, the next session comes; the last answer can still be taken back from there.
    await hit('a')
    await until(`${asks} === 'Tell the docs when?' && ${ready}`)
    await click('.ans .card .btn', 'Monday')
    await until(`${who} === 'lead' && ${ready} && document.querySelector('.undo').textContent.includes('To pixel: Monday')`)
    await click('.undo .btn', 'Undo')
    await until(`${who} === 'pixel' && ${asks} === 'Tell the docs when?' && ${ready}`)
    // Enter goes to the box, where a letter is only a letter; Escape comes out of it before it leaves.
    await press('Enter', 13)
    await until(`document.activeElement?.matches('input.reply')`)
    await hit('s')
    expect(await js(`[${who}, document.activeElement.value]`)).toEqual(['pixel', 's'])
    await press('Escape', 27)
    expect(await js(`[location.hash, document.activeElement.tagName]`)).toEqual(['#/turn', 'BODY'])
    await jump()
    await until(`${who} === 'lead' && ${ready}`)
    // A typed answer brings the next as a tap does.
    await type('.turn input.reply', 'heron')
    await press('Enter', 13)
    await until(`!!${who} && ${who} !== 'lead'`)
    await make('merge')
    await skipTo('otter')
    await until(`${who} === 'otter' && !!document.querySelector('.merge .btn.pri')`)
    expect(await js(`document.querySelectorAll('.turn a[href$="/pull/212"]').length`)).toBe(1)
    for (const k of ['a', 'b', 'm']) await hit(k)
    expect(await js(`[${who}, document.querySelector('.undo').textContent.includes('To otter'), !!document.querySelector('.merge .btn.pri')]`)).toEqual(['otter', false, true])
    expect(h.fake.acts.filter(a => a.endsWith('undefined'))).toEqual([])
    await hit('l')
    await until(`document.activeElement?.textContent === 'In 2 hours'`)
    await hit('o')
    await until(`location.hash === '#/s/web-otter'`)
  }, 20_000)

  // Guards: an older message passed off as the reason, every chat read at once, and a long reason that can't be opened.
  test('shows what the session said when it asked, and reads only this chat and the next', async () => {
    await ask('pixel', 'Long one?', `&since=-30`)
    await make('answered?id=lead')
    await ask('lead', 'Which door?', `&said=${encodeURIComponent('The left one is **open**.\n\n'.repeat(6))}`)
    const chats = () => [...new Set(h.fake.reads.filter(p => /^\/api\/chats\/[^/]+$/.test(p)))]
    await fresh('#/home')
    await until(`document.querySelector('.tab .count')?.textContent === '5'`)
    h.fake.reads.length = 0
    await js(`location.hash = '#/turn'`)
    await until(`${who} === 'pixel'`)
    while (chats().length < 2) await Bun.sleep(20)
    expect(chats().length).toBe(2)
    expect(await js(`!!document.querySelector('.reason')`)).toBe(false)
    await skipTo('lead')
    await until(`document.querySelector('.reason .words b, .reason .words strong')?.textContent === 'open' && !!document.querySelector('.reason > button')`)
    const tall = `document.querySelector('.reason .words').clientHeight`
    const few = await js(tall)
    await click('.reason > button')
    await until(`${tall} > ${few} && document.querySelector('.reason > button').getAttribute('aria-expanded') === 'true'`)
  }, 20_000)

  // Guards: a swipe that answers, one that takes the sessions list's edge or a scroll, and a skipped question that can't be gone back to.
  test('skips and goes back by a swipe on a phone', async () => {
    await cdp('Emulation.setDeviceMetricsOverride', { width: 390, height: 780, deviceScaleFactor: 1, mobile: true })
    await cdp('Emulation.setTouchEmulationEnabled', { enabled: true })
    const swipe = async (from: [number, number], to: [number, number]) => {
      await cdp('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: from[0], y: from[1] }] })
      for (let i = 1; i <= 5; i++) await cdp('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: from[0] + (to[0] - from[0]) * i / 5, y: from[1] + (to[1] - from[1]) * i / 5 }] })
      await cdp('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
    }
    try {
      await ask('pixel', 'Swipe me?', '&since=-50&card')
      await ask('pixel', 'And first?', '&since=-51&card')
      await fresh('#/turn')
      await until(`${who} === 'pixel' && document.querySelector('.ans')?.textContent.includes('And first?') && ${ready}`)
      // Undo comes and goes with nothing moved or covered: a tap meant for one button must not land on another.
      await js(`[...document.querySelectorAll('.ans .card')].find(e => e.textContent.includes('And first?')).querySelector('.btn').click()`)
      await until(`!${asks}.includes('And first?') && !!document.querySelector('.undo .unsent')`)
      const place = () => js(`document.querySelector('.ans .card .btn').getBoundingClientRect().y`)
      const during = await place()
      expect(await js(`document.querySelector('.deck').getBoundingClientRect().bottom <= document.querySelector('.undo').getBoundingClientRect().top`)).toBe(true)
      await until(`!document.querySelector('.undo .unsent')`)
      expect(await place()).toBe(during)
      const [x, y] = await js(`(r => [r.right - 10, r.y + 20])(document.querySelector('.ans .card .btn').getBoundingClientRect())`)
      const before = h.fake.acts.length
      await swipe([200, 200], [180, 420])
      await swipe([200, 200], [160, 200])
      await swipe([200, 200], [380, 200])
      expect(await js(`[${who}, document.querySelector('.deck').style.transform]`)).toEqual(['pixel', ''])
      await swipe([x, y], [20, y])
      await until(`${who} !== 'pixel'`)
      await swipe([100, 200], [330, 200])
      await until(`${who} === 'pixel'`)
      expect(await js(`[!!document.querySelector('.undo .unsent'), document.querySelector('.turn').dataset.swiped ?? '']`)).toEqual([false, ''])
      expect(h.fake.acts.length).toBe(before)
      await swipe([10, 300], [250, 300])
      await until(`getComputedStyle(document.querySelector('.side')).visibility === 'visible'`)
      expect(await js(who)).toBe('pixel')
    } finally {
      await cdp('Emulation.setTouchEmulationEnabled', { enabled: false })
      await cdp('Emulation.setDeviceMetricsOverride', { width: 1100, height: 700, deviceScaleFactor: 1, mobile: false })
    }
  }, 20_000)
})
