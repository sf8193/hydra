import { expect, test } from 'bun:test'
import { describeBrowser } from './browser-harness.js'

describeBrowser('the page in a browser: what it shows and keeps before hydra answers', (h) => {
  const { thrown, cdp, js, until, frames, click, make, fresh, hide, say, hurry } = h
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
    const undo = await hurry({ 400: 600_000 })
    try {
      await cdp('Page.navigate', { url: 'about:blank' })
      await fresh('#/s/web-otter')
      await until(drawn('still now'))
      await js(`(() => { window.writes = 0; const real = Storage.prototype.setItem; Storage.prototype.setItem = function (k, v) { if (k === 'hydra.off.chats') writes++; real.call(this, k, v) } })()`)
      for (const text of ['burst one', 'burst two', 'burst three']) await say(text)
      await until(drawn('burst three'))
      // Shown again is not put away.
      await hide(false)
      expect(await js(`writes`)).toBe(0)
      await js(`dispatchEvent(new Event('pagehide'))`)
      expect(await js(`writes`)).toBe(1)
      await h.waitFor(() => h.fake.listeners() === 1, 'the stream taken again')
      for (const [text, away] of [['put away hidden', () => hide(true)], ['put away closing', () => js(`dispatchEvent(new Event('pagehide'))`)]] as const) {
        await say(text)
        await until(drawn(text))
        expect(await js(kept(text))).toBe(false)
        await away()
        expect(await js(kept(text))).toBe(true)
        await hide(false)
        // What is said before hydra has the new stream is not pushed to it.
        await h.waitFor(() => h.fake.listeners() === 1, 'the stream taken again')
      }
      await say('never kept')
      await until(drawn('never kept'))
      // Heard after the page's own listener, so it reads what that one left.
      await js(`(() => { addEventListener('pagehide', () => { sessionStorage.setItem('left', localStorage.getItem('hydra.off.chats')) })
        const real = fetch; window.fetch = (u, o) => String(u).includes('/api/board') ? Promise.resolve(new Response('{"error":"off","off":true}', { status: 403 })) : real(u, o) })()`)
      await make('board')
      await until(`sessionStorage.getItem('left') !== null`)
      expect(await js(`sessionStorage.getItem('left').includes('never kept')`)).toBe(false)
    } finally { await undo() }
    expect(thrown).toEqual([])
  }, 20_000)

  // Guards: a woken page waiting for its stream before it reads; reading twice; and missing what came while a stream was down.
  test('reads beside a waking stream, and again only when that read cannot cover it', async () => {
    const { identifier } = await cdp('Page.addScriptToEvaluateOnNewDocument', { source: `{
      window.streams = []; window.reads = []; window.held = []
      window.EventSource = class { static CLOSED = 2; readyState = 0; constructor() { streams.push(this) } close() { this.readyState = 2 } }
      const real = fetch
      window.fetch = (u, o) => {
        const what = /\\/api\\/(board|chats\\/web-otter)(\\?|$)/.exec(String(u))?.[1]
        if (!what) return real(u, o)
        reads.push(what === 'board' ? 'board' : 'chat')
        return window.hold ? new Promise((done, fail) => held.push(ok => ok ? done(real(u, o)) : fail(new TypeError()))) : real(u, o)
      }
    }` })
    try {
      await cdp('Page.navigate', { url: 'about:blank' })
      await fresh('#/s/web-otter')
      await until(drawn(''))
      await until(`streams.length === 1`)
      await frames(3)
      const read = async () => { await frames(3); const got = await js(`reads.splice(0).sort().join()`); return got as string }
      const wake = async () => { await hide(true); await hide(false) }
      const open = () => js(`streams.at(-1).onopen()`)
      const release = (ok: boolean) => js(`held.splice(0).forEach(go => go(${ok}))`)
      await read()
      // The first open reads each once: the stream opening adds nothing while they are unanswered.
      await js(`window.hold = true`)
      await cdp('Page.addScriptToEvaluateOnNewDocument', { source: 'window.hold = true' }).then(async held => {
        await cdp('Page.navigate', { url: 'about:blank' })
        await fresh('#/s/web-otter')
        await until(`streams.length === 1 && reads.length === 2`)
        await cdp('Page.removeScriptToEvaluateOnNewDocument', held)
      })
      await read()
      await open()
      expect(await read()).toBe('')
      await release(true)
      await js(`window.hold = true`)
      await hide(true)
      await js(`dispatchEvent(new Event('online'))`)
      expect(await read()).toBe('')
      await hide(false)
      expect(await read()).toBe('board,chat')
      await open()
      expect(await read()).toBe('')
      await release(true)
      // A wake read that fails after the stream opened is made again.
      await wake()
      await open()
      await read()
      await release(false)
      expect(await read()).toBe('board,chat')
      await release(true)
      // Nor made again for a stream since given up.
      await wake()
      await open()
      await read()
      await hide(true)
      await release(false)
      expect(await read()).toBe('')
      await hide(false)
      await release(true)
      // One that answered before the stream opened may have missed what came between.
      await js(`window.hold = false`)
      await wake()
      await read()
      await open()
      expect(await read()).toBe('board,chat')
      // A dropped stream the browser reopens reads again.
      await js(`window.hold = true`)
      await wake()
      await read()
      await js(`streams.at(-1).onerror(); streams.at(-1).onopen()`)
      expect(await read()).toBe('board,chat')
      await release(true)
      // A read unanswered for long is not waited on.
      await wake()
      await read()
      await js(`{ const now = Date.now; Date.now = () => now() + 5000 }`)
      await open()
      expect(await read()).toBe('board,chat')
      await release(true)
    } finally {
      await cdp('Page.removeScriptToEvaluateOnNewDocument', { identifier })
      await cdp('Page.navigate', { url: 'about:blank' })
    }
    expect(thrown).toEqual([])
  }, 20_000)
})
