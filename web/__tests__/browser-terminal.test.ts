import { expect, test } from 'bun:test'
import { describeBrowser } from './browser-harness.js'

describeBrowser('the page in a browser: terminal and keys', (h) => {
  const { thrown, cdp, js, until, settledRect, click, make, open, panel, term, hit, clickIn, focused, arrived, waitTyped, terminal } = h
  // Guards: keys lost, repeated or reordered, text read as a key name, and the chat box's typing reaching a terminal.
  test('types into the terminal only while it has focus, in order', async () => {
    await open()
    await terminal('otter')
    expect(await js(focused)).toBe(false)
    await hit('z')
    await clickIn('.term pre')
    await until(`${panel}.textContent.includes("Typing into otter's terminal")`)
    expect(await js(`${focused} && String(getSelection()) === ''`)).toBe(true)
    for (const c of 'Enter; C-c') await hit(c)
    await hit('c', 2)
    await hit('d', 2)
    for (const k of ['ArrowDown', 'Enter', 'Escape', 'Tab']) await hit(k)
    expect(await waitTyped('Enter; C-c<Down><Enter><Escape><Tab>')).toBe('Enter; C-c<Down><Enter><Escape><Tab>')
    expect([h.fake.mostTyping(), new Set(h.fake.typedKeys.map(k => `${k.thread} ${k.session}`)).size, h.fake.typedKeys[0]!.session]).toEqual([1, 1, 's-web-otter'])
    expect(h.fake.typedKeys.length).toBeLessThan(10)
    h.fake.typedKeys.length = 0
    await hit('Tab', 8)
    expect(await js(focused)).toBe(false)
    await clickIn('.send textarea')
    await hit('q')
    expect(await arrived()).toBe('')
    await js(`document.querySelector('.send textarea').value = ''; document.querySelector('.send textarea').dispatchEvent(new Event('input', { bubbles: true }))`)
    expect(thrown).toEqual([])
  }, 30_000)

  // Guards: a held key falling behind, one request per press, or joining changing the order.
  test('joins the presses of a held key, in order', async () => {
    await terminal('otter')
    await clickIn('.term pre')
    for (const k of ['a', 'ArrowDown', 'ArrowDown', 'ArrowDown', 'Enter', 'ArrowDown', 'b']) await hit(k)
    await waitTyped('a<Down><Down><Down><Enter><Down>b')
    expect(h.fake.typedKeys.map(k => 'text' in k ? k.text : [k.key, k.times ?? 1])).toEqual(['a', ['Down', 3], ['Enter', 1], ['Down', 1], 'b'])
  }, 20_000)

  // Guards: the click that takes focus also selecting text, and text that can no longer be selected to copy.
  test('selects nothing with the first press, and selects by dragging after', async () => {
    await terminal('otter')
    await js(`document.activeElement.blur(); getSelection().removeAllRanges()`)
    const drag = async () => {
      const r = await settledRect('.term pre')
      const [x, y] = [r.x + 30, r.y + 22]
      const mouse = (type: string, dx: number) => cdp('Input.dispatchMouseEvent', { type, x: x + dx, y, button: 'left', buttons: 1, clickCount: 1 })
      await mouse('mousePressed', 0)
      await mouse('mouseMoved', 120)
      await mouse('mouseReleased', 120)
      return js(`String(getSelection())`)
    }
    expect(await drag()).toBe('')
    expect(await js(focused)).toBe(true)
    await Bun.sleep(600)   // not a double click
    expect(await drag()).not.toBe('')
  }, 20_000)

  // Guards: half a word going in after its first half was refused, with nothing left on screen to say so.
  test('stops at a failure and says so until a key goes in', async () => {
    await terminal('otter')
    await clickIn('.term pre')
    await make('fail')
    for (const c of 'abc') await hit(c)
    await until(`${panel}.textContent.includes('the session is paused, so nothing was typed')`)
    await hit('d')
    expect(await arrived()).toBe('')
    expect(await js(`${panel}.textContent.includes('nothing was typed')`)).toBe(true)
    await clickIn('.term pre')
    await hit('e')
    expect(await waitTyped('e')).toBe('e')
    expect(await js(`${panel}.textContent.includes('nothing was typed')`)).toBe(false)
  }, 30_000)

  // Guards: a switch of view building a second queue (keys out of order, a failure never told), and an unsure send read as not typed.
  test('keeps one queue for a chat through a switch of view', async () => {
    await terminal('otter')
    await clickIn('.term pre')
    for (const c of 'ab') await hit(c)
    await click('.ptabs button', 'Summary')
    await click('.ptabs button', 'Terminal')
    await until(`!!${term}`)
    await clickIn('.term pre')
    await hit('c')
    expect(await waitTyped('abc')).toBe('abc')
    expect(h.fake.mostTyping()).toBe(1)
    await make('unsure')
    await hit('d')
    await click('.ptabs button', 'Summary')
    await Bun.sleep(500)
    await click('.ptabs button', 'Terminal')
    await until(`!!${panel}.querySelector('[role=alert]')`)
    expect(await js(`${panel}.querySelector('[role=alert]').textContent`)).toBe('no answer from the terminal: the keys may or may not have gone in')
    await until(`!!${term}`)
    await clickIn('.term pre')
    await hit('e')
    await waitTyped('abce', 0)
    await until(`!${panel}.querySelector('[role=alert]')`)
    expect(await js(`!!${panel}.querySelector('[role=alert]')`)).toBe(false)
  }, 30_000)

  // Guards: a paste going to text selected in the chat, and nothing said.
  test('pastes into the terminal with text selected elsewhere', async () => {
    await terminal('otter')
    await js(`document.activeElement.blur(); getSelection().selectAllChildren(document.querySelector('.msgs .tx'))`)
    await clickIn('.term pre')
    await cdp('Browser.grantPermissions', { permissions: ['clipboardReadWrite', 'clipboardSanitizedWrite'] })
    await js(`navigator.clipboard.writeText('two\\nlines')`)
    await cdp('Input.dispatchKeyEvent', { type: 'keyDown', key: 'v', windowsVirtualKeyCode: 86, modifiers: 4, commands: ['paste'] })
    expect(await waitTyped('two\nlines')).toBe('two\nlines')
    await cdp('Input.dispatchKeyEvent', { type: 'keyDown', key: 'a', windowsVirtualKeyCode: 65, modifiers: 4, commands: ['selectAll'] })
    expect(await js(`${term}.contains(getSelection().anchorNode)`)).toBe(true)
  }, 20_000)

  // Guards: keys carrying over to the session that took this one's place.
  test('drops focus when the session is replaced', async () => {
    await terminal('pixel')
    await make('plain?thread=web-pixel')
    await until(`${term}.textContent.includes('web-pixel')`)
    await clickIn('.term pre')
    expect(await js(focused)).toBe(true)
    await make('handoff?thread=web-pixel')
    await until(`${term}.textContent === 'a fresh session'`)
    await until(`!(${focused})`)
    await hit('x')
    expect(await arrived()).toBe('')
    await clickIn('.term pre')
    await hit('y')
    await waitTyped('y', 200)
    expect(h.fake.typedKeys.map(k => k.session)).toEqual(['fresh-web-pixel'])
  }, 30_000)

  // Guards: a phone with no way to answer a menu.
  test('gives a phone four keys under the terminal', async () => {
    await cdp('Emulation.setDeviceMetricsOverride', { width: 390, height: 700, deviceScaleFactor: 1, mobile: false })
    await cdp('Page.navigate', { url: 'about:blank' })
    await open()
    await terminal('otter')
    expect(await js(`[...document.querySelectorAll('.keys button')].every(b => b.getBoundingClientRect().bottom <= innerHeight && b.getBoundingClientRect().height >= 44)`)).toBe(true)
    for (const k of ['Down', 'Enter']) await click(`.keys button[aria-label="${k}"]`)
    expect(await waitTyped('<Down><Enter>')).toBe('<Down><Enter>')
    // Refused: a tap at once is dropped, and one a second after the refusal goes in, however recent the last tap.
    h.fake.typedKeys.length = 0
    await make('fail')
    const tap = () => click('.keys button[aria-label="Down"]')
    await tap()
    await until(`!!${panel}.querySelector('[role=alert]')`)
    await Bun.sleep(500)
    await tap()
    await Bun.sleep(700)
    await tap()
    expect(await waitTyped('<Down>', 400)).toBe('<Down>')
    await cdp('Emulation.setDeviceMetricsOverride', { width: 1100, height: 700, deviceScaleFactor: 1, mobile: false })
  }, 30_000)

  // Guards: a critic held at a prompt with no way to reach it, keys going to a session other than the one shown, and a panel stuck on a gone one.
  test('opens on a held guest, types into the one shown, and drops back when it ends', async () => {
    // Its own screen failing does not hide the critic.
    await make('critic?thread=web-otter&held&unread')
    const reopen = async () => { await click('.ptabs button', 'Summary'); await click('.ptabs button', 'Terminal') }
    const shows = (words: string) => until(`${term}?.textContent.includes(${JSON.stringify(words)})`)
    const typedTo = async (session: string) => {
      h.fake.typedKeys.length = 0
      await clickIn('.term pre')
      await hit('y')
      await waitTyped('y', 0)
      expect(h.fake.typedKeys.map(k => k.session)).toEqual([session])
    }
    await terminal('otter')
    await reopen()
    await shows('Do you want to proceed?')
    await make('critic?thread=web-otter&held')
    await typedTo('g-web-otter')
    await click('.terms button', 'otter')
    await shows('web-otter')
    await typedTo('s-web-otter')
    // Chosen, so a held guest does not take it back.
    await reopen()
    await shows('web-otter')
    // A phone, loaded afresh: it opens on the held guest and its buttons answer there.
    await cdp('Emulation.setDeviceMetricsOverride', { width: 390, height: 700, deviceScaleFactor: 1, mobile: false })
    await cdp('Page.navigate', { url: 'about:blank' })
    await open()
    await terminal('otter')
    await shows('Do you want to proceed?')
    expect(await js(`[...document.querySelectorAll('.terms button')].every(b => b.getBoundingClientRect().height >= 44)`)).toBe(true)
    await until(`${panel}.textContent.includes("Live view of quartz's screen")`)
    h.fake.typedKeys.length = 0
    await click('.keys button[aria-label="Enter"]')
    await waitTyped('<Enter>', 0)
    expect(h.fake.typedKeys.map(k => k.session)).toEqual(['g-web-otter'])
    // An answer that lists no terminals leaves the ones shown to choose from.
    await make('busy')
    await until(`${panel}.textContent.includes('Not updating')`)
    expect(await js(`${panel}.querySelectorAll('.terms button').length`)).toBe(2)
    await make('busy')
    // A guest that is all there is, as beside a main tmux can't date, is offered though nothing is on screen.
    await make('critic?thread=web-otter&unread&alone')
    await reopen()
    await until(`${panel}.querySelectorAll('.terms button').length === 1`)
    await click('.terms button', 'quartz')
    await shows('Do you want to proceed?')
    await make('critic?thread=web-otter&gone')
    await shows('web-otter')
    await until(`!${panel}.querySelector('.terms')`)
    expect(await js(`${panel}.textContent.includes('No running session')`)).toBe(false)
    await cdp('Emulation.setDeviceMetricsOverride', { width: 1100, height: 700, deviceScaleFactor: 1, mobile: false })
  }, 30_000)
})
