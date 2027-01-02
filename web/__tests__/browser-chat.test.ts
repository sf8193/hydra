import { expect, test } from 'bun:test'
import { saidAskId, saidItemId } from '../../shared/home-board.js'
import { describeBrowser } from './browser-harness.js'
import { REFUSAL_MS } from '../live.js'

describeBrowser('the page in a browser: chat and home basics', (h) => {
  const { cdp, js, until, waitFor, log, mine, send, click, press, make, open, size, frames, watchFetch } = h
  // Guards: a refused send looking sent, a retry sending twice, or the page forgetting a failed message on reload.
  test('a refused send says so, survives a reload, and is tried again under the same key', async () => {
    await make('fail')
    await send('refused once')
    await until(`${log}.textContent.includes('Not sent: the session could not be reached')`)
    await js(`window.__beforeReload = 1; location.reload()`)
    await until(`!window.__beforeReload && ${log}?.textContent.includes('Not sent')`)
    await click('.msgs .btn', 'Try again')
    await until(`!${log}.textContent.includes('Not sent') && !${log}.textContent.includes('Sending…') && ${mine('refused once')} === 1`)
    await waitFor(() => h.fake.keys.length >= 2, 'retry send')
    expect(h.fake.keys).toEqual([h.fake.keys[0]!, h.fake.keys[0]!])
    expect(await js(`document.activeElement === ${log}`)).toBe(true)
  }, 20_000)

  // Guards: a message hydra took showing as not sent, or twice, when only the answer was lost.
  test('a send whose answer is lost is settled by the echo under its key', async () => {
    const post = await watchFetch('/messages')
    try {
      await make('lose')
      await send('answer lost')
      await until(`${mine('answer lost')} === 1 && !${log}.textContent.includes('Sending…') && ${post.done()}`)
      await frames(2)
      expect(await js(`${log}.textContent.includes('Not sent') || ${log}.textContent.includes("Couldn't confirm")`)).toBe(false)
    } finally {
      await post.undo()
    }
  }, 20_000)

  // Guards: with no panel, a scrollbar beside the words instead of at the window's edge, one that pushes them off centre, or empty sides
  // where the wheel does nothing.
  test('scrolls a chat with no panel from the window\'s edge, its words centred', async () => {
    await size(1920)
    await js(`document.querySelector('.ico.flip[aria-pressed=true]')?.click()`)
    try {
      await until(`!!document.querySelector('.chat') && !document.querySelector('.work')`)
      const middle = (of: string) => `(r => (r.left + r.right) / 2)(document.querySelector('${of}').getBoundingClientRect())`
      await until(`Math.abs(${middle('.send')} - ${middle('.cols')}) < 1 && Math.abs(${middle('.msgs > .m.session')} - ${middle('.cols')}) < 1`)
      expect(await js(`${log}.getBoundingClientRect().right === innerWidth`)).toBe(true)
      await js(`${log}.scrollTop = ${log}.scrollHeight`)
      const [x, y] = await js(`(r => [${log}.getBoundingClientRect().left + 30, r.top + r.height / 2])(document.querySelector('.send').getBoundingClientRect())`)
      const top = await js(`${log}.scrollTop`)
      await cdp('Input.dispatchMouseEvent', { type: 'mouseWheel', x, y, deltaX: 0, deltaY: -200 })
      await until(`${log}.scrollTop < ${top}`)
    } finally {
      await js(`document.querySelector('.ico.flip[aria-pressed=false]')?.click()`)
      await size(1100)
      await js(`${log}.scrollTop = ${log}.scrollHeight`)
    }
  }, 20_000)

  // Guards: a read while the session works, now as often as every few seconds, shutting an opened list, dropping selected text or moving the
  // reader; and a list shut because the new read splits the work differently, under another id.
  test('keeps an opened list, the selection and the reader\'s place through a re-read', async () => {
    const steps = `document.querySelectorAll('.msgs details li').length`
    /** Reads again with one more step, and waits until it is drawn. */
    const step = async (as = '') => {
      const was = await js(steps)
      await make(`work?thread=web-otter&running${as}`)
      await until(`${steps} > ${was}`)
      await frames(2)
    }
    await step()
    await js(`(() => { document.querySelector('.msgs details').open = true; ${log}.scrollTop = 0; getSelection().selectAllChildren(document.querySelector('.msgs .m.session .tx')) })()`)
    await frames(2)
    const state = () => js(`[document.querySelector('.msgs details').open, getSelection().toString(), ${log}.scrollTop]`)
    const before = await state()
    expect(before[1].length).toBeGreaterThan(0)
    await step()
    expect(await state()).toEqual(before)
    await step('&as=w0')
    expect(await js(`document.querySelector('.msgs details').open`)).toBe(true)
    await js(`document.querySelector('.msgs details').open = false; getSelection().removeAllRanges(); ${log}.scrollTop = ${log}.scrollHeight`)
  }, 20_000)

  // Guards: a chat that reads more slowly than hydra says it grew never showing anything new, each answer thrown away for the next.
  test('waits for a slow read, then reads once more', async () => {
    await js(`(() => { const real = window.fetch; window.reads = { out: 0, back: 0 }; window.fetch = (url, how) => {
      if (!String(url).split('?')[0].endsWith('/api/chats/web-otter')) return real(url, how)
      reads.out++
      return real(url, how).finally(() => reads.back++)
    } })()`)
    await make('hold-chat')
    try {
      for (let i = 0; i < 4; i++) await make('work?thread=web-otter')
      // Events come in order, so with this one drawn the page has heard all four.
      await make('reply?text=heard+them')
      await until(`${log}.textContent.includes('heard them')`)
    } finally { await make('release-chat') }
    await until(`reads.back === 2`)
    await frames(2)
    expect(await js(`reads.out`)).toBe(2)
  }, 20_000)

  // Guards: a new message yanking someone who is reading further up.
  test('does not move a reader who scrolled up, and offers the new messages', async () => {
    await js(`${log}.scrollTop = 0`)
    await frames(2)
    await make('reply')
    await until(`!!document.querySelector('.newer')`)
    expect(await js(`${log}.scrollTop`)).toBe(0)
    await click('.newer')
    await until(`!document.querySelector('.newer') && ${log}.scrollHeight - ${log}.scrollTop - ${log}.clientHeight < 40`)
  }, 20_000)

  // Guards: a scroll up in the instant the chat grows being taken for the growth's own, which moves the reader back to the end. The page hears of
  // the scroll a frame late, so the growth can be seen first (a picture's load) or with it.
  test.each([['with the scroll', ''], ['before the scroll', `grown.dispatchEvent(new Event('load'));`]])('does not move a reader who scrolls up as the chat grows, seen %s', async (_, seen) => {
    await js(`${log}.scrollTop = ${log}.scrollHeight`)
    await frames(2)
    await js(`(() => { const grown = document.createElement('div'); grown.id = 'grown'; grown.style.height = '60px'; ${log}.append(grown); ${log}.scrollTop = 0; ${seen} })()`)
    await frames(2)
    const top = await js(`${log}.scrollTop`)
    await js(`document.querySelector('#grown').remove(); ${log}.scrollTop = ${log}.scrollHeight`)
    expect(top).toBe(0)
  }, 20_000)

  // Guards: the floating box growing in the frame the reader scrolls up (a step appears, a question arrives), which moves them back to the end.
  test('does not move a reader who scrolls up as the floating box grows', async () => {
    await js(`${log}.scrollTop = ${log}.scrollHeight`)
    await frames(2)
    // In a frame callback, so the box's new height is seen before the scroll is told.
    await js(`new Promise(done => requestAnimationFrame(() => { const grown = document.createElement('div'); grown.id = 'grown'; grown.style.height = '60px'; grown.style.flex = 'none'; document.querySelector('.dock').append(grown); ${log}.scrollTop -= 300; done() }))`)
    await frames(2)
    const below = await js(`${log}.scrollHeight - ${log}.scrollTop - ${log}.clientHeight`)
    await js(`document.querySelector('#grown').remove(); ${log}.scrollTop = ${log}.scrollHeight`)
    expect(below).toBeGreaterThan(200)
  }, 20_000)

  // Guards: the log's own shift taken for a scroll up, which leaves a reader who was at the end above it: text reflowing at a new width, or
  // something above the screen going as a message comes (an old status, a deleted message).
  const fromEnd = `${log}.scrollHeight - ${log}.scrollTop - ${log}.clientHeight`
  test('keeps a reader at the end when a phone is turned', async () => {
    const size = async (width: number, height: number) => { await cdp('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false }); await until(`innerWidth === ${width}`); await frames(2) }
    await size(390, 780)
    await js(`${log}.scrollTop = ${log}.scrollHeight`)
    await frames(2)
    await size(780, 390)
    const left = await js(fromEnd)
    await size(1100, 700)
    await js(`${log}.scrollTop = ${log}.scrollHeight`)
    await frames(2)
    expect(left).toBeLessThan(2)
  }, 20_000)
  // Guards: a phone composer on the glass's bottom edge where iOS reports no safe area or far above the keyboard, and `/` `@` spread wide beside `+`.
  test('keeps the composer off a phone\'s bottom edge, and / and @ narrow', async () => {
    const gap = `getComputedStyle(document.querySelector('.app .send')).marginBottom`
    try {
      await cdp('Emulation.setTouchEmulationEnabled', { enabled: true })
      await cdp('Emulation.setFocusEmulationEnabled', { enabled: true })
      await cdp('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true })
      await until(`innerWidth === 390`)
      expect(await js(gap)).toBe('24px')
      await js(`document.querySelector('.send textarea').focus()`)
      expect(await js(`[...document.querySelectorAll('.qk')].map(b => b.checkVisibility() && Math.round(b.getBoundingClientRect().width))`)).toEqual([22, 22])
      expect(await js(`document.querySelector('.send textarea').getBoundingClientRect().left - [...document.querySelectorAll('.qk')].at(-1).getBoundingClientRect().right`)).toBeLessThanOrEqual(2)
      // As keyboard.ts marks the page while the keyboard is up.
      expect(await js(`(document.documentElement.toggleAttribute('data-keyboard', true), ${gap})`)).toBe('8px')
    } finally {
      await js(`document.documentElement.removeAttribute('data-keyboard'); document.activeElement?.blur()`)
      await cdp('Emulation.setFocusEmulationEnabled', { enabled: false })
      await cdp('Emulation.setTouchEmulationEnabled', { enabled: false })
      await size(1100)
    }
  }, 20_000)

  test('keeps a reader at the end when something above goes as a message comes', async () => {
    const block = (id: string, height: number) => `const ${id} = document.createElement('div'); ${id}.id = '${id}'; ${id}.style.cssText = 'flex:none;height:${height}px';`
    await js(`(() => { ${block('above', 100)} ${block('long', 2000)} ${log}.prepend(above, long); ${log}.scrollTop = ${log}.scrollHeight })()`)
    await frames(2)
    await js(`(() => { ${block('below', 122)} document.querySelector('#above').remove(); ${log}.append(below); below.dispatchEvent(new Event('load')) })()`)
    await frames(2)
    const left = await js(fromEnd)
    await js(`document.querySelector('#below').remove(); document.querySelector('#long').remove(); ${log}.scrollTop = ${log}.scrollHeight`)
    expect(left).toBeLessThan(2)
  }, 20_000)

  // Guards: the browser's own move up, as the log gets taller, taken for a scroll up when a message is drawn before the page has looked.
  test('keeps a reader at the end when the log gets taller as a message comes', async () => {
    await js(`${log}.scrollTop = ${log}.scrollHeight`)
    await frames(2)
    // The height is read between the two, so the browser has moved the log before it grows.
    await js(`(() => { const el = ${log}; el.style.marginTop = '-100px'; void el.scrollTop; const came = document.createElement('div'); came.id = 'came'; came.style.cssText = 'flex:none;height:120px'; el.append(came); came.dispatchEvent(new Event('load')) })()`)
    await frames(2)
    const left = await js(fromEnd)
    await js(`document.querySelector('#came').remove(); ${log}.style.marginTop = ''; ${log}.scrollTop = ${log}.scrollHeight`)
    expect(left).toBeLessThan(2)
  }, 20_000)

  // Guards: what arrived while the stream was down never showing.
  test('says when the connection is lost, and catches up when it is back', async () => {
    await make('drop')
    await until(`document.querySelector('.lost').textContent.includes('Offline, as of')`)
    await until(`document.querySelector('.lost').textContent === '' && ${log}.textContent.includes('while you were disconnected')`)
  }, 20_000)

  // Guards: a start whose answer is lost starting a second session when tried again.
  test('tries a start again under the same key', async () => {
    await click('.views .row', 'Home')
    await until(`!!document.querySelector('input.box')`)
    await make('lose')
    const enter = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 }
    const press = async () => { await cdp('Input.dispatchKeyEvent', { type: 'keyDown', text: '\r', ...enter }); await cdp('Input.dispatchKeyEvent', { type: 'keyUp', ...enter }) }
    await js(`document.querySelector('input.box').focus()`)
    await cdp('Input.insertText', { text: 'count the ducks' })
    h.fake.keys.length = 0
    await press()
    await until(`document.querySelector('.home [role=alert]')?.textContent.includes("Couldn't confirm")`)
    await press()
    await until(`document.querySelector('.bar h1')?.textContent.endsWith('count the ducks')`)
    await waitFor(() => h.fake.keys.length >= 2, 'start retry')
    expect(h.fake.keys).toEqual([h.fake.keys[0]!, h.fake.keys[0]!])
  }, 20_000)

  // Guards: a ring around the whole chat for someone who clicked into it, or none for someone at the keyboard.
  test('marks the focused messages for a keyboard only', async () => {
    const ring = `getComputedStyle(${log}).boxShadow !== 'none' || getComputedStyle(${log}).outlineStyle !== 'none'`
    const point = { x: 5, y: 300, button: 'left', clickCount: 1 }
    await cdp('Input.dispatchMouseEvent', { type: 'mousePressed', ...point })
    await cdp('Input.dispatchMouseEvent', { type: 'mouseReleased', ...point })
    await js(`${log}.blur(); ${log}.focus()`)
    expect(await js(ring)).toBe(false)
    const tab = { key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 }
    await cdp('Input.dispatchKeyEvent', { type: 'keyDown', ...tab })
    await cdp('Input.dispatchKeyEvent', { type: 'keyUp', ...tab })
    await js(`${log}.focus()`)
    expect(await js(ring)).toBe(true)
  }, 20_000)

  // Guards: the box not finding a session because its parent is folded, and a send too long reading as maybe sent.
  test('searches under folded parents, and says a send past the limit was refused', async () => {
    await click('.views .row', 'Home')
    await until(`!!document.querySelector('[aria-label="Hide sessions under lead"]')`)
    await js(`document.querySelector('[aria-label="Hide sessions under lead"]').click(); document.querySelector('input.box').focus()`)
    await cdp('Input.insertText', { text: 'maple' })
    await until(`[...document.querySelectorAll('.list .nm b')].some(b => b.textContent === 'maple')`)
    await open()
    // The chat takes focus just after it draws; type once it has.
    await until(`document.activeElement === ${log}`)
    await make('toolong')
    await send('far too long')
    await until(`${log}.textContent.includes('Not sent: it is too long')`)
  }, 20_000)

  // Guards: a crashed session's question being a dead end.
  test('opens the chat of a need that has no session row', async () => {
    await click('.views .row', 'Home')
    await until(`!!document.querySelector('.list')`)
    await click('button.open', 'birch crashed')
    await until(`location.hash === '#/s/web-birch' && document.querySelector('h1')?.textContent === 'session ended'`)
    // Hydra's line about the crash is no question: held for a signal, the words must still go once the session is back.
    await until(`document.activeElement?.className === 'msgs'`)   // where opening a chat leaves the keyboard
    const sent = h.fake.writtenTo.length
    await send('go on')
    await until(`document.querySelector('.msgs').textContent.includes('go on')`)
    await waitFor(() => h.fake.writtenTo.length > sent, 'writtenTo birch')
    expect(h.fake.writtenTo.at(-1)).toEqual({ session: { crashed: 'birch' }, asks: [] })
  }, 20_000)

  /** Home's tree, read off the screen: how far the worst tick and fold arrow sit from their row's name, and where a long name ends
      against what is beside it. One row is made tall and one name long, and put back. */
  const tree = (beside: string) => js(`(() => {
    const box = e => e.getBoundingClientRect(), mid = r => (r.top + r.bottom) / 2
    const row = document.querySelector('.list .g.tee').closest('.item'), need = row.querySelector('.need'), name = row.querySelector('.nm b')
    const was = [[...need.childNodes], [...name.childNodes]]
    need.textContent = 'a question long enough to wrap '.repeat(8); name.textContent = 'n'.repeat(40)
    const off = [...document.querySelectorAll('.list>.item')].flatMap(item => {
      const at = mid(box(item.querySelector('.nm'))), tick = item.querySelector('.g.tee,.g.last')
      return [...[tick && box(tick).top + parseFloat(getComputedStyle(tick, '::after').top) + .75], ...[...item.querySelectorAll('.tog button, button.chev')].map(b => mid(box(b)))]
        .filter(y => y != null).map(y => Math.abs(y - at))
    })
    const got = [Math.max(...off) <= 2, box(name).right <= box(row.querySelector('${beside}')).left, box(row).height > 90]
    need.replaceChildren(...was[0]); name.replaceChildren(...was[1])
    return got
  })()`)

  // Guards: a row's question that cannot be read in full or answered where it is, and a restart that says nothing.
  test('answers and restarts from a row\'s fold-out', async () => {
    await click('.views .row', 'Home')
    await until(`!!document.querySelector('.list')`)
    // An earlier test folded it.
    await js(`document.querySelector('[aria-label="Show sessions under lead"]')?.click()`)
    await until(`!!document.querySelector('[aria-label="Show details for otter"]')`)
    // Guards: ticks drifting off their rows when a question wraps, and a long name printing over the next column.
    expect(await tree('.job')).toEqual([true, true, true])
    await js(`document.querySelector('[aria-label="Show details for otter"]').click()`)
    await until(`document.querySelector('.peek')?.textContent.includes('Merge PR 212?')`)
    await js(`document.querySelector('.peek input').focus()`)
    await cdp('Input.insertText', { text: 'yes, merge it' })
    await press('Enter', 13)
    await until(`document.querySelector('.peek').textContent.includes('Sent: yes, merge it')`)

    await js(`document.querySelector('[aria-label="Show details for sparrow"]').click()`)
    h.fake.fixed.length = 0
    await make('fail')
    await click('.peek .btn', 'Unstick')
    await until(`document.querySelector('.peek').textContent.includes('it moved on before the restart')`)
    await js(`document.querySelector('[aria-label="Show details for birch"]').click()`)
    await click('.peek .btn', 'Restart')
    await until(`document.querySelector('.peek').textContent.includes('Restarting')`)
    // A board read while it starts must not take the word away: the answer does.
    const board = await watchFetch('/api/board')
    try {
      await make('work?thread=web-otter&running')
      await fetch(`${h.fake.url}/_fake/board`, { method: 'POST' })
      await until(board.done())
      await frames(2)
    } finally {
      await board.undo()
    }
    expect(await js(`document.querySelector('.peek').textContent.includes('Restarting')`)).toBe(true)
    await until(`!document.querySelector('.peek').textContent.includes('Restarting')`)
    await waitFor(() => h.fake.fixed.length >= 2, 'fold-out restarts')
    expect(h.fake.fixed).toEqual(['sparrow login_required', 'birch crashed'])
  }, 20_000)

  // Guards: an ended session that cannot be found, or written to without knowing that brings it back.
  test('finds an ended session, opens its chat and says what writing does', async () => {
    await click('.views .row', 'Home')
    await until(`!!document.querySelector('input.box')`)
    await js(`document.querySelector('input.box').focus()`)
    await cdp('Input.insertText', { text: 'setup docs' })
    await until(`!!document.querySelector('[aria-label="Ended sessions"]')`)
    expect(await js(`document.querySelector('.list').textContent.includes('birch')`)).toBe(false)
    await click('[aria-label="Ended sessions"] button.open', 'cedar')
    await until(`location.hash === '#/s/web-cedar' && document.querySelector('.chat')?.textContent.includes('Writing here brings it back') && document.querySelector('h1').textContent === 'Refresh the setup docs' && document.querySelector('.kin').textContent === 'cedar'`)
  }, 20_000)

  // Guards: a question missing from a phone's question screen, or the screen not reachable from the number.
  test('asks a phone one question at a time', async () => {
    await cdp('Emulation.setDeviceMetricsOverride', { width: 390, height: 780, deviceScaleFactor: 1, mobile: true })
    // With nothing sent from here: an answered question is not asked again.
    await h.fresh('#/home')
    // The sidebar's number is a desk's: here it stays in Home's row, as a word of it.
    await until(`!!document.querySelector('.views .toturn') && getComputedStyle(document.querySelector('.views .toturn')).display === 'none'`)
    await until(`!!document.querySelector('.lead .toturn') && getComputedStyle(document.querySelector('.lead .toturn')).display !== 'none'`)
    const badge = await js(`document.querySelector('.lead .toturn').textContent`)
    expect(await tree('.age')).toEqual([true, true, true])
    // Guards: the tree's lines running through an open row's reply box, and a fold button too small for a finger.
    await js(`document.querySelector('[aria-label="Show sessions under lead"]')?.click(); document.querySelector('[aria-label="Show details for otter"]').click()`)
    await until(`!!document.querySelector('.peek input')`)
    expect(await js(`(() => {
      const peek = document.querySelector('.peek'), item = peek.closest('.item'), box = e => e.getBoundingClientRect()
      const lines = [...item.querySelectorAll('.g')].map(g => box(g).left)
      return [lines.length > 0, lines.every(x => [...peek.querySelectorAll('p,dt,dd,input,button')].every(e => x < box(e).left)),
        Math.abs(box(peek.querySelector('.pk')).left - box(item.querySelector('.nm .em')).left) <= 2,
        [...document.querySelectorAll('.tog button')].every(b => box(b).width >= 44 && box(b).height >= 44),
        // Guards: the PR list squeezed into the 44 px column of its own label, or naming a PR by its number alone.
        box(peek.querySelector('dd')).width > 200 && box(peek.querySelector('dd')).right <= innerWidth,
        peek.querySelector('dd a').textContent]
    })()`)).toEqual([true, true, true, true, true, 'Fix the relaunch test'])
    await js(`document.querySelector('.lead .toturn').click()`)
    await until(`document.querySelector('.turn h1')?.textContent === '${badge} need you'`)
    const seen: string[] = []
    while (await js(`!!document.querySelector('.qa')`)) {
      seen.push(await js(`document.querySelector('.qa .who span:nth-child(2)').textContent`))
      await click('.rest button', 'Skip for now')
      await Bun.sleep(50)
    }
    expect(seen.length).toBe(Number(badge))
    expect(new Set(seen)).toEqual(new Set(['birch', 'otter', 'sparrow']))
    await until(`document.querySelector('.clear h2').textContent === 'You skipped ${badge}'`)
    await cdp('Emulation.setDeviceMetricsOverride', { width: 1100, height: 700, deviceScaleFactor: 1, mobile: false })
  }, 20_000)

  // Guards: "Nothing needs you" said before the board has been read, and a reply box on a row whose chat is another's.
  test('claims nothing before the board is read, and offers no reply where it would go elsewhere', async () => {
    await make('slowboard')
    await cdp('Page.navigate', { url: `${h.fake.url}/?fresh#/turn` })
    await until(`!!document.querySelector('.turn')`)
    expect(await js(`document.querySelector('.turn').textContent.includes('Nothing needs you')`)).toBe(false)
    await until(`!!document.querySelector('.qa')`)
    await js(`location.hash = '#/home'`)
    await until(`!!document.querySelector('[aria-label="Show details for maple"]')`)
    await js(`document.querySelector('[aria-label="Show details for maple"]').click()`)
    await until(`!!document.querySelector('.peek')`)
    expect(await js(`!!document.querySelector('.peek input')`)).toBe(false)
  }, 20_000)

  // Guards: two forks from two presses, a press that shows nothing while the fork is made, and the new chat not opening.
  test('forks from a message once, says so while it runs, and opens the new chat', async () => {
    await cdp('Page.navigate', { url: 'about:blank' })
    await open()
    const button = `document.querySelector('.msgs .forkhere')`
    await js(`${button}.click()`)
    await until(`${button}?.textContent === 'Forking…' && ${button}.disabled`)
    await js(`${button}.click()`)
    await until(`location.hash === '#/s/web-pixel'`)
    expect(h.fake.forks).toHaveLength(1)
  }, 20_000)

  // Guards: Safari's pinned tab losing hydra's icon for a letter because the page changed the link, and the dot going with it elsewhere.
  test('draws the dot on the tab icon, and leaves the icon alone in Safari', async () => {
    const icon = `document.querySelector('link[rel=icon]')`
    await h.fresh('#/s/web-otter')
    await until(`document.title.startsWith('(') && ${icon}.href.startsWith('data:')`)
    const { identifier } = await h.cdp('Page.addScriptToEvaluateOnNewDocument', { source: `Object.defineProperty(navigator, 'vendor', { get: () => 'Apple Computer, Inc.' })` })
    try {
      await h.fresh('#/s/web-otter')
      await until(`document.title.startsWith('(')`)
      expect(await js(`[${icon}.getAttribute('href'), ${icon}.dataset.dot ?? null]`)).toEqual([expect.stringMatching(/^\/favicon\.png\?v=/), null])
    } finally {
      await h.cdp('Page.removeScriptToEvaluateOnNewDocument', { identifier })
    }
  }, 20_000)

  // Guards: only the first message held for a chat offering Cancel, so the one that takes it back cannot itself be taken back.
  test('offers Cancel on every message that waits', async () => {
    await make('ask?id=otter&text=Ship+it%3F')
    await h.fresh('#/s/web-otter')
    await until(`!!document.querySelector('.send textarea') && !!document.querySelector('.remind')`)
    await js(`window.real = fetch; window.fetch = (u, o) => String(u).endsWith('/messages') ? Promise.reject(new TypeError('no signal')) : real(u, o)`)
    await send('merge it')
    await send('wait, do not')
    await send('not yet')
    const held = `[...document.querySelectorAll('.msgs .m.mine')].filter(m => [...m.querySelectorAll('.btn')].some(b => b.textContent === 'Cancel')).map(m => m.querySelector('.tx').textContent)`
    await until(`${held}.length === 3`)
    await js(`[...document.querySelectorAll('.msgs .btn')].filter(b => b.textContent === 'Cancel')[1].click()`)
    await until(`${held}.join() === 'merge it,not yet'`)
    // What followed the cancelled one now follows what it followed, or hydra would refuse it once the question closes.
    await until(`(() => { const [a, b, c] = JSON.parse(localStorage.getItem('hydra.outbox')).filter(o => o.state === 'waiting'); return !!b && !c && b.after === a.key })()`)
    await js(`[...document.querySelectorAll('.msgs .btn')].filter(b => b.textContent === 'Cancel').forEach(b => b.click()); window.fetch = real`)
  }, 20_000)

  // Guards: Done on one session's last reminder in a chat two sessions share sending the chat-wide Done, which clears the other's.
  test('Done on a reminder names its session when others wait in the chat', async () => {
    try {
      await make('answered?id=pixel')
      await make('answered?id=otter')
      await make('share?id=otter&to=web-pixel')
      await make('ask?id=pixel&text=Check+the+logs')
      await make('ask?id=otter&text=Reply+to+the+bank')
      await h.fresh('#/s/web-pixel')
      await until(`document.querySelectorAll('.remind li').length === 2`)
      await js(`(() => { window.posts = []; const real = fetch; window.fetch = (u, o) => { if (o?.method === 'POST') posts.push([String(u).replace(location.origin, ''), o.body]); return real(u, o) } })()`)
      expect(await js(`[...document.querySelectorAll('.remind li')].map(li => new Set([...li.querySelectorAll('.btn')].map(b => b.getAttribute('aria-label').split(': ').slice(1).join(': '))).size)`)).toEqual([1, 1])
      await click('.remind li:first-child .btn', 'Done')
      await until(`document.querySelectorAll('.remind li').length === 1`)
      await until(`posts.some(p => p[0] === '/api/quiet')`)
      const bodies = await js(`posts.filter(p => p[0] === '/api/quiet').map(p => JSON.parse(p[1]))`)
      expect(bodies).toHaveLength(1)
      expect(bodies[0]).toEqual({ kind: 'done', targets: [{ askId: expect.stringMatching(/^said:(pixel|otter)\n/), rev: expect.any(Number) }] })
      await h.frames(6)
      expect(await js(`document.querySelectorAll('.remind li').length`)).toBe(1)
    } finally {
      await make('share?id=otter&to=web-otter')
      await make('answered?id=pixel')
      await make('answered?id=otter')
    }
  }, 20_000)

  // Guards: an item its session reworded coming back from Later, a Done that clears words nobody read, or one refused behind a dialog that stops the page.
  test('an item reworded stays put off, and a Done on its old words shows the new ones instead', async () => {
    const line = (what: string) => `document.querySelector('.remind li')${what}`
    try {
      await make('answered?id=pixel')
      await make('ask?id=pixel&text=Pay+the+bank&key=Wire')
      await h.fresh('#/s/web-pixel')
      await until(`!!${line('')}`)
      await js(`window.alert = () => { window.alerted = true }`)
      // Reads of the board still out: one that lands after the words change would show them, whatever the page does of a refusal.
      await js(`(() => { window.boards = 0; const real = fetch; window.fetch = (u, o) => { const p = real(u, o); if (String(u).includes('/api/board')) { boards++; p.finally(() => { boards-- }) } return p } })()`)
      await click('.remind li .btn', 'Later')
      await click('.remind li .btn', 'In 2 hours')
      await until(`${line('.dataset.s')} === 'later'`)
      await make('reword?key=Wire&text=Pay+Ann+40')
      await until(`${line('.textContent')}.includes('Pay Ann 40') && ${line('.dataset.s')} === 'later'`)
      await click('.remind li .btn', 'Bring back')
      await until(`${line('.dataset.s')} === 'you'`)
      await until(`boards === 0`); await h.frames(6); await until(`boards === 0`)
      await js(`(() => { const real = setTimeout; window.setTimeout = (f, ms, ...a) => real(f, ms === ${REFUSAL_MS} ? 1e9 : ms, ...a) })()`)
      await make('reword?untold&key=Wire&text=Pay+Ann+4000')
      await click('.remind li .btn', 'Done')
      await until(`${line('?.textContent')}?.includes('Pay Ann 4000')`)
      expect(await js(`[[...document.querySelectorAll('.lost')].some(p => p.textContent === 'Not saved: It changed since you looked'), !!window.alerted]`)).toEqual([true, false])
      await click('.remind li .btn', 'Done')
      await until(`!document.querySelector('.remind')`)
      // Saved now, so it no longer says it was not, though its own time is never up here.
      await until(`![...document.querySelectorAll('.lost')].some(p => p.textContent)`)
    } finally { await make('answered?id=pixel') }
  }, 20_000)

  // Guards: an overview item with no Done, one Done taking its neighbour, even one of the same words, or the last leaving the chat waiting.
  test('Done clears one overview item, and the last one the chat', async () => {
    const items = `[...document.querySelectorAll('.remind li')].map(li => li.querySelector('a').href)`
    const item = (n: number, text = 'the fix') => make(`ask?id=pixel&text=${encodeURIComponent(text)}&act=review/pr&key=PR-${n}&move=https://example.com/pr/${n}`)
    try {
      await make('answered?id=pixel')
      await item(1)
      await item(2)
      await h.fresh('#/s/web-pixel')
      await until(`${items}.length === 2`)
      await js(`(() => { window.posts = []; const real = fetch; window.fetch = (u, o) => { if (String(u).endsWith('/api/quiet')) posts.push(JSON.parse(o.body)); return real(u, o) } })()`)
      await click('.remind li:first-child .btn', 'Done')
      await until(`${items}.join() === 'https://example.com/pr/2'`)
      await until(`posts.length === 1`)
      await click('.remind .btn', 'Done')
      await until(`!document.querySelector('.remind')`)
      await until(`posts.length === 2`)
      expect(await js(`posts`)).toEqual(['PR-1', 'PR-2'].map(key => ({ kind: 'done', targets: [{ askId: saidItemId('pixel', key), rev: expect.any(Number) }] })))
      // Asked anew, it is back.
      await item(2, 'the fix, rebased')
      await until(`${items}.length === 1`)
    } finally { await make('answered?id=pixel') }
  }, 20_000)

  // Guards: a plain reminder drawn as a decision card with its buttons missing, its act or link dropped, a script address made a link,
  // a card losing its frame to the reminder line, or the line too small for a finger or wider than a phone.
  test('draws each plain reminder as a line with its link, Later and Done, and keeps the card for a choice', async () => {
    const ask = (text: string, more = '') => make(`ask?id=pixel&text=${encodeURIComponent(text)}${more}`)
    const line = `document.querySelector('.remind')`
    try {
      await cdp('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true })
      await make('answered?id=pixel')
      await ask('PR #1414 (a diagram cleanup with a title far too long for one line of a phone)', '&act=review/pr&move=https://example.com/message&direct=https://example.com/pr/1414')
      await ask('Look at the logs', `&move=${encodeURIComponent('javascript:alert(1)')}`)
      await h.fresh('#/s/web-pixel')
      // The same words twice, each with its own link.
      await ask('Look at the logs', '&move=https://example.com/logs')
      await until(`${line}?.querySelectorAll('li').length === 3`)
      expect(await js(`[!!document.querySelector('.pin'), [...${line}.querySelectorAll('b')].map(b => b.textContent), [...${line}.querySelectorAll('a')].map(a => [a.href, a.target, a.rel])]`))
        .toEqual([false, ['Review PR', 'Reminder', 'Reminder'], ['https://example.com/pr/1414', 'https://example.com/logs'].map(url => [url, '_blank', 'noreferrer noopener'])])
      // With Later shut, open and taken: a finger's size, nothing past the edge, and the words still there.
      const fits = () => js(`[${line}.querySelector('a').offsetHeight >= 44, [...${line}.querySelectorAll('.btn')].every(b => b.offsetHeight >= 44), ${line}.scrollWidth <= ${line}.clientWidth, (u => u.scrollWidth <= u.clientWidth)(${line}.querySelector('ul')), ${line}.querySelector('a span').offsetWidth > 60]`)
      expect(await fits()).toEqual([true, true, true, true, true])
      // Each has its own Later and Done, side by side.
      expect(await js(`[...${line}.querySelectorAll('li')].map(li => { const [a, b] = li.querySelectorAll('.btn'); return [a.textContent, b.textContent, a.offsetTop === b.offsetTop] })`)).toEqual(Array(3).fill(['Later', 'Done', true]))
      // Said aloud, each button names its reminder.
      expect(await js(`[...${line}.querySelectorAll('li')].map(li => [...li.querySelectorAll('.btn')].map(b => b.getAttribute('aria-label')).join())`)).toEqual([
        'Later: PR #1414 (a diagram cleanup with a title far too long for one line of a phone),Done: PR #1414 (a diagram cleanup with a title far too long for one line of a phone)',
        ...Array(2).fill('Later: Look at the logs,Done: Look at the logs')])
      // Put off, it alone is: the others stay as they were.
      await click('.remind li:first-child .btn', 'Later')
      await until(`${line}.querySelector('li').textContent.includes('In 2 hours')`)
      expect(await js(`[...${line}.querySelector('li').querySelectorAll('.btn')].map(b => b.getAttribute('aria-label'))`)).toEqual([
        'In 2 hours: PR #1414 (a diagram cleanup with a title far too long for one line of a phone)', 'Tomorrow 8:00: PR #1414 (a diagram cleanup with a title far too long for one line of a phone)', 'Pick time: PR #1414 (a diagram cleanup with a title far too long for one line of a phone)', 'Done: PR #1414 (a diagram cleanup with a title far too long for one line of a phone)'])
      expect(await fits()).toEqual([true, true, true, true, true])
      await click('.remind li:first-child .btn', 'In 2 hours')
      await until(`${line}.querySelector('li').dataset.s === 'later' && ${line}.querySelector('li').textContent.includes('Later, back')`)
      expect(await js(`[${line}.dataset.s, ...[...${line}.querySelectorAll('li')].map(li => li.dataset.s)]`)).toEqual(['you', 'later', 'you', 'you'])
      expect(await js(`[...${line}.querySelector('li').querySelectorAll('.btn')].map(b => b.getAttribute('aria-label'))`)).toEqual(['Bring back: PR #1414 (a diagram cleanup with a title far too long for one line of a phone)', 'Done: PR #1414 (a diagram cleanup with a title far too long for one line of a phone)'])
      expect(await fits()).toEqual([true, true, true, true, true])
      // With the keyboard up, one line.
      expect(await js(`(() => { document.documentElement.dataset.keyboard = ''; const shown = [...${line}.querySelectorAll('li')].filter(li => li.offsetHeight).length; delete document.documentElement.dataset.keyboard; return shown })()`)).toBe(1)
      await click('.remind li:first-child .btn', 'Bring back')
      await until(`${line}.querySelector('li').dataset.s === 'you'`)
      // Done clears the one reminder, not the chat's.
      await click('.remind li:first-child .btn', 'Done')
      await until(`${line}.querySelectorAll('li').length === 2`)
      expect(await js(`[...${line}.querySelectorAll('li > a')].map(a => a.href)`)).toEqual(['https://example.com/logs'])
      // A later row has buttons of its own, and its Done names only it.
      await ask('Reply to the bank')
      await until(`${line}.querySelectorAll('li').length === 3`)
      await js(`(() => { window.posts = []; const real = fetch; window.fetch = (u, o) => { if (o?.method === 'POST') posts.push([String(u).replace(location.origin, ''), o.body]); return real(u, o) } })()`)
      const states = `[...${line}.querySelectorAll('li')].map(li => li.dataset.s).join()`
      await click('.remind li:last-child .btn', 'Later')
      await click('.remind li:last-child .btn', 'In 2 hours')
      await until(`${states} === 'you,you,later'`)
      await click('.remind li:last-child .btn', 'Bring back')
      await until(`${states} === 'you,you,you'`)
      await click('.remind li:last-child .btn', 'Done')
      await until(`${line}.querySelectorAll('li').length === 2`)
      // The last words left clear the chat's own.
      await click('.remind li:first-child .btn', 'Done')
      await until(`!${line}`)
      await until(`posts.filter(p => p[0] === '/api/quiet' && JSON.parse(p[1]).kind === 'done').length === 2`)
      expect(await js(`posts.filter(p => p[0] === '/api/quiet').map(p => JSON.parse(p[1])).filter(b => b.kind === 'done')`))
        .toEqual(['Reply to the bank', 'Look at the logs'].map(text => ({ kind: 'done', targets: [{ askId: saidAskId('pixel', text), rev: expect.any(Number) }] })))
      await ask('Merge or hold?', '&card')
      await until(`!!document.querySelector('.pin .card') && !${line}`)
      expect(await js(`[...document.querySelectorAll('.pin .btn')].some(b => b.textContent === 'Done')`)).toBe(false)
    } finally {
      await make('answered?id=pixel')
      await cdp('Emulation.setDeviceMetricsOverride', { width: 1100, height: 700, deviceScaleFactor: 1, mobile: false })
    }
  }, 20_000)

  // Guards: wait countdown missing when idle, showing while working, lighting the working ring, staying stale after clear, missing past-due text, or overflowing on 390px mobile.
  test('shows the quiet wait countdown when idle, hides while working or cleared, flips when due, and clamps cleanly on mobile', async () => {
    const note = `document.querySelector('.doing .wait-note')`
    try {
      await h.fresh('#/s/web-maple')
      await until(`!!document.querySelector('.send textarea')`)
      await js(`window.__sr = document.querySelector('.doing .vh[role="status"]')`)
      await make('wait?thread=web-maple&in=300000&why=check+CI+status')
      await until(`${note}?.textContent.startsWith('in 5m (') && ${note}.textContent.endsWith('— check CI status')`)
      expect(await js(`!!document.querySelector('.doing .waits')`)).toBe(false)
      expect(await js(`window.__sr === document.querySelector('.doing .vh[role="status"]') && window.__sr.textContent.startsWith('Checks again at ')`)).toBe(true)

      await make('wait?thread=web-maple&in=45000&why=check+CI+status')
      await until(`/^in \\d+s \\(/.test(${note}?.textContent ?? '')`)
      expect(await js(`getComputedStyle(${note}).fontVariantNumeric`)).toBe('tabular-nums')
      const secs = await js(`Number(${note}.textContent.match(/in (\\d+)s/)[1])`)
      await until(`Number(${note}?.textContent.match(/in (\\d+)s/)?.[1]) < ${secs}`)

      await make('wait?thread=web-maple&in=-5000&why=check+CI+status')
      await until(`${note}?.textContent === 'Checking… — check CI status'`)
      expect(await js(`window.__sr === document.querySelector('.doing .vh[role="status"]') && window.__sr.textContent === 'Checking, check CI status'`)).toBe(true)

      // Long reason clamps to 2 lines without horizontal overflow on mobile.
      const longWhy = 'waiting for a very long CI check and review cycle to settle across every platform and engine '.repeat(4).trim()
      await cdp('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true })
      await make(`wait?thread=web-maple&in=300000&why=${encodeURIComponent(longWhy)}`)
      await until(`${note}?.textContent.includes('waiting for a very long CI check')`)
      await frames(2)
      expect(await js(`(() => {
        const el = ${note}, er = el.getBoundingClientRect(), d = document.querySelector('.dock')
        const svg = el.querySelector('svg[aria-hidden="true"]'), span = el.querySelector('span')
        const sr = svg?.getBoundingClientRect(), tr = span?.getBoundingClientRect()
        const lh = parseFloat(getComputedStyle(el).lineHeight)
        return {
          noOverflow: !!span && el.scrollWidth <= el.clientWidth + 1 && span.scrollWidth <= span.clientWidth + 1 && d.scrollWidth <= d.clientWidth + 1,
          clamped: er.height > 0 && er.height <= 48,
          iconSized: !!sr && Math.round(sr.width) === 13 && Math.round(sr.height) === 13,
          iconLine1: !!sr && !!tr && sr.top >= er.top && sr.bottom <= er.top + lh + 1 && sr.left >= er.left && sr.right <= tr.left,
        }
      })()`)).toEqual({ noOverflow: true, clamped: true, iconSized: true, iconLine1: true })

      await make('wait?thread=web-maple')
      await until(`!${note}`)
      expect(await js(`window.__sr === document.querySelector('.doing .vh[role="status"]') && window.__sr.textContent === ''`)).toBe(true)

      // Hidden while a session is actively working.
      await make('wait?thread=web-pixel&in=300000&why=should+stay+hidden')
      await js(`location.hash = '#/s/web-pixel'`)
      await until(`!!document.querySelector('.doing .waits')`)
      await frames(2)
      expect(await js(`!!${note}`)).toBe(false)
    } finally {
      await make('wait?thread=web-maple')
      await make('wait?thread=web-pixel')
      await cdp('Emulation.setDeviceMetricsOverride', { width: 1100, height: 700, deviceScaleFactor: 1, mobile: false })
    }
  }, 20_000)
})
