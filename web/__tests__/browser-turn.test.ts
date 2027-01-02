import { expect, test } from 'bun:test'
import { saidAskId } from '../../shared/home-board.js'
import { describeBrowser, type BrowserHarness } from './browser-harness.js'

const who = `document.querySelector('.qa .who span:nth-child(2)')?.textContent`
const asks = `[...document.querySelectorAll('.qa .ask h2')].map(e => e.textContent).join('|')`
const askingOn = ({ js, until, make, click, hit }: BrowserHarness) => {
  const ask = (id: string, text: string, more = '') => make(`ask?id=${id}&text=${encodeURIComponent(text)}${more}`)
  /** Skips by the key until this session is up, round again where the page heard of it late. */
  const skipTo = async (name: string) => {
    for (let was; (was = await js(who)) !== name;) { if (was) await hit('s'); else await click('.clear .btn'); await until(`${who} !== ${JSON.stringify(was)}`) }
  }
  return { ask, skipTo }
}

describeBrowser('the question screen in a browser', (h) => {
  const { cdp, js, until, settledRect, make, click, press, hit, fresh, type, flick: swipe } = h
  const { ask, skipTo } = askingOn(h)
  const ready = `!!document.querySelector('.picks') && !document.querySelector('.picks').inert`
  const jump = async (key: 'b' | 'j' = 'j') => {
    const k = { key, code: `Key${key.toUpperCase()}`, modifiers: process.platform === 'darwin' ? 4 : 2, windowsVirtualKeyCode: key.toUpperCase().charCodeAt(0) }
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
    await until(`!!document.querySelector('.send textarea') && document.querySelector('.views .toturn .count')?.textContent === '5'`)
    await jump()
    await until(`${who} === 'pixel' && ${ready}`)
    const at = `document.querySelector('.qa .cardnav span')?.textContent`
    expect(await js(`[${asks}, ${at}]`)).toEqual(['Ship it when?', '1 of 2'])
    // A letter answers the card stepped to, and Undo brings that one back.
    await click('[aria-label="Next decision"]')
    await until(`${asks} === 'Tell the docs when?' && ${at} === '2 of 2' && ${ready}`)
    await hit('b')
    await until(`${asks} === 'Ship it when?' && document.querySelector('.undo').textContent.includes('To pixel: Monday')`)
    await click('.undo .btn', 'Undo')
    await until(`${asks} === 'Tell the docs when?' && ${at} === '2 of 2' && ${ready}`)
    await click('[aria-label="Previous decision"]')
    await until(`${asks} === 'Ship it when?' && ${ready}`)
    const before = h.fake.acts.length
    await hit('a')
    await until(`${asks} === 'Tell the docs when?' && document.querySelector('.nth').textContent === '2 of 2'`)
    await hit('b')
    expect(await js(`document.querySelectorAll('.undo .unsent').length`)).toBe(1)
    await click('.undo .btn', 'Undo')
    await until(`${asks} === 'Ship it when?' && !document.querySelector('.undo .unsent') && ${ready}`)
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
    await jump('b')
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

  // Guards: words typed on through a new question taken for keys, a letter answering a card already answered in words, and a double press
  // after "Go through them" answering the first question.
  test('takes no key or press for a question it was not meant for', async () => {
    await make('answered?id=lead')
    await ask('lead', 'Which hall?', '&since=-90&card')
    await fresh('#/turn')
    await until(`${who} === 'lead' && !!document.querySelector('input.reply')`)
    await type('.turn input.reply', 'we ')
    const before = h.fake.acts.length
    await ask('lead', 'And which day?', '&since=-89')
    await until(`${asks} === 'Which hall?' && document.querySelector('.qa .others li')?.textContent === 'And which day?'`)
    for (const k of 'have') await hit(k)
    expect(await js(`[document.activeElement.value, ${who}, !!document.querySelector('.undo .unsent')]`)).toEqual(['we have', 'lead', false])
    // Its questions close elsewhere: it stays under the typing, and goes once that is sent.
    await make('answered?id=lead')
    await until(`document.querySelector('.ans').textContent.includes('no longer waits')`)
    for (const k of 'als') await hit(k)
    expect(await js(`[document.activeElement.value, ${who}]`)).toEqual(['we haveals', 'lead'])
    await ask('lead', 'Which room?', '&since=-90&card')
    await until(`!document.querySelector('.ans').textContent.includes('no longer waits')`)
    // Answered from another tab, whose sends this one is told of: the same.
    await js(`(() => { const o = [{ key: 'far', thread: 'web-lead', text: 'yes', asks: ${JSON.stringify(Object.values(h.fake.cards()['web-lead'] ?? []).map(c => c.id))}, state: 'sending', at: Date.now() }]; dispatchEvent(new StorageEvent('storage', { key: 'hydra.outbox', oldValue: '[]', newValue: JSON.stringify(o) })) })()`)
    await until(`document.querySelector('.ans').textContent.includes('no longer waits')`)
    await hit('a')
    expect(await js(`[document.activeElement.value, ${who}]`)).toEqual(['we havealsa', 'lead'])
    // Even if /api/reader never answers (offline), clearing the held box advances Turn immediately.
    await js(`(() => { window.__realFetch = fetch; window.fetch = (u, o) => String(u).endsWith('/api/reader') && o?.method === 'POST' ? Promise.reject(new TypeError('offline')) : window.__realFetch(u, o) })()`)
    await press('Enter', 13)
    await until(`${who} !== 'lead'`)
    await js(`window.fetch = window.__realFetch`)
    await ask('lead', 'Who opens?', '&since=-88')
    await skipTo('lead')
    await until(ready)
    expect(await js(`[${asks}, document.querySelectorAll('.ans .card').length]`)).toEqual(['Who opens?', 0])
    await hit('a')
    // All skipped, then two quick presses: the second is not the first question's.
    while (await js(`!!document.querySelector('.qa')`)) { const was = await js(who); await hit('s'); await until(`${who} !== ${JSON.stringify(was)}`) }
    await ask('lead', 'Late one?', '&since=-99&card')
    await until(`!!document.querySelector('.qa') || document.querySelector('.clear .btn')`)
    // The second comes once the page has drawn the card and its letters listen (a frame and the effects after it, twice), and is still early.
    expect(await js(`(async () => {
      document.querySelector('.clear .btn')?.click()
      for (const _ of [1, 2]) await new Promise(r => requestAnimationFrame(() => setTimeout(r)))
      const held = document.querySelector('.picks')?.inert
      document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', bubbles: true }))
      return held
    })()`)).toBe(true)
    // A tap waits out its Undo before it is sent, so the count alone would miss one: the page shows it at once.
    await h.frames()
    expect(await js(`!!document.querySelector('.undo .unsent')`)).toBe(false)
    expect(h.fake.acts.length).toBe(before)
  }, 20_000)

  // Guards: an older message passed off as the reason, every chat read at once, and a long reason that can't be opened.
  test('shows what the session said when it asked, and reads only this chat and the next', async () => {
    await make('answered?id=lead')
    await make('answered?id=pixel')
    await ask('pixel', 'Long one?', '&since=-200')
    await ask('lead', 'Which door?', `&since=-199&said=${encodeURIComponent('The left one is **open**.\n\n'.repeat(6))}`)
    await ask('sparrow', 'Which gate?', '&since=-198&said=The+green+one')
    const chats = () => [...new Set(h.fake.reads.filter(p => /^\/api\/chats\/[^/]+$/.test(p)))]
    // Leave the previous page before clearing reads: #/home warms the top chats, which would race clearing reads there.
    await js(`sessionStorage.clear(); ['hydra.outbox', 'hydra.off.board', 'hydra.off.chats'].forEach(k => localStorage.removeItem(k))`)
    await cdp('Page.navigate', { url: 'about:blank' })
    await h.waitFor(() => h.fake.listeners() === 0, 'previous page left')
    h.fake.reads.length = 0
    await cdp('Page.navigate', { url: `${h.fake.url}/?${Math.random()}#/turn` })
    await until(`${who} === 'pixel'`)
    await h.waitFor(() => chats().length > 1, 'both chats read')
    await h.frames()
    expect(chats().sort()).toEqual(['/api/chats/web-lead', '/api/chats/web-pixel'])
    await skipTo('lead')
    await until(`document.querySelector('.reason .words b, .reason .words strong')?.textContent === 'open' && !!document.querySelector('.reason > button')`)
    expect(await js(`document.querySelector('.reason').getAttribute('aria-label')`)).toBe('What it said when it asked')
    const tall = `document.querySelector('.reason .words').clientHeight`
    const few = await js(tall)
    await click('.reason > button')
    await until(`${tall} > ${few} && document.querySelector('.reason > button').getAttribute('aria-expanded') === 'true'`)
  }, 20_000)

  // Guards: files a session sent that can't be seen from here, a page shown running or outside its shut frame, and a key, a swipe or an
  // Escape in an open viewer acting on the question behind it.
  test('shows the files that came with a question, over it, and keeps the keys there', async () => {
    await make('answered?id=lead')
    await fetch(`${h.fake.url}/_fake/ask?id=lead&text=Which+look%3F&since=-300&card&said=Two+tries&files=chart.png,page.html,numbers.csv`, { method: 'POST', body: '<p>look</p><script>1</script>' })
    await fresh('#/turn')
    await skipTo('lead')
    await until(`document.querySelector('.reason .pic img')?.naturalWidth > 0 && ${ready}`)
    expect(await js(`[document.querySelector('.reason .pic img').offsetHeight, document.querySelector('.reason a.file').getAttribute('download')]`)).toEqual([96, 'numbers.csv'])
    const before = h.fake.acts.length
    const open = `!!document.querySelector('dialog.large[open]')`
    /** Every key of the screen behind, then Escape: only the viewer goes. */
    const holds = async () => {
      for (const k of ['a', 's', 'l', 'o']) await hit(k)
      await jump('b')
      expect(await js(`[${open}, location.hash, ${who}, !!document.querySelector('.later .btn + .btn')]`)).toEqual([true, '#/turn', 'lead', false])
      await press('Escape', 27)
      await until(`!document.querySelector('dialog.large')`)
      expect(await js(`[location.hash, ${who}]`)).toEqual(['#/turn', 'lead'])
    }
    await click('.reason .pic')
    await until(open)
    await holds()
    // Closed by a tap: the next tap of a double one must not answer.
    await until(ready)
    await click('.reason .pic')
    await until(open)
    await click('dialog.large img')
    await until(`!document.querySelector('dialog.large') && document.querySelector('.picks').inert`)
    await click('.reason button.file', 'page.html')
    await until(`!!document.querySelector('dialog.pv iframe') && !!document.querySelector('.pvn button')`)
    expect(await js(`[document.querySelector('dialog.pv iframe').getAttribute('sandbox'), new URL(document.querySelector('dialog.pv iframe').src).pathname.startsWith('/preview/web-lead/'), document.querySelector('dialog.pv a').getAttribute('download')]`)).toEqual(['', true, 'page.html'])
    await holds()
    await cdp('Emulation.setDeviceMetricsOverride', { width: 390, height: 780, deviceScaleFactor: 1, mobile: true })
    await cdp('Emulation.setTouchEmulationEnabled', { enabled: true })
    try {
      for (const [opener, on] of [['.reason .pic', 'dialog.large img'], ['.reason button.file', 'dialog.pv .pvh b']] as const) {
        await click(opener)
        await until(`!!document.querySelector('${on}')`)
        const y = await js(`(r => r.y + r.height / 2)(document.querySelector('${on}').getBoundingClientRect())`)
        await swipe([300, y], [30, y])
        expect(await js(`[${open}, ${who}, document.querySelector('.deck').style.transform]`)).toEqual([true, 'lead', ''])
        await press('Escape', 27)
        await until(`!document.querySelector('dialog.large')`)
      }
    } finally {
      await cdp('Emulation.setTouchEmulationEnabled', { enabled: false })
      await cdp('Emulation.setDeviceMetricsOverride', { width: 1100, height: 700, deviceScaleFactor: 1, mobile: false })
    }
    expect(h.fake.acts.length).toBe(before)
    // A message nearer the card takes over as what was said: what was let run must not pass to its file.
    await make('answered?id=lead')
    const send = (name: string) => fetch(`${h.fake.url}/_fake/file?thread=web-lead&name=${name}`, { method: 'POST', body: '<script>1</script>' })
    await send('one.html')
    const said = (await (await fetch(`${h.fake.url}/api/chats/web-lead`)).json()).messages.at(-1)
    await ask('lead', 'Which one?', `&card&since=${Date.parse(said.at) + 60_000}`)
    await fresh('#/turn')
    await skipTo('lead')
    await until(`!!document.querySelector('.reason button.file') && ${ready}`)
    await click('.reason button.file', 'one.html')
    await until(`!!document.querySelector('.pvn button')`)
    await click('.pvn button', 'Run them')
    await until(`document.querySelector('dialog.pv iframe').getAttribute('sandbox') === 'allow-scripts'`)
    await send('two.html')
    await until(`document.querySelector('.reason button.file b')?.textContent === 'two.html'`)
    // Nor a tap aimed at the viewer that went with it.
    expect(await js(`[document.querySelectorAll('dialog.large, iframe').length, document.querySelector('.picks').inert]`)).toEqual([0, true])
    await press('Escape', 27)
    await until(`location.hash !== '#/turn'`)
    // The next test counts on its own questions coming first.
    await make('answered?id=lead')
  }, 20_000)

  // Guards: a swipe that answers, one that takes the left bezel or a scroll, one on Triage that opens the sessions list, and a skipped question that can't be gone back to.
  test('skips and goes back by a swipe on a phone', async () => {
    await cdp('Emulation.setDeviceMetricsOverride', { width: 390, height: 780, deviceScaleFactor: 1, mobile: true })
    await cdp('Emulation.setTouchEmulationEnabled', { enabled: true })
    try {
      await ask('pixel', 'Swipe me?', '&since=-50&card')
      await ask('pixel', 'And first?', '&since=-51&card')
      await fresh('#/turn')
      await until(`${who} === 'pixel' && ${asks} === 'Swipe me?' && ${ready}`)
      // Undo comes and goes with nothing moved or covered: a tap meant for one button must not land on another.
      await js(`document.querySelector('.ans .card .btn').click()`)
      await until(`${asks} === 'And first?' && !!document.querySelector('.undo .unsent')`)
      const place = () => js(`document.querySelector('.ans .card .btn').getBoundingClientRect().y`)
      const during = await place()
      expect(await js(`document.querySelector('.deck').getBoundingClientRect().bottom <= document.querySelector('.undo').getBoundingClientRect().top`)).toBe(true)
      await until(`!document.querySelector('.undo .unsent')`)
      expect(await place()).toBe(during)
      const r = await settledRect('.ans .card .btn')
      const [x, y] = [r.right - 10, r.y + 20]
      const before = h.fake.acts.length
      await swipe([200, 200], [180, 420])
      await swipe([200, 200], [160, 200])
      await swipe([200, 200], [380, 200])
      expect(await js(`[${who}, document.querySelector('.deck').style.transform]`)).toEqual(['pixel', ''])
      await swipe([x, y], [20, y])
      await until(`${who} !== 'pixel'`)
      await swipe([100, 200], [330, 200])
      await until(`${who} === 'pixel'`)
      expect(await js(`[!!document.querySelector('.undo .unsent'), document.querySelector('.turn').dataset.swiped ?? '', getComputedStyle(document.querySelector('.side')).visibility]`)).toEqual([false, '', 'hidden'])
      expect(h.fake.acts.length).toBe(before)
      // From the left bezel neither Triage nor the sessions list takes the gesture.
      await cdp('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: 10, y: 300 }] })
      await cdp('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: 250, y: 300 }] })
      expect(await js(`[document.querySelector('.deck').style.transform, getComputedStyle(document.querySelector('.side')).visibility, document.querySelector('.side').style.transform]`)).toEqual(['', 'hidden', ''])
      await cdp('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
      await js(`new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))`)
      expect(await js(`[${who}, getComputedStyle(document.querySelector('.side')).visibility, document.querySelector('.side').style.transform]`)).toEqual(['pixel', 'hidden', ''])
    } finally {
      await cdp('Emulation.setTouchEmulationEnabled', { enabled: false })
      await cdp('Emulation.setDeviceMetricsOverride', { width: 1100, height: 700, deviceScaleFactor: 1, mobile: false })
    }
  }, 20_000)

  // Guards: Undo leading back to another session because the question was reworded while its answer could be taken back.
  test('Undo brings back a question its session reworded', async () => {
    for (const id of ['lead', 'pixel', 'otter']) await make(`answered?id=${id}`)
    await ask('pixel', 'Ship it when?', '&since=-999&key=Ship&card')
    await ask('lead', 'Which room?', '&since=-998')
    await fresh('#/turn')
    await until(`${who} === 'pixel' && ${ready}`)
    await hit('b')
    await until(`${who} === 'lead' && !!document.querySelector('.undo .btn')`)
    await make('reword?key=Ship&text=Ship+the+fix+when%3F')
    // A guest in the same chat asks too, and has waited longer: the chat alone does not say whose question it was.
    await make('share?id=maple&to=web-pixel')
    const count = await js(`parseInt(document.querySelector('.turn h1').textContent)`)
    await ask('maple', 'Which font?', '&since=-1000')
    await until(`parseInt(document.querySelector('.turn h1').textContent) === ${count + 1}`)
    await click('.undo .btn', 'Undo')
    await until(`${who} === 'pixel' && ${asks} === 'Ship the fix when?'`)
    // Taken back in storage too, or the next page waits for it to be sent.
    await until(`!JSON.parse(localStorage.getItem('hydra.outbox') ?? '[]').length`)
    await make('share?id=maple&to=web-maple')
    for (const id of ['lead', 'pixel', 'maple']) await make(`answered?id=${id}`)
  }, 20_000)

  // Guards: a plain reminder with no way off the question screen or Home but words that wake its session, Done offered where it clears
  // nothing, a double press clearing the next one too, a second Done in the chat, and the buttons past a phone's edge.
  test('clears a plain reminder by Done, without a word to its session, and offers it on nothing else', async () => {
    const done = `document.querySelectorAll('.turn .rest [aria-keyshortcuts=d]').length`
    const record = () => js(`(() => { window.posts = []; const real = fetch; window.fetch = (u, o) => { if (o?.method === 'POST') posts.push([String(u).replace(location.origin, ''), o.body]); return real(u, o) } })()`)
    const quieted = (...asked: [string, string][]) => asked.map(([id, text]) => ['/api/quiet', JSON.stringify({ kind: 'done', targets: [{ askId: saidAskId(id, text), rev: Bun.hash.crc32(text) }] })])
    for (const id of ['lead', 'pixel', 'otter']) await make(`answered?id=${id}`)
    await ask('pixel', 'Check the logs', '&since=-999')
    await ask('lead', 'Check the traces', '&since=-998')
    // Its line is as plain as the others: the merge to choose is what makes it no reminder.
    await ask('otter', 'Merge it?', '&since=-997')
    await make('merge')
    await cdp('Emulation.setDeviceMetricsOverride', { width: 390, height: 780, deviceScaleFactor: 1, mobile: true })
    try {
      await fresh('#/turn')
      await until(`${who} === 'pixel' && ${ready}`)
      await record()
      expect(await js(`[${done}, ...['.turn .rest', 'html'].map(s => (e => e.scrollWidth - e.clientWidth)(document.querySelector(s)))]`)).toEqual([1, 0, 0])
      await hit('d')
      await hit('d')
      await until(`${who} === 'lead' && ${ready}`)
      expect(await js(`posts`)).toEqual(quieted(['pixel', 'Check the logs']))
      await click('.turn .rest button', 'Done')
      await until(`${who} === 'otter' && ${ready}`)
      expect(await js(`[${done}, posts]`)).toEqual([0, quieted(['pixel', 'Check the logs'], ['lead', 'Check the traces'])])
    } finally {
      await cdp('Emulation.setDeviceMetricsOverride', { width: 1100, height: 700, deviceScaleFactor: 1, mobile: false })
    }
    await ask('lead', 'Move the case', '&since=-996&key=c1')
    await skipTo('lead')
    expect(await js(done)).toBe(1)
    await skipTo('sparrow')
    expect(await js(done)).toBe(0)
    await make('answered?id=lead')
    // Gone first, or the skip lands on what it asked before.
    await until(`${who} !== 'lead'`)
    await ask('lead', 'Which day?', '&since=-996&card')
    await skipTo('lead')
    await until(`${asks} === 'Which day?'`)
    expect(await js(done)).toBe(0)
    await make('answered?id=lead')
    // An item of another session that names it as builder is an ask of its own.
    await ask('pixel', 'Check the logs', '&since=-999')
    await ask('lead', 'Review the case', '&since=-995&key=c2&builder=pixel')
    await skipTo('pixel')
    expect(await js(done)).toBe(1)
    await make('answered?id=lead')
    await fresh('#/home')
    const row = `[aria-label$="details for pixel"]`
    await until(`!!document.querySelector('${row}')`)
    await click(row)
    await until(`!!document.querySelector('.peek .done')`)
    expect(await js(`[...document.querySelectorAll('.peek .picks button')].map(b => b.textContent)`)).toEqual(['Later', 'Done'])
    await js(`location.hash = '#/s/web-pixel'`)
    await until(`!!document.querySelector('.remind')`)
    expect(await js(`[...document.querySelectorAll('.sess button')].filter(b => b.textContent === 'Done').length`)).toBe(1)
    await js(`location.hash = '#/home'`)
    await until(`!!document.querySelector('${row}')`)
    await click(row)
    await until(`!!document.querySelector('.peek .done')`)
    await record()
    await click('.peek .done')
    await until(`!document.querySelector('.peek .done')`)
    expect(await js(`posts`)).toEqual(quieted(['pixel', 'Check the logs']))
    for (const id of ['lead', 'pixel', 'otter']) await make(`answered?id=${id}`)
  }, 20_000)
})

// On a hydra of its own: a merge asked for above is never taken back.
describeBrowser('what an ask carries on the question screen', (h) => {
  const { cdp, js, until, make, fresh, click } = h
  const { ask, skipTo } = askingOn(h)

  // Guards: an ask with its act or its link dropped, a PR linked twice, no context where hydra knows no reply for the ask, that context
  // passed off as the ask's own message, and a host's words shown, or its chat read, for its guest.
  test('says what to do and where, and the latest words when the ask has none of its own', async () => {
    for (const id of ['otter', 'pixel']) await make(`answered?id=${id}`)
    await make('file?thread=web-lead&name=trips.csv&text=Six+trips+are+ready')
    await make('file?thread=web-quiet&name=host.csv&text=Words+of+the+host')
    await make('guest')
    await ask('lead', 'Whitewater, Alps', `&since=-400&act=approve/thread&move=${encodeURIComponent('https://thefelders.com/')}`)
    // The same words again, for another act, at the same page spelled without its slash.
    await ask('lead', 'Whitewater, Alps', `&since=-400&act=check/page&move=${encodeURIComponent('https://thefelders.com')}`)
    await ask('otter', 'the relaunch fix', `&since=-399&act=review/pr&move=${encodeURIComponent('https://github.com/o/r/pull/212/files')}`)
    h.fake.reads.length = 0
    await cdp('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true })
    try {
      await fresh('#/turn')
      await until(`${who} === 'lead' && !!document.querySelector('.reason')`)
      expect(await js(`[${asks}, document.querySelector('.reason').getAttribute('aria-label'), document.querySelector('.reason .words').textContent.trim()]`)).toEqual(['Approve Whitewater, Alps|Check Whitewater, Alps', 'Latest from lead', 'Six trips are ready'])
      expect(await js(`[...document.querySelectorAll('.qa .goto')].map(a => [a.href, a.target, a.rel, a.firstElementChild.textContent, a.offsetHeight >= 44])`)).toEqual([['https://thefelders.com/', '_blank', 'noreferrer noopener', 'thefelders.com', true]])
      expect(await js(`document.documentElement.scrollWidth - document.documentElement.clientWidth`)).toBe(0)
      // Once as the PR it watches, then once as the merge it asks for.
      await skipTo('otter')
      const prs = `document.querySelectorAll('.turn a[href*="/pull/"]').length`
      expect(await js(`[${asks}, ${prs}]`)).toEqual(['Review PR the relaunch fix', 1])
      await make('merge')
      await until(`!!document.querySelector('.merge .btn.pri')`)
      expect(await js(prs)).toBe(1)
      await skipTo('moth')
      await h.frames()
      expect(await js(`[${asks}, !!document.querySelector('.reason')]`)).toEqual(['May I?', false])
      expect(h.fake.reads).not.toContain('/api/chats/web-quiet')
    } finally {
      await cdp('Emulation.setDeviceMetricsOverride', { width: 1100, height: 700, deviceScaleFactor: 1, mobile: false })
    }
  }, 20_000)

  // Guards: a session's latest words left as first read while it says more, and a read that failed never tried again.
  test('keeps the latest words up to date, and reads again what could not be read', async () => {
    const words = `document.querySelector('.reason .words')?.textContent.trim()`
    for (const id of ['lead', 'otter']) await make(`answered?id=${id}`)
    await make('file?thread=web-lead&name=a.csv&text=First+words')
    await ask('lead', 'Check the site', '&since=-500')
    await ask('otter', 'Check the logs', '&since=-499')
    await fresh('#/turn')
    await until(`${who} === 'lead' && ${words} === 'First words'`)
    await make('reread?thread=web-lead')
    await until(`${words} === 'Only the log had this.'`)
    await make('drop?thread=web-lead')
    await until(`${words} === 'Sent while you were disconnected.'`)
    // The next chat can be read neither ahead nor when shown, until the signal is back.
    const { identifier } = await cdp('Page.addScriptToEvaluateOnNewDocument', { source: `{ const real = fetch; window.refuse = true; window.fetch = (u, o) => window.refuse && String(u).includes('/api/chats/web-otter') ? Promise.reject(new TypeError('offline')) : real(u, o) }` })
    try {
      await fresh('#/turn')
      await until(`${who} === 'lead' && !!${words}`)
      await skipTo('otter')
      await h.frames(3)
      expect(await js(`!!document.querySelector('.reason')`)).toBe(false)
      await js(`window.refuse = false`)
      await skipTo('lead')
      await skipTo('otter')
      await until(`!!${words}`)
    } finally { await cdp('Page.removeScriptToEvaluateOnNewDocument', { identifier }) }
  }, 20_000)

  // Guards: one card's message, or its link, shown under another, and what else waits losing its verb beside a card.
  test('shows what came with the card on screen, and the verb of what waits beside it', async () => {
    const words = `document.querySelector('.reason .words')?.textContent.trim()`
    const label = `document.querySelector('.reason')?.getAttribute('aria-label')`
    const links = `[...document.querySelectorAll('.qa .goto')].map(a => a.href).join()`
    await make('answered?id=lead')
    await ask('lead', 'Which door?', `&since=-600&card&said=The+left+one&move=${encodeURIComponent('https://x.test/door')}`)
    await ask('lead', 'Which gate?', `&since=-599&card&said=The+green+one&move=${encodeURIComponent('https://x.test/gate')}`)
    await ask('lead', 'the refund', '&since=-598&act=approve/thread')
    await fresh('#/turn')
    await until(`${who} === 'lead' && ${asks} === 'Which door?' && ${words} === 'The left one'`)
    expect(await js(`[${label}, ${links}, document.querySelector('.qa .others li').textContent]`)).toEqual(['What it said when it asked', 'https://x.test/door', 'Approve the refund'])
    await click('[aria-label="Next decision"]')
    await until(`${asks} === 'Which gate?' && ${words} === 'The green one'`)
    expect(await js(`[${label}, ${links}]`)).toEqual(['What it said when it asked', 'https://x.test/gate'])
  }, 20_000)
})
