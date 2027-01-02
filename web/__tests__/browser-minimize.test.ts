// The question over the message box put down to one line: by scrolling up the chat, by Hide, and opened again.
import { expect, test } from 'bun:test'
import { SETTLE_MS } from '../cards.js'
import { describeBrowser } from './browser-harness.js'

describeBrowser('the page in a browser: a minimized question', (h) => {
  const { cdp, js, until, log, click, make, say, fresh, hit, frames, chat, waitFor } = h
  const phone = () => cdp('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true })
  const desk = async () => { await make('answered?id=otter'); await cdp('Emulation.setDeviceMetricsOverride', { width: 1100, height: 700, deviceScaleFactor: 1, mobile: false }) }
  const minimized = `!!document.querySelector('.pin.min')`
  /** otter's chat at its end, with a card for each question. */
  const asking = async (...questions: string[]) => {
    await make('answered?id=otter')
    for (const [i, q] of questions.entries()) await make(`ask?id=otter&since=${i - 99}&text=${encodeURIComponent(q)}&card&context=${encodeURIComponent('A line of why.\n'.repeat(6))}`)
    await fresh('#/s/web-otter')
    await until(`!!document.querySelector('.pin .card') && document.querySelectorAll('.msgs .m').length > 10 && ${log}.getAttribute('aria-busy') === 'false'`)
    await frames(4)
  }
  /** Moves the log by `px`, and waits until the page has heard of it. */
  const scroll = async (px: number) => { await js(`${log}.scrollTop += ${px}`); await frames(4); return js(minimized) }
  const toEnd = () => scroll(100_000)
  /** The page's clock goes past the wait after a card came up. */
  const settled = () => js(`{ const now = Date.now; Date.now = () => now() + ${SETTLE_MS} }`)
  const reopen = async () => { await js(`document.querySelector('.pin h2').click()`); await until(`!${minimized}`); await frames(4) }

  // Guards: a card that stays over what is being read, one that opens again by itself as its own going moves the log, and one put down by
  // anything but the reader: a message, a smaller box, iOS springing back past the end.
  test('scrolling up the chat minimizes the card, nothing else does, and it stays so', async () => {
    try {
      await phone()
      await asking('Ship it now, or wait for the review that the whole team asked for last week?')
      expect(await scroll(-30)).toBe(false)
      expect(await toEnd()).toBe(false)
      // Past the end and back, as iOS draws it.
      await js(`(() => { const el = ${log}, end = el.scrollTop; for (const past of [90, 45, 0]) { Object.defineProperty(el, 'scrollTop', { configurable: true, get: () => end + past, set() {} }); el.dispatchEvent(new Event('scroll')) } delete el.scrollTop })()`)
      await frames(4)
      expect(await js(minimized)).toBe(false)
      const count = await js(`document.querySelectorAll('.msgs .m').length`)
      await say('One more note')
      await until(`document.querySelectorAll('.msgs .m').length > ${count}`)
      await frames(4)
      expect(await js(minimized)).toBe(false)

      // Past the line in small steps, as a finger goes.
      expect([await scroll(-39), await scroll(-1)]).toEqual([false, true])
      const bar = await js(`(() => { const r = s => document.querySelector(s).getBoundingClientRect(), pin = r('.pin'), show = r('.pin .hide'); return { row: pin.height < 60, show: [document.querySelector('.pin .hide').textContent, show.width >= 44 && show.height >= 44], inside: show.right <= pin.right && pin.bottom <= r('.send').top, line: r('.pin h2').height < 30, answers: [...document.querySelectorAll('.pin .btn')].filter(b => b.checkVisibility()).length } })()`)
      expect(bar).toEqual({ row: true, show: ['Show', true], inside: true, line: true, answers: 0 })
      // Down at the end again, with more coming, it is still one line.
      expect([await toEnd(), await scroll(-200), await toEnd()]).toEqual([true, true, true])

      // A box that shrinks moves a reader near the end up, by more than the line.
      await js(`document.querySelector('.dock').insertAdjacentHTML('beforeend', '<div id="grown" style="flex:none;height:200px"></div>')`)
      await frames(4)
      await scroll(-600)
      await reopen()
      await js(`${log}.scrollTop = ${log}.scrollHeight - ${log}.clientHeight - 60`)
      await frames(4)
      const before = await js(`${log}.scrollTop`)
      await js(`document.querySelector('#grown').remove()`)
      await frames(6)
      expect([await js(`${before} - ${log}.scrollTop > 100`), await js(minimized)]).toEqual([true, false])
    } finally { await desk() }
  }, 20_000)

  // Guards: a card that comes up as one line because the chat was scrolled before it came.
  test('a card that comes after the reader went up the chat is open, and takes a tap at once', async () => {
    try {
      await make('answered?id=otter')
      await fresh('#/s/web-otter')
      await until(`document.querySelectorAll('.msgs .m').length > 10 && ${log}.getAttribute('aria-busy') === 'false' && !document.querySelector('.pin')`)
      await frames(4)
      await scroll(-200)
      await js(`{ const look = () => { const b = document.querySelector('.pin .card .btn'); requestAnimationFrame(b ? () => b.click() : look) }; look() }`)
      await make('ask?id=otter&text=Ship+it%3F&card')
      await until(`!!document.querySelector('.tapped .unsent')`)
    } finally { await desk() }
  }, 20_000)

  // Guards: a date half picked going as the chat is scrolled.
  test('scrolling up leaves a card whose date is being picked', async () => {
    try {
      await asking('Ship it?')
      await click('.pin .later .btn', 'Later')
      await until(`document.querySelectorAll('.pin .later .btn').length > 1`)
      await js(`[...document.querySelectorAll('.pin .later .btn')].at(-1).click()`)
      await until(`!!document.querySelector('.pin .later-at')`)
      expect(await scroll(-300)).toBe(false)
      // Hide may put it down all the same, and Show brings the date back.
      await click('.pin .hide', 'Hide')
      await until(`${minimized} && !document.querySelector('.pin .later-at').checkVisibility()`)
      await click('.pin .hide', 'Show')
      await until(`!${minimized} && document.querySelector('.pin .later-at').checkVisibility()`)
    } finally { await desk() }
  }, 20_000)

  // Guards: a letter or a second tap answering a card that is not in sight, Hide leaving it unfolded, and its place among the cards lost.
  test('Hide minimizes the card, no key answers it, and a tap opens the same one', async () => {
    try {
      await phone()
      await asking('First?', 'Second?')
      await click('[aria-label="Next decision"]')
      await until(`document.querySelector('.pin h2').textContent === 'Second?'`)
      await until(`!!document.querySelector('.pin.long .unfold')`)
      await click('.pin .unfold')
      await until(`!!document.querySelector('.pin.full')`)
      await click('.pin .hide', 'Hide')
      await until(minimized)
      expect(await js(`[document.querySelector('.pin').classList.contains('full'), document.querySelector('.pin h2').textContent, document.querySelector('.pin .cardnav').innerText.trim(), document.activeElement.textContent]`)).toEqual([false, 'Second?', '2 of 2', 'Show'])
      const acts = h.fake.acts.length
      for (const key of ['a', 'b']) await hit(key)
      await frames()
      expect(await js(`[${minimized}, !!document.querySelector('.tapped .unsent'), document.querySelector('.pin h2').textContent]`)).toEqual([true, false, 'Second?'])
      // A double tap on the bar: the second lands on what opened under it.
      await js(`document.querySelector('.pin h2').click()`)
      await until(`!${minimized}`)
      await js(`document.querySelector('.pin .card .btn').click()`)
      await frames()
      expect(await js(`[!!document.querySelector('.tapped .unsent'), document.querySelector('.pin h2').textContent, document.querySelector('.pin').classList.contains('full')]`)).toEqual([false, 'Second?', false])
      // By its button too, and then it takes an answer, which leaves the other card open.
      await settled()
      await click('.pin .hide', 'Hide')
      await until(minimized)
      await click('.pin .hide', 'Show')
      await until(`!${minimized}`)
      await settled()
      await hit('b')
      await until(`document.querySelector('.pin h2').textContent === 'First?'`)
      expect(await js(minimized)).toBe(false)
      await waitFor(() => h.fake.acts.length === acts + 1, 'the one answer')
      // Another chat and back: it starts open.
      await click('.pin .hide', 'Hide')
      await until(minimized)
      await chat('pixel')
      await chat('otter')
      await until(`!!document.querySelector('.pin .card')`)
      expect(await js(minimized)).toBe(false)
    } finally { await desk() }
  }, 20_000)

  // Guards: on a desk, a bar of more than one row, or one with Merge still in it, empty where no words came with the merge, or silent about
  // the questions it has no room for.
  test('a merge minimizes to one row on a desk', async () => {
    try {
      await make('answered?id=otter')
      await make('merge')
      for (const [asked, says] of [[undefined, ['NEEDS YOUR CALL', 'Show']], ['Merge PR 212?', ['Merge PR 212?', 'Show']], ['And the notes?', ['+1', 'Merge PR 212?', 'Show']]] as const) {
        if (asked) await make(`ask?id=otter&text=${encodeURIComponent(asked)}`)
        await fresh('#/s/web-otter')
        await until(`!!document.querySelector('.pin .merge .btn.pri')`)
        await click('.pin .hide', 'Hide')
        await until(minimized)
        expect(await js(`(() => { const pin = document.querySelector('.pin'); return [pin.offsetHeight < 60, pin.innerText.trim().split(/\\n+/).sort(), [...pin.querySelectorAll('.btn')].some(b => b.checkVisibility())] })()`)).toEqual([true, [...says], false])
      }
    } finally { await desk() }
  }, 20_000)

  /** The question on screen, minimized by scrolling up. */
  const down = async (question: string) => {
    expect(await scroll(-200)).toBe(true)
    expect(await js(`document.querySelector('.pin h2').textContent`)).toBe(question)
  }
  /** It is open in full, its answers in sight. */
  const opened = async (question: string) => {
    await until(`!${minimized} && document.querySelector('.pin .card .btn').checkVisibility()`)
    expect(await js(`document.querySelector('.pin h2').textContent`)).toBe(question)
  }
  const post = async (path: string, body: object) => expect((await fetch(`${h.fake.url}/api/${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })).status).toBe(200)
  /** Puts otter's question off until then; 0 brings it back. */
  const asksOf = async (text: string): Promise<{ askId: string; rev: number }[]> => (await (await fetch(`${h.fake.url}/api/board`)).json()).asks.filter((a: { text: string }) => a.text === text).map(({ askId, rev }: { askId: string; rev: number }) => ({ askId, rev }))
  const putOff = async (ask: string, until: number) => post('quiet', { kind: 'snooze', askIds: (await asksOf(ask)).map(a => a.askId), until })
  /** Answers the card at `at` on another device. */
  const elsewhere = async (at: number) => {
    const { id } = (await (await fetch(`${h.fake.url}/api/board`)).json()).cards['web-otter'][at]
    await post('chats/web-otter/act', { key: `elsewhere ${id}`, act: { kind: 'answer', id, choice: 'a' } })
  }

  // Guards: a new card told only by "1 of 2", and a minimized card opened by a board that says nothing new.
  test('a card that joins a minimized one opens it, and the same board again does not', async () => {
    try {
      // A desk, whose list shows the board's change.
      await asking('First?')
      await down('First?')
      await make('pushboard?text=Still+at+it')
      await until(`document.body.innerText.includes('Still at it')`)
      await frames(4)
      expect(await js(minimized)).toBe(true)
      await make('ask?id=otter&text=Second%3F&card')
      await until(`document.querySelector('.pin .cardnav')?.innerText.trim() === '1 of 2'`)
      await opened('First?')
    } finally { await desk() }
  }, 20_000)

  // Guards: a merge that came with no sign of it on the line, a tap meant for the line answering the card that opened under it, and the
  // card back over the whole chat, as it was unfolded before.
  test('a merge that joins a minimized card opens it folded, and a tap just then answers nothing', async () => {
    try {
      await phone()
      await asking('First?')
      await until(`!!document.querySelector('.pin.long .unfold')`)
      await click('.pin .unfold')
      await until(`!!document.querySelector('.pin.full')`)
      await down('First?')
      await js(`{ const pin = document.querySelector('.pin'); new MutationObserver((_, o) => { if (pin.classList.contains('min')) return; o.disconnect(); pin.querySelector('.card .btn').click(); window.tappedAtOnce = true }).observe(pin, { attributes: true, attributeFilter: ['class'] }) }`)
      await make('merge')
      await until(`!!document.querySelector('.pin .merge .btn.pri')`)
      await opened('First?')
      await until(`window.tappedAtOnce`)
      await frames(4)
      expect(await js(`[!!document.querySelector('.tapped .unsent'), !!document.querySelector('.pin.full')]`)).toEqual([false, false])
      // The last card answered elsewhere leaves the merge as it was: down.
      await toEnd()
      await down('First?')
      await elsewhere(0)
      await until(`!document.querySelector('.pin .card') && !!document.querySelector('.pin .merge')`)
      await frames(4)
      expect(await js(minimized)).toBe(true)
    } finally { await desk() }
  }, 20_000)

  // Guards: a minimized merge opened, or built anew with the focus lost, by a reminder that comes or goes beside it, and one that stays
  // down when it comes due.
  test('a reminder that comes or goes leaves a minimized merge as it is, and coming due opens it', async () => {
    const later = (until: number) => putOff('Merge PR 212?', until)
    const more = `document.querySelector('.pin .asked .sm')?.textContent`
    try {
      await make('answered?id=otter')
      await make('merge')
      await make('ask?id=otter&text=Merge+PR+212%3F')
      await fresh('#/s/web-otter')
      await until(`!!document.querySelector('.pin .merge .btn.pri')`)
      await click('.pin .hide', 'Hide')
      await until(minimized)
      const same = async () => { await frames(4); expect(await js(`[${minimized}, document.activeElement.className]`)).toEqual([true, 'hide']) }
      await make('ask?id=otter&text=Water+the+plants')
      await until(`${more} === '+1'`)
      await same()
      await post('quiet', { kind: 'done', targets: await asksOf('Water the plants') })
      await until(`${more} === undefined`)
      await same()

      // Put off it stays down, and opens when it comes due, or when its chat is come back to.
      await later(Date.now() + 3_600_000)
      await until(`document.querySelector('.pin').dataset.s === 'later'`)
      await same()
      await later(0)
      await until(`document.querySelector('.pin').dataset.s === 'you' && !${minimized}`)
      await later(Date.now() + 3_600_000)
      await until(`document.querySelector('.pin').dataset.s === 'later'`)
      await click('.pin .hide', 'Hide')
      await until(minimized)
      await chat('pixel')
      await chat('otter')
      await until(`!!document.querySelector('.pin .merge')`)
      await frames(4)
      expect(await js(minimized)).toBe(false)
    } finally { try { await later(0) } finally { await desk() } }
  }, 20_000)

  // Guards: the wait after a card opens swallowing the first tap in the next chat, whose card was never minimized.
  test('with one chat minimized, the card of the next takes a tap at once', async () => {
    try {
      await make('answered?id=pixel')
      await make('ask?id=pixel&text=Ship+it%3F&card')
      await asking('First?')
      await chat('pixel')
      await until(`!!document.querySelector('.pin .card')`)
      await chat('otter')
      await down('First?')
      await js(`new Promise(done => {
        const look = () => { const b = document.querySelector('.pin .card[aria-label="Ship it?"] .btn'); if (!b) return requestAnimationFrame(look); requestAnimationFrame(() => { b.click(); done(1) }) }
        location.hash = '#/s/web-pixel'
        look()
      })`)
      await until(`!!document.querySelector('.tapped .unsent')`)
    } finally { try { await make('answered?id=pixel') } finally { await desk() } }
  }, 20_000)

  // Guards: a card never seen whole coming up as one line, in the place of the one that was minimized, and one opened by another's going.
  test('the card that takes the place of a minimized one closed elsewhere is open, and one that only goes opens nothing', async () => {
    try {
      await phone()
      await asking('First?', 'Second?', 'Third?')
      await down('First?')
      await elsewhere(2)
      await until(`document.querySelector('.pin .cardnav').innerText.trim() === '1 of 2'`)
      await frames(4)
      expect(await js(minimized)).toBe(true)
      await elsewhere(0)
      await until(`document.querySelector('.pin h2').textContent === 'Second?'`)
      await opened('Second?')
    } finally { await desk() }
  }, 20_000)

  // Guards: a card back from Later that only changes colour, or nothing at all beside a reminder that was not put off.
  test('a put-off card minimized opens when it comes due', async () => {
    const later = (until: number) => putOff('First?', until)
    try {
      await phone()
      await asking('First?')
      await later(Date.now() + 3_600_000)
      await until(`document.querySelector('.pin').dataset.s === 'later'`)
      await down('First?')
      await later(0)
      await until(`document.querySelector('.pin').dataset.s === 'you'`)
      await opened('First?')

      await make('ask?id=otter&text=Water+the+plants')
      await until(`!!document.querySelector('.pin .others')`)
      await later(Date.now() + 3_600_000)
      await until(`document.querySelector('.pin .later').textContent.includes('Bring back')`)
      await toEnd()
      await down('First?')
      await later(0)
      await opened('First?')
    } finally { try { await later(0) } finally { await desk() } }
  }, 20_000)

  // Guards: what is stuck told only by "+1".
  test('something stuck that joins a minimized card opens it, and is named', async () => {
    try {
      await phone()
      await asking('First?')
      await down('First?')
      await make('share?id=birch&to=web-otter')
      await until(`document.querySelector('.pin').dataset.s === 'stuck'`)
      await opened('First?')
      expect(await js(`[...document.querySelectorAll('.pin .others li')].filter(l => l.checkVisibility()).map(l => l.textContent)`)).toEqual([expect.stringContaining('birch crashed')])
    } finally { await make('share?id=birch&to=web-birch'); await desk() }
  }, 20_000)

  // Guards: the focus falling to the page as the button that had it is hidden, and taken from the message box.
  test('scrolling up moves the focus from an answer to Show, and leaves it in the message box', async () => {
    const focus = `(() => { const a = document.activeElement; return [a.localName, a.className, a.getAttribute('aria-label')] })()`
    try {
      await asking('First?')
      await js(`document.querySelector('.pin .card .btn').focus()`)
      await down('First?')
      expect(await js(focus)).toEqual(['button', 'hide', 'Show question'])
      await h.press('Enter', 13)
      await opened('First?')
      expect(await js(focus)).toEqual(['button', 'hide', 'Hide question'])
      await js(`document.querySelector('.send textarea').focus()`)
      await toEnd()
      await down('First?')
      expect((await js(focus))[0]).toBe('textarea')
    } finally { await desk() }
  }, 20_000)
})
