import { expect, test } from 'bun:test'
import { describeBrowser } from './browser-harness.js'

describeBrowser('the page in a browser: panel, menu and split drag', (h) => {
  const { say, hide, thrown, cdp, js, until, waitFor, log, click, press, make, open, fresh, panel, chat, size, wide, dragTo, reopen, frames, hurry } = h
  // Guards: hydra's notices showing their Markdown as written.
  test('draws a notice as Markdown', async () => {
    await open()
    expect(await js(`document.querySelector('.msgs .m.quiet .tx b')?.textContent`)).toBe('otter')
  })

  // Guards: the Model field missing from Summary when known, or rendering a blank row when omitted.
  test('shows Model in Summary when known and omits it when absent', async () => {
    const modelText = `[...document.querySelectorAll('.sum dl > div')].find(d => d.querySelector('dt')?.textContent === 'Model')?.querySelector('dd')?.textContent ?? null`
    await open()
    await until(`!!document.querySelector('.sum dl')`)
    expect(await js(modelText)).toBe('sonnet')
    await chat('lead')
    await until(`!!document.querySelector('.sum dl')`)
    expect(await js(modelText)).toBeNull()
  })

  // Guards: a session stopped by one stray click.
  test('sends a command from the menu, and Stop only once confirmed', async () => {
    await chat('pixel')
    // The menu comes once the chat is read, which its name on the page does not wait for.
    await until(`!!document.querySelector('[aria-label="Session menu"]')`)
    const menu = () => click('[aria-label="Session menu"]')
    const sends = h.fake.keys.length
    await menu()
    await click('.more button', 'Stop')
    await click('.more button', 'Cancel')
    await click('.more button', 'Stop')
    await press('Escape', 27)
    // A Stop sent late would also fail the exact count at the end.
    await frames()
    expect(h.fake.keys.length).toBe(sends)
    await menu()
    await click('.more button', 'Stop')
    await click('.more button', 'Yes, stop it')
    await until(`[...document.querySelectorAll('.msgs .m.mine')].at(-1)?.textContent.includes('kill')`)
    await menu()
    await click('.more button', 'Hand off')
    await until(`[...document.querySelectorAll('.msgs .m.mine')].at(-1)?.textContent.includes('handoff')`)
    await waitFor(() => h.fake.keys.length >= sends + 2, 'command sends')
    expect(h.fake.keys.length).toBe(sends + 2)
  }, 20_000)

  // Guards: "Try again" on a failed Stop stopping whoever holds the chat by then, unasked.
  test('offers no second try of a command that failed', async () => {
    await make('fail')
    await click('[aria-label="Session menu"]')
    await click('.more button', 'Fork')
    await until(`!!document.querySelector('.msgs .failed')`)
    expect(await js(`document.querySelector('.msgs .failed button').textContent`)).toBe('Dismiss')
    await click('.msgs .failed button')
    await until(`!document.querySelector('.msgs .failed')`)
  }, 20_000)

  // Guards: a phone opening on the panel instead of the chat, keeping it over the next chat, or losing the reader's place under it.
  test('starts shut on a phone, and closes on Escape and on another chat', async () => {
    await cdp('Emulation.setDeviceMetricsOverride', { width: 390, height: 700, deviceScaleFactor: 1, mobile: false })
    // A fresh page, as a phone would load it.
    await cdp('Page.navigate', { url: 'about:blank' })
    await open()
    expect(await js(`!!${panel}`)).toBe(false)
    // Scrolled in the frame the question is first drawn, the log takes it for its own resizing.
    await until(`!!document.querySelector('.remind')`)
    await frames()
    await js(`${log}.scrollTop = 0`)
    // The page hears of a scroll a frame later.
    await frames()
    await click('.ico.flip')
    await until(`!!${panel}`)
    await press('Escape', 27)
    await until(`!${panel}`)
    expect(await js(`${log}.scrollTop`)).toBe(0)
    await click('.ico.flip')
    await chat('pixel')
    await chat('otter')
    expect(await js(`!!${panel}`)).toBe(false)
    // A command's outcome shows in the chat, so the panel over it closes.
    await click('.ico.flip')
    await click('[aria-label="Session menu"]')
    await click('.more button', 'Fork')
    await until(`!${panel}`)
    await cdp('Emulation.setDeviceMetricsOverride', { width: 1100, height: 700, deviceScaleFactor: 1, mobile: false })
    expect(thrown).toEqual([])
  }, 20_000)

  // Guards: a drag that moves one side only, selects the chat's words, or is forgotten on reload.
  test('dragging the line sizes both sides and is remembered; a double click and the keys work too', async () => {
    await reopen(1400)
    const design = await wide('.work'), chat0 = await wide('.chat')
    await dragTo(700)
    expect(await wide('.work')).toBe(700)
    expect(await wide('.chat')).toBeLessThan(chat0)
    expect(await js(`String(getSelection())`)).toBe('')
    // A chat at its newest message stays there as it narrows.
    await until(`${log}.scrollHeight - ${log}.scrollTop - ${log}.clientHeight < 40`)
    await js(`window.__beforeReload = 1; location.reload()`)
    await until(`!window.__beforeReload && !!document.querySelector('.work') && !!document.querySelector('.divide')`)
    expect(await wide('.work')).toBe(700)
    await js(`document.querySelector('.divide').focus()`)
    await press('ArrowLeft', 37)
    await until(`document.querySelector('.divide').getAttribute('aria-valuenow') === '724'`)
    await press('ArrowRight', 39)
    await press('ArrowRight', 39)
    await until(`document.querySelector('.divide').getAttribute('aria-valuenow') === '676'`)
    await press('Enter', 13)
    await until(`Math.round(${panel}.getBoundingClientRect().width) === ${design}`)
    await dragTo(800)
    for (const type of ['mousePressed', 'mouseReleased', 'mousePressed', 'mouseReleased']) await cdp('Input.dispatchMouseEvent', { type, x: 800, y: 300, button: 'left', clickCount: 2 })
    await until(`Math.round(${panel}.getBoundingClientRect().width) === ${design}`)
  }, 30_000)

  // Guards: a width saved on a big window squeezing either side on a small one, or the small one overwriting it.
  test('holds both sides to their smallest when the window shrinks, keeping what was saved', async () => {
    await reopen(1500)
    await dragTo(400)
    const saved = await wide('.work')
    await size(960)
    await until(`document.querySelector('.chat').getBoundingClientRect().width >= 319.5`)
    expect(await wide('.work')).toBeGreaterThanOrEqual(300)
    // Asking for wider where there is no room changes nothing, the saved width included.
    await js(`document.querySelector('.divide').focus()`)
    await press('ArrowLeft', 37)
    await size(1500)
    await until(`Math.round(${panel}.getBoundingClientRect().width) === ${saved}`)
    // Past the panel's smallest but short of closing, it stops there.
    await dragTo(1500 - 250)
    expect(await wide('.work')).toBe(300)
  }, 30_000)

  // Guards: a panel closed by dragging reopening at its smallest, and a line left on a phone.
  test('closes when dragged past the edge, reopens at the last width, and has no line on a phone', async () => {
    await reopen(1400)
    await dragTo(900)
    await dragTo(1600)
    await until(`!${panel}`)
    await click('.ico.flip')
    await until(`!!${panel}`)
    expect(await wide('.work')).toBe(500)
    await size(390, true)
    await cdp('Page.navigate', { url: 'about:blank' })
    await open()
    await click('.ico.flip')
    await until(`!!${panel}`)
    expect([await js(`!!document.querySelector('.divide')`), await wide('.work')]).toEqual([false, 390])
    await js(`localStorage.clear()`)
    await size(1100)
    // The page hears of its new width a frame later. Left open here, the next spec could find this phone's panel still drawn, and lose it.
    await cdp('Page.navigate', { url: 'about:blank' })
  }, 30_000)

  // Guards: a question on Home missing from its chat or outliving it there, a guest's passing for the session's own, or the block pushing the newest message out of sight.
  test('shows above the box what Home says needs the operator, until it is answered', async () => {
    const pin = `[...document.querySelectorAll('.remind li span')].map(h => h.textContent).join('|')`
    const home = async (name: string) => { await js(`location.hash = '#/home'`); await until(`!!document.querySelector('.home')`); return await js(`[...document.querySelectorAll('.item')].find(e => e.querySelector('.nm b')?.textContent === '${name}').querySelector('.need').textContent`) }
    await fresh('#/home')
    await until(`!!document.querySelector('.item')`)
    const first = (await home('otter')).replace('Needs you: ', '').replace(/ \(\+\d+ more\)$/, '')
    expect(first).not.toBe('')
    await chat('otter')
    await until(`${pin}.split('|')[0] === ${JSON.stringify(first)}`)
    await make(`ask?id=otter&text=${'a+long+question+'.repeat(20)}&since=5`)
    await until(`document.querySelector('.remind li:last-child span')?.textContent.startsWith('a long')`)
    // The block shrinks the messages, and a scroll already on its way can land before the page hears of the new size.
    await js(`${log}.style.maxHeight = '200px'; ${log}.dispatchEvent(new Event('scroll'))`)
    await frames(2)
    expect(await js(`${log}.scrollHeight - ${log}.scrollTop - ${log}.clientHeight < 2`)).toBe(true)
    await make('guest')
    await js(`location.hash = '#/s/web-quiet'`)
    await until(`${pin}.includes('moth: May I?')`)
    await make('answered?id=otter')
    await chat('otter')
    await until(`!document.querySelector('.remind')`)
    expect(await home('otter')).toBe('')
    await make('ask?id=otter&text=Merge+PR+212?&since=5')   // as the other tests know it
  }, 20_000)

  // Guards: the line missing or misplaced after a reload, shown when nothing is new, or put above a message that came while the chat was on screen.
  test('marks what came since the chat was last on screen', async () => {
    const after = `document.querySelector('.m.new')?.nextElementSibling?.textContent`
    await open()
    await until(`${log}.getAttribute('aria-busy') === 'false'`)
    await make('reply')
    await until(`${log}.textContent.includes('A reply that arrives while you read.')`)
    await frames()
    expect(await js(`!!document.querySelector('.m.new')`)).toBe(false)
    await js(`location.hash = '#/home'`)
    await until(`!!document.querySelector('.home')`)
    await say('First while away')
    await say('Second while away')
    await fresh('#/s/web-otter')
    await until(`${after}?.includes('First while away')`)
    const { identifier: readerHook } = await cdp('Page.addScriptToEvaluateOnNewDocument', { source: `window.__readerRead = false; const __rf = window.fetch; window.fetch = async (u, o) => { const m = String(u).endsWith('/api/reader') && (o?.method ?? 'GET').toUpperCase() === 'GET'; try { const r = await __rf(u, o); if (m) await r.clone().text().catch(() => ''); return r } finally { if (m) window.__readerRead = true } }` })
    try {
      await fresh('#/s/web-otter')
      await until(`${log}?.getAttribute('aria-busy') === 'false' && window.__readerRead`)
      await frames(2)
      expect(await js(`!!document.querySelector('.m.new')`)).toBe(false)
    } finally {
      await cdp('Page.removeScriptToEvaluateOnNewDocument', { identifier: readerHook })
    }
    await hide(true)
    await say('While hidden')
    await hide(false)
    await until(`${after}?.includes('While hidden')`)
    // Kept by the page from before, so what came while it was hidden is only in the read that opening it starts.
    await js(`location.hash = '#/home'`)
    await until(`!!document.querySelector('.home')`)
    await hide(true)
    await say('Missed by the page')
    await hide(false)
    await chat('otter')
    await until(`${after}?.includes('Missed by the page')`)
    // On a phone the panel hides the chat.
    await cdp('Emulation.setDeviceMetricsOverride', { width: 390, height: 780, deviceScaleFactor: 1, mobile: true })
    await until(`document.querySelector('.flip').ariaLabel === 'Open panel'`)
    await click('.flip')
    await until(`document.querySelector('.flip').ariaLabel === 'Close panel'`)
    await say('Behind the panel')
    await until(`${log}.textContent.includes('Behind the panel')`)
    await click('.flip')
    await until(`${after}?.includes('Behind the panel')`)
    await click('.flip')
    await until(`document.querySelector('.flip').ariaLabel === 'Close panel'`)
    await click('.flip')
    await until(`document.querySelector('.flip').ariaLabel === 'Open panel'`)
    await frames()
    expect(await js(after)).toContain('Behind the panel')
    await cdp('Emulation.setDeviceMetricsOverride', { width: 1100, height: 700, deviceScaleFactor: 1, mobile: false })
    // Opened in a background tab, it has not been seen.
    await js(`location.hash = '#/home'`)
    await until(`!!document.querySelector('.home')`)
    await say('Before the tab was looked at')
    await cdp('Page.enable')
    const { identifier } = await cdp('Page.addScriptToEvaluateOnNewDocument', { source: `Object.defineProperty(document, 'hidden', { configurable: true, get: () => true })` })
    await fresh('#/s/web-otter')
    await until(`${log}?.getAttribute('aria-busy') === 'false'`)
    expect(await js('document.hidden')).toBe(true)
    await cdp('Page.removeScriptToEvaluateOnNewDocument', { identifier })
    await hide(false)
    await frames()
    await until(`${after}?.includes('Before the tab was looked at')`)
  }, 20_000)

  // Guards: an opened line shutting itself at the next read, its text becoming elements, and a running one standing still.
  test('opens a line of work, keeps it open through reads, and ticks while it runs', async () => {
    await cdp('Page.navigate', { url: 'about:blank' })
    await open()
    await make('work?thread=web-otter')
    const line = `document.querySelector('.msgs details')`
    await until(`${line}?.querySelector('summary').textContent === 'Worked for 1 h 35 min'`)
    await js(`${line}.querySelector('summary').click()`)
    await make('work?thread=web-otter&running')
    await until(`${line}.querySelectorAll('li').length === 3`)
    expect(await js(`[${line}.open, ${line}.querySelectorAll('b').length, ${line}.querySelector('li').textContent, ${line}.querySelector('li:last-child').textContent]`)).toEqual([true, 0, 'Read 1 <b>files</b>', 'and 3 more'])
    const before = await js(`${line}.querySelector('summary').textContent`)
    expect(before).toContain('Working for 1 h 35 min')
  }, 20_000)

  // Guards: a working session's line appearing only when its turn ends, and a hidden or idle page reading for ever.
  test('reads a working chat again while it is seen, and no other', async () => {
    const read = (name: string) => h.fake.reads.filter(p => p === `/api/chats/web-${name}`).length
    // The page's 15 s between reads, as 600 ms.
    const unhurry = await hurry({}, { 15000: 600 })
    await make('ask?id=otter&text=Which+one&since=5')
    await fresh('#/home')
    await until(`!!document.querySelector('.item')`)
    await unhurry()
    await chat('pixel')
    await until(`${log}?.getAttribute('aria-busy') === 'false'`)
    await frames(2)
    let n = read('pixel')
    await waitFor(() => read('pixel') > n, 'a read of a working chat')
    // Half the gap between reads: a second one by now is one too many.
    await Bun.sleep(300)
    expect(read('pixel')).toBe(n + 1)
    await hide(true)
    await Bun.sleep(50)
    n = read('pixel')
    await Bun.sleep(900)
    expect(read('pixel')).toBe(n)
    await hide(false)
    await chat('birch')   // crashed
    await until(`${log}?.getAttribute('aria-busy') === 'false'`)
    await Bun.sleep(50)
    n = read('birch')
    await Bun.sleep(900)
    expect(read('birch')).toBe(n)
  }, 20_000)

  // Guards: the views lost or unnamed with the sidebar folded, scrolled out of reach by the sessions, a star or fold arrow drawn over
  // the emojis there, the number covering Home, or no longer stepping through what needs the operator.
  test('keeps the views in the sidebar, folded and unfolded', async () => {
    await cdp('Page.navigate', { url: 'about:blank' })
    await open()
    const views = `[...document.querySelectorAll('.side .views .row')]`
    await until(`!!document.querySelector('.views .toturn')`)
    // A short window, with the sessions scrolled to their end.
    await cdp('Emulation.setDeviceMetricsOverride', { width: 1100, height: 340, deviceScaleFactor: 1, mobile: false })
    expect(await js(`(() => {
      for (const e of [document.querySelector('.side'), document.querySelector('.sessions')]) e.scrollTop = e.scrollHeight
      return ['.views .row', '.views .toturn'].map(s => { const b = document.querySelector(s), r = b.getBoundingClientRect(); return b.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)) })
    })()`)).toEqual([true, true])
    await cdp('Emulation.setDeviceMetricsOverride', { width: 1100, height: 700, deviceScaleFactor: 1, mobile: false })
    await js(`document.querySelector('.side .starbtn').click()`)
    await js(`document.querySelector('[aria-label="Collapse sidebar"]').click()`)
    await until(`!!document.querySelector('.side.slim')`)
    expect(await js(`(() => {
      const icon = document.querySelector('.views svg').getBoundingClientRect(), count = document.querySelector('.views .toturn .count').getBoundingClientRect()
      return [count.left >= icon.right || count.bottom <= icon.top, [...document.querySelectorAll('.side .starbtn')].some(s => s.offsetParent)]
    })()`)).toEqual([true, false])
    expect(await js(`[${views}.map(b => [b.title, b.querySelector('.sid').textContent, b.querySelector('svg').getBoundingClientRect().width > 0]), [...document.querySelectorAll('.side .fold')].some(f => f.offsetParent)]`))
      .toEqual([[['Home', 'Home', true], ['Fleet', 'Fleet', true], ['Decisions', 'Decisions', true]], false])
    await js(`document.querySelector('.views .toturn').click()`)
    await until(`location.hash === '#/turn'`)
    await cdp('Page.navigate', { url: 'about:blank' })
    await open()
    await js(`document.querySelector('[aria-label="Expand sidebar"]').click()`)
    await js(`document.querySelector('.side .starbtn[aria-pressed=true]')?.click()`)
  }, 20_000)
})
