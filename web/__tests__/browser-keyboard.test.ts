// The phone's keyboard in a chat. Chrome has none, so the screen is made short, which is all the page is told of one.
import { expect, test } from 'bun:test'
import { describeBrowser } from './browser-harness.js'

describeBrowser('the page in a browser: a phone\'s keyboard', (h) => {
  const { cdp, js, until, log, click, make, fresh } = h
  const box = `document.querySelector('.send textarea')`
  const typing = `document.activeElement === ${box}`
  const screen = (height: number) => cdp('Emulation.setDeviceMetricsOverride', { width: 390, height, deviceScaleFactor: 1, mobile: true })
  const frames = () => js(`new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => done(1))))`)
  const touch = (type: string, ...at: [number, number][]) => cdp('Input.dispatchTouchEvent', { type, touchPoints: at.map(([x, y]) => ({ x, y })) })
  const tap = async (x: number, y: number) => { await touch('touchStart', [x, y]); await touch('touchEnd'); await Bun.sleep(100) }
  const middle = (selector: string): Promise<[number, number]> => js(`(r => [r.x + r.width / 2, r.y + r.height / 2])(document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect())`)
  const tapOn = async (selector: string) => tap(...await middle(selector))

  /** A phone on `thread`, the box being written in and the keyboard up. */
  async function writing(thread: string, draft = '') {
    await cdp('Emulation.setTouchEmulationEnabled', { enabled: true })
    await screen(780)
    // Focus as a page in front has it, or `:focus` matches nothing in a Chrome with no window.
    await cdp('Emulation.setFocusEmulationEnabled', { enabled: true })
    // No draft from the spec before.
    await js(`Object.keys(localStorage).filter(k => k.includes('reader')).forEach(k => localStorage.removeItem(k))`)
    await make('forget')
    await fresh(`#/s/web-${thread}`)
    await until(`!!${box} && ${log}.getAttribute('aria-busy') === 'false'`)
    await js(`${box}.focus()`)
    if (draft) await cdp('Input.insertText', { text: draft })
    await screen(430)
    await until(`document.documentElement.hasAttribute('data-keyboard')`)
    await frames()
  }
  const desk = async () => {
    await cdp('Emulation.setTouchEmulationEnabled', { enabled: false })
    await cdp('Emulation.setDeviceMetricsOverride', { width: 1100, height: 700, deviceScaleFactor: 1, mobile: false })
  }

  // Guards: a keyboard that only the box can put away, one that goes on a tap meant for something else, and a draft lost with it.
  test('a tap or a drag down on the messages puts the keyboard away, and nothing else there does', async () => {
    try {
      await writing('otter', 'half a thought')
      // Words of a message in the upper part of the chat, and nothing there to press. Asked just before each use: the drags here scroll the
      // chat, by more on one machine than another, and a button or a fold can then be where the words were.
      const find = async (): Promise<[number, number]> => {
        // Until the chat has stopped moving: a drag's scroll can land late, and the words are then not where they were measured.
        await js(`new Promise(done => { const quiet = () => { clearTimeout(timer); timer = setTimeout(() => { ${log}.removeEventListener('scroll', quiet); done(1) }, 300) }; let timer; ${log}.addEventListener('scroll', quiet); quiet() })`)
        // A paragraph that is what a finger would hit, whatever floats over the chat; failing that, say what was there instead.
        const at = await js(`(() => { const view = ${log}.getBoundingClientRect(); const all = [...${log}.querySelectorAll('.m.session .tx p')].map(p => { const r = p.getBoundingClientRect(); return { p, x: r.x + 10, y: r.y + r.height / 2 } }).filter(a => a.y > view.top && a.y < view.bottom); const hit = all.find(a => document.elementFromPoint(a.x, a.y) === a.p); return hit ? [hit.x, hit.y] : all.map(a => Math.round(a.y) + ' ' + document.elementFromPoint(a.x, a.y)?.className).join(', ') })()`)
        expect(at).toBeArray()
        return at
      }
      let words = await find()
      // A link keeps it.
      await js(`const a = Object.assign(document.createElement('a'), { id: 'link', textContent: 'a link', href: location.hash }); a.style.cssText = 'position:fixed;left:40px;top:120px;z-index:3'; ${log}.append(a)`)
      await tapOn('#link')
      expect(await js(typing)).toBe(true)
      // A finger going up, or a little way down, keeps it.
      for (const to of [-100, 30]) {
        await touch('touchStart', [200, words[1] + 60])
        await touch('touchMove', [200, words[1] + 60 + to])
        await touch('touchEnd')
      }
      await Bun.sleep(100)
      expect(await js(typing)).toBe(true)
      words = await find()
      await touch('touchStart', [200, words[1]])
      await touch('touchMove', [200, words[1] + 90])
      expect(await js(typing)).toBe(false)
      await touch('touchEnd')
      await js(`${box}.focus()`)
      words = await find()
      await tap(...words)
      expect(await js(`[${typing}, ${box}.value, !!document.querySelector('.m.timed')]`)).toEqual([false, 'half a thought', false])
    } finally { await desk() }
  }, 30_000)

  // Guards: the question's one line leading nowhere with the keyboard up, and the tap that opens it choosing an answer.
  test('a tap on the question\'s line puts the keyboard away and opens the whole question', async () => {
    try {
      await make(`ask?id=pixel&text=${encodeURIComponent('Ship the board grouping now, or wait for the holder column that the review asked for?')}`)
      await writing('pixel')
      const sent = h.fake.keys.length
      await tapOn('.pin h2')
      expect(await js(`[${typing}, document.querySelector('.pin').classList.contains('full')]`)).toEqual([false, true])
      expect(h.fake.keys.length).toBe(sent)
    } finally { await desk() }
  }, 30_000)

  // Guards: a screen laid out again for every word iOS has about its keyboard, and the newest reply left under it.
  test('takes one update a frame, and a chat at its end stays there as the keyboard opens', async () => {
    try {
      await writing('otter')
      const told = await js(`new Promise(done => { const style = document.documentElement.style, real = style.setProperty; let n = 0; style.setProperty = function (name, value) { if (name === '--_view') n++; real.call(this, name, value) }; for (let i = 0; i < 5; i++) visualViewport.dispatchEvent(new Event('resize')); requestAnimationFrame(() => requestAnimationFrame(() => { style.setProperty = real; done(n) })) })`)
      expect(told).toBe(1)
      await screen(780)
      await js(`${log}.scrollTop = ${log}.scrollHeight`)
      await Bun.sleep(200)
      await screen(430)
      await until(`${log}.scrollHeight - ${log}.scrollTop - ${log}.clientHeight < 2`)
    } finally { await desk() }
  }, 30_000)

  // Guards: a command or a name three layers into the phone's keyboard, a button that closes it, and a `/` that cannot start a command.
  test('offers / and @ a tap away while writing on a phone, and not on a desk', async () => {
    const shown = `[...document.querySelectorAll('.qk')].filter(b => b.checkVisibility()).map(b => b.textContent).join('')`
    try {
      await writing('otter')
      expect(await js(shown)).toBe('/@')
      await tapOn('.qk[aria-label="Commands"]')
      expect(await js(`[${box}.value, ${typing}, !!document.querySelector('.suggest'), ${shown}]`)).toEqual(['/', true, true, '@'])
      await js(`${box}.select()`)
      await cdp('Input.insertText', { text: 'ask' })
      await tapOn('.qk[aria-label="Name a session"]')
      expect(await js(`[${box}.value, ${typing}]`)).toEqual(['ask @', true])
      await js(`${box}.blur()`)
      expect(await js(shown)).toBe('')
    } finally { await desk() }
    await fresh('#/s/web-otter')
    await until(`!!${box}`)
    await js(`${box}.focus()`)
    expect(await js(shown)).toBe('')
  }, 30_000)
})
