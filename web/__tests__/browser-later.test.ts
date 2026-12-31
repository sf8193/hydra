import { expect, test } from 'bun:test'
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
    return { val, ms: Date.parse(val), weekday: d.toLocaleString([], { weekday: 'short' }) }
  })()`) as Promise<{ val: string; ms: number; weekday: string }>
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
      inpInside: ir.left >= 0 && ir.right <= 390 && ir.width >= 180,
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
    await click('.remind .btn', 'Later')
    await until(`!!document.querySelector('.remind .btn') && document.querySelector('.remind').textContent.includes('Pick time…')`)
    await click('.remind .btn', 'Pick time…')
    await until(`document.activeElement === document.querySelector('.later-at')`)
    await click('.remind .btn', 'Cancel')
    await until(`!document.querySelector('.later-at')`)
    expect(await js(`quiets`)).toEqual([])

    // Escape from choices and from picking closes without posting.
    await click('.remind .btn', 'Later')
    await until(`document.activeElement?.textContent === 'In 2 hours'`)
    await press('Escape', 27)
    await until(`!document.querySelector('.remind').textContent.includes('Pick time…')`)
    await click('.remind .btn', 'Later')
    await until(`document.querySelector('.remind').textContent.includes('Pick time…')`)
    await click('.remind .btn', 'Pick time…')
    await until(`document.activeElement === document.querySelector('.later-at')`)
    await press('Escape', 27)
    await until(`!document.querySelector('.later-at')`)
    expect(await js(`quiets`)).toEqual([])

    // Past time and >7d ahead disable Set and ignore Enter.
    await click('.remind .btn', 'Later')
    await until(`document.querySelector('.remind').textContent.includes('Pick time…')`)
    await click('.remind .btn', 'Pick time…')
    await until(`!!document.querySelector('.later-at')`)
    await setPickerAt(-60 * 60_000)
    await until(`document.querySelector('.later .btn.pri').disabled`)
    await press('Enter', 13)
    await frames(2)
    await setPickerAt(LATER_MAX_MS + 60 * 60_000)
    await until(`document.querySelector('.later .btn.pri').disabled`)
    await press('Enter', 13)
    await frames(2)
    expect(await js(`quiets`)).toEqual([])

    // Valid time 2 days ahead posts exact timestamp and shows weekday in "Later, back ...".
    const target = await setPickerAt(2 * 24 * 3600_000)
    await until(`!document.querySelector('.later .btn.pri').disabled`)
    await click('.remind .btn', 'Set')
    await until(`document.querySelector('.remind li')?.dataset.s === 'later'`)
    const sent = await js(`quiets`)
    expect(sent).toEqual([{ kind: 'later', thread: 'web-pixel', asks: ['Review custom snooze'], until: target.ms }])
    const backText = await js(`document.querySelector('.remind li').textContent`) as string
    expect(backText).toContain('Later, back')
    expect(backText).toContain(target.weekday)
    await make('answered?id=pixel')
  }, 20_000)

  // Guards: picker overflowing a 390px phone or crushing touch targets in .remind, .pin, or #/turn, or Escape leaving #/turn.
  test('fits cleanly at 390px in remind, pin, and turn with 44px targets and safe Escape', async () => {
    await cdp('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true })
    try {
      // 1. .remind
      await make('answered?id=pixel')
      await make('ask?id=pixel&text=Phone+remind+with+a+longer+title+to+wrap')
      await fresh('#/s/web-pixel')
      await until(`!!document.querySelector('.remind')`)
      await click('.remind .btn', 'Later')
      await until(`document.querySelector('.remind').textContent.includes('Pick time…')`)
      await click('.remind .btn', 'Pick time…')
      await until(`!!document.querySelector('.later-at')`)
      expect(await phoneFits('.remind')).toEqual({
        overflow: false, inpTall: true, inpInside: true, btnsTall: true, btnsInside: true, btnLabels: ['Set', 'Cancel'],
      })

      // 2. .pin (decision card)
      await make('answered?id=pixel')
      await make('ask?id=pixel&text=Pick+an+option+now&card')
      await until(`!!document.querySelector('.pin .card')`)
      await click('.pin .btn', 'Later')
      await until(`document.querySelector('.pin').textContent.includes('Pick time…')`)
      expect(await js(`(() => { const b = [...document.querySelectorAll('.pin .later .btn')]; return { overflow: document.querySelector('.pin').scrollWidth > document.querySelector('.pin').clientWidth || document.documentElement.scrollWidth > 390, labels: b.map(x => x.textContent), tall: b.every(x => x.getBoundingClientRect().height >= 44), inside: b.every(x => x.getBoundingClientRect().right <= 390) } })()`))
        .toEqual({ overflow: false, labels: ['In 2 hours', 'Tomorrow 8:00', 'Pick time…'], tall: true, inside: true })
      await click('.pin .btn', 'Pick time…')
      await until(`!!document.querySelector('.pin .later-at')`)
      expect(await phoneFits('.pin')).toEqual({
        overflow: false, inpTall: true, inpInside: true, btnsTall: true, btnsInside: true, btnLabels: ['Set', 'Cancel'],
      })

      // 3. #/turn (.rest) — since=-999 puts pixel ahead of the fake server's birch crash item.
      await make('answered?id=pixel')
      await make('ask?id=pixel&text=Review+custom+snooze+on+turn&since=-999')
      await fresh('#/turn')
      await until(`!!document.querySelector('.turn .rest .btn')`)
      await click('.turn .rest .btn', 'Later')
      await until(`document.querySelector('.turn .rest').textContent.includes('Pick time…')`)
      expect(await js(`getComputedStyle(document.querySelector('.turn .tochat')).display`)).toBe('none')
      await click('.turn .rest .btn', 'Pick time…')
      await until(`!!document.querySelector('.turn .later-at')`)
      expect(await js(`getComputedStyle(document.querySelector('.turn .tochat')).display`)).toBe('none')
      expect(await phoneFits('.turn .rest')).toEqual({
        overflow: false, inpTall: true, inpInside: true, btnsTall: true, btnsInside: true, btnLabels: ['Set', 'Cancel'],
      })
      // Letter shortcuts on #/turn do not steal focus or leave while in the input.
      await until(`document.activeElement === document.querySelector('.turn .later-at')`)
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
