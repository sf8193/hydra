import { expect, test } from 'bun:test'
import { describeBrowser } from './browser-harness.js'

describeBrowser('the page in a browser: what it shows and keeps before hydra answers', (h) => {
  const { thrown, cdp, js, until, frames, click, make, fresh, hide, say, hurry } = h
  /** The page's SAVE_CHATS_MS. */
  const SAVE_MS = 400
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
    const later = async () => { await click('.remind .btn', 'Later'); await click('.remind .btn', 'In 2 hours') }
    await later()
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
    await fresh('#/home')
    await until(`!!document.querySelector('.side')`)
    await js(`(() => { window.lists = 0
      navigator.serviceWorker.getRegistration = async () => ({ getNotifications: async () => { lists++; return [] } })
      const real = fetch; window.fetch = (u, o) => !String(u).includes('/api/board') ? real(u, o) : window.down ? Promise.resolve(new Response('{}', { status: 500 })) : real(u, o) })()`)
    await make('board')
    await until(`lists > 0`)
    await js(`window.down = true`)
    await make('board')
    await until(`!!document.querySelector('p.lost')`)
    await frames(3)
    await js(`window.down = false; lists = 0`)
    await make('board')
    await until(`lists > 0`)
  }, 20_000)
})
