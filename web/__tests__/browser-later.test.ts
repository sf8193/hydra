import { expect, test } from 'bun:test'
import { saidAskId } from '../../shared/home-board.js'
import { LATER_MAX_MS } from '../../shared/quiet.js'
import { describeBrowser } from './browser-harness.js'

describeBrowser('Later custom time picker in a browser', (h) => {
  const { cdp, js, until, frames, click, press, make, fresh } = h

  const setPickerAt = (msOffset: number) => js(`(() => {
    const pad = n => String(n).padStart(2, '0')
    const d = new Date(Date.now() + ${msOffset})
    d.setSeconds(0, 0)
    const val = d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + 'T' + pad(d.getHours()) + ':' + pad(d.getMinutes())
    const el = document.querySelector('.later-at')
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, val)
    el.dispatchEvent(new Event('input', { bubbles: true }))
    return { ms: Date.parse(val), weekday: d.toLocaleString([], { weekday: 'short' }) }
  })()`) as Promise<{ ms: number; weekday: string }>
  const openPicker = async (scope: string) => {
    await click(`${scope} .btn`, 'Later')
    await until(`document.querySelector(${JSON.stringify(scope)}).textContent.includes('Pick time…')`)
    await click(`${scope} .btn`, 'Pick time…')
    await until(`document.activeElement === document.querySelector(${JSON.stringify(`${scope} .later-at`)})`)
  }
  const spyQuiet = () => js(`(() => {
    window.quiets = []
    const real = fetch
    window.fetch = (u, o) => {
      if (o?.method === 'POST' && String(u).includes('/api/quiet')) quiets.push(JSON.parse(o.body))
      return real(u, o)
    }
  })()`)
  const phoneFits = (container: string) => js(`(() => {
    const box = document.querySelector(${JSON.stringify(container)})
    const inp = box.querySelector('.later-at')
    const btns = [...box.querySelectorAll('.later .btn')]
    const ir = inp.getBoundingClientRect()
    return {
      overflow: box.scrollWidth > box.clientWidth || document.documentElement.scrollWidth > 390,
      inpTall: ir.height >= 44,
      inpNamed: Math.abs(ir.top + ir.height / 2 - (s => s.top + s.height / 2)(box.querySelector('.snooze').getBoundingClientRect())) < 4,
      paired: new Set(btns.map(b => b.getBoundingClientRect().top)).size === 1,
      inpInside: ir.left >= 0 && ir.right <= 390 && ir.width >= 250,
      btnsTall: btns.every(b => b.getBoundingClientRect().height >= 44),
      btnsInside: btns.every(b => { const r = b.getBoundingClientRect(); return r.left >= 0 && r.right <= 390 }),
      btnLabels: btns.map(b => b.textContent),
    }
  })()`)

  // Guards: custom time picker dropping validation, failing to send POST /api/quiet, or omitting the weekday for another day.
  test('picks a valid custom time, rejects past and >7d times, and closes on Cancel or Escape', async () => {
    await make('answered?id=pixel')
    await make('ask?id=pixel&text=Review+custom+snooze')
    await fresh('#/s/web-pixel')
    await until(`!!document.querySelector('.remind')`)
    await spyQuiet()

    // Cancel from picking closes without posting.
    await openPicker('.remind')
    await click('.remind .btn', 'Cancel')
    await until(`!document.querySelector('.later-at')`)
    expect(await js(`quiets`)).toEqual([])

    // Escape from choices and from picking closes without posting.
    await click('.remind .btn', 'Later')
    await until(`document.activeElement?.textContent === 'In 2 hours'`)
    await press('Escape', 27)
    await until(`!document.querySelector('.remind').textContent.includes('Pick time…')`)
    await openPicker('.remind')
    await press('Escape', 27)
    await until(`!document.querySelector('.later-at')`)
    expect(await js(`quiets`)).toEqual([])

    // Past time and >7d ahead disable Set and ignore Enter.
    await openPicker('.remind')
    await setPickerAt(-60 * 60_000)
    await until(`document.querySelector('.later .btn.pri').disabled`)
    await press('Enter', 13)
    await frames(2)
    await setPickerAt(LATER_MAX_MS + 60 * 60_000)
    await until(`document.querySelector('.later .btn.pri').disabled`)
    await press('Enter', 13)
    await frames(2)
    expect(await js(`quiets`)).toEqual([])

    // Valid time 2 days ahead submits on Enter, posts exact timestamp, and shows weekday in "Later, back ...".
    const target = await setPickerAt(2 * 24 * 3600_000)
    await until(`!document.querySelector('.later .btn.pri').disabled`)
    await js(`document.querySelector('.later-at').focus()`)
    await press('Enter', 13)
    await until(`document.querySelector('.remind li')?.dataset.s === 'later'`)
    const sent = await js(`quiets`)
    expect(sent).toEqual([{ kind: 'snooze', askIds: [saidAskId('pixel', 'Review custom snooze')], until: target.ms }])
    const backText = await js(`document.querySelector('.remind li').textContent`) as string
    expect(backText).toContain('Later, back')
    expect(backText).toContain(target.weekday)

    // External snooze closes Later without stealing focus from the reply box.
    await make('answered?id=pixel')
    await make('ask?id=pixel&text=External+snooze+check')
    await until(`document.querySelector('.remind')?.textContent.includes('External snooze check')`)
    await click('.remind .btn', 'Later')
    await until(`document.activeElement?.textContent === 'In 2 hours'`)
    await js(`document.querySelector('.send textarea').focus()`)
    const ext = await js(`Date.now() + 2 * 3600_000`) as number
    await js(`fetch('/api/quiet', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ kind: 'snooze', askIds: [${JSON.stringify(saidAskId('pixel', 'External snooze check'))}], until: ${ext} }) })`)
    await until(`document.querySelector('.remind li')?.dataset.s === 'later'`)
    expect(await js(`document.activeElement === document.querySelector('.send textarea')`)).toBe(true)

    // Direct Set button click submits a valid custom time.
    await make('answered?id=pixel')
    await make('ask?id=pixel&text=Direct+set+click')
    await until(`document.querySelector('.remind')?.textContent.includes('Direct set click')`)
    await openPicker('.remind')
    const target2 = await setPickerAt(3 * 3600_000)
    await until(`!document.querySelector('.later .btn.pri').disabled`)
    await click('.remind .btn', 'Set')
    await until(`document.querySelector('.remind li')?.dataset.s === 'later'`)
    expect(await js(`quiets.at(-1)`)).toEqual({ kind: 'snooze', askIds: [saidAskId('pixel', 'Direct set click')], until: target2.ms })
    await make('answered?id=pixel')
  }, 20_000)

  // Guards: an item with only its own page drawn with nothing to tap, a put-off reminder's times running into the next reminder's words, and the snooze times read as the answers to a decision.
  test('two reminders are ruled apart, and open snooze times are a named row under their own, at phone and desk width', async () => {
    try {
      for (const width of [390, 1100]) {
        await cdp('Emulation.setDeviceMetricsOverride', { width, height: 844, deviceScaleFactor: 1, mobile: width === 390 })
        await make('answered?id=pixel')
        await make('ask?id=pixel&text=the+first+PR&act=review/pr&move=https://example.com/1')
        await make('ask?id=pixel&text=the+sign-in+model+with+words+too+long+for+a+phone&act=approve/thread&page=https://example.com/page')
        await fresh('#/s/web-pixel')
        await until(`document.querySelectorAll('.remind li').length === 2`)
        await click('.remind li:first-child .btn', 'Later')
        await click('.remind li:first-child .btn', 'In 2 hours')
        await until(`document.querySelector('.remind li').dataset.s === 'later'`)
        await click('.remind li:last-child .btn', 'Later')
        await until(`!!document.querySelector('.remind li:last-child .snooze')`)
        expect(await js(`(() => {
          const [one, two] = document.querySelectorAll('.remind li'), box = e => e.getBoundingClientRect()
          const group = two.querySelector('.later'), times = [...group.querySelectorAll('.btn')], done = [...two.querySelectorAll('.btn')].at(-1)
          return {
            ruled: parseFloat(getComputedStyle(two).borderTopWidth) > 0 && !parseFloat(getComputedStyle(one).borderTopWidth),
            apart: Math.max(...[...one.querySelectorAll('.btn')].map(b => box(b).bottom)) < box(two.querySelector('b')).top,
            named: [group.getAttribute('aria-label'), group.querySelector('.snooze').textContent],
            under: times.every(b => box(b).top >= box(two.querySelector('b')).bottom && box(b).top >= box(done).bottom),
            quieter: times.every(b => getComputedStyle(b).color !== getComputedStyle(done).color),
            opens: two.querySelector('a')?.href,
            fits: document.querySelector('.remind ul').scrollWidth <= document.querySelector('.remind ul').clientWidth && times.every(b => box(b).height >= (innerWidth === 390 ? 44 : 30)),
          }
        })()`)).toEqual({ ruled: true, apart: true, named: ['Snooze: the sign-in model with words too long for a phone', 'Snooze:'], under: true, quieter: true, opens: 'https://example.com/page', fits: true })
      }
    } finally {
      await make('answered?id=pixel')
      await cdp('Emulation.clearDeviceMetricsOverride')
    }
  }, 20_000)

  // Guards: picker overflowing a 390px phone or crushing touch targets in .remind, .pin, or #/turn, or Escape leaving #/turn.
  test('fits cleanly at 390px in remind, pin, and turn with 44px targets and safe Escape', async () => {
    await cdp('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true })
    try {
      // 1. .remind (including [data-keyboard] with picker open on row 2)
      await make('answered?id=pixel')
      await make('ask?id=pixel&text=First+reminder')
      await make('ask?id=pixel&text=Phone+remind+with+a+longer+title+to+wrap')
      await fresh('#/s/web-pixel')
      await until(`document.querySelectorAll('.remind li').length === 2`)
      await openPicker('.remind li:nth-child(2)')
      expect(await phoneFits('.remind li:nth-child(2)')).toEqual({
        overflow: false, inpTall: true, inpNamed: true, paired: true, inpInside: true, btnsTall: true, btnsInside: true, btnLabels: ['Set', 'Cancel'],
      })
      expect(await js(`(() => { document.documentElement.dataset.keyboard = ''; const r = { row1Hidden: document.querySelector('.remind li:nth-child(1)').offsetHeight === 0, inpTall: document.querySelector('.remind li:nth-child(2) .later-at').offsetHeight >= 44, btnsTall: [...document.querySelectorAll('.remind li:nth-child(2) .later .btn')].every(b => b.offsetHeight >= 44) }; delete document.documentElement.dataset.keyboard; return r })()`))
        .toEqual({ row1Hidden: true, inpTall: true, btnsTall: true })

      // 2. .pin (decision card: all 3 choices fit unclipped at 390px across OS font metrics, and [data-keyboard] keeps active picker visible and focused on tap)
      await make('answered?id=pixel')
      await make('ask?id=pixel&text=Pick+an+option+now&card')
      await until(`!!document.querySelector('.pin .card')`)
      await click('.pin .btn', 'Later')
      await until(`document.querySelector('.pin').textContent.includes('Pick time…')`)
      expect(await js(`(() => { const b = [...document.querySelectorAll('.pin .later .btn')]; return { overflow: document.querySelector('.pin').scrollWidth > document.querySelector('.pin').clientWidth || document.documentElement.scrollWidth > 390, labels: b.map(x => x.textContent), unclipped: b.every(x => x.scrollWidth <= x.clientWidth), tall: b.every(x => x.getBoundingClientRect().height >= 44), inside: b.every(x => x.getBoundingClientRect().right <= 390) } })()`))
        .toEqual({ overflow: false, labels: ['In 2 hours', 'Tomorrow 8:00', 'Pick time…'], unclipped: true, tall: true, inside: true })
      await click('.pin .btn', 'Pick time…')
      await until(`document.activeElement === document.querySelector('.pin .later-at')`)
      expect(await phoneFits('.pin')).toEqual({
        overflow: false, inpTall: true, inpNamed: true, paired: true, inpInside: true, btnsTall: true, btnsInside: true, btnLabels: ['Set', 'Cancel'],
      })
      await js(`document.documentElement.dataset.keyboard = ''; document.querySelector('.pin .later-at').click()`)
      await frames(2)
      expect(await js(`(() => { const p = document.querySelector('.pin'); const inp = p.querySelector('.later-at'); const r = { folded: !p.classList.contains('full'), focused: document.activeElement === inp, inpTall: inp.offsetHeight >= 44, btnsTall: [...p.querySelectorAll('.later .btn')].every(b => b.offsetHeight >= 44) }; delete document.documentElement.dataset.keyboard; return r })()`))
        .toEqual({ folded: true, focused: true, inpTall: true, btnsTall: true })

      // 3. Home expanded peek row (.pk .picks) and stale state reset on question change
      await make('answered?id=pixel')
      await make('ask?id=pixel&text=Peek+snooze+check')
      await fresh('#/home')
      const row = `[aria-label$="details for pixel"]`
      await until(`!!document.querySelector('${row}')`)
      await click(row)
      await until(`!!document.querySelector('.pk .later .btn')`)
      await click('.pk .btn', 'Later')
      await until(`document.activeElement?.matches('.pk .snooze~.btn')`)
      expect(await js(`getComputedStyle(document.querySelector('.pk .snooze~.btn')).color !== getComputedStyle(document.querySelector('.pk .done')).color`)).toBe(true)
      await press('Escape', 27)
      await until(`!document.querySelector('.pk .snooze')`)
      await openPicker('.pk')
      expect(await phoneFits('.pk')).toEqual({
        overflow: false, inpTall: true, inpNamed: true, paired: true, inpInside: true, btnsTall: true, btnsInside: true, btnLabels: ['Set', 'Cancel'],
      })
      await make('answered?id=pixel')
      await make('ask?id=pixel&text=New+peek+question')
      await until(`document.querySelector('.pk')?.textContent.includes('New peek question') && !document.querySelector('.pk .later-at')`)

      // 4. #/turn (.rest) — since=-999 puts pixel ahead of the fake server's birch crash item.
      await make('answered?id=pixel')
      await make('ask?id=pixel&text=Review+custom+snooze+on+turn&since=-999')
      await fresh('#/turn')
      await until(`!!document.querySelector('.turn .rest .btn')`)
      await click('.turn .rest .btn', 'Later')
      await until(`document.querySelector('.turn .rest').textContent.includes('Pick time…')`)
      expect(await js(`getComputedStyle(document.querySelector('.turn .tochat')).display`)).toBe('none')
      await click('.turn .rest .btn', 'Pick time…')
      await until(`document.activeElement === document.querySelector('.turn .later-at')`)
      expect(await js(`getComputedStyle(document.querySelector('.turn .tochat')).display`)).toBe('none')
      expect(await phoneFits('.turn .rest')).toEqual({
        overflow: false, inpTall: true, inpNamed: true, paired: true, inpInside: true, btnsTall: true, btnsInside: true, btnLabels: ['Set', 'Cancel'],
      })
      // Letter shortcuts on #/turn do not steal focus or leave while in the input.
      for (const k of ['s', 'd', 'l', 'o']) {
        await cdp('Input.dispatchKeyEvent', { type: 'keyDown', key: k, text: k, windowsVirtualKeyCode: k.toUpperCase().charCodeAt(0) })
        await cdp('Input.dispatchKeyEvent', { type: 'keyUp', key: k, windowsVirtualKeyCode: k.toUpperCase().charCodeAt(0) })
      }
      await frames(2)
      expect(await js(`[location.hash, !!document.querySelector('.turn .later-at')]`)).toEqual(['#/turn', true])
      // Escape closes the picker without leaving #/turn.
      await press('Escape', 27)
      await until(`!document.querySelector('.turn .later-at')`)
      expect(await js(`location.hash`)).toBe('#/turn')
      await make('answered?id=pixel')
    } finally {
      await cdp('Emulation.setDeviceMetricsOverride', { width: 1100, height: 700, deviceScaleFactor: 1, mobile: false })
    }
  }, 20_000)
})
