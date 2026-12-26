import { expect, test } from 'bun:test'
import { describeBrowser } from './browser-harness.js'

describeBrowser('the page in a browser: home, turn and screen', (h) => {
  const { thrown, cdp, js, until, click, press, make, open, show, type, fresh, hide, asked, panel, term, chat } = h
  // Guards: an answer to one question shown under the next, or under another session; a failed one disappearing; drafts shared.
  test('keeps each answer with its chat and its question, and every failure until dismissed', async () => {
    await fresh('#/home')
    await until(`!!document.querySelector('[aria-label="Show details for otter"]')`)
    await show('otter')
    await until(`!!document.querySelector('.peek input')`)
    await type('.peek input', 'only for otter')
    await show('pixel')
    await until(`document.querySelector('.peek input')?.getAttribute('aria-label') === 'Reply to pixel'`)
    expect(await js(`document.querySelector('.peek input').value`)).toBe('')

    await show('otter')
    await until(`document.querySelector('.peek input')?.value === 'only for otter'`)
    await js(`document.querySelector('.peek input').focus()`)
    await press('Enter', 13)
    await until(`document.querySelector('.peek').textContent.includes('Sent: only for otter')`)
    await show('pixel')
    await until(`document.querySelector('.peek input')?.getAttribute('aria-label') === 'Reply to pixel'`)
    expect(await js(`document.querySelector('.peek').textContent.includes('Sent:')`)).toBe(false)
    await make('ask?id=otter&text=Delete+the+prod+table%3F')
    await show('otter')
    await until(`document.querySelector('.peek')?.textContent.includes('Delete the prod table?')`)
    expect(await js(`document.querySelector('.peek').textContent.includes('Sent:')`)).toBe(false)

    await make('fail')
    await type('.peek input', 'no')
    await press('Enter', 13)
    await until(`document.querySelector('.unsent')?.textContent.includes('Not sent')`)
    expect(await js(`document.querySelector('.peek').textContent.includes('Sent:')`)).toBe(false)
    await show('pixel')
    await type('.peek input', 'fine')
    await press('Enter', 13)
    await until(`document.querySelector('.peek').textContent.includes('Sent: fine')`)
    await js(`location.hash = '#/turn'`)
    await until(`document.querySelector('.turn .unsent')?.textContent.includes('To otter: no')`)
    await click('.unsent .btn', 'Dismiss')
    await until(`!document.querySelector('.unsent')`)
  }, 20_000)

  // Guards: the screen changing session under the typing, a second question left out, or a skip swallowing a new one.
  test('holds the session on screen, shows all its questions, and brings a skipped one back with a new one', async () => {
    await fresh('#/turn')
    await until(`!!document.querySelector('.qa')`)
    const who = `document.querySelector('.qa .who span:nth-child(2)').textContent`
    const first = await js(who)
    await make('ask?id=sparrow&text=waiting+longest&since=-5')
    await make('ask?id=sparrow&text=and+another&since=-4')
    await Bun.sleep(300)
    expect(await js(who)).toBe(first)
    await click('.rest button', 'Skip for now')
    await until(`${who} === 'sparrow'`)
    expect(await js(`[...document.querySelectorAll('.qa .ask h2')].map(h => h.textContent).join('|')`)).toBe('Login needed|waiting longest|and another')
    await click('.rest button', 'Skip for now')
    await until(`${who} !== 'sparrow'`)
    await make('ask?id=sparrow&text=new+since+the+skip&since=-9')
    for (let i = 0; i < 6 && await js(`!!document.querySelector('.qa') && ${who} !== 'sparrow'`); i++) await click('.rest button', 'Skip for now')
    await until(`${who} === 'sparrow'`)
  }, 20_000)

  // Guards: two restarts for one press, a restart that never answers looking in progress for good, or its failure outliving its cause.
  test('holds a restart button while it is out, and gives up after a while', async () => {
    await fresh('#/home')
    await until(`!!document.querySelector('[aria-label="Show details for birch"]')`)
    await show('birch')
    await until(`!!document.querySelector('.peek .btn')`)
    // The two minutes, shortened; the fake answers after 600 ms.
    await js(`(() => { const real = window.setTimeout; window.setTimeout = (f, ms, ...a) => real(f, ms === 120000 ? 100 : ms, ...a) })()`)
    await click('.peek .btn', 'Restart')
    expect(await js(`document.querySelector('.peek .btn').disabled`)).toBe(true)
    // Said before the fake answers, which it does at 600 ms.
    await until(`document.querySelector('.peek').textContent.includes("Couldn't confirm it restarted")`)
    expect(await js(`document.querySelector('.peek .btn').disabled`)).toBe(false)
  }, 20_000)

  // Guards: an old search's answer under a new one, a failed search looking empty, or "no match" said before the answer.
  test('shows only the current search, its failure, and no verdict before it answers', async () => {
    await fresh('#/home')
    await until(`!!document.querySelector('input.box')`)
    await type('input.box', 'setup d')
    await Bun.sleep(400)
    await type('input.box', 'zzz')
    await until(`document.querySelector('.home').textContent.includes('No session matches')`)
    await Bun.sleep(700)
    expect(await js(`!!document.querySelector('[aria-label="Ended sessions"]')`)).toBe(false)
    await type('input.box', 'slow')
    await Bun.sleep(350)
    expect(await js(`document.querySelector('.home').textContent.includes('No session matches')`)).toBe(false)
    await type('input.box', 'broken')
    await until(`document.querySelector('.home [role=alert]')?.textContent.includes('the history could not be read')`)
  }, 20_000)

  // Guards: a word with no break in it, or a long answer, pushing the question or Skip off a phone.
  test('keeps long words and long answers inside a phone screen', async () => {
    await cdp('Emulation.setDeviceMetricsOverride', { width: 390, height: 700, deviceScaleFactor: 1, mobile: true })
    await make(`ask?id=otter&text=${'x'.repeat(300)}&since=-20`)
    await fresh('#/turn')
    await until(`document.querySelector('.qa .who span:nth-child(2)')?.textContent === 'otter'`)
    expect(await js(`document.documentElement.scrollWidth <= 390 && document.querySelector('.qa').scrollWidth <= 390 && document.querySelector('.rest').getBoundingClientRect().bottom <= 700`)).toBe(true)
    await type('.turn input', 'word '.repeat(400))
    await press('Enter', 13)
    // Answered, so it goes, and the next is as narrow.
    await until(`!!document.querySelector('.qa') && document.querySelector('.qa .who span:nth-child(2)').textContent !== 'otter'`)
    expect(await js(`document.documentElement.scrollWidth <= 390 && document.querySelector('.qa').scrollWidth <= 390 && document.querySelector('.rest').getBoundingClientRect().bottom <= 700`)).toBe(true)
    await cdp('Emulation.setDeviceMetricsOverride', { width: 1100, height: 700, deviceScaleFactor: 1, mobile: false })
  }, 20_000)

  // Guards: hidden tabs holding every connection the browser has to hydra.
  test('gives the stream up while hidden and takes it again when shown', async () => {
    const listeners = async (n: number) => { for (let i = 0; i < 100 && h.fake.listeners() !== n; i++) await Bun.sleep(50); return h.fake.listeners() }
    await hide(true)
    expect(await listeners(0)).toBe(0)
    await hide(false)
    expect(await listeners(1)).toBe(1)
    expect(thrown).toEqual([])
  }, 20_000)

  // Guards: the panel vanishing for a moment on a fresh load, when the board says whose the chat is; no panel at all while the board can't be
  // read; and one session's panel left up for its successor.
  test('the panel is there before the board, stays when it comes, and starts afresh with another session', async () => {
    // The page's own reads of the board wait for `__board()`; with `__next` set, another session is in otter's chat.
    const { identifier } = await cdp('Page.addScriptToEvaluateOnNewDocument', { source: `{
      const real = fetch, board = new Promise(done => { window.__board = done })
      window.fetch = async (u, ...a) => {
        if (!String(u.url ?? u).includes('/api/board')) return real(u, ...a)
        await board
        const text = await (await real(u, ...a)).text()
        return new Response(window.__next ? text.replaceAll('"otter"', '"heron"') : text, { headers: { 'content-type': 'application/json' } })
      }
    }` })
    try {
      await fresh('#/s/web-otter')
      await until(`!!${panel}?.querySelector('.links a')`)
      await js(`${panel}.__drawn = 1; window.__board()`)
      await until(`!!document.querySelector('.side [aria-current]') || document.body.textContent.includes('Fix the flaky relaunch test')`)
      expect(await js(`${panel}.__drawn === 1 && ${panel}.querySelectorAll('.links a').length`)).toBe(1)
      await js(`window.__next = 1`)
      await make('board')
      await until(`!!${panel} && !${panel}.__drawn`)
    } finally { await cdp('Page.removeScriptToEvaluateOnNewDocument', { identifier }) }
    await fresh('#/home')
  }, 20_000)

  // Guards: terminal text becoming elements of the page, or a link from a session running script.
  test('shows the screen and the links as text', async () => {
    await open()
    await until(`${panel}?.textContent.includes('Fix the relaunch test')`)
    expect(await js(`[...${panel}.querySelectorAll('.links a')].map(a => a.href)`)).toEqual(['https://github.com/o/r/pull/212'])
    await click('.ptabs button', 'Terminal')
    await until(`${term}?.textContent.includes('<img src=x')`)
    expect(await js(`${panel}.querySelectorAll('img').length`)).toBe(0)
    expect(thrown).toEqual([])
  }, 20_000)

  // Guards: a closed or hidden page asking for the screen for ever, or asks piling up on a slow host.
  test('asks for the screen only while it is shown, one at a time', async () => {
    await cdp('Page.enable')
    const { identifier } = await cdp('Page.addScriptToEvaluateOnNewDocument', { source: `{ const real = setTimeout; window.setTimeout = (fn, ms, ...a) => real(fn, ms === 1000 ? 150 : ms, ...a) }` })
    await cdp('Page.navigate', { url: 'about:blank' })
    await open()
    await click('.ptabs button', 'Terminal')
    await until(`!!${term}`)
    const quiet = async () => { await Bun.sleep(120); const n = asked('/screen'); await Bun.sleep(450); return asked('/screen') - n }
    // Counted in the page: the browser itself holds back a second request for one address.
    await js(`window.asks = 0; const real = window.fetch; window.fetch = (url, init) => { if (String(url).endsWith('/screen')) window.asks++; return real(url, init) }`)
    await make('hold')
    await Bun.sleep(350)
    const held = await js(`window.asks`)
    await Bun.sleep(450)
    expect(await js(`window.asks`)).toBe(held)
    await make('let')
    const n = asked('/screen')
    for (let w = 0; w < 2000 && asked('/screen') <= n; w += 15) await Bun.sleep(15)
    expect(asked('/screen')).toBeGreaterThan(n)
    await hide(true)
    expect(await quiet()).toBe(0)
    await hide(false)
    await click('.ico.flip')
    await until(`!${panel}`)
    expect(await quiet()).toBe(0)
    await click('.ico.flip')
    await until(`!!${term}`)
    await cdp('Page.removeScriptToEvaluateOnNewDocument', { identifier })
  }, 30_000)

  // Guards: wrapped lines breaking the screen's menus and rules, and its prompt cut off below the panel.
  test('fits the widest line without wrapping and stays at the bottom', async () => {
    await cdp('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false })
    await make('tall')
    await until(`${term}?.textContent.endsWith('> the prompt')`)
    const fits = `(e => e.scrollWidth <= e.clientWidth)(${term})`
    const atBottom = `(e => e.scrollHeight > e.clientHeight && e.scrollHeight - e.scrollTop - e.clientHeight < 2 && e.getBoundingClientRect().bottom <= innerHeight)(${term})`
    expect(await js(`${fits} && ${atBottom}`)).toBe(true)
    // Narrower than 10px text allows: it scrolls sideways instead.
    await cdp('Emulation.setDeviceMetricsOverride', { width: 390, height: 700, deviceScaleFactor: 1, mobile: false })
    // Past the phone's width the panel would cover the chat, so it shuts; opened there, it fits as far as 10px goes.
    await until(`!${term}`)
    await click('.ico.flip')
    await until(`!!${term}?.textContent`)
    await until(atBottom)
    expect(await js(`[getComputedStyle(${term}).fontSize, getComputedStyle(${term}).whiteSpace, ${fits}]`)).toEqual(['10px', 'pre', false])
    await cdp('Emulation.setDeviceMetricsOverride', { width: 1100, height: 700, deviceScaleFactor: 1, mobile: false })
    await until(`!!${term}?.textContent`)
    // A reader who scrolled up stays there.
    await js(`${term}.scrollTop = 0`)
    await Bun.sleep(200)
    await make('handoff?thread=web-otter')
    await until(`${term}.textContent === 'a fresh session'`)
    await make('tall')
    await until(`${term}.textContent.endsWith('> the prompt')`)
    expect(await js(`${term}.scrollTop`)).toBe(0)
    await make('plain')
  }, 20_000)

  // Guards: a guest's name and menu over another session's terminal, and a session with no row left without a menu.
  test('takes the chat\'s own session for the header and menu', async () => {
    await make('guest')
    await chat('pixel')
    await until(`[...document.querySelectorAll('.side .row')].some(e => e.textContent.includes('wasp'))`)
    expect(await js(`document.querySelector('.kin span').textContent`)).toContain('pixel')
    await js(`location.hash = '#/s/web-quiet'`)
    await until(`!!document.querySelector('[aria-label="Session menu"]')`)
    await until(`document.querySelector('.side') && document.querySelector('.bar h1').textContent === 'session'`)
  }, 20_000)

  // Guards: a terminal that can't be read for a moment being blanked, called ended, or never asked for again.
  test('keeps the last screen while it cannot be read', async () => {
    await open()
    await until(`!!${term}`)
    await make('busy')
    await until(`${panel}.textContent.includes('Not updating: the other machine is down')`)
    expect(await js(`${term}.textContent.includes('web-otter') && !${panel}.textContent.includes('No running session')`)).toBe(true)
    await click('.ptabs button', 'Summary')
    await until(`${panel}.textContent.includes('Not updating: the other machine is down')`)
    // Nothing on the board changes: the summary has to ask again by itself, and wait out an answer slower than its tries are apart.
    await js(`(() => { const real = window.setTimeout; window.__realST = real; window.setTimeout = (fn, ms, ...a) => real(fn, ms === 3000 ? 250 : ms, ...a) })()`)
    try {
      await make('slowpanel?ms=400')
      await make('busy')
      await until(`${panel}.textContent.includes('42% used') && !${panel}.textContent.includes('Not updating')`)
      await make('slowpanel?ms=0')
    } finally {
      await js(`if (window.__realST) { window.setTimeout = window.__realST; delete window.__realST }`)
    }
    await click('.ptabs button', 'Terminal')
  }, 20_000)

  // Guards: one session's screen or summary drawn in another's chat, and a handed-off session's left on screen.
  test('never shows the last session in another chat, and follows a hand off', async () => {
    await until(`${term}?.textContent.includes('web-otter')`)
    // Just after an answer, so the ask that is held is the next chat's first.
    const before = asked('web-otter/screen')
    while (asked('web-otter/screen') === before) await Bun.sleep(50)
    await Bun.sleep(200)
    await make('hold')
    const held = asked('web-pixel/screen')
    await chat('pixel')
    while (asked('web-pixel/screen') === held) await Bun.sleep(50)
    expect(await js(`${panel}.textContent.includes('web-otter')`)).toBe(false)
    await make('let')
    await until(`${term}?.textContent.includes('web-pixel')`)
    await click('.ptabs button', 'Summary')
    await until(`${panel}.textContent.includes('42% used')`)
    await make('handoff?thread=web-pixel')
    await until(`${panel}.textContent.includes('3% used')`)
    await click('.ptabs button', 'Terminal')
    await until(`${term}?.textContent === 'a fresh session'`)
    await js(`location.hash = '#/s/web-cedar'`)
    await until(`${panel}?.textContent.includes('No running session')`)
    expect(await js(`!!${term} || !!document.querySelector('[aria-label="Session menu"]')`)).toBe(false)
    await click('.ptabs button', 'Summary')
    await until(`${panel}.textContent.includes('No running session')`)
  }, 30_000)
})
