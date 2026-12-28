// Two devices on one hydra. The same page at 127.0.0.1 and at localhost keeps two separate stores, so one tab is the desk or the phone by turns.
import { beforeAll, expect, test } from 'bun:test'
import { describeBrowser } from './browser-harness.js'

describeBrowser('the page in a browser: two devices', (h) => {
  const { cdp, js, until, make, hurry } = h
  const box = `document.querySelector('.send textarea')`
  const other = `(document.querySelector('.other span')?.textContent ?? '')`
  const line = `document.querySelector('.m.new')`
  const on = async (host: '127.0.0.1' | 'localhost') => {
    await cdp('Page.navigate', { url: 'about:blank' })
    await cdp('Emulation.setFocusEmulationEnabled', { enabled: true })
    await cdp('Page.navigate', { url: `${h.fake.url.replace('127.0.0.1', host)}/#/s/web-otter` })
    await until(`!!${box} && document.querySelector('.msgs').getAttribute('aria-busy') === 'false'`)
  }
  const desk = () => on('127.0.0.1'), phone = () => on('localhost')
  // The page's 1.5 s pause after typing, as 150 ms. A spec that needs no pause to end drops the timer itself.
  beforeAll(async () => { await hurry({ 1500: 150 }) })
  const write = async (text: string) => {
    await js(`${box}.focus(), ${box}.select()`)
    await cdp('Input.insertText', { text })
  }
  const leave = () => js(`${box}.blur()`)
  /** What another device sends, without a page of its own. */
  const elsewhere = (body: object) => fetch(`${h.fake.url}/api/reader`, { method: 'POST', body: JSON.stringify(body) }).then(r => r.json() as Promise<{ drafts: Record<string, { text: string; rev: number }> }>)

  const hydraHas = async (text: string) => {
    for (let i = 0; i < 200; i++) { if (JSON.stringify(await (await fetch(`${h.fake.url}/api/reader`)).json()).includes(JSON.stringify(text))) return; await Bun.sleep(25) }
    throw new Error(`hydra never held ${text}`)
  }

  /** Waits until hydra holds the chat's newest entry as read, and says how the page's store would name it. */
  const newestRead = async () => {
    for (let i = 0; i < 300; i++) {
      const { messages } = await (await fetch(`${h.fake.url}/api/chats/web-otter`)).json() as { messages: { id: string }[] }
      const { seen } = await (await fetch(`${h.fake.url}/api/reader`)).json() as { seen: Record<string, { id: string }> }
      if (seen['web-otter']?.id === messages.at(-1)!.id) return `"id":"${messages.at(-1)!.id}"`
      await Bun.sleep(25)
    }
    throw new Error('hydra was never told the newest entry was read')
  }

  // Guards: a draft that stays on its own device, one changed under the cursor, and words lost when two devices wrote.
  test('a draft follows to the other device, never changes a box in use, and keeps what it replaces', async () => {
    await make('forget')
    await desk()
    await write('from the desk')
    await leave()
    await phone()
    await until(`${box}.value === 'from the desk'`)
    await write('from the phone')
    await hydraHas('from the phone')
    const { drafts } = await elsewhere({ kind: 'seen', thread: 'web-otter', seen: { id: 'x', at: '2000-01-01T00:00:00Z' } })
    await elsewhere({ kind: 'draft', thread: 'web-otter', text: 'typed elsewhere', base: drafts['web-otter']!.rev, by: 'elsewhere', id: 'elsewhere' })
    await until(`localStorage.getItem('hydra.reader').includes('typed elsewhere')`)
    // Sent and unchanged since, so only the cursor in it keeps the box from following.
    expect(await js(`${box}.value`)).toBe('from the phone')
    await write('from the phone, and more')
    await leave()
    await until(`${other} === 'Another draft: typed elsewhere'`)
    expect(await js(`${box}.value`)).toBe('from the phone, and more')
    await js(`[...document.querySelectorAll('.other button')].find(b => b.textContent === 'Use it').click()`)
    await until(`${box}.value === 'typed elsewhere' && ${other} === 'Another draft: from the phone, and more'`)
    await js(`[...document.querySelectorAll('.other button')].find(b => b.textContent === 'Discard').click()`)
    await until(`!document.querySelector('.other')`)
  }, 40_000)

  // Guards: what another device wrote lost to a send from here; a box changed under a cursor that typed nothing; another tab's unsent words
  // taken out of storage; and a long draft that never leaves the browser.
  test('keeps the other device\'s words through a send, and every unsent or long one', async () => {
    await make('forget')
    await desk()
    await write('A')
    await hydraHas('A')
    const read = async () => (await (await fetch(`${h.fake.url}/api/reader`)).json()) as { drafts: Record<string, { text: string; rev: number; others: string[] }> }
    await leave()
    await js(`${box}.focus()`)
    await elsewhere({ kind: 'draft', thread: 'web-otter', text: 'phone words', base: (await read()).drafts['web-otter']!.rev, by: 'elsewhere', id: 'e2' })
    await until(`localStorage.getItem('hydra.reader').includes('phone words')`)
    expect(await js(`${box}.value`)).toBe('A')
    await h.press('Enter', 13)
    await cdp('Input.insertText', { text: 'C' })
    await hydraHas('C')
    const { text, others } = (await read()).drafts['web-otter']!
    expect([text, others.includes('phone words')]).toEqual(['C', true])
    await leave()
    const stored = `localStorage.getItem('hydra.reader.edits')`
    await js(`localStorage.setItem('hydra.reader.edits', JSON.stringify({ 'web-otter': { text: 'of another tab', base: 0, dirty: true, id: 'tab2' } }))`)
    await js(`${box}.focus()`)
    await leave()
    expect(await js(`${stored}.includes('of another tab')`)).toBe(true)
    await write('é'.repeat(40_000))
    await leave()
    await hydraHas('é'.repeat(40_000))
  }, 40_000)

  // Guards: words typed at an open box after the phone sent leaving it, taken for a device that was offline.
  test('words typed where the phone sent from under stay the draft', async () => {
    const typed = async (text: string) => { await js(`${box}.select()`); await cdp('Input.insertText', { text }); await hydraHas(text) }
    for (const before of ['', 'hello']) {
      await make('forget')
      await desk()
      await write(before || 'x')
      await write(before)
      await hydraHas(before)
      await leave()
      await js(`${box}.focus()`)
      const { rev } = ((await (await fetch(`${h.fake.url}/api/reader`)).json()) as { drafts: Record<string, { rev: number }> }).drafts['web-otter']!
      const sent = (await elsewhere({ kind: 'draft', thread: 'web-otter', text: before || 'from the phone', base: rev, by: 'elsewhere', id: `a${before}` })).drafts['web-otter']!
      await elsewhere({ kind: 'draft', thread: 'web-otter', text: '', base: sent.rev, by: 'elsewhere', id: `b${before}`, was: sent.text })
      // The page is visible all along: the words that were sent leave the box.
      await until(`${box}.value === ''`)
      await typed(`${before} more`)
      await typed(`${before} more words`)
      await leave()
      await hydraHas(`${before} more words`)
      expect(await js(`[${box}.value, !!document.querySelector('.other')]`)).toEqual([`${before} more words`, false])
    }
  }, 40_000)

  // Guards: words typed here and not yet taken, lost or set aside because another device sent the box's earlier words.
  test('words hydra has not taken stay in the box and become the draft', async () => {
    await make('forget')
    await desk()
    await write('do X')
    await hydraHas('do X')
    await js(`(() => { const real = window.setTimeout; window.setTimeout = (f, ms, ...rest) => ms === 1500 ? 0 : real(f, ms, ...rest) })()`)
    await write('do X and Y')
    const { rev } = ((await (await fetch(`${h.fake.url}/api/reader`)).json()) as { drafts: Record<string, { rev: number }> }).drafts['web-otter']!
    await elsewhere({ kind: 'draft', thread: 'web-otter', text: '', base: rev, by: 'elsewhere', id: 'sent', was: 'do X' })
    await until(`localStorage.getItem('hydra.reader').includes('"was":"do X"')`)
    expect(await js(`${box}.value`)).toBe('do X and Y')
    await leave()
    await hydraHas('do X and Y')
    expect(await js(`[${box}.value, !!document.querySelector('.other')]`)).toEqual(['do X and Y', false])
  }, 40_000)

  // Guards: an emptied box that keeps the cursor posting at every answer, and words hydra took with the answer lost coming back once sent.
  test('a sent box writes once, and words sent elsewhere stay gone though their answer was lost', async () => {
    const draft = async () => ((await (await fetch(`${h.fake.url}/api/reader`)).json()) as { drafts: Record<string, { text: string; rev: number }> }).drafts['web-otter']!
    // Counted as the page makes them: a count of answers would take in late ones of what was written before.
    const writes = () => js(`window.__writes`)
    await make('forget')
    await desk()
    await write('hello')
    await hydraHas('hello')
    await js(`(() => { window.__writes = 0; const real = window.fetch; window.fetch = (url, init) => { if (String(url).endsWith('/api/reader') && init?.method === 'POST') window.__writes++; return real(url, init) } })()`)
    await h.press('Enter', 13)
    await until(`${box}.value === '' && localStorage.getItem('hydra.reader').includes('"was":"hello"')`)
    // The read mark of what was just sent has its own write, not one of the box's.
    await newestRead()
    const before = await writes()
    // The box emptying is one.
    expect(before).toBeGreaterThan(0)
    for (let i = 0; i < 20; i++) await Bun.sleep(25)
    expect(await writes() - before).toBeLessThan(3)
    await make('mute')
    await write('do X')
    await hydraHas('do X')
    await elsewhere({ kind: 'draft', thread: 'web-otter', text: '', base: (await draft()).rev, by: 'elsewhere', id: 'x', was: 'do X' })
    await until(`${box}.value === ''`)
    await make('mute')
    await leave()
    expect((await draft()).text).toBe('')
    // Finished and sent on the other device, and a new draft begun there, before this page hears of either.
    await js(`${box}.focus()`)
    await make('mute')
    await write('do Y')
    await hydraHas('do Y')
    await make('deaf-desk')
    const longer = (await elsewhere({ kind: 'draft', thread: 'web-otter', text: 'do Y and Z', base: (await draft()).rev, by: 'elsewhere', id: 'y' })).drafts['web-otter']!
    await elsewhere({ kind: 'draft', thread: 'web-otter', text: '', base: longer.rev, by: 'elsewhere', id: 'z', was: 'do Y and Z' })
    await make('deaf-desk')
    await make('mute')
    await elsewhere({ kind: 'seen', thread: 'web-otter', seen: { id: 'poke', at: '2999-01-01T00:00:00Z' } })
    await until(`localStorage.getItem('hydra.reader').includes('"id":"poke"')`)
    await leave()
    expect([(await draft()).text, await js(`${box}.value`)]).toEqual(['', ''])
    // And where the new draft is already there: the box empties of what was sent, not of the draft's place.
    await write('do Z')
    await hydraHas('do Z')
    const sent = (await elsewhere({ kind: 'draft', thread: 'web-otter', text: '', base: (await draft()).rev, by: 'elsewhere', id: 'z1', was: 'do Z' })).drafts['web-otter']!
    await js(`${box}.focus()`)
    await write('do W')
    await hydraHas('do W')
    await elsewhere({ kind: 'draft', thread: 'web-otter', text: '', base: (await draft()).rev, by: 'elsewhere', id: 'w', was: 'do W' })
    await elsewhere({ kind: 'draft', thread: 'web-otter', text: 'next', base: sent.rev, by: 'elsewhere', id: 'n' })
    await until(`${box}.value === ''`)
  }, 40_000)

  // Guards: words typed just before a phone is locked staying on it, and another device's news sending what is still being typed.
  test('sends what is typed when the page is hidden, and not before a pause for anything else', async () => {
    await make('forget')
    await desk()
    // No pause ever ends here, so only leaving sends.
    await js(`(() => { const real = window.setTimeout; window.setTimeout = (f, ms, ...rest) => ms === 1500 ? 0 : real(f, ms, ...rest) })()`)
    await write('still typing')
    await elsewhere({ kind: 'seen', thread: 'web-otter', seen: { id: 'elsewhere', at: '2999-01-01T00:00:00Z' } })
    await until(`localStorage.getItem('hydra.reader').includes('"id":"elsewhere"')`)
    expect(await (await fetch(`${h.fake.url}/api/reader`)).text()).not.toContain('still typing')
    await h.hide(true)
    await hydraHas('still typing')
    await h.hide(false)
  }, 40_000)

  // Guards: a draft or a read mark this browser held before hydra did, gone after the update.
  test('gives hydra what the browser held before', async () => {
    await make('forget')
    // A file of the same origin that runs no page, so nothing writes the store back.
    await cdp('Page.navigate', { url: `${h.fake.url}/icon.png` })
    await until(`location.pathname === '/icon.png' && document.readyState === 'complete'`)
    await js(`Object.keys(localStorage).filter(k => k.startsWith('hydra.reader')).forEach(k => localStorage.removeItem(k)), localStorage.setItem('hydra.drafts', JSON.stringify({ 'web-otter': { text: 'from before', at: Date.now() } }))`)
    await desk()
    await until(`${box}.value === 'from before'`)
    await hydraHas('from before')
    await js(`localStorage.removeItem('hydra.drafts')`)
  }, 40_000)

  // Guards: a sent draft brought back by a device that was offline, or what it added meanwhile thrown away.
  test('a sent draft stays gone, and what was added to it with no signal is offered', async () => {
    await make('forget')
    await phone()
    await write('ship it')
    await leave()
    await hydraHas('ship it')
    await make('deaf')
    await write('ship it today')
    await leave()
    await desk()
    await until(`${box}.value === 'ship it'`)
    await js(`${box}.focus()`)
    await h.press('Enter', 13)
    await leave()
    await make('deaf')
    await phone()
    await until(`${other} === 'Another draft: ship it today'`)
    expect(await js(`${box}.value`)).toBe('')
  }, 40_000)

  // Guards: what was read on one device shown as new on the other.
  test('what one device has read is not new on the other', async () => {
    await make('forget')
    await phone()
    await newestRead()
    await cdp('Page.navigate', { url: 'about:blank' })
    await make('reply?text=news%20from%20the%20session')
    await desk()
    const news = await newestRead()
    await phone()
    await until(`localStorage.getItem('hydra.reader').includes(${JSON.stringify(news)}) && document.body.textContent.includes('news from the session')`)
    expect(await js(`!!${line}`)).toBe(false)
  }, 40_000)

  // Guards: typing into the chat box re-rendering Message items, writing localStorage on every key, or forcing fit() reflow on line 1;
  // and an unsent debounced draft lost on pause, pagehide, beforeunload, blur, or immediate send/clear.
  test('isolates keystrokes from messages and storage while flushing drafts on pause and leave', async () => {
    // Defer unrelated boot timers (MARK_MS=1000, OPENED_AFTER_MS=2000) so only keystroke renders can fire during the burst.
    const undo = await hurry({ 1000: 600_000, 2000: 600_000 })
    try {
      await make('forget')
      await desk()
      // Wait for initial SSE-open re-reads and staggered background prefetches so boot renders aren't counted as keystrokes.
      await until(`['/api/chats/web-otter', '/api/board', '/api/reader'].every(p => performance.getEntriesByType('resource').filter(e => e.name.split('?')[0].endsWith(p) && e.responseEnd).length >= 2) && ['/api/chats/web-birch', '/api/chats/web-sparrow', '/api/chats/web-lead'].every(p => performance.getEntriesByType('resource').some(e => e.name.split('?')[0].endsWith(p) && e.responseEnd))`)
      await h.frames(4)
      await js(`${box}.focus(), ${box}.select()`)
      await h.frames(2)
      await js(`(() => {
        const realST = window.setTimeout.bind(window), realCT = window.clearTimeout.bind(window)
        const held = new Set()
        window.__editTimers = []
        window.setTimeout = (f, ms, ...rest) => {
          if (ms === 1500) { const id = 900_000 + Math.random(); held.add(id); return id }
          if (ms === 250) { window.__editTimers.push(f); const id = 800_000 + window.__editTimers.length; held.add(id); return id }
          return realST(f, ms, ...rest)
        }
        window.clearTimeout = id => { if (!held.has(id)) realCT(id) }
        window.__whenCalls = 0
        const realLocale = Date.prototype.toLocaleString
        Date.prototype.toLocaleString = function (...a) { window.__whenCalls++; return realLocale.apply(this, a) }
        window.__editWrites = 0
        const realSet = Storage.prototype.setItem
        Storage.prototype.setItem = function (k, v) { if (k === 'hydra.reader.edits') window.__editWrites++; return realSet.call(this, k, v) }
        window.__tallToggles = 0
        const realToggle = Element.prototype.toggleAttribute
        Element.prototype.toggleAttribute = function (name, force) { if (name === 'data-tall' && this.matches?.('.send')) window.__tallToggles++; return realToggle.call(this, name, force) }
        window.__offsetReads = 0
        const desc = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetHeight')
        Object.defineProperty(HTMLElement.prototype, 'offsetHeight', {
          configurable: true,
          get() { if (this.matches?.('.send textarea')) window.__offsetReads++; return desc.get.call(this) },
        })
      })()`)
      for (const ch of ['h', 'e', 'l', 'l', 'o']) {
        await cdp('Input.insertText', { text: ch })
        await h.frames(1)
      }
      expect(await js(`[${box}.value, window.__whenCalls, window.__editWrites, window.__tallToggles, window.__offsetReads]`)).toEqual(['hello', 0, 0, 0, 0])
      // Pause flush (250ms debounce fires) persists to localStorage without blur or network send.
      await js(`window.__editTimers.at(-1)()`)
      expect(await js(`[window.__editWrites, JSON.parse(localStorage.getItem('hydra.reader.edits'))['web-otter'].text]`)).toEqual([1, 'hello'])
      // pagehide flush
      await cdp('Input.insertText', { text: '1' })
      expect(await js(`window.__editWrites`)).toBe(1)
      await js(`dispatchEvent(new Event('pagehide'))`)
      expect(await js(`[window.__editWrites, JSON.parse(localStorage.getItem('hydra.reader.edits'))['web-otter'].text]`)).toEqual([2, 'hello1'])
      // beforeunload flush
      await cdp('Input.insertText', { text: '2' })
      expect(await js(`window.__editWrites`)).toBe(2)
      await js(`dispatchEvent(new Event('beforeunload'))`)
      expect(await js(`[window.__editWrites, JSON.parse(localStorage.getItem('hydra.reader.edits'))['web-otter'].text]`)).toEqual([3, 'hello12'])
      // blur flush
      await cdp('Input.insertText', { text: '3' })
      expect(await js(`window.__editWrites`)).toBe(3)
      await leave()
      expect(await js(`[window.__editWrites, JSON.parse(localStorage.getItem('hydra.reader.edits'))['web-otter'].text]`)).toEqual([4, 'hello123'])
      // Reload preserves flushed draft.
      await hydraHas('hello123')
      await desk()
      await until(`${box}.value === 'hello123'`)
      // Clear/send flushes immediately even while debounce and pause timers are blocked.
      await js(`${box}.focus()`)
      await h.frames(2)
      await js(`(() => {
        const realST = window.setTimeout.bind(window), realCT = window.clearTimeout.bind(window)
        const held = new Set()
        window.setTimeout = (f, ms, ...rest) => {
          if (ms === 1500 || ms === 250) { const id = 900_000 + Math.random(); held.add(id); return id }
          return realST(f, ms, ...rest)
        }
        window.clearTimeout = id => { if (!held.has(id)) realCT(id) }
        window.__editWrites = 0
        const realSet = Storage.prototype.setItem
        Storage.prototype.setItem = function (k, v) { if (k === 'hydra.reader.edits') window.__editWrites++; return realSet.call(this, k, v) }
      })()`)
      await cdp('Input.insertText', { text: '!' })
      expect(await js(`window.__editWrites`)).toBe(0)
      await h.press('Enter', 13)
      await until(`${box}.value === ''`)
      expect(await js(`window.__editWrites > 0`)).toBe(true)
    } finally { await undo() }
  }, 40_000)
})
