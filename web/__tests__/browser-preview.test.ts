import { afterAll, expect, test } from 'bun:test'
import { describeBrowser } from './browser-harness.js'

describeBrowser('Preview in a browser', (h) => {
  const { cdp, js, until, click, fresh, press } = h
  /** Every request that got out of a shown page, on a server that is not hydra. */
  const out: string[] = []
  const elsewhere = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: req => { out.push(req.url); return new Response('x', { headers: { 'access-control-allow-origin': '*' } }) } })
  afterAll(() => void elsewhere.stop(true))
  const send = (name: string, body: string, thread = 'web-pixel') => fetch(`${h.fake.url}/_fake/file?thread=${thread}&name=${name}`, { method: 'POST', body })
  const width = (width: number) => cdp('Emulation.setDeviceMetricsOverride', { width, height: 800, deviceScaleFactor: 1, mobile: false })
  const shown = `document.querySelector('.pvh select')?.selectedOptions[0].textContent.split(' ')[0]`
  const told = `(window.told ??= [])`
  /** Shows a page with its scripts running, and what they said. */
  const run = async (name: string, script: string) => {
    await send(name, `<body><script>const OUT='http://127.0.0.1:${elsewhere.port}/?${name}',APP='${h.fake.url}',say=x=>parent.postMessage(x,'*')\n${script}</script>`)
    await until(`[...document.querySelectorAll('.pvh option')].some(o => o.textContent.startsWith('${name}'))`)
    await js(`(() => { const s = document.querySelector('.pvh select'); s.value = [...s.options].find(o => o.textContent.startsWith('${name}')).value; s.dispatchEvent(new Event('change', { bubbles: true })) })()`)
    await until(`${shown} === '${name}' && !!document.querySelector('.pvn button')`)
    await js(`window.told = []; window.onmessage = e => told.push(e.data)`)
    await click('.pvn button', 'Run them')
  }

  // Guards: a page a session sent, which can hold text from anywhere, reading or pressing anything in hydra or reaching any server.
  // Not among them: WebRTC, which no policy stops. That is why scripts are off until asked for.
  test('shuts a hostile page off from hydra and the network', async () => {
    await width(1920)
    await send('first.html', '<p>first</p>')
    await fresh('#/s/web-pixel')
    await until(`${shown} === 'first.html'`)
    await run('bad.html', `
      const el = (t, a) => document.body.append(Object.assign(document.createElement(t), a)), wait = ms => new Promise(d => setTimeout(d, ms))
      const tries = {
        fetchOut: () => fetch(OUT), fetchApi: () => fetch(APP + '/api/board?stray=fetch'), post: () => fetch(APP + '/api/chats/web-pixel/messages?stray=post', { method: 'POST', body: '{}' }),
        parent: () => parent.document.body, top: () => top.document.title, storage: () => localStorage.length, cookie: () => { document.cookie = 'a=1' },
        popup: () => { if (!open(OUT)) throw 0 }, moveApp: () => { top.location = OUT }, code: () => eval('1'),
      }
      ;(async () => {
        const got = []
        for (const [name, go] of Object.entries(tries)) try { await go(); got.push(name) } catch {}
        el('img', { src: OUT }); el('img', { src: APP + '/icon.png?stray=img' }); el('script', { src: OUT }); el('link', { rel: 'stylesheet', href: OUT }); el('iframe', { src: OUT }); el('iframe', { src: APP + '/api/board?stray=frame' })
        document.body.style.background = 'url(' + OUT + ')'
        navigator.sendBeacon(OUT, 'x')
        for (const action of [OUT, APP + '/api/quiet?stray=form']) { const f = Object.assign(document.createElement('form'), { action, method: 'POST' }); document.body.append(f); f.submit() }
        const a = Object.assign(document.createElement('a'), { href: OUT, target: '_top' }); document.body.append(a); a.click()
        await wait(50)
        say({ got })
      })()`)
    await until(`${told}.length > 0`)
    expect(await js(`${told}[0]`)).toEqual({ got: [] })
    // Sent on by itself: the frame goes blank, and nobody is asked.
    await run('leave.html', `say('ran'); location.href = OUT`)
    await until(`${told}.includes('ran')`)
    await run('inside.html', `say('ran'); location.href = APP + '/api/board?stray=self'`)
    await until(`${told}.includes('ran')`)
    await run('last.html', `say('ran')`)
    await until(`${told}.includes('ran')`)
    expect([out, h.fake.strays, await js(`location.hash`)]).toEqual([[], [], '#/s/web-pixel'])
  }, 20_000)

  // Guards: scripts running unasked: as a page opens, after a reload, in its next version, or by a link in it to its own running address.
  test('runs a page\'s scripts only when asked, and forgets that', async () => {
    await width(1920)
    await fresh('#/s/web-pixel')
    await until(`${shown} === 'last.html' && !!document.querySelector('.pvn button')`)
    const sandbox = `document.querySelector('.pv iframe').getAttribute('sandbox')`
    expect(await js(sandbox)).toBe('')
    await click('.pvn button', 'Run them')
    await until(`${sandbox} === 'allow-scripts'`)
    await send('last.html', '<script>parent.postMessage("next", "*")</script>')
    await until(`${sandbox} === '' && !!document.querySelector('.pvn button')`)
    await click('.pvn button', 'Run them')
    await until(`${sandbox} === 'allow-scripts'`)
    await js(`window.old = true; location.reload()`)
    await until(`!window.old && !!document.querySelector('.pvn button')`)
    expect(await js(sandbox)).toBe('')
    await js(`window.told = []; window.onmessage = e => told.push(e.data); const f = document.querySelector('.pv iframe'); new Promise(d => { f.onload = d; f.src += '?run' })`)
    expect(await js(`${told}.length`)).toBe(0)
  }, 20_000)

  // Guards: the chat jumping as Preview comes and goes, a closed one coming back with the next file, a file under the reader swapped for
  // another, and a tab that opens itself where there is no room.
  test('opens beside a chat that stays where it is, once closed stays closed, and in a tab waits to be picked', async () => {
    await width(1920)
    await send('plan.md', '## The plan\n\n1. **One** step', 'web-lead')
    await fresh('#/s/web-lead')
    await until(`document.querySelector('.pcol .pvw h3, .pcol .pvw h2, .pcol .pvw h4')?.textContent === 'The plan'`)
    const box = `Math.round(document.querySelector('.send').getBoundingClientRect().left)`
    const at = await js(box)
    await send('flow.svg', '<svg xmlns="http://www.w3.org/2000/svg" width="9" height="9"/>', 'web-lead')
    await until(`!!document.querySelector('.pvbtn .newmark')`)
    expect(await js(shown)).toBe('plan.md')
    await click('[aria-label="Close Preview"]')
    await until(`!document.querySelector('.pcol')`)
    expect(await js(box)).toBe(at)
    await send('more.md', 'more', 'web-lead')
    await until(`[...document.querySelectorAll('button.file')].some(e => e.textContent.includes('more.md'))`)
    expect(await js(`[!!document.querySelector('.pcol'), !!document.querySelector('.pvbtn .newmark')]`)).toEqual([false, true])
    // Tapped in the chat, it opens at that file.
    await click('button.file', 'flow.svg')
    await until(`!!document.querySelector('.pcol .zoom img')?.naturalWidth && ${shown} === 'flow.svg'`)
    expect(await js(box)).toBe(at)
    await click('.ico.flip')
    await until(`!document.querySelector('.work')`)
    expect(await js(box)).toBe(at)
    await click('.ico.flip')
    await width(1200)
    await until(`!document.querySelector('.pcol') && [...document.querySelectorAll('.ptabs button')].some(b => b.textContent.startsWith('Preview'))`)
    expect(await js(`[document.querySelector('.ptabs .on').textContent, !!document.querySelector('.pv')]`)).toEqual(['Summary', false])
    await click('.ptabs button', 'Preview')
    await until(`!!document.querySelector('.work .pv')`)
    await click('[aria-label="Full screen"]')
    await until(`!!document.querySelector('dialog.pv[open]')`)
    await press('Escape', 27)
    await until(`!document.querySelector('dialog.pv') && !!document.querySelector('.work .pv')`)
    // A chat with nothing for it has no tab and no button.
    await js(`location.hash = '#/s/web-otter'`)
    await until(`document.querySelector('.msgs')?.getAttribute('aria-label') === 'Messages with otter'`)
    expect(await js(`[!!document.querySelector('.pvbtn'), document.querySelector('.ptabs').textContent]`)).toEqual([false, 'SummaryTerminal'])
    await width(1100)
  }, 20_000)
})
