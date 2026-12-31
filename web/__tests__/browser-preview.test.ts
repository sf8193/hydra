import { afterAll, expect, test } from 'bun:test'
import { describeBrowser } from './browser-harness.js'

describeBrowser('Preview in a browser', (h) => {
  const { cdp, js, until, click, fresh, press, chat, frames } = h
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

  // Guards: a name that opens nothing looking like a link, and a named file drawn as markup or without its line.
  test('opens a file a session names, at its line, as plain words', async () => {
    await width(1920)
    await fresh('#/s/web-otter')
    await until(`!!document.querySelector('.msgs .m')`)
    await h.make('reply?text=' + encodeURIComponent('See `web/chat.tsx:2` and `gone.ts`.'))
    await until(`!!document.querySelector('.filelink')`)
    expect(await js(`[...document.querySelectorAll('.filelink')].map(b => b.textContent)`)).toEqual(['web/chat.tsx:2'])
    await click('.filelink')
    await until(`!!document.querySelector('.pvc .at')`)
    expect(await js(`[document.querySelector('.pvh b').textContent, document.querySelector('.pvc .at').textContent, !!document.querySelector('.pvc b'), document.querySelector('.pvh a').getAttribute('href')]`))
      .toEqual(['hydra/web/chat.tsx', '2<b>two</b>\n', false, 'cursor://file/x/web/chat.tsx:2'])
    // A coloured word stays in its line, and the numbers are not copied.
    expect(await js(`[...['.pvc .sx-k', '.pvc .ln'].map(s => getComputedStyle(document.querySelector(s)).display), getComputedStyle(document.querySelector('.pvc i')).userSelect]`)).toEqual(['inline', 'block', 'none'])
    // Plain source files get no Source/Rendered toggle button.
    expect(await js(`[...document.querySelectorAll('.pvh .btn')].map(b => b.textContent)`)).toEqual(['Open in Cursor', 'Close'])
    await click('.pvh .btn', 'Close')
    await until(`!document.querySelector('.pvc')`)
  }, 20_000)

  // Guards: cited Markdown/SVG opening as raw text instead of rendered, pinned .md:N losing its off-screen line jump, blob URLs leaking, and cited SVG executing scripts.
  test('renders cited Markdown and SVG with a Source toggle, and respects line pins', async () => {
    await width(1280)
    await fresh('#/s/web-otter')
    await until(`!!document.querySelector('.msgs .m')`)
    await js(`(() => { window.svgXss = []; window.revoked = []; window.onmessage = e => { if (e.data === 'svg-xss') window.svgXss.push(e.data) }; window.realRevoke = URL.revokeObjectURL; URL.revokeObjectURL = u => { window.revoked.push(u); return window.realRevoke.call(URL, u) } })()`)
    try {
      await h.make('reply?text=' + encodeURIComponent('Read `design.md`, jump to `design.md:45`, past end `design.md:999`, or inspect `flow.svg`.'))
      const tap = (name: string) => js(`[...document.querySelectorAll('.filelink')].find(b => b.textContent === ${JSON.stringify(name)}).click()`)
      await until(`['design.md', 'design.md:45', 'design.md:999', 'flow.svg'].every(n => [...document.querySelectorAll('.filelink')].some(b => b.textContent === n))`)

      // Unpinned .md defaults to Rendered Markdown, toggles to Source and back.
      await tap('design.md')
      await until(`!!document.querySelector('.pvw :is(h2, h3, h4)')`)
      expect(await js(`[document.querySelector('.pvw :is(h2, h3, h4)').textContent, document.querySelector('.pvw b').textContent, document.querySelector('.pvh .btn').textContent]`)).toEqual(['Design Plan', 'Preview', 'Source'])
      await click('.pvh .btn', 'Source')
      await until(`!!document.querySelector('.pvc pre')`)
      expect(await js(`[document.querySelector('.pvc pre').textContent.includes('## Design Plan'), document.querySelector('.pvh .btn').textContent]`)).toEqual([true, 'Rendered'])
      await click('.pvh .btn', 'Rendered')
      await until(`!!document.querySelector('.pvw :is(h2, h3, h4)')`)

      // Pinned .md:45 defaults to Source scrolled down to off-screen line 45, and re-scrolls after Rendered -> Source.
      await tap('design.md:45')
      await until(`document.querySelector('.pvc .ln.at')?.textContent?.startsWith('45') && document.querySelector('.pvc').scrollTop > 0`)
      expect(await js(`document.querySelector('.pvh .btn').textContent`)).toBe('Rendered')
      await click('.pvh .btn', 'Rendered')
      await until(`!!document.querySelector('.pvw :is(h2, h3, h4)')`)
      await click('.pvh .btn', 'Source')
      await until(`document.querySelector('.pvc .ln.at')?.textContent?.startsWith('45') && document.querySelector('.pvc').scrollTop > 0`)

      // Past-EOF warning appears in Source and hides in Rendered.
      await tap('design.md:999')
      await until(`document.querySelector('.pvs')?.textContent?.includes('not 999')`)
      await click('.pvh .btn', 'Rendered')
      await until(`!!document.querySelector('.pvw :is(h2, h3, h4)')`)
      expect(await js(`document.querySelector('.pvs').textContent`)).toBe('As it is now.')

      // Cited .svg defaults to Zoom blob <img> with zero script/onload/foreignObject execution, toggles to highlighted XML, and revokes its blob URL on unmount.
      await tap('flow.svg')
      await until(`!!document.querySelector('.zoom img')?.naturalWidth`)
      const svgUrl = await js(`document.querySelector('.zoom img').src`)
      expect([svgUrl.startsWith('blob:'), await js(`[window.svgXss.length, document.querySelector('.pvh .btn').textContent]`)]).toEqual([true, [0, 'Source']])
      await click('.pvh .btn', 'Source')
      await until(`!!document.querySelector('.pvc pre .sx-k') && window.revoked.includes(${JSON.stringify(svgUrl)})`)
      expect(await js(`[document.querySelector('.pvc pre').textContent.includes('<svg'), window.svgXss.length, document.querySelector('.pvh .btn').textContent]`)).toEqual([true, 0, 'Rendered'])
      await click('.pvh .btn', 'Close')
      await until(`!document.querySelector('.pv')`)
    } finally {
      await js(`if (window.realRevoke) { URL.revokeObjectURL = window.realRevoke; delete window.realRevoke }`)
    }
  }, 20_000)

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
    // By a link to its running address, in a tab of its own, which the app's policy does not hold: the one that leaves for elsewhere.
    await run('leave.html', `say('ran'); location.href = OUT`)
    const own = await js(`document.querySelector('.pv iframe').src`)
    await cdp('Page.navigate', { url: own })
    await until(`document.body?.textContent === 'no such page'`)
    await fresh('#/s/web-pixel')
    await until(`location.hash === '#/s/web-pixel' && !!document.querySelector('.msgs')`)
    expect([out, h.fake.strays, await js(`location.hash`)]).toEqual([[], [], '#/s/web-pixel'])
  }, 20_000)

  // Guards: scripts running unasked: as a page opens, after a reload, in its next version, or by a link in it to its own running address.
  test('runs a page\'s scripts only when asked, and forgets that', async () => {
    await width(1920)
    await send('last.html', '<script>1</script>')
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

  // Guards: Preview closed by hand coming back with the next file, a file under the reader swapped for another, one that comes unseen going
  // unmarked, the chat moving where it need not, and a Preview that opens itself where there is no room or over a terminal typed in.
  test('opens by itself where there is room, once closed waits to be asked, and moves the chat only as far as it must', async () => {
    const box = `Math.round(document.querySelector('.send').getBoundingClientRect().left)`, open = `!!document.querySelector('.work .pv')`, mark = `!!document.querySelector('.pvbtn .newmark')`
    const still = `document.getAnimations().every(a => !a.effect.target.matches('.msgs, .dock'))`
    await width(1920)
    await fresh('#/s/web-lead')
    await until(`!!document.querySelector('.work .wgrid') && !!document.querySelector('.send')`)
    const summary = await js(box)
    await click('.ico.flip')
    await until(`!document.querySelector('.work')`)
    // The panel fits beside the centred chat, and Preview, which is wider, does not.
    expect(await js(box)).toBe(summary)
    await send('plan.md', '## The plan\n\n1. **One** step', 'web-lead')
    await until(`${open} && document.querySelector('.pvw :is(h2, h3, h4)')?.textContent === 'The plan'`)
    await until(still)
    expect([await js(box) < summary, await js(`document.querySelector('.send').getBoundingClientRect().right <= document.querySelector('.work').getBoundingClientRect().left`)]).toEqual([true, true])
    await send('flow.svg', '<svg xmlns="http://www.w3.org/2000/svg" width="9" height="9"/>', 'web-lead')
    await until(mark)
    expect(await js(shown)).toBe('plan.md')
    await click('.pvbtn')
    await until(`!${open} && ${still}`)
    expect([await js(box), await js(`!!document.querySelector('.work')`)]).toEqual([summary, false])
    await send('more.md', 'more', 'web-lead')
    await until(`[...document.querySelectorAll('button.file')].some(e => e.textContent.includes('more.md'))`)
    expect(await js(`[${open}, ${mark}]`)).toEqual([false, true])
    // Tapped in the chat, it opens at that file; another view is one tap away, at its own width, and leaves Preview shut.
    expect(await js(`!!document.querySelector('button.pvcard svg')`)).toBe(true)
    await click('button.pvcard', 'flow.svg')
    await until(`!!document.querySelector('.work .zoom img')?.naturalWidth && ${shown} === 'flow.svg'`)
    await click('.ptabs button', 'Terminal')
    await until(`!!document.querySelector('.term') && !${open} && ${still}`)
    await js(`document.querySelector('.term pre').focus()`)
    await send('typed.md', 'x', 'web-pixel')
    await js(`location.hash = '#/s/web-pixel'`)
    await until(open)
    // Exact ROOM_PX = 960 boundary (sidebar = 248px) on un-shut chats: 1207px (.cols = 959px) waits, 1208px (.cols = 960px) auto-opens.
    await width(1207)
    await js(`location.hash = '#/s/web-birch'`)
    await until(`document.querySelector('.msgs')?.getAttribute('aria-label') === 'Messages with birch'`)
    await send('narrow.md', '# Narrow', 'web-birch')
    await until(mark)
    expect(await js(open)).toBe(false)
    await width(1208)
    await send('laptop.md', '# Laptop Preview', 'web-sparrow')
    await js(`location.hash = '#/s/web-sparrow'`)
    await until(`${open} && ${shown} === 'laptop.md'`)
    await js(`location.hash = '#/s/web-pixel'`)
    await until(`document.querySelector('.msgs')?.getAttribute('aria-label') === 'Messages with pixel' && ${open}`)
    await click('[aria-label="Full screen"]')
    await until(`!!document.querySelector('dialog.pv[open]')`)
    await press('Escape', 27)
    await until(`!document.querySelector('dialog.pv') && ${open}`)
    // A chat with nothing for it has no tab and no button.
    await js(`location.hash = '#/s/web-otter'`)
    await until(`document.querySelector('.msgs')?.getAttribute('aria-label') === 'Messages with otter'`)
    expect(await js(`!!document.querySelector('.pvbtn')`)).toBe(false)
    await width(1100)
  }, 20_000)

  // Guards: a page's scripts running again as it is picked again, the mark for a new file opening an old one, a Preview shut on a narrow
  // window back on a wide one, and the chat sliding in from where it stood before the window was resized.
  test('forgets what was run and picked as it is left, and where the chat stood as the window is resized', async () => {
    const pick = (name: string) => js(`(() => { const s = document.querySelector('.pvh select'); s.value = [...s.options].find(o => o.textContent.startsWith('${name}')).value; s.dispatchEvent(new Event('change', { bubbles: true })) })()`)
    await width(1920)
    await send('b.md', 'b', 'web-maple')
    await send('a.html', '<script>1</script>', 'web-maple')
    await fresh('#/s/web-maple')
    await until(`${shown} === 'a.html' && !!document.querySelector('.pvn button')`)
    await click('.pvn button', 'Run them')
    await until(`document.querySelector('.pv iframe').getAttribute('sandbox') === 'allow-scripts'`)
    await pick('b.md')
    await until(`!!document.querySelector('.pvw')`)
    await pick('a.html')
    await until(`!!document.querySelector('.pvn button')`)
    expect(await js(`document.querySelector('.pv iframe').getAttribute('sandbox')`)).toBe('')
    await click('.pvbtn')
    await until(`!document.querySelector('.pv')`)
    await send('c.md', 'c', 'web-maple')
    await until(`!!document.querySelector('.pvbtn .newmark')`)
    await click('.pvbtn')
    await until(`${shown} === 'c.md' && !document.querySelector('.pvbtn .newmark')`)
    // Below 800 the panel lies over the chat.
    await width(700)
    await until(`!document.querySelector('.work')`)
    await click('.ico.flip')
    await until(`!!document.querySelector('.work')`)
    // A finger's way of shutting it: it leaves the Preview as the button does.
    const swipe = () => js(`(() => { const on = document.querySelector('.ptabs'), at = x => [new Touch({ identifier: 0, target: on, clientX: x, clientY: 100 })]
      for (const [type, x] of [['touchstart', 100], ['touchmove', 600], ['touchend', 600]]) on.dispatchEvent(new TouchEvent(type, { bubbles: true, cancelable: true, touches: type === 'touchend' ? [] : at(x) })) })()`)
    for (const shut of [() => click('.ico.flip'), () => press('Escape', 27), swipe]) {
      await until(`!!document.querySelector('.ptabs')`)
      if (!await js(`!!document.querySelector('.pv')`)) await click('.ptabs button', 'Preview')
      await until(`!!document.querySelector('.pv')`)
      await shut()
      await until(`!document.querySelector('.work')`)
      await width(1400)
      await until(`!!document.querySelector('.ptabs')`)
      expect([String(shut), await js(`!!document.querySelector('.pv')`)]).toEqual([String(shut), false])
      await width(700)
      await until(`!document.querySelector('.work')`)
      await click('.ico.flip')
    }
    await click('.ico.flip')
    await width(1400)
    await until(`!!document.querySelector('.ptabs')`)
    await click('.ico.flip')
    // The glide of shutting it ends first.
    await until(`!document.querySelector('.work') && !document.getAnimations().some(a => a.effect.target.matches('.msgs, .dock'))`)
    await width(2560)
    await until(`innerWidth === 2560 && document.querySelector('.cols').clientWidth === 2560 - document.querySelector('.side').offsetWidth`)
    // Two frames, for the watcher to hear of it.
    await js(`new Promise(d => requestAnimationFrame(() => requestAnimationFrame(d)))`)
    expect(await js(`document.querySelector('.ico.flip').click(), new Promise(d => requestAnimationFrame(() => d(document.getAnimations().filter(a => a.effect.target.matches('.msgs, .dock')).length)))`)).toBe(0)
    await until(`!!document.querySelector('.work')`)
    await width(1100)
  }, 20_000)

  // Guards: an attached code file that cannot be opened here, is drawn as markup, loses a character, or has a colour the theme does not give it.
  test('shows an attached code file coloured, as plain words', async () => {
    await width(1920)
    const code = '/* one\n   two */\nconst x = "<img src=x onerror=alert(1)>"\n'
    await send('code.ts', code, 'web-sparrow')
    await fresh('#/s/web-sparrow')
    await until(`!!document.querySelector('.pvw pre .sx-s')`)
    const pre = `document.querySelector('.pvw pre')`
    expect(await js(`[${pre}.textContent, !!${pre}.querySelector('img'), getComputedStyle(${pre}.querySelector('.sx-s')).color !== getComputedStyle(${pre}).color]`)).toEqual([code, false, true])
    await width(1100)
  }, 20_000)

  // Guards: Preview taking the terminal from under someone typing in it.
  test('only marks a new file while the terminal is typed in', async () => {
    await width(1920)
    await fresh('#/s/web-birch')
    await js(`location.hash = '#/s/web-otter'`)
    await until(`!!document.querySelector('.ptabs')`)
    await click('.ptabs button', 'Terminal')
    await until(`!!document.querySelector('.term pre')?.textContent`)
    await js(`document.querySelector('.term pre').focus()`)
    await send('while-typing.md', 'x', 'web-otter')
    await until(`!!document.querySelector('.pvbtn .newmark')`)
    expect(await js(`[!!document.querySelector('.term'), !!document.querySelector('.pv')]`)).toEqual([true, false])
    await width(1100)
  }, 20_000)

  // Guards: a command closing the panel over the chat and leaving Preview shown, to take the panel again beside a wider one.
  test('leaves Preview as a command closes the panel over the chat', async () => {
    await width(700)
    await send('last.md', 'last', 'web-otter')
    await fresh('#/s/web-otter')
    await until(`!!document.querySelector('.pvbtn')`)
    await click('.pvbtn')
    await until(`!!document.querySelector('.pv')`)
    // With the panel already shut, as after another chat and back, a command leaves Preview's choice alone.
    await chat('pixel')
    await chat('otter')
    await until(`!document.querySelector('.work')`)
    await click('[aria-label="Session menu"]')
    await click('.more button', 'Fork')
    await frames()
    expect(await js(`JSON.parse(Object.entries(localStorage).find(([k]) => k.includes('previews'))[1])['web-otter'].shut`)).toBe(false)
    await click('.pvbtn')
    await until(`!!document.querySelector('.pv')`)
    await click('[aria-label="Session menu"]')
    await click('.more button', 'Fork')
    await until(`!document.querySelector('.work')`)
    await width(1400)
    await until(`!!document.querySelector('.ptabs')`)
    expect(await js(`!!document.querySelector('.pv')`)).toBe(false)
    await width(1100)
  }, 20_000)
})
