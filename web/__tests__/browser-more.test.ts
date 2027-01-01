import { expect, test } from 'bun:test'
import { describeBrowser } from './browser-harness.js'

describeBrowser('the page in a browser: files, finder and layout', (h) => {
  const { cdp, js, until, waitFor, settledRect, log, click, press, make, open, type, fresh, hide, panel, chat, size, clickIn, arrived, terminal, asked, frames, hurry } = h
  // Guards: main's chat looking fine while it is down, with no way there to bring it back.
  test('says in main\'s chat and on Home that main is down, and restarts it from there', async () => {
    await fresh('#/s/web-main')
    await until(`!!document.querySelector('.msgs')`)
    await make('maindown')
    await until(`document.querySelector('.pin[data-s=stuck] h2')?.textContent.startsWith("main isn't running")`)
    await js(`location.hash = '#/home'`)
    await until(`[...document.querySelectorAll('.item .need[data-s=stuck]')].some(e => e.textContent.includes("main isn't running"))`)
    await js(`location.hash = '#/s/web-main'`)
    await until(`!!document.querySelector('.pin')`)
    expect(await js(`document.querySelector('.pin .btn').offsetWidth > 0`)).toBe(true)
    await click('.pin .btn', 'Restart')
    await until(`document.querySelector('.pin')?.textContent.includes('Restarting…')`)
    await until(`!document.querySelector('.pin')`)
    await waitFor(() => h.fake.fixed.includes('main crashed'), 'main restart')
    expect(h.fake.fixed).toContain('main crashed')
  }, 20_000)

  // Guards: a picture taking its place after it was sent counted as the reader scrolling up, so the answer arrives out of sight.
  test('stays at the end after a picture is sent', async () => {
    const end = `${log}.scrollHeight - ${log}.scrollTop - ${log}.clientHeight < 2 && !document.querySelector('.newer')`
    await fresh('#/s/web-otter')
    await until(`${log}?.querySelectorAll('.m').length > 10`)
    await js(`(async () => { const c = document.createElement('canvas'); c.width = 900; c.height = 300; const d = new DataTransfer()
      d.items.add(new File([await new Promise(r => c.toBlob(r))], 'wide.png')); d.items.add(new File(['a,b'], 'costs.csv'))
      const i = document.querySelector('.clip input'); i.files = d.files; i.dispatchEvent(new Event('change', { bubbles: true })) })()`)
    await until(`document.querySelector('.send .btn')?.ariaDisabled === 'false'`)
    await click('.send .btn', 'Send')
    await until(`[...document.querySelectorAll('.m.mine .pic img')].at(-1)?.naturalWidth === 900`)
    await until(end)
    // A wide picture narrower than its own width keeps its shape: no empty bands above and below it.
    try {
      await size(390, true)
      expect(await js(`(i => [i.offsetWidth < 540, Math.abs(i.offsetHeight * 3 - i.offsetWidth) < 4])([...document.querySelectorAll('.m.mine .pic img')].at(-1))`)).toEqual([true, true])
    } finally { await size(1100) }
    await js(`${log}.scrollTop = ${log}.scrollHeight`)
    // The scroll that following it made can land once the message has grown.
    await js(`[...document.querySelectorAll('.m')].at(-1).style.paddingBottom = '80px'; ${log}.dispatchEvent(new Event('scroll'))`)
    await make('reply')
    await until(`${log}.textContent.includes('A reply that arrives while you read.')`)
    await frames(2)
    expect(await js(end)).toBe(true)
  }, 20_000)

  // Guards: a file that finished going up after a look at another chat staying "Attaching…", with Send off; and a file copied in Finder pasting only its name.
  test('sends a file whose upload ended while another chat was open, and one pasted', async () => {
    await fresh('#/s/web-otter')
    await until(`!!document.querySelector('.clip input')`)
    await js(`(() => { const d = new DataTransfer(); d.items.add(new File(['x'], 'slow.txt')); const i = document.querySelector('.clip input'); i.files = d.files; i.dispatchEvent(new Event('change', { bubbles: true })) })()`)
    await chat('pixel')
    await chat('otter')
    await until(`document.querySelector('.held')?.textContent.includes('slow.txt') && document.querySelector('.send .btn')?.ariaDisabled === 'false'`)
    const paste = (html: string) => js(`(() => { const d = new DataTransfer(); d.setData('text/plain', 'copied.txt'); ${html} d.items.add(new File(['x'], 'copied.txt')); document.querySelector('textarea').dispatchEvent(new ClipboardEvent('paste', { clipboardData: d, bubbles: true, cancelable: true })) })()`)
    await paste(`d.setData('text/html', '<b>cells</b>');`)
    expect(await js(`document.querySelectorAll('.held .file').length`)).toBe(1)
    await paste('')
    await until(`document.querySelectorAll('.held .file').length === 2`)
  }, 20_000)

  // Guards: a failed upload that can't be tried again, or goes twice or not with the message once it is; and the button on a file that can never fit.
  test('tries a failed upload again, and offers that only where it can help', async () => {
    await fresh('#/s/web-otter')
    await until(`!!document.querySelector('.clip input')`)
    await js(`(() => { window.uploads = 0; const real = fetch; window.fetch = (u, o) => String(u).includes('/files?') && ++uploads === 1 ? Promise.reject(new TypeError('no signal')) : real(u, o)
      const d = new DataTransfer(); d.items.add(new File(['x'], 'again.txt')); d.items.add(new File([new Uint8Array(26 * 1024 * 1024)], 'huge.bin'))
      const i = document.querySelector('.clip input'); i.files = d.files; i.dispatchEvent(new Event('change', { bubbles: true })) })()`)
    const rows = `[...document.querySelectorAll('.held .file')].map(f => [f.querySelector('b').textContent, f.textContent.includes('Try again')])`
    await until(`document.querySelector('.held .btn') !== null`)
    expect(await js(rows)).toEqual([['again.txt', true], ['huge.bin', false]])
    await click('.held .btn', 'Try again')
    await click('.held button[aria-label="Remove huge.bin"]')
    await until(`document.querySelector('.send .btn')?.ariaDisabled === 'false'`)
    await click('.send .btn', 'Send')
    await until(`[...document.querySelectorAll('.m.mine a.file')].some(f => f.textContent === 'again.txt')`)
    expect(await js(`uploads`)).toBe(2)
  }, 20_000)

  // Guards: a picture of the chat, dragged by accident and let go over it, attached to the next message.
  test('does not attach a picture of the chat dragged back onto it', async () => {
    await fresh('#/s/web-otter')
    await until(`!!document.querySelector('.clip input')`)
    await make('files')
    await until(`document.querySelector('.pic img')?.naturalWidth > 0`)
    await js(`document.querySelector('.pic img').scrollIntoView({ block: 'center' })`)
    const r = await settledRect('.pic img')
    const [x, y] = [r.x + r.width / 2, r.y + r.height / 2]
    const mouse = (type: string, dx = 0, dy = 0) => cdp('Input.dispatchMouseEvent', { type, x: x + dx, y: y + dy, button: 'left', buttons: type === 'mouseReleased' ? 0 : 1, clickCount: 1 })
    await mouse('mousePressed')
    for (const d of [10, 30, 60]) await mouse('mouseMoved', d, d)
    await mouse('mouseReleased', 60, 60)
    await frames(3)
    expect(await js(`document.querySelectorAll('.held .file').length`)).toBe(0)
  }, 20_000)

  // Guards: a download of a picture that fails saying nothing, as if the tap were lost.
  test('says when a large picture could not be downloaded', async () => {
    await fresh('#/s/web-otter')
    await until(`!!document.querySelector('.clip input')`)
    await make('files')
    await until(`document.querySelector('.pic img')?.naturalWidth > 0`)
    await js(`window.fetch = () => Promise.reject(new TypeError('no signal'))`)
    await click('.pic')
    await click('.large .btn', 'Download')
    await until(`document.querySelector('.large')?.textContent.includes("Didn't work")`)
  }, 20_000)

  // Guards: arrow keys that stop after one picture, the button they were on having been rebuilt under them.
  test('steps through the pictures of a message by the arrow keys', async () => {
    await fresh('#/s/web-otter')
    await until(`!!document.querySelector('.clip input')`)
    await js(`(async () => { const d = new DataTransfer(), c = document.createElement('canvas')
      for (const name of ['a.png', 'b.png']) d.items.add(new File([await new Promise(r => c.toBlob(r))], name))
      const i = document.querySelector('.clip input'); i.files = d.files; i.dispatchEvent(new Event('change', { bubbles: true })) })()`)
    await until(`document.querySelector('.send .btn')?.ariaDisabled === 'false'`)
    await click('.send .btn', 'Send')
    await until(`!!document.querySelector('.m.mine [aria-label="Open a.png"]')`)
    await js(`document.querySelector('.m.mine [aria-label="Open a.png"]').click()`)
    await until(`document.querySelector('.large')?.open`)
    // A phone has no arrow keys: both buttons show there.
    await cdp('Emulation.setDeviceMetricsOverride', { width: 390, height: 780, deviceScaleFactor: 1, mobile: true })
    expect(await js(`['.prev', '.next'].map(s => document.querySelector('.large ' + s).offsetWidth >= 44)`)).toEqual([true, true])
    await cdp('Emulation.setDeviceMetricsOverride', { width: 1100, height: 700, deviceScaleFactor: 1, mobile: false })
    await js(`document.querySelector('.large [aria-label="Copy image"]').focus()`)
    const shown = () => js(`document.querySelector('.large img').alt`)
    await press('ArrowRight', 39)
    await until(`document.querySelector('.large img').alt === 'b.png'`)
    await press('ArrowRight', 39)
    await until(`document.querySelector('.large img').alt === 'a.png'`)
    expect(await shown()).toBe('a.png')
  }, 20_000)

  // Guards: a session that needs the operator missing from Needs you, its parent folded or no row holding it.
  test('filters Home to what needs the operator, folded or not', async () => {
    await fresh('#/home')
    await until(`!!document.querySelector('.filters')`)
    await click('[aria-label="Hide sessions under lead"]')
    const names = `[...document.querySelectorAll('.item .nm b')].map(b => b.textContent)`
    await click('.filters button', 'Needs you')
    await until(`!${names}.includes('pixel')`)
    expect(await js(names)).toEqual(expect.arrayContaining(['lead', 'otter', 'sparrow', 'birch']))
    await click('.filters button', 'All')
    await click('[aria-label="Show sessions under lead"]')
  }, 20_000)

  // Guards: Enter in the message box running a command nobody chose, or not sending what only looks like one.
  test('offers commands after a slash, and takes one only once it is chosen', async () => {
    await fresh('#/s/web-otter')
    await until(`!!document.querySelector('.send textarea')`)
    const type = async (words: string) => {
      await js(`(() => { const t = document.querySelector('.send textarea'); t.focus(); t.value = ''; t.dispatchEvent(new Event('input', { bubbles: true })) })()`)
      await cdp('Input.insertText', { text: words })
      await frames(2)
    }
    const offered = () => js(`document.querySelectorAll('.suggest button').length`)
    const value = () => js(`document.querySelector('.send textarea').value`)
    // The real review, not the template line that would start one with a colon for its topic.
    await type('/rev')
    expect(await js(`[...document.querySelectorAll('.suggest b')].map(b => b.textContent)`)).toEqual(['review [N] [model:] [+mods] [topic]'])
    await type('/Users/sam')
    expect(await offered()).toBe(0)
    await type('/hand')
    expect(await offered()).toBe(1)
    await press('ArrowDown', 40)
    await press('Enter', 13)
    await until(`document.querySelector('.send textarea').value === 'handoff '`)
    await type('/hand')
    await press('Enter', 13)
    await until(`document.querySelector('.send textarea').value === ''`)
    await until(`[...document.querySelectorAll('.m.mine')].some(m => m.textContent.includes('/hand'))`)
    expect(await value()).toBe('')
  }, 20_000)

  // Guards: a star in the list opening the chat instead, not coming off again, or drawn unlike the header's.
  test('stars a session from the list without opening it, and takes the star off', async () => {
    await fresh('#/home')
    const names = `[...document.querySelectorAll('.side .srow .sid')].map(e => e.textContent)`
    await until(`${names}.includes('pixel')`)
    const before = await js(names) as string[]
    const star = '[aria-label="Star pixel: keep at the top"]'
    await click(star)
    // frame.tsx returns focus to the moved star in a setTimeout after starred.toggle().
    await until(`${names}[0] === 'pixel' && document.activeElement?.getAttribute('aria-pressed') === 'true'`)
    expect(await js('location.hash')).toBe('#/home')
    // Filled like the header's: a grey star in the list read as not showing.
    const look = (svg: string) => js(`(() => { const s = getComputedStyle(document.querySelector(${JSON.stringify(svg)})); return [s.fill, s.color] })()`)
    const listed = await look(`${star} path`)
    await js(`location.hash = '#/s/web-pixel'`)
    await until(`document.querySelector('.ico.star')?.ariaPressed === 'true'`)
    expect(await look('.ico.star path')).toEqual(listed)
    await js(`location.hash = '#/home'`)
    await click(star)
    await until(`${names}[0] !== 'pixel'`)
    expect(await js(names)).toEqual(before)
  }, 20_000)

  // Guards: ⌘K, ⌘B or ⌘J typed into a session's terminal or left in a draft, and the chat they were pressed in being lost.
  test('switches sessions by ⌘K, ⌘B and ⌘J, with nothing reaching a terminal or a draft', async () => {
    await cdp('Page.navigate', { url: 'about:blank' })
    await open()
    await terminal('otter')
    await clickIn('.term pre')
    const command = async (key: string) => {
      const k = { key, code: `Key${key.toUpperCase()}`, modifiers: process.platform === 'darwin' ? 4 : 2, windowsVirtualKeyCode: key.toUpperCase().charCodeAt(0) }
      await cdp('Input.dispatchKeyEvent', { type: 'keyDown', ...k })
      await cdp('Input.dispatchKeyEvent', { type: 'keyUp', ...k })
    }
    const finder = `document.querySelector('.finder')`
    await command('k')
    await until(`${finder}.open`)
    await cdp('Input.insertText', { text: 'group the board' })
    await until(`${finder}.querySelectorAll('li').length === 1`)
    await press('Enter', 13)
    await until(`${log}.getAttribute('aria-label') === 'Messages with pixel' && !${finder}.open`)
    expect(await arrived()).toBe('')
    await js(`document.querySelector('.send textarea').focus()`)
    await command('k')
    await until(`${finder}.open`)
    await press('Escape', 27)
    await until(`!${finder}.open`)
    expect(await js(`[document.activeElement.tagName, document.querySelector('.send textarea').value]`)).toEqual(['TEXTAREA', ''])
    // ⌘B, the key the page names, from a terminal and then from the box. Safari keeps ⌘J.
    await terminal('otter')
    await clickIn('.term pre')
    await arrived()
    const before = await arrived()
    await command('b')
    await until(`location.hash === '#/turn'`)
    expect(await arrived()).toBe(before)
    await chat('pixel')
    await type('.send textarea', 'half')
    await command('b')
    await until(`location.hash === '#/turn'`)
    await chat('pixel')
    expect(await js(`document.querySelector('.send textarea').value`)).toBe('half')
    await js(`(t => { t.select(); document.execCommand('delete') })(document.querySelector('.send textarea'))`)
    // A key pressed while a word is composed is the input method's; one on a Russian layout is read by where it sits.
    const sends = (key: string, more: object) => js(`dispatchEvent(new KeyboardEvent('keydown', { key: ${JSON.stringify(key)}, code: 'KeyB', ${process.platform === 'darwin' ? 'metaKey' : 'ctrlKey'}: true, ...${JSON.stringify(more)} })); location.hash`)
    expect(await sends('b', { isComposing: true })).not.toBe('#/turn')
    await sends('и', {})
    await until(`location.hash === '#/turn'`)
    await chat('pixel')
    // ⌘J leaves the chat for what needs the operator, and nothing in the draft.
    await command('j')
    await until(`location.hash === '#/turn' && !!document.querySelector('.qa')`)
    await press('Escape', 27)
    await until(`location.hash === '#/s/web-pixel' && document.querySelector('.send textarea')?.value === ''`)
    // The one arrowed to stays picked when a question re-sorts the list under it.
    await command('k')
    await until(`${finder}.open`)
    const picked = `${finder}.querySelector('[aria-selected=true] b').textContent`
    for (let i = 0; i < 3; i++) await press('ArrowDown', 40)
    await frames(2)
    const mine = await js(picked)
    await make('ask?id=lead&text=And+me&since=1')
    await until(`[...${finder}.querySelectorAll('li')].find(e => e.querySelector('b').textContent === 'lead').querySelector('.dot')`)
    expect(await js(picked)).toBe(mine)
    await press('Escape', 27)
    // Over a panel that lies on the chat, the box's Escape is not the panel's.
    await cdp('Emulation.setDeviceMetricsOverride', { width: 780, height: 700, deviceScaleFactor: 1, mobile: false })
    await cdp('Page.navigate', { url: 'about:blank' })
    await open()
    await click('.ico.flip')
    await until(`!!${panel}`)
    await command('k')
    await until(`${finder}.open`)
    await press('Escape', 27)
    await until(`!${finder}.open`)
    expect(await js(`!!${panel}`)).toBe(true)
    await cdp('Emulation.setDeviceMetricsOverride', { width: 1100, height: 700, deviceScaleFactor: 1, mobile: false })
    await cdp('Page.navigate', { url: 'about:blank' })
    await open()
    await until(`/^\\(\\d+\\) hydra$/.test(document.title)`)
  }, 30_000)

  // Guards: ⌘K, Enter not going back to the chat before; a chat stepped past counting; and a peek that stays up or never shows.
  test('⌘K goes back to the chat open before, and a row rested on says what it is doing', async () => {
    await make('forget')
    // The page counts a chat after 2 s on screen: as 300 ms.
    let unhurry = await hurry({ 2000: 300 })
    // The page is shared with the specs after this one: put back what is changed, passing or not.
    try {
      await fresh('#/s/web-pixel')
      const opened = async () => Object.keys(((await (await fetch(`${h.fake.url}/api/reader`)).json()) as { opened?: object }).opened ?? {})
      const counted = async (thread: string) => { for (let i = 0; i < 200 && !(await opened()).includes(thread); i++) await Bun.sleep(25) }
      await counted('web-pixel')
      // Stepped past: left as soon as it is drawn, well inside the wait that would count it.
      expect(await js(`new Promise(done => { const end = performance.now() + 8000; location.hash = '#/s/web-lead'; const step = () => { const drawn = document.querySelector('.msgs')?.getAttribute('aria-label') === 'Messages with lead'; if (!drawn && performance.now() < end) return requestAnimationFrame(step); location.hash = '#/s/web-otter'; done(drawn) }; step() })`)).toBe(true)
      await counted('web-otter')
      expect(await opened()).toEqual(['web-pixel', 'web-otter'])
      const k = `dispatchEvent(new KeyboardEvent('keydown', { key: 'k', code: 'KeyK', [/Mac/.test(navigator.platform) ? 'metaKey' : 'ctrlKey']: true }))`
      await js(k)
      await until(`document.querySelector('.finder').open`)
      await js(`document.querySelector('.finder input').focus()`)
      await press('Enter', 13)
      await until(`document.querySelector('.msgs')?.getAttribute('aria-label') === 'Messages with pixel'`)

      const row = `[...document.querySelectorAll('.side .srow .row')].find(e => e.getAttribute('aria-description'))`
      await until(`!!${row}`)
      const over = async (at: { x: number; y: number }) => cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', ...at })
      const box = await js(`(r => ({ x: r.x + 20, y: r.y + r.height / 2 }))(${row}.getBoundingClientRect())`) as { x: number; y: number }
      await over(box)
      await until(`!!document.querySelector('.glance')`)
      expect(await js(`document.querySelector('.glance').getBoundingClientRect().left - document.querySelector('.side').getBoundingClientRect().right`)).toBe(4)
      await over({ x: 700, y: 300 })
      await until(`!document.querySelector('.glance')`)
      await over(box)
      await until(`!!document.querySelector('.glance')`)
      await press('Escape', 27)
      await until(`!document.querySelector('.glance')`)
      // A chat following its replies scrolls, and that is no reason to drop the card; the sidebar's own scroll is.
      await over({ x: 700, y: 300 })
      await over(box)
      await until(`!!document.querySelector('.glance')`)
      const scroll = (of: string) => js(`new Promise(done => { document.querySelector('${of}').dispatchEvent(new Event('scroll')); requestAnimationFrame(() => requestAnimationFrame(() => done(!!document.querySelector('.glance')))) })`)
      expect(await scroll('.msgs')).toBe(true)
      expect(await scroll('.side .sessions')).toBe(false)
      // The keyboard's focus shows it too.
      await over({ x: 700, y: 300 })
      await js(`(rows => rows[rows.indexOf(${row}) - 1].focus())([...document.querySelectorAll('.side button')].filter(b => b.tabIndex >= 0))`)
      await press('Tab', 9)
      await until(`!!document.querySelector('.glance')`)
      // From here the page's two waits are shorter still, and its own clock says when both are over.
      await unhurry()
      unhurry = await hurry({ 2000: 20, 500: 20 })
      const waited = () => js(`new Promise(done => setTimeout(done, 100))`)
      // A finger has nothing to rest.
      await cdp('Emulation.setTouchEmulationEnabled', { enabled: true })
      await fresh('#/s/web-pixel')
      await until(`!!${row}`)
      await js(`${row}.dispatchEvent(new PointerEvent('pointerenter'))`)
      await waited()
      expect(await js(`!!document.querySelector('.glance')`)).toBe(false)
      // Nothing is counted while nobody can see the page.
      await hide(true)
      await chat('sparrow')
      await waited()
      expect(await opened()).not.toContain('web-sparrow')
      await hide(false)
      await counted('web-sparrow')
    } finally {
      await hide(false)
      await cdp('Emulation.setTouchEmulationEnabled', { enabled: false })
      await unhurry()
    }
  }, 30_000)

  // Guards: ⌘K between a close and its queued close event, swallowed or opening a finder that the late event then empties.
  test('⌘K reopens a full finder before the previous close event fires', async () => {
    await cdp('Page.navigate', { url: 'about:blank' })
    await open()
    const finder = `document.querySelector('.finder')`
    const k = `dispatchEvent(new KeyboardEvent('keydown', { key: 'k', code: 'KeyK', [/Mac/.test(navigator.platform) ? 'metaKey' : 'ctrlKey']: true }))`
    await js(k)
    await until(`${finder}.querySelector('[role=option]')`)
    // One task: the close event is still queued when the key arrives.
    await js(`new Promise(done => { ${finder}.addEventListener('close', () => setTimeout(done, 100), { once: true }); ${finder}.close(); ${k} })`)
    expect(await js(`[${finder}.open, !!${finder}.querySelector('[role=option]')]`)).toEqual([true, true])
  }, 20_000)

  // Guards: a copy that is not the message as it was written.
  test('copies a message as it was written', async () => {
    await cdp('Page.navigate', { url: 'about:blank' })
    await open()
    await js(`window.copied = []; navigator.clipboard.writeText = t => { window.copied.push(t); return Promise.resolve() }`)
    await js(`[...document.querySelectorAll('.msgs .m')].find(e => e.textContent.includes('real clock')).querySelector('.copy').click()`)
    await until(`document.querySelector('.msgs [role=status]')?.parentElement.textContent.includes('Copied') || [...document.querySelectorAll('.msgs .m .vh')].some(e => e.textContent === 'Copied')`)
    expect(await js(`window.copied[0]`)).toStartWith('The test read the **real clock**.')
  }, 20_000)

  // Guards: the tab's number standing still while the tab is in the background, which is when it is read.
  test('keeps the tab\'s number true while it is hidden', async () => {
    await cdp('Page.enable')
    // The page's 20 s between reads, as 0.3 s.
    const { identifier } = await cdp('Page.addScriptToEvaluateOnNewDocument', { source: `{ const real = setInterval; window.setInterval = (fn, ms) => real(fn, ms === 20000 ? 300 : ms) }` })
    await cdp('Page.navigate', { url: 'about:blank' })
    await open()
    await cdp('Page.removeScriptToEvaluateOnNewDocument', { identifier })
    await until(`/^\\(\\d+\\) hydra$/.test(document.title)`)
    const was = await js(`document.title`)
    await hide(true)
    await make('ask?id=unseen&text=Still+there&since=2')
    await until(`document.title !== ${JSON.stringify(was)}`)
    await hide(false)
  }, 20_000)

  // Guards: an answer that was never sent folded away with the status lines, and the step under way not named.
  test('folds a status line, keeps an unsent answer open, and names the step under way', async () => {
    await cdp('Page.navigate', { url: 'about:blank' })
    await open()
    await make('words')
    await until(`[...document.querySelectorAll('.msgs details.folded .gist')].some(e => e.textContent.includes('Left a status'))`)
    expect(await js(`[...document.querySelectorAll('.msgs .m')].find(e => e.textContent.includes('Never sent')).tagName`)).toBe('DIV')
    await make('running')
    await js(`location.hash = '#/s/web-pixel'`)
    await until(`document.querySelector('.doing .step')?.textContent === 'pixel: Ran the relaunch test 50 times'`)
    await cdp('Page.navigate', { url: 'about:blank' })
    await open()
  }, 20_000)

  // Guards: what the floating box covers being taken for seen by the keys, and the box covering the header.
  test('leaves the keys and the header clear of the floating box', async () => {
    await cdp('Page.navigate', { url: 'about:blank' })
    await open()
    // With the question in the box and measured.
    await until(`!!document.querySelector('.dock>.remind') && parseFloat(${log}.style.getPropertyValue('--_dock')) === document.querySelector('.dock').offsetHeight`)
    expect(await js(`(() => {
      const el = ${log}, dock = document.querySelector('.dock'), link = document.createElement('a')
      link.href = '#'; link.textContent = 'under'; link.style.flex = 'none'
      el.append(link)
      el.scrollTop = 0
      el.scrollTop += link.getBoundingClientRect().top - dock.getBoundingClientRect().top - 10
      link.focus()
      const under = link.getBoundingClientRect().bottom - dock.getBoundingClientRect().top
      link.remove()
      el.scrollTop = el.scrollHeight
      return under
    })()`)).toBeLessThanOrEqual(1)
    await cdp('Emulation.setDeviceMetricsOverride', { width: 1100, height: 420, deviceScaleFactor: 1, mobile: false })
    await js(`(() => { const tall = document.createElement('div'); tall.style.cssText = 'height:600px;flex:none'; document.querySelector('.dock>.remind ul').append(tall) })()`)
    await frames(2)
    const fits = await js(`(() => { const chat = document.querySelector('.chat').getBoundingClientRect(); return [document.querySelector('.dock').getBoundingClientRect().top >= chat.top - 1, document.querySelector('.send').getBoundingClientRect().bottom <= chat.bottom + 1] })()`)
    // The framed card gives way the same.
    await make('ask?id=pixel&text=Ship+it%3F&card')
    await js(`location.hash = '#/s/web-pixel'`)
    await until(`!!document.querySelector('.dock>.pin')`)
    await js(`(() => { const tall = document.createElement('div'); tall.style.cssText = 'height:600px;flex:none'; document.querySelector('.dock>.pin').append(tall) })()`)
    await frames()
    const card = await js(`(() => { const chat = document.querySelector('.chat').getBoundingClientRect(); return [document.querySelector('.dock').getBoundingClientRect().top >= chat.top - 1, document.querySelector('.send').getBoundingClientRect().bottom <= chat.bottom + 1] })()`)
    await make('answered?id=pixel')
    await cdp('Emulation.setDeviceMetricsOverride', { width: 1100, height: 700, deviceScaleFactor: 1, mobile: false })
    await cdp('Page.navigate', { url: 'about:blank' })
    await open()
    expect([fits, card]).toEqual([[true, true], [true, true]])
  }, 20_000)

  // Guards: a chat that opens short and then fills keeping its new scrollbar under the box, which did not change size.
  test('leaves the scrollbar clear when a short chat fills', async () => {
    const bar = 15
    await cdp('Page.navigate', { url: 'about:blank' })
    await open()
    // Force a classic scrollbar so the test does not depend on macOS AppleShowScrollBars (overlay scrollbars report width 0).
    await js(`document.head.append(Object.assign(document.createElement('style'), { textContent: '.msgs::-webkit-scrollbar{width:${bar}px}' }))`)
    await js(`location.hash = '#/s/web-quiet'`)
    await until(`parseFloat(${log}?.style.getPropertyValue('--_dock')) > 0 && ${log}.getAttribute('aria-label').includes('session') && ${log}.scrollHeight <= ${log}.clientHeight && document.querySelector('.dock').style.right === '0px'`)
    await frames(2)
    await js(`(() => { const tall = document.createElement('div'); tall.id = 'tall'; tall.style.cssText = 'height:2000px;flex:none'; ${log}.append(tall) })()`)
    await until(`${log}.offsetWidth - ${log}.clientWidth === ${bar} && parseFloat(document.querySelector('.dock').style.right) === ${bar}`)
    const hit = await js(`(() => { const r = ${log}.getBoundingClientRect(); return ${log}.contains(document.elementFromPoint(r.right - 4, r.bottom - 10)) })()`)
    await cdp('Page.navigate', { url: 'about:blank' })
    await open()
    expect(hit).toBe(true)
  }, 20_000)

  // Guards: Interrupt, drawn as small as the words beside it, losing its finger-sized target, taking taps meant for the box or a message,
  // or being pushed off the screen by a long step.
  test('keeps Interrupt on screen, with a 44px target inside its row', async () => {
    await cdp('Page.navigate', { url: 'about:blank' })
    await open()
    await make('running')
    await js(`location.hash = '#/s/web-pixel'`)
    await until(`!!document.querySelector('.interrupt button') && !!document.querySelector('.doing .step')`)
    await frames(2)
    expect(await js(`(() => {
      const button = document.querySelector('.interrupt button'), box = document.querySelector('.send textarea')
      document.querySelector('.doing .step').textContent = 'a long step '.repeat(40)
      const r = button.getBoundingClientRect(), x = r.x + r.width / 2, under = box.getBoundingClientRect().top, over = document.querySelector('.doing').getBoundingClientRect().top
      return [document.elementFromPoint(x, r.bottom + 7) === button, document.elementFromPoint(x, r.bottom - 35) === button, document.elementFromPoint(x, under + 1) === button, r.right <= box.closest('.chat').getBoundingClientRect().right, document.elementFromPoint(x, over - 1) === button]
    })()`)).toEqual([true, true, false, true, false])
    await cdp('Page.navigate', { url: 'about:blank' })
    await open()
  }, 20_000)

  // Guards: a press that looks like nothing happened, and a button left on a turn that ended with no word to the page.
  test('says Stopping until the chat shows no turn, and offers Interrupt again if it still does', async () => {
    await cdp('Page.navigate', { url: 'about:blank' })
    // The page's 5 s before it offers Interrupt again, as 2 s, and its 1 s between reads meanwhile, as 200 ms.
    const unhurry = await hurry({ 5000: 2000 }, { 1000: 200 })
    await open()
    await unhurry()
    await js(`location.hash = '#/s/web-pixel'`)
    const button = `document.querySelector('.interrupt button')`
    await until(`!!${button}`)
    await click('.interrupt button')
    await until(`${button}.textContent.includes('Stopping') && ${button}.disabled`)
    await until(`${button}.textContent.includes('Interrupt') && !${button}.disabled`)
    await click('.interrupt button')
    await until(`${button}.disabled`)
    const reads = asked('/api/chats/web-pixel')
    await waitFor(() => asked('/api/chats/web-pixel') >= reads + 3, 'reads of a turn still working')   // the turn outlasts the first reads
    await frames()
    expect(await js(`[${button}.textContent.includes('Stopping'), ${button}.getAttribute('aria-label').startsWith('Stopping')]`)).toEqual([true, true])
    await make('turnover')
    await until(`!${button}`)
    await make('turnover')
  }, 30_000)

  // Guards: a spent limit that does not stand out, or one no session here draws on drawn as if it stopped them.
  test('draws a spent limit red only where sessions draw on it', async () => {
    await cdp('Page.navigate', { url: 'about:blank' })
    await open()
    await js(`location.hash = '#/fleet'`)
    await until(`document.querySelectorAll('.lim').length === 4`)
    // Guards: a watched PR's chat buttons drawn over its link.
    expect(await js(`(() => { const by = document.querySelector('.watched .by'); return by.getBoundingClientRect().top >= by.previousElementSibling.getBoundingClientRect().bottom })()`)).toBe(true)
    expect(await js(`[...document.querySelectorAll('.lim')].map(l => [!!l.querySelector('.failed'), l.querySelector('[data-s]').dataset.s])`)).toEqual([[false, 'working'], [false, 'working'], [true, 'stuck'], [false, 'working']])
    // A spent limit's bar is full, and the one nothing here draws on says why.
    expect(await js(`[document.querySelectorAll('.lim [data-s]')[2].style.width, document.querySelectorAll('.lim')[3].textContent.includes('sessions here use the API key')]`)).toEqual(['100%', true])
  }, 20_000)

  // Guards: the newest message hidden under the box that now floats over the chat, and a message's copy button drawn over that box.
  test('keeps the newest message above the floating box', async () => {
    await cdp('Page.navigate', { url: 'about:blank' })
    await open()
    const clear = `(() => { const last = [...document.querySelectorAll('.msgs > .m')].at(-1).getBoundingClientRect(); return last.bottom <= document.querySelector('.dock').getBoundingClientRect().top + 1 })()`
    await until(clear)
    await type('.send textarea', 'one\ntwo\nthree\nfour')
    // Wait until the textarea finishes its 0.12 s height transition and ResizeObserver settles, so `clear` checks the final height.
    await until(`document.querySelector('.send textarea').offsetHeight > 80 && !document.querySelector('.send textarea').getAnimations().length`)
    await js(`new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)))`)
    expect(await js(clear)).toBe(true)
    await type('.send textarea', '')
    // A button scrolled under the box is behind it: it would otherwise take the tap meant for the box.
    expect(await js(`(() => {
      const button = [...document.querySelectorAll('.msgs > .m .copy')].at(-1), dock = document.querySelector('.dock')
      button.style.pointerEvents = 'auto'
      document.querySelector('.msgs').scrollTop += button.getBoundingClientRect().top - document.querySelector('.send textarea').getBoundingClientRect().top
      const r = button.getBoundingClientRect()
      return [r.top > dock.getBoundingClientRect().top, dock.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2))]
    })()`)).toEqual([true, true])
  }, 20_000)

  // Guards: a file pasted into Home's box not going with the session it starts; and a start of a file alone, which hydra can't make, sent anyway.
  test('starts a session with a pasted file, once it has words', async () => {
    await fresh('#/home')
    await until(`!!document.querySelector('.home .box')`)
    await js(`(() => { const d = new DataTransfer(); d.items.add(new File(['x'], 'button.txt')); document.querySelector('.home .box').dispatchEvent(new ClipboardEvent('paste', { clipboardData: d, bubbles: true, cancelable: true })) })()`)
    await until(`document.querySelector('.go .btn')?.ariaDisabled === 'false'`)
    await click('.go .btn', 'Start')
    await until(`document.querySelector('.home [role=alert]')?.textContent.includes('needs a task')`)
    await js(`document.querySelector('.home .box').focus()`)
    await cdp('Input.insertText', { text: 'why is this so big' })
    await click('.go .btn', 'Start')
    await until(`location.hash.startsWith('#/s/web-finch') && [...document.querySelectorAll('.m.mine a.file')].some(f => f.textContent === 'button.txt')`)
  }, 20_000)

  // Guards: an action in ⌘K shown with nothing typed or for a chat that has none, taking the keyboard nowhere, or restarting unasked.
  test('does from ⌘K what its buttons do, and asks before a restart', async () => {
    const command = async () => {
      const k = { key: 'k', code: 'KeyK', modifiers: process.platform === 'darwin' ? 4 : 2, windowsVirtualKeyCode: 75 }
      await cdp('Input.dispatchKeyEvent', { type: 'keyDown', ...k })
      await cdp('Input.dispatchKeyEvent', { type: 'keyUp', ...k })
    }
    const acts = `[...document.querySelectorAll('.finder li.do b')].map(e => e.textContent)`
    const find = async (words: string) => {
      await command()
      await until(`document.querySelector('.finder').open`)
      await cdp('Input.insertText', { text: words })
    }
    const choose = async (name: string) => {
      await until(`${acts}.includes(${JSON.stringify(name)})`)
      await js(`[...document.querySelectorAll('.finder li.do')].find(e => e.querySelector('b').textContent === ${JSON.stringify(name)}).click()`)
    }
    await cdp('Page.navigate', { url: 'about:blank' })
    await open()
    await command()
    await until(`document.querySelectorAll('.finder li').length > 0`)
    expect(await js(acts)).toEqual([])
    await command()
    // Ended sessions still being looked for: Enter runs no action that may be about to move down.
    const sent = `document.querySelectorAll('.msgs .m.mine').length`
    await js(`window.real = window.fetch; window.fetch = (u, o) => String(u).includes('/api/ended') ? new Promise(() => {}) : window.real(u, o)`)
    const was = await js(sent)
    await find('hand off')
    await until(`${acts}.length > 0`)
    await press('Enter', 13)
    await frames(3)
    expect(await js(`[document.querySelector('.finder').open, ${sent}]`)).toEqual([true, was])
    await command()
    await js(`window.fetch = window.real`)
    await find('hand off')
    await choose('Hand off otter')
    await until(`[...document.querySelectorAll('.msgs .m.mine')].at(-1)?.textContent.includes('handoff')`)
    // Wait for /api/ended?q=new%20session body to finish and Preact to commit found.ended before pressing Enter.
    await js(`window.endedDone = false; const prevFetch = window.fetch; window.fetch = (u, o) => {
      const p = prevFetch(u, o);
      if (String(u).includes('/api/ended?q=new%20session')) p.then(r => r.clone().text(), () => '').finally(() => setTimeout(() => requestAnimationFrame(() => { window.endedDone = true }), 0));
      return p;
    }`)
    await find('new session')
    await until(`${acts}.includes('New session')`)
    await until(`window.endedDone`)
    await js(`window.fetch = window.real`)
    await press('Enter', 13)
    await until(`location.hash === '#/home' && document.activeElement === document.querySelector('main .box')`)
    // No chat open, none of a chat's actions.
    await find('hand off')
    await frames(3)
    expect(await js(acts)).toEqual([])
    await command()
    await find('restart')
    await choose('Restart hydra')
    await until(`document.activeElement?.textContent === 'Cancel'`)
    await js(`window.posted = []; const real = window.fetch; window.fetch = (u, o) => (window.posted.push(String(u)), real(u, o))`)
    await press('Enter', 13)
    await press('Enter', 13)
    await frames(3)
    expect(await js(`window.posted.filter(u => u.includes('restart'))`)).toEqual([])
    await open()
  }, 30_000)

  // Guards: Interrupt standing alone in the row, with no words for what it would interrupt, and either of the two outlasting the other.
  test('says a session is at work wherever it offers Interrupt, and drops both at once', async () => {
    await cdp('Page.navigate', { url: 'about:blank' })
    await open()
    // A chat for the fake to read again.
    await make('reply?thread=web-pixel')
    // Working by the server's word alone: the session spoke last and no step is under way.
    await js(`window.busy = 'pixel'; const real = window.fetch; window.fetch = async (u, o) => {
      const path = String(u).split('?')[0]
      if (!path.endsWith('/api/chats/web-pixel')) return real(u, o)
      const r = await real(path, o)
      return Response.json({ ...await r.json(), activity: [], working: window.busy, messages: [{ id: 'said', at: '2026-01-01T00:00:00Z', from: { who: 'session' }, text: 'Done with the first part.', files: [] }] })
    }; location.hash = '#/s/web-pixel'`)
    await until(`document.querySelector('.doing .step')?.textContent === 'pixel is on it' && !!document.querySelector('.interrupt')`)
    await js(`window.alone = 0; new MutationObserver(() => { if (!!document.querySelector('.doing .waits') !== !!document.querySelector('.interrupt')) window.alone++ }).observe(document.body, { subtree: true, childList: true }); window.busy = undefined`)
    await make('reread?thread=web-pixel')
    await until(`!document.querySelector('.interrupt') && !document.querySelector('.doing .waits')`)
    expect(await js('window.alone')).toBe(0)
    await cdp('Page.navigate', { url: 'about:blank' })
    await open()
  }, 20_000)

  // Guards: the name and icon section sending what was typed, or a picked image going up uncropped or as something other than a 512 px PNG.
  test('the settings screen sends the typed name and a picked image as a square 512 px PNG', async () => {
    await cdp('Page.navigate', { url: `${h.fake.url}/#/settings` })
    await until(`!![...document.querySelectorAll('section')].find(x => x.querySelector('h2')?.textContent.startsWith('Name and icon'))`)
    // The name is capped by characters, as the server counts them, not by UTF-16 units.
    await js(`(() => { const i = [...document.querySelectorAll('section')].find(x => x.querySelector('h2')?.textContent.startsWith('Name and icon')).querySelector('input'); i.value = '🏕️'.repeat(40); i.dispatchEvent(new Event('input', { bubbles: true })) })()`)
    await until(`[...[...document.querySelectorAll('section')].find(x => x.querySelector('h2')?.textContent.startsWith('Name and icon')).querySelector('input').value].length === 30`)
    // Typing past the cap leaves the box at the cap at once, though the saved text did not change and nothing re-renders.
    expect(await js(`(() => { const i = [...document.querySelectorAll('section')].find(x => x.querySelector('h2')?.textContent.startsWith('Name and icon')).querySelector('input'); i.value += 'xyz'; i.dispatchEvent(new Event('input', { bubbles: true })); return [...i.value].length })()`)).toBe(30)
    await js(`(() => { const i = [...document.querySelectorAll('section')].find(x => x.querySelector('h2')?.textContent.startsWith('Name and icon')).querySelector('input'); i.value = '  Russell '; i.dispatchEvent(new Event('input', { bubbles: true })) })()`)
    await until(`[...document.querySelectorAll('button')].find(b => b.textContent === 'Save')?.disabled === false`)
    await js(`sessionStorage.setItem('hydra.reloaded', 'an-earlier-mark')`)
    await click('button', 'Save')
    await waitFor(() => h.fake.looks.length === 1, 'the name sent')
    expect(h.fake.looks[0]).toEqual({ name: 'Russell' })
    // The reload the person asked for is not held back by the mark this tab last loaded on its own.
    await until(`sessionStorage.getItem('hydra.reloaded') === null`)
    await cdp('Page.navigate', { url: 'about:blank' })
    await cdp('Page.navigate', { url: `${h.fake.url}/#/settings` })
    await until(`!!document.querySelector('input[type=file]')`)
    // Upload image opens the file picker.
    expect(await js(`(() => {
      const input = document.querySelector('input[type=file]')
      let clicks = 0
      input.click = () => { clicks++ }
      try {
        [...document.querySelectorAll('.icon-row button')].find(b => b.textContent === 'Upload image').click()
        return clicks
      } finally { delete input.click }
    })()`)).toBe(1)
    await js(`(async () => { const c = Object.assign(document.createElement('canvas'), { width: 300, height: 200 }); const g = c.getContext('2d'); g.fillStyle = '#f00'; g.fillRect(0, 0, 100, 200); g.fillStyle = '#0f0'; g.fillRect(100, 0, 100, 200); g.fillStyle = '#00f'; g.fillRect(200, 0, 100, 200)
      const blob = await new Promise(done => c.toBlob(done)), data = new DataTransfer(), input = document.querySelector('input[type=file]')
      data.items.add(new File([blob], 'wide.png', { type: 'image/png' })); input.files = data.files; input.dispatchEvent(new Event('change', { bubbles: true })) })()`)
    await waitFor(() => h.fake.looks.length === 2, 'the icon sent')
    const png = Buffer.from((h.fake.looks[1] as { icon: string }).icon, 'base64')
    expect([png.subarray(1, 4).toString(), png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual(['PNG', 512, 512])
    // The page loads again after a save: nothing below needs it, and a reload under a script would fail it.
    await cdp('Page.navigate', { url: 'about:blank' })
    // The middle square of three bands is a quarter red, half green, a quarter blue: a stretched or off-centre crop would show red or blue at these points.
    const corners = await js(`(async () => { const i = new Image(); i.src = 'data:image/png;base64,${png.toString('base64')}'; await i.decode(); const c = document.createElement('canvas'); c.width = c.height = 512; const g = c.getContext('2d'); g.drawImage(i, 0, 0)
      return [[140, 256], [372, 256], [256, 2]].map(([x, y]) => [...g.getImageData(x, y, 1, 1).data].join()) })()`)
    expect(corners).toEqual(['0,255,0,255', '0,255,0,255', '0,255,0,255'])
    // A picture too detailed to keep at 512 px goes up smaller, not refused.
    await cdp('Page.navigate', { url: 'about:blank' })
    await cdp('Page.navigate', { url: `${h.fake.url}/#/settings` })
    await until(`!!document.querySelector('input[type=file]')`)
    await js(`(async () => { const c = Object.assign(document.createElement('canvas'), { width: 1024, height: 1024 }), g = c.getContext('2d'), d = g.createImageData(1024, 1024)
      for (let n = 0; n < d.data.length; n += 65536) crypto.getRandomValues(d.data.subarray(n, n + 65536)); for (let n = 3; n < d.data.length; n += 4) d.data[n] = 255; g.putImageData(d, 0, 0)
      const blob = await new Promise(done => c.toBlob(done)), data = new DataTransfer(), input = document.querySelector('input[type=file]')
      data.items.add(new File([blob], 'noise.png', { type: 'image/png' })); input.files = data.files; input.dispatchEvent(new Event('change', { bubbles: true })) })()`)
    await waitFor(() => h.fake.looks.length === 3, 'the second icon sent')
    const small = Buffer.from((h.fake.looks[2] as { icon: string }).icon, 'base64')
    expect([small.readUInt32BE(16), small.length <= 400 * 1024]).toEqual([256, true])
    await cdp('Page.navigate', { url: 'about:blank' })
    await open()
  }, 20_000)

  // Guards: an icon changed in another tab shown as the old one beside buttons that go by the new one.
  test('the settings screen draws the icon in use now, not the one the page loaded with', async () => {
    const beside = await js(`document.querySelector('.brand img').src`)
    await js(`location.hash = '#/home'; const real = window.fetch; window.fetch = async (path, o) => {
      const res = await real(path, o)
      if (!String(path).endsWith('/api/settings')) return res
      const said = await res.json()
      return Response.json({ ...said, look: { ...said.look, iconVersion: 'another', builtIn: null } })
    }; location.hash = '#/settings'`)
    await until(`document.querySelector('.settings [aria-pressed=true] .app-icon')?.src.endsWith('/icon.png?v=another')`)
    expect(await js(`document.querySelector('.brand img').src`)).toBe(beside)
    await cdp('Page.navigate', { url: 'about:blank' })
    await open()
  }, 20_000)

  // Guards: the icon in use not marked, a choice sent as anything but one name, the uploaded picture not shown as one, and a choice offered to a hydra that would refuse it.
  test('offers the built-in icons with the one in use marked, by keyboard too', async () => {
    const shown = `JSON.stringify([...document.querySelectorAll('.icons button')].map(b => [b.textContent, b.ariaPressed === 'true', b.querySelector('img').complete && b.querySelector('img').naturalWidth > 0]))`
    const settings = async () => { await cdp('Page.navigate', { url: 'about:blank' }); await cdp('Page.navigate', { url: `${h.fake.url}/#/settings` }) }
    const is = (used: string, ...names: string[]) => until(`${shown} === ${JSON.stringify(JSON.stringify(names.map(n => [n, n === used, true])))}`)
    const before = h.fake.looks.length
    try {
      h.fake.wears({ iconVersion: '', builtIn: 'minimal' })
      await settings()
      await is('Minimal', 'Minimal', 'Engraved', 'Sculptural')
      // Guards: a name typed and not saved lost as the page loads again after the pick.
      await js(`(() => { const i = document.querySelector('.name-row input'); i.value = 'Russell'; i.dispatchEvent(new Event('input', { bubbles: true })) })()`)
      await until(`document.querySelector('.name-row button').disabled === false`)
      await js(`document.querySelectorAll('.icons button')[1].focus()`)
      await press('Enter', 13)
      await is('Engraved', 'Minimal', 'Engraved', 'Sculptural')
      expect(h.fake.looks.slice(before)).toEqual([{ name: 'Russell', icon: { builtIn: 'engraved' } }])
      await until(`[...document.querySelectorAll('.icon-row button')].some(b => b.textContent === 'Use the default')`)
      h.fake.wears({ iconVersion: '7', builtIn: null })
      await settings()
      await is('Yours', 'Minimal', 'Engraved', 'Sculptural', 'Yours')
      expect(await js(`document.querySelector('.settings').textContent.includes("removes yours")`)).toBe(true)
      h.fake.wears({ iconVersion: '' })
      await settings()
      await until(`[...document.querySelectorAll('.icon-row button')].some(b => b.textContent === 'Upload image')`)
      expect(await js(`document.querySelectorAll('.icons').length`)).toBe(0)
    } finally {
      h.fake.wears({ iconVersion: '', builtIn: 'minimal' })
      await cdp('Page.navigate', { url: 'about:blank' })
      await open()
    }
  }, 20_000)

  // Guards: the settings of a hydra that predates the name and icon, which another hydra's page shows, throwing instead of drawing the rest.
  test('draws the rest of the settings when the hydra sends no name and icon', async () => {
    h.fake.unlooked()
    try {
      await cdp('Page.navigate', { url: `${h.fake.url}/#/settings` })
      await until(`[...document.querySelectorAll('h2')].some(e => e.textContent === 'Hydra')`)
      expect(await js(`[...document.querySelectorAll('h2')].some(e => e.textContent.startsWith('Name and icon'))`)).toBe(false)
    } finally { h.fake.unlooked(false) }
    await cdp('Page.navigate', { url: 'about:blank' })
    await open()
  }, 20_000)

  // Guards: a chosen look losing to the device's own, forgotten on reload, or drawn only after a first paint in the other one.
  test('a forced look wins over the device\'s and survives a reload', async () => {
    const dark = `matchMedia('(prefers-color-scheme: dark)').matches`, scheme = `getComputedStyle(document.documentElement).colorScheme`
    await cdp('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'light' }] })
    await cdp('Page.navigate', { url: `${h.fake.url}/#/settings` })
    await until(`!!document.querySelector('[aria-label=Look]')`)
    await js(`(() => { const s = document.querySelector('[aria-label=Look]'); s.value = 'dark'; s.dispatchEvent(new Event('change', { bubbles: true })) })()`)
    expect(await js(`[${dark}, ${scheme}]`)).toEqual([false, 'dark'])
    await cdp('Page.reload')
    // Already set when the body is first there, before the page's own script has drawn anything.
    const early = await cdp('Page.addScriptToEvaluateOnNewDocument', { source: `new MutationObserver((_, o) => { if (document.body) { window.firstLook = document.documentElement.dataset.theme; o.disconnect() } }).observe(document, { childList: true, subtree: true })` })
    await cdp('Page.reload')
    await until(`!!document.querySelector('[aria-label=Look]')`)
    expect(await js(`[window.firstLook, ${scheme}, document.querySelector('[aria-label=Look]').value]`)).toEqual(['dark', 'dark', 'dark'])
    await cdp('Page.removeScriptToEvaluateOnNewDocument', { identifier: early.identifier })
    await js(`localStorage.removeItem('hydra.look')`)
    await cdp('Emulation.setEmulatedMedia', { features: [] })
    await cdp('Page.navigate', { url: 'about:blank' })
    await open()
  }, 20_000)

  // Guards: a PR's text loading a picture, a Re-check asking twice, or one GitHub did not answer wiping the last result.
  test('a merge card draws the PR\'s text, and keeps its last check when GitHub does not answer', async () => {
    await cdp('Page.navigate', { url: 'about:blank' })
    await open()
    await make('merge')
    const card = `document.querySelector('.merge')`, button = `[...${card}.querySelectorAll('button')].find(b => /Re-check|Checking/.test(b.textContent))`
    await until(`!!${card}`)
    expect(await js(`[!!${card}.querySelector('.about h4'), !!${card}.querySelector('.about li a[rel="noreferrer noopener"]'), ${card}.querySelectorAll('img').length, ${card}.textContent.includes('Checked 4 min ago.')]`)).toEqual([true, true, 0, true])
    // On a phone the whole description folds to two lines, and there is a button to read it.
    await cdp('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true })
    await until(`(() => { const about = ${card}.querySelector('.about'), line = parseFloat(getComputedStyle(about).lineHeight); return about.clientHeight <= 2 * line + 1 && about.scrollHeight > about.clientHeight && !!document.querySelector('.pin.long .unfold') })()`)
    // With the keyboard up the one row still says the question, beside a Later button too.
    expect(await js(`(() => { document.documentElement.dataset.keyboard = ''; const wide = document.querySelector('.pin h2').clientWidth; delete document.documentElement.dataset.keyboard; return wide > 100 })()`)).toBe(true)
    await cdp('Emulation.setDeviceMetricsOverride', { width: 1100, height: 700, deviceScaleFactor: 1, mobile: false })
    await make('github-down')
    await js(`(() => { const real = fetch; window.asked = 0; window.fetch = async (url, o) => { if (String(url).endsWith('/merge')) { window.asked++; await new Promise(r => setTimeout(r, 400)) } return real(url, o) } })()`)
    await js(`${button}.click()`)
    await until(`${button}.disabled && ${button}.textContent === 'Checking…'`)
    await js(`${button}.click()`)
    await until(`${card}.textContent.includes("Couldn't check with GitHub") && ${button}.textContent === 'Re-check'`)
    expect(await js(`[window.asked, ${card}.textContent.includes('Checked 4 min ago.'), !!${card}.querySelector('.about h4')]`)).toEqual([1, true, true])
    await make('github-down')
    // Commits pushed since the session asked are said above the button, which then says "anyway".
    await make('push')
    await js(`${button}.click()`)
    await until(`${card}.textContent.includes('New commits since otter asked.') && !!${card}.querySelector('a[href$="/compare/${'b'.repeat(40)}...${'a'.repeat(40)}"]') && ${card}.querySelector('.btn.pri').textContent.endsWith(' anyway')`)
    await cdp('Page.navigate', { url: 'about:blank' })
    await open()
  }, 20_000)
})
