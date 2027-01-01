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
  test('a card that comes after the reader went up the chat is open', async () => {
    try {
      await make('answered?id=otter')
      await fresh('#/s/web-otter')
      await until(`document.querySelectorAll('.msgs .m').length > 10 && ${log}.getAttribute('aria-busy') === 'false' && !document.querySelector('.pin')`)
      await frames(4)
      await scroll(-200)
      await make('ask?id=otter&text=Ship+it%3F&card')
      await until(`!!document.querySelector('.pin .card')`)
      expect(await js(minimized)).toBe(false)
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
})
