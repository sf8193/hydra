import { expect, test } from 'bun:test'
import { describeBrowser } from './browser-harness.js'

describeBrowser('the page in a browser: home, turn and screen', (h) => {
  const { thrown, cdp, js, until, click, press, make, open, show, type, fresh, hide, asked, panel, term, chat, size, hurry, watchFetch } = h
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
    const board = await watchFetch('/api/board', { bodyIncludes: 'and another' })
    try {
      await make('ask?id=sparrow&text=waiting+longest&since=-5')
      await make('ask?id=sparrow&text=and+another&since=-4')
      await until(board.done())
      await h.frames(2)
    } finally {
      await board.undo()
    }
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
    const ended = await watchFetch('/api/ended')
    try {
      await type('input.box', 'setup d')
      await until(ended.started('setup'))
      await type('input.box', 'zzz')
      await until(`document.querySelector('.home').textContent.includes('No session matches')`)
      await until(ended.done('setup'))
      await h.frames(2)
      expect(await js(`!!document.querySelector('[aria-label="Ended sessions"]')`)).toBe(false)
      await type('input.box', 'slow')
      await until(ended.started('slow'))
      await h.frames(2)
      expect(await js(`document.querySelector('.home').textContent.includes('No session matches')`)).toBe(false)
      await type('input.box', 'broken')
      await until(`document.querySelector('.home [role=alert]')?.textContent.includes('the history could not be read')`)
    } finally {
      await ended.undo()
    }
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
    const unhurry = await hurry({ 1000: 100 })
    try {
      await cdp('Page.navigate', { url: 'about:blank' })
      await open()
      await click('.ptabs button', 'Terminal')
      await until(`!!${term}`)
      const quiet = async () => { await Bun.sleep(100); const n = asked('/screen'); await Bun.sleep(300); return asked('/screen') - n }
      // Counted in the page: the browser itself holds back a second request for one address.
      await js(`window.asks = 0; const real = window.fetch; window.fetch = (url, init) => { if (String(url).endsWith('/screen')) window.asks++; return real(url, init) }`)
      await make('hold')
      await h.waitFor(() => h.fake.screenHeld(), 'a held screen read')
      const held = await js(`window.asks`)
      await Bun.sleep(300)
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
    } finally {
      await unhurry()
    }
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
    await h.frames(2)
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

  // Guards: groups drawn with none configured; a folded group hiding who needs the operator or what a search hits; Home and the sidebar
  // folding apart; a starred tree split across groups; a phone's header too small to tap or wider than the screen.
  test('groups the sessions, folds them in both lists, and keeps hits and stars in view', async () => {
    const side = `[...document.querySelectorAll('.side .sessions > *')].map(e => e.matches('.grp-head') ? '# ' + e.querySelector('.sid').textContent : e.querySelector('.sid').textContent).filter(n => n !== 'wasp' && n !== 'moth').join()`
    const home = `[...document.querySelectorAll('.home .list > *')].map(e => e.matches('.hgrp-head') ? '# ' + e.querySelector('.hgrp-name').textContent : e.querySelector('b').textContent).filter(n => n !== 'wasp' && n !== 'moth').join()`
    const trading = `[...document.querySelectorAll('.hgrp-head')].find(e => e.textContent.includes('Trading'))`
    await fresh('#/home')
    await until(`document.querySelectorAll('.home .item').length > 2`)
    expect(await js(`document.querySelectorAll('.grp-head, .hgrp-head, .grp-line').length`)).toBe(0)
    try {
      await make('groups')
      await until(`!!${trading}`)
      expect(await js(home)).toBe('# Trading,lead,otter,maple,sparrow,# Hydra,pixel,# Other,notes')

      // A fold in the tree leaves the group's count whole.
      await click('.home .tog button[aria-label="Hide sessions under lead"]')
      await click('.hgrp-head', 'Trading')
      await until(`${trading}.getAttribute('aria-expanded') === 'false'`)
      expect(await js(home)).toBe('# Trading,# Hydra,pixel,# Other,notes')
      expect(await js(`${trading}.textContent`)).toContain('4 sessions2 need you')
      expect(await js(side)).toBe('main,# Trading,# Hydra,pixel,# Other,notes,New task')
      expect(await js(`document.querySelector('.grp-head .grp-need').textContent`)).toBe('2 need you')

      // It stays folded over a reload, and a search and a filter look inside it.
      await fresh('#/home')
      await until(`!!${trading}`)
      expect(await js(`${trading}.getAttribute('aria-expanded')`)).toBe('false')
      await type('input.box', 'otter')
      await until(`[...document.querySelectorAll('.home .item b')].some(e => e.textContent === 'otter')`)
      await type('input.box', '')
      await click('.filters button', 'Needs you')
      await until(`[...document.querySelectorAll('.home .item b')].some(e => e.textContent === 'sparrow')`)
      await click('.filters button', 'All')

      // A starred tree stays whole above the groups, and is not counted in one.
      await click('.hgrp-head', 'Trading')
      await click('.side [aria-label="Star lead: keep at the top"]')
      await until(`${side} === 'main,lead,otter,maple,sparrow,# Hydra,pixel,# Other,notes,New task' && document.activeElement?.getAttribute('aria-pressed') === 'true'`)
      await click('.side [aria-label="Star lead: keep at the top"]')
      await until(`!!document.querySelector('.side .grp-head')`)

      // A folded sidebar has lines, not labels, and hides no session.
      await click('.hgrp-head', 'Trading')
      // The icon beside the name, loaded, and still there, clear of the button, once the name is folded away.
      const icon = `(() => { const at = document.querySelector('.brand img'), i = at.getBoundingClientRect(), b = document.querySelector('.brand button').getBoundingClientRect(), side = document.querySelector('.side').getBoundingClientRect()
        return at.naturalWidth === 192 && i.width === 28 && i.height === 28 && i.left >= side.left && i.right <= side.right && (i.right <= b.left || i.bottom <= b.top) })()`
      await until(icon)
      // A long name with no break in it stays clear of the button too, and does not make the sidebar scroll sideways.
      expect(await js(`(() => { const name = document.querySelector('.brand span'), was = name.textContent, side = document.querySelector('.side'), text = document.createRange()
        name.textContent = 'W'.repeat(30); text.selectNodeContents(name)
        try { return text.getBoundingClientRect().right <= document.querySelector('.brand button').getBoundingClientRect().left && side.scrollWidth <= side.clientWidth } finally { name.textContent = was } })()`)).toBe(true)
      await click('.brand button')
      await until(`!!document.querySelector('.side.slim .grp-line')`)
      expect(await js(icon)).toBe(true)
      expect(await js(`[document.querySelectorAll('.grp-head').length, document.querySelectorAll('.grp-line').length, document.querySelectorAll('.side .srow').length > 3]`)).toEqual([0, 3, true])
      await click('.brand button')

      await cdp('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true })
      // The page hears of its new width with the next frame, and only then lies the panel over it.
      await h.frames(3)
      await until(`!!document.querySelector('.menubtn')?.offsetParent`)
      await click('.menubtn')
      await until(`!!document.querySelector('.sessions-open')`)
      expect(await js(`[...document.querySelectorAll('.grp-head, .hgrp-head')].every(e => e.getBoundingClientRect().height >= 44)`)).toBe(true)
      expect(await js(`document.documentElement.scrollWidth <= 390 && document.querySelector('.side').scrollWidth <= document.querySelector('.side').clientWidth`)).toBe(true)
    } finally {
      await size(1100)
      await js(`localStorage.removeItem('hydra.foldedGroups'); localStorage.removeItem('hydra.stars')`)
      await make('groups?off')
    }
  }, 30_000)

  // Guards: a row that doesn't say what its session is on, or says it twice or with an empty line; a few words cut short; a long description
  // wrapping or widening the panel; a tap on its words starring or folding the session; a long name pushing the muted bell over the status mark; the folded sidebar's emoji off centre.
  test('says under each session\'s name what it is on, in one line', async () => {
    const row = (name: string) => `[...document.querySelectorAll('.side .srow > .row')].find(e => e.querySelector('.sid').textContent === '${name}')`
    const long = 'Ship every one of the relaunch fixes before the release goes out on Friday'
    const push = (text: string) => make(`pushboard?text=${encodeURIComponent(text)}`)
    const fits = `(side => side.scrollWidth <= side.clientWidth && document.documentElement.scrollWidth <= innerWidth)(document.querySelector('.side'))`
    const tasks = `Object.fromEntries([...document.querySelectorAll('.side .srow > .row')].map(e => [e.querySelector('.sid').textContent, e.querySelector('.task')?.textContent ?? '']))`
    let was: string | undefined
    try {
      for (const [width, height, mobile, tall] of [[1440, 900, false, 40], [390, 844, true, 44]] as const) {
        await cdp('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile })
        await fresh('#/home')
        await until(`${row('otter')}?.querySelector('.task')?.textContent === 'Fix the flaky relaunch test'`)
        if (mobile) { await click('.menubtn'); await until(`document.querySelector('.side').getBoundingClientRect().left === 0`) }
        expect(await js(`(() => { const r = ${row('otter')}, at = r.querySelector('.task'), sid = r.querySelector('.sid'), name = sid.textContent, dot = r.querySelector('.dot').getBoundingClientRect()
          const under = at.getBoundingClientRect().top >= Math.max(dot.bottom, sid.getBoundingClientRect().bottom)
          const bell = Object.assign(document.createElement('span'), { className: 'muted', textContent: '🔕' })
          sid.textContent = 'verylongsessionnamewithnobreak'; sid.after(bell)
          const words = document.createRange(); words.selectNodeContents(bell)
          try { return { whole: at.scrollWidth <= at.clientWidth, under, tall: r.offsetHeight >= ${tall}, bell: words.getBoundingClientRect().right <= dot.left, fits: ${fits} } }
          finally { sid.textContent = name; bell.remove() } })()`)).toEqual({ whole: true, under: true, tall: true, bell: true, fits: true })
        // A tap on the words is the row's, and one on the star's or the fold's icon is still theirs.
        expect(await js(`[...document.querySelectorAll('.side .task, .side .srow > :is(.starbtn, .fold)')].filter(at => {
          const words = at.matches('.task'), a = (words ? at : at.querySelector('svg')).getBoundingClientRect(), x = words ? a.right - 2 : a.left + a.width / 2
          return (words ? [a.top + 1, a.bottom - 1] : [a.top + a.height / 2]).some(y => !at.contains(document.elementFromPoint(x, y)))
        }).map(at => at.textContent || at.className)`)).toEqual([])

        // The fake pushes to the board's first session, which another test may have added.
        const before = await js(tasks) as Record<string, string>
        was ??= before[Object.keys(before).find(n => n === 'wasp') ?? 'lead']
        await push(long)
        await until(`Object.values(${tasks}).includes(${JSON.stringify(long)})`)
        const name = Object.entries(await js(tasks) as Record<string, string>).find(([, task]) => task === long)![0]
        expect(await js(`(at => { const a = at.getBoundingClientRect(); return { cut: at.scrollWidth > at.clientWidth, oneLine: at.offsetHeight < 2 * parseFloat(getComputedStyle(at).fontSize),
          tap: document.elementFromPoint(a.right - 2, a.top + a.height / 2) === at, fits: ${fits} } })(${row(name)}.querySelector('.task'))`)).toEqual({ cut: true, oneLine: true, tap: true, fits: true })
        await push('')
        await until(`!${row(name)}.querySelector('.task')`)
        await push(long)
        await until(`!!${row(name)}.querySelector('.task')`)
        await push(` ${name} `)
        await until(`!${row(name)}.querySelector('.task')`)
        await push(was!)
      }
      await size(1100)
      await until(`!document.querySelector('.menubtn')?.offsetParent`)
      await click('.brand button')
      await until(`!!document.querySelector('.side.slim')`)
      expect(await js(`(() => { const r = ${row('otter')}, b = r.getBoundingClientRect(), e = r.querySelector('.em').getBoundingClientRect()
        return { task: !!r.querySelector('.task'), centred: Math.abs((b.left + b.right) - (e.left + e.right)) <= 2 } })()`)).toEqual({ task: false, centred: true })
      await click('.brand button')
    } finally {
      await size(1100)
      if (was !== undefined) await push(was)
    }
  }, 20_000)

  // Guards: a child offered a move that would split its tree, and a move that doesn't reach the server or redraw.
  test('moves a root session between groups from its menu, and no child', async () => {
    const menu = `[...document.querySelectorAll('.more > div button')].map(b => b.textContent)`
    try {
      await make('groups')
      await fresh('#/s/web-pixel')
      await until(`!!document.querySelector('.side .grp-head') && !!document.querySelector('[aria-label="Session menu"]')`)
      await click('[aria-label="Session menu"]')
      await click('.more button', 'Move to group')
      await until(`${menu}.join() === 'Trading,Hydra,Other,Back'`)
      expect(await js(`document.querySelector('.more [aria-current=true]').textContent`)).toBe('Hydra')
      await click('.more > div button', 'Other')
      await until(`!document.querySelector('.side').textContent.includes('Hydra')`)
      await click('[aria-label="Session menu"]')
      await click('.more button', 'Move to group')
      await until(`document.querySelector('.more [aria-current=true]')?.textContent === 'Other'`)
      await click('.more > div button', 'Trading')
      await until(`[...document.querySelectorAll('.side .sessions > *')].map(e => e.textContent).join().indexOf('pixel') < [...document.querySelectorAll('.side .sessions > *')].map(e => e.textContent).join().indexOf('Other') && !document.querySelector('.side').textContent.includes('Hydra')`)
      await chat('otter')
      await until(`!!document.querySelector('[aria-label="Session menu"]')`)
      await click('[aria-label="Session menu"]')
      await until(`${menu}.includes('Stop')`)
      expect(await js(`${menu}.includes('Move to group')`)).toBe(false)
      // ⌘K offers the same: nothing for the child, and for the root where it isn't.
      const found = async (who: string) => {
        await h.hit('k', process.platform === 'darwin' ? 4 : 2)
        await until(`!!document.querySelector('.finder[open] input')`)
        await type('.finder input', `Move ${who} to`)
        await h.frames()
        const names = await js(`[...document.querySelectorAll('.finder li.do')].map(li => li.textContent).join()`)
        await press('Escape', 27)
        await until(`!document.querySelector('.finder[open]')`)
        return names as string
      }
      await press('Escape', 27)
      expect(await found('otter')).toBe('')
      await chat('pixel')
      await until(`!!document.querySelector('[aria-label="Session menu"]')`)
      const moves = await found('pixel')
      expect(moves).toContain('Move pixel to Hydra')
      expect(moves).toContain('Move pixel to Other')
      expect(moves).not.toContain('Move pixel to Trading')
    } finally {
      await press('Escape', 27)
      await make('groups?off')
    }
  }, 30_000)

  // Guards: Home's open row stacking every card again, or saying a card's question and the plain asks as lines over it.
  test('steps through a session\'s decision cards in its open row', async () => {
    try {
      await make('answered?id=pixel')
      for (const q of ['Peek one?', 'Peek two?']) await make(`ask?id=pixel&text=${encodeURIComponent(q)}&card`)
      await make('ask?id=pixel&text=Read+it')
      await fresh('#/home')
      await until(`!!document.querySelector('[aria-label="Show details for pixel"]')`)
      await show('pixel')
      const row = `[document.querySelector('.pk h2')?.textContent, document.querySelector('.pk .cardnav span')?.textContent, document.querySelectorAll('.pk .card').length, document.querySelectorAll('.pk p').length]`
      await until(`!!document.querySelector('.pk .card')`)
      expect(await js(row)).toEqual(['Peek one?', '1 of 2', 1, 0])
      await click('.pk [aria-label="Next decision"]')
      await until(`document.querySelector('.pk h2').textContent === 'Peek two?'`)
      await click('.pk .card .btn', 'Monday')
      await until(`document.querySelector('.pk h2').textContent === 'Peek one?' && !document.querySelector('.pk .cardnav')`)
      // The last answered: its question goes at once. Pressed until taken: a press right after an answer is dropped.
      await until(`(document.querySelector('.pk .card .btn')?.click(), !document.querySelector('.pk .card'))`)
      expect(await js(`[...document.querySelectorAll('.pk h2, .pk>p')].map(e => e.textContent)`)).toEqual(['Read it'])
    } finally { await make('answered?id=pixel') }
  }, 20_000)
})
