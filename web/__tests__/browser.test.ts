// The page in a real browser against the fake server: what main.tsx and chat.tsx do, which no unit test reaches.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { startFake } from '../../scripts/web-fake.js'

const chrome = [process.env.CHROME, '/usr/bin/google-chrome', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'].find(p => p && existsSync(p))
// CI's runner has Chrome, so there its absence is a failure; a machine without it skips.
if (!chrome && process.env.CI) throw new Error('no Chrome found: set CHROME')

describe.skipIf(!chrome)('the page in a browser', () => {
  const profile = mkdtempSync(join(tmpdir(), 'hydra-page-'))
  let fake: Awaited<ReturnType<typeof startFake>>
  let browser: Bun.Subprocess<'ignore', 'ignore', 'pipe'>
  let socket: WebSocket
  let calls = 0
  const waiting = new Map<number, (result: any) => void>()
  const thrown: string[] = []
  const cdp = (method: string, params: object = {}) => new Promise<any>(done => { waiting.set(++calls, done); socket.send(JSON.stringify({ id: calls, method, params })) })
  const js = async (expression: string) => (await cdp('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })).result?.value
  /** Waits for the page to reach a state; the failure names it. */
  const until = async (expression: string) => {
    for (let waited = 0; waited < 8000; waited += 50) { if (await js(expression)) return; await Bun.sleep(50) }
    throw new Error(`never true: ${expression}`)
  }
  const log = `document.querySelector('.msgs')`
  const mine = (text: string) => `[...document.querySelectorAll('.m.mine')].filter(e => e.textContent.includes(${JSON.stringify(text)})).length`
  const send = async (text: string) => {
    await js(`document.querySelector('textarea').focus()`)
    await cdp('Input.insertText', { text })
    const enter = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 }
    await cdp('Input.dispatchKeyEvent', { type: 'keyDown', text: '\r', ...enter })
    await cdp('Input.dispatchKeyEvent', { type: 'keyUp', ...enter })
  }
  const click = (selector: string, text = '') => js(`[...document.querySelectorAll(${JSON.stringify(selector)})].find(e => e.textContent.includes(${JSON.stringify(text)})).focus(); [...document.querySelectorAll(${JSON.stringify(selector)})].find(e => e.textContent.includes(${JSON.stringify(text)})).click()`)
  const press = async (key: string, code: number) => {
    const k = { key, code: key, windowsVirtualKeyCode: code }
    await cdp('Input.dispatchKeyEvent', { type: 'keyDown', ...(key === 'Enter' && { text: '\r' }), ...k })
    await cdp('Input.dispatchKeyEvent', { type: 'keyUp', ...k })
  }
  const say = (text: string) => make(`reply?text=${encodeURIComponent(text)}`)
  const make = (what: string) => fetch(`${fake.url}/_fake/${what}`, { method: 'POST' })
  const open = async () => {
    await cdp('Page.navigate', { url: `${fake.url}/#/s/web-otter` })
    await until(`${log}?.querySelectorAll('.m').length > 10`)
  }

  beforeAll(async () => {
    fake = await startFake(0)
    browser = Bun.spawn([chrome!, '--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`, ...(process.env.CI ? ['--no-sandbox'] : []), 'about:blank'], { stdin: 'ignore', stdout: 'ignore', stderr: 'pipe' })
    // Chrome prints the port it took.
    let said = ''
    for await (const chunk of browser.stderr) { said += new TextDecoder().decode(chunk); if (/DevTools listening on \S+/.test(said)) break }
    const port = /127\.0\.0\.1:(\d+)/.exec(said)![1]
    const pages = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json() as { type: string; webSocketDebuggerUrl: string }[]
    socket = new WebSocket(pages.find(p => p.type === 'page')!.webSocketDebuggerUrl)
    await new Promise(done => { socket.onopen = done })
    socket.onmessage = ({ data }) => {
      const m = JSON.parse(data as string)
      if (m.id) waiting.get(m.id)!(m.result)
      if (m.method === 'Runtime.exceptionThrown') thrown.push(m.params.exceptionDetails.exception?.description)
    }
    await cdp('Runtime.enable')
    // Every load starts with no kept board or chats. A kept one is on screen before hydra has answered, so "loaded" would no longer
    // mean the read is done, which these specs wait on (offline.test.ts has the rules of what is kept).
    await cdp('Page.enable')
    await cdp('Page.addScriptToEvaluateOnNewDocument', { source: `try { localStorage.removeItem('hydra.off.board'); localStorage.removeItem('hydra.off.chats') } catch {}` })
    await cdp('Emulation.setDeviceMetricsOverride', { width: 1100, height: 700, deviceScaleFactor: 1, mobile: false })
    await open()
  }, 30_000)
  afterAll(async () => {
    socket?.close()
    browser?.kill()
    await browser?.exited
    fake?.stop()
    rmSync(profile, { recursive: true, force: true, maxRetries: 3 })
  })

  // Guards: a refused send looking sent, a retry sending twice, or the page forgetting a failed message on reload.
  test('a refused send says so, survives a reload, and is tried again under the same key', async () => {
    await make('fail')
    await send('refused once')
    await until(`${log}.textContent.includes('Not sent: the session could not be reached')`)
    await js(`location.reload()`)
    await until(`${log}?.textContent.includes('Not sent')`)
    await click('.msgs .btn', 'Try again')
    await until(`!${log}.textContent.includes('Not sent') && ${mine('refused once')} === 1`)
    expect(fake.keys).toEqual([fake.keys[0]!, fake.keys[0]!])
    expect(await js(`document.activeElement === ${log}`)).toBe(true)
  }, 20_000)

  // Guards: a message hydra took showing as not sent, or twice, when only the answer was lost.
  test('a send whose answer is lost is settled by the echo under its key', async () => {
    await make('lose')
    await send('answer lost')
    await until(`${mine('answer lost')} === 1 && !${log}.textContent.includes('Sending…')`)
    await Bun.sleep(500)
    expect(await js(`${log}.textContent.includes('Not sent') || ${log}.textContent.includes("Couldn't confirm")`)).toBe(false)
  }, 20_000)

  // Guards: a new message yanking someone who is reading further up.
  test('does not move a reader who scrolled up, and offers the new messages', async () => {
    await js(`${log}.scrollTop = 0`)
    await Bun.sleep(100)
    await make('reply')
    await until(`!!document.querySelector('.newer')`)
    expect(await js(`${log}.scrollTop`)).toBe(0)
    await click('.newer')
    await until(`!document.querySelector('.newer') && ${log}.scrollHeight - ${log}.scrollTop - ${log}.clientHeight < 40`)
  }, 20_000)

  /** Two frames on: a scroll is told to the page with the next one. */
  const drawn = () => js(`new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)))`)

  // Guards: a scroll up in the instant the chat grows being taken for the growth's own, which moves the reader back to the end. The page hears of
  // the scroll a frame late, so the growth can be seen first (a picture's load) or with it.
  test.each([['with the scroll', ''], ['before the scroll', `grown.dispatchEvent(new Event('load'));`]])('does not move a reader who scrolls up as the chat grows, seen %s', async (_, seen) => {
    await js(`${log}.scrollTop = ${log}.scrollHeight`)
    await drawn()
    await js(`(() => { const grown = document.createElement('div'); grown.id = 'grown'; grown.style.height = '60px'; ${log}.append(grown); ${log}.scrollTop = 0; ${seen} })()`)
    await drawn()
    const top = await js(`${log}.scrollTop`)
    await js(`document.querySelector('#grown').remove(); ${log}.scrollTop = ${log}.scrollHeight`)
    expect(top).toBe(0)
  }, 20_000)

  // Guards: the floating box growing in the frame the reader scrolls up (a step appears, a question arrives), which moves them back to the end.
  test('does not move a reader who scrolls up as the floating box grows', async () => {
    await js(`${log}.scrollTop = ${log}.scrollHeight`)
    await Bun.sleep(100)
    // In a frame callback, so the box's new height is seen before the scroll is told.
    await js(`new Promise(done => requestAnimationFrame(() => { const grown = document.createElement('div'); grown.id = 'grown'; grown.style.height = '60px'; grown.style.flex = 'none'; document.querySelector('.dock').append(grown); ${log}.scrollTop -= 300; done() }))`)
    await Bun.sleep(100)
    const below = await js(`${log}.scrollHeight - ${log}.scrollTop - ${log}.clientHeight`)
    await js(`document.querySelector('#grown').remove(); ${log}.scrollTop = ${log}.scrollHeight`)
    expect(below).toBeGreaterThan(200)
  }, 20_000)

  // Guards: the log's own shift taken for a scroll up, which leaves a reader who was at the end above it: text reflowing at a new width, or
  // something above the screen going as a message comes (an old status, a deleted message).
  const fromEnd = `${log}.scrollHeight - ${log}.scrollTop - ${log}.clientHeight`
  test('keeps a reader at the end when a phone is turned', async () => {
    const size = async (width: number, height: number) => { await cdp('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false }); await until(`innerWidth === ${width}`); await drawn() }
    await size(390, 780)
    await js(`${log}.scrollTop = ${log}.scrollHeight`)
    await drawn()
    await size(780, 390)
    const left = await js(fromEnd)
    await size(1100, 700)
    await js(`${log}.scrollTop = ${log}.scrollHeight`)
    await drawn()
    expect(left).toBeLessThan(2)
  }, 20_000)
  test('keeps a reader at the end when something above goes as a message comes', async () => {
    const block = (id: string, height: number) => `const ${id} = document.createElement('div'); ${id}.id = '${id}'; ${id}.style.cssText = 'flex:none;height:${height}px';`
    await js(`(() => { ${block('above', 100)} ${block('long', 2000)} ${log}.prepend(above, long); ${log}.scrollTop = ${log}.scrollHeight })()`)
    await drawn()
    await js(`(() => { ${block('below', 122)} document.querySelector('#above').remove(); ${log}.append(below); below.dispatchEvent(new Event('load')) })()`)
    await drawn()
    const left = await js(fromEnd)
    await js(`document.querySelector('#below').remove(); document.querySelector('#long').remove(); ${log}.scrollTop = ${log}.scrollHeight`)
    expect(left).toBeLessThan(2)
  }, 20_000)

  // Guards: the browser's own move up, as the log gets taller, taken for a scroll up when a message is drawn before the page has looked.
  test('keeps a reader at the end when the log gets taller as a message comes', async () => {
    await js(`${log}.scrollTop = ${log}.scrollHeight`)
    await drawn()
    // The height is read between the two, so the browser has moved the log before it grows.
    await js(`(() => { const el = ${log}; el.style.marginTop = '-100px'; void el.scrollTop; const came = document.createElement('div'); came.id = 'came'; came.style.cssText = 'flex:none;height:120px'; el.append(came); came.dispatchEvent(new Event('load')) })()`)
    await drawn()
    const left = await js(fromEnd)
    await js(`document.querySelector('#came').remove(); ${log}.style.marginTop = ''; ${log}.scrollTop = ${log}.scrollHeight`)
    expect(left).toBeLessThan(2)
  }, 20_000)

  // Guards: what arrived while the stream was down never showing.
  test('says when the connection is lost, and catches up when it is back', async () => {
    await make('drop')
    await until(`document.querySelector('.lost').textContent.includes('Offline, as of')`)
    await until(`document.querySelector('.lost').textContent === '' && ${log}.textContent.includes('while you were disconnected')`)
  }, 20_000)

  // Guards: a start whose answer is lost starting a second session when tried again.
  test('tries a start again under the same key', async () => {
    await click('.tab .t', 'Home')
    await until(`!!document.querySelector('input.box')`)
    await make('lose')
    const enter = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 }
    const press = async () => { await cdp('Input.dispatchKeyEvent', { type: 'keyDown', text: '\r', ...enter }); await cdp('Input.dispatchKeyEvent', { type: 'keyUp', ...enter }) }
    await js(`document.querySelector('input.box').focus()`)
    await cdp('Input.insertText', { text: 'count the ducks' })
    fake.keys.length = 0
    await press()
    await until(`document.querySelector('.home [role=alert]')?.textContent.includes("Couldn't confirm")`)
    await press()
    await until(`document.querySelector('.bar h1')?.textContent.endsWith('count the ducks')`)
    expect(fake.keys).toEqual([fake.keys[0]!, fake.keys[0]!])
  }, 20_000)

  // Guards: a ring around the whole chat for someone who clicked into it, or none for someone at the keyboard.
  test('marks the focused messages for a keyboard only', async () => {
    const ring = `getComputedStyle(${log}).boxShadow !== 'none' || getComputedStyle(${log}).outlineStyle !== 'none'`
    const point = { x: 5, y: 300, button: 'left', clickCount: 1 }
    await cdp('Input.dispatchMouseEvent', { type: 'mousePressed', ...point })
    await cdp('Input.dispatchMouseEvent', { type: 'mouseReleased', ...point })
    await js(`${log}.blur(); ${log}.focus()`)
    expect(await js(ring)).toBe(false)
    const tab = { key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 }
    await cdp('Input.dispatchKeyEvent', { type: 'keyDown', ...tab })
    await cdp('Input.dispatchKeyEvent', { type: 'keyUp', ...tab })
    await js(`${log}.focus()`)
    expect(await js(ring)).toBe(true)
  }, 20_000)

  // Guards: the box not finding a session because its parent is folded, and a send too long reading as maybe sent.
  test('searches under folded parents, and says a send past the limit was refused', async () => {
    await click('.tab .t', 'Home')
    await until(`!!document.querySelector('[aria-label="Hide sessions under lead"]')`)
    await js(`document.querySelector('[aria-label="Hide sessions under lead"]').click(); document.querySelector('input.box').focus()`)
    await cdp('Input.insertText', { text: 'maple' })
    await until(`[...document.querySelectorAll('.list .nm b')].some(b => b.textContent === 'maple')`)
    await open()
    // The chat takes focus just after it draws; type once it has.
    await until(`document.activeElement === ${log}`)
    await make('toolong')
    await send('far too long')
    await until(`${log}.textContent.includes('Not sent: it is too long')`)
  }, 20_000)

  // Guards: a crashed session's question being a dead end.
  test('opens the chat of a need that has no session row', async () => {
    await click('.tab .t', 'Home')
    await until(`!!document.querySelector('.list')`)
    await click('button.open', 'birch crashed')
    await until(`location.hash === '#/s/web-birch' && document.querySelector('h1')?.textContent === 'session ended'`)
    // Hydra's line about the crash is no question: held for a signal, the words must still go once the session is back.
    await until(`document.activeElement?.className === 'msgs'`)   // where opening a chat leaves the keyboard
    await send('go on')
    await until(`document.querySelector('.msgs').textContent.includes('go on')`)
    expect(fake.writtenTo.at(-1)).toEqual({ session: { crashed: 'birch' }, asks: [] })
  }, 20_000)

  // Guards: a row's question that cannot be read in full or answered where it is, and a restart that says nothing.
  test('answers and restarts from a row\'s fold-out', async () => {
    await click('.tab .t', 'Home')
    await until(`!!document.querySelector('.list')`)
    // An earlier test folded it.
    await js(`document.querySelector('[aria-label="Show sessions under lead"]')?.click()`)
    await until(`!!document.querySelector('[aria-label="Show details for otter"]')`)
    await js(`document.querySelector('[aria-label="Show details for otter"]').click()`)
    await until(`document.querySelector('.peek')?.textContent.includes('Merge PR 212?')`)
    await js(`document.querySelector('.peek input').focus()`)
    await cdp('Input.insertText', { text: 'yes, merge it' })
    await press('Enter', 13)
    await until(`document.querySelector('.peek').textContent.includes('Sent: yes, merge it')`)

    await js(`document.querySelector('[aria-label="Show details for sparrow"]').click()`)
    fake.fixed.length = 0
    await make('fail')
    await click('.peek .btn', 'Unstick')
    await until(`document.querySelector('.peek').textContent.includes('it moved on before the restart')`)
    await js(`document.querySelector('[aria-label="Show details for birch"]').click()`)
    await click('.peek .btn', 'Restart')
    await until(`document.querySelector('.peek').textContent.includes('Restarting')`)
    // A board read while it starts must not take the word away: the answer does.
    await make('reread?thread=web-otter')
    await fetch(`${fake.url}/_fake/board`, { method: 'POST' })
    await Bun.sleep(150)
    expect(await js(`document.querySelector('.peek').textContent.includes('Restarting')`)).toBe(true)
    await until(`!document.querySelector('.peek').textContent.includes('Restarting')`)
    expect(fake.fixed).toEqual(['sparrow login_required', 'birch crashed'])
  }, 20_000)

  // Guards: an ended session that cannot be found, or written to without knowing that brings it back.
  test('finds an ended session, opens its chat and says what writing does', async () => {
    await click('.tab .t', 'Home')
    await until(`!!document.querySelector('input.box')`)
    await js(`document.querySelector('input.box').focus()`)
    await cdp('Input.insertText', { text: 'setup docs' })
    await until(`!!document.querySelector('[aria-label="Ended sessions"]')`)
    expect(await js(`document.querySelector('.list').textContent.includes('birch')`)).toBe(false)
    await click('[aria-label="Ended sessions"] button.open', 'cedar')
    await until(`location.hash === '#/s/web-cedar' && document.querySelector('.chat')?.textContent.includes('Writing here brings it back') && document.querySelector('h1').textContent === 'Refresh the setup docs' && document.querySelector('.kin').textContent === 'cedar'`)
  }, 20_000)

  // Guards: a question missing from a phone's question screen, or the screen not reachable from the number.
  test('asks a phone one question at a time', async () => {
    await cdp('Emulation.setDeviceMetricsOverride', { width: 390, height: 780, deviceScaleFactor: 1, mobile: true })
    await js(`location.hash = '#/home'`)
    await until(`getComputedStyle(document.querySelector('.toturn')).display !== 'none'`)
    const badge = await js(`document.querySelector('.toturn').textContent`)
    await js(`document.querySelector('.toturn').click()`)
    await until(`document.querySelector('.turn h1')?.textContent === '${badge} need you'`)
    const seen: string[] = []
    while (await js(`!!document.querySelector('.qa')`)) {
      seen.push(await js(`document.querySelector('.qa .who span:nth-child(2)').textContent`))
      await click('.rest button', 'Skip for now')
      await Bun.sleep(50)
    }
    expect(seen.length).toBe(Number(badge))
    expect(new Set(seen)).toEqual(new Set(['birch', 'otter', 'sparrow']))
    await until(`document.querySelector('.clear h2').textContent === 'You skipped ${badge}'`)
    await cdp('Emulation.setDeviceMetricsOverride', { width: 1100, height: 700, deviceScaleFactor: 1, mobile: false })
  }, 20_000)

  // Guards: "Nothing needs you" said before the board has been read, and a reply box on a row whose chat is another's.
  test('claims nothing before the board is read, and offers no reply where it would go elsewhere', async () => {
    await make('slowboard')
    await cdp('Page.navigate', { url: `${fake.url}/?fresh#/turn` })
    await until(`!!document.querySelector('.turn')`)
    expect(await js(`document.querySelector('.turn').textContent.includes('Nothing needs you')`)).toBe(false)
    await until(`!!document.querySelector('.qa')`)
    await js(`location.hash = '#/home'`)
    await until(`!!document.querySelector('[aria-label="Show details for maple"]')`)
    await js(`document.querySelector('[aria-label="Show details for maple"]').click()`)
    await until(`!!document.querySelector('.peek')`)
    expect(await js(`!!document.querySelector('.peek input')`)).toBe(false)
  }, 20_000)

  const show = (name: string) => js(`document.querySelector('[aria-label="Show details for ${name}"]')?.click()`)
  const type = async (selector: string, text: string) => {
    await js(`(() => { const i = document.querySelector(${JSON.stringify(selector)}); i.focus(); i.select() })()`)
    await cdp('Input.insertText', { text })
  }
  const fresh = async (hash: string) => {
    await js(`sessionStorage.clear(); ['hydra.outbox', 'hydra.off.board', 'hydra.off.chats'].forEach(k => localStorage.removeItem(k))`)
    await cdp('Page.navigate', { url: `${fake.url}/?${Math.random()}${hash}` })
  }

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
    await make('ask?id=sparrow&text=waiting+longest&since=-5')
    await make('ask?id=sparrow&text=and+another&since=-4')
    await Bun.sleep(300)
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
    await type('input.box', 'setup d')
    await Bun.sleep(400)
    await type('input.box', 'zzz')
    await until(`document.querySelector('.home').textContent.includes('No session matches')`)
    await Bun.sleep(700)
    expect(await js(`!!document.querySelector('[aria-label="Ended sessions"]')`)).toBe(false)
    await type('input.box', 'slow')
    await Bun.sleep(350)
    expect(await js(`document.querySelector('.home').textContent.includes('No session matches')`)).toBe(false)
    await type('input.box', 'broken')
    await until(`document.querySelector('.home [role=alert]')?.textContent.includes('the history could not be read')`)
  }, 20_000)

  // Guards: a word with no break in it, or a long answer, pushing the question or Skip off a phone.
  test('keeps long words and long answers inside a phone screen', async () => {
    await cdp('Emulation.setDeviceMetricsOverride', { width: 390, height: 700, deviceScaleFactor: 1, mobile: true })
    await make(`ask?id=otter&text=${'x'.repeat(300)}&since=-20`)
    await fresh('#/turn')
    await until(`document.querySelector('.qa .who span:nth-child(2)')?.textContent === 'otter'`)
    await type('.turn input', 'word '.repeat(400))
    await press('Enter', 13)
    await until(`!!document.querySelector('.turn .sent')`)
    expect(await js(`document.documentElement.scrollWidth <= 390 && document.querySelector('.qa').scrollWidth <= 390 && document.querySelector('.rest').getBoundingClientRect().bottom <= 700`)).toBe(true)
    await cdp('Emulation.setDeviceMetricsOverride', { width: 1100, height: 700, deviceScaleFactor: 1, mobile: false })
  }, 20_000)

  // Guards: hidden tabs holding every connection the browser has to hydra.
  test('gives the stream up while hidden and takes it again when shown', async () => {
    const hide = (hidden: boolean) => js(`Object.defineProperty(document, 'hidden', { configurable: true, get: () => ${hidden} }); document.dispatchEvent(new Event('visibilitychange'))`)
    const listeners = async (n: number) => { for (let i = 0; i < 100 && fake.listeners() !== n; i++) await Bun.sleep(50); return fake.listeners() }
    await hide(true)
    expect(await listeners(0)).toBe(0)
    await hide(false)
    expect(await listeners(1)).toBe(1)
    expect(thrown).toEqual([])
  }, 20_000)

  const hide = (hidden: boolean) => js(`Object.defineProperty(document, 'hidden', { configurable: true, get: () => ${hidden} }); document.dispatchEvent(new Event('visibilitychange'))`)
  const asked = (what: string) => fake.reads.filter(p => p.endsWith(what)).length
  const panel = `document.querySelector('.work')`
  const term = `document.querySelector('.term pre')`
  const chat = async (name: string) => {
    await js(`location.hash = '#/s/web-${name}'`)
    await until(`document.querySelector('.msgs')?.getAttribute('aria-label') === 'Messages with ${name}'`)
  }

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
    await cdp('Page.enable')
    const { identifier } = await cdp('Page.addScriptToEvaluateOnNewDocument', { source: `{ const real = setTimeout; window.setTimeout = (fn, ms, ...a) => real(fn, ms === 1000 ? 150 : ms, ...a) }` })
    await cdp('Page.navigate', { url: 'about:blank' })
    await open()
    await click('.ptabs button', 'Terminal')
    await until(`!!${term}`)
    const quiet = async () => { await Bun.sleep(120); const n = asked('/screen'); await Bun.sleep(450); return asked('/screen') - n }
    // Counted in the page: the browser itself holds back a second request for one address.
    await js(`window.asks = 0; const real = window.fetch; window.fetch = (url, init) => { if (String(url).endsWith('/screen')) window.asks++; return real(url, init) }`)
    await make('hold')
    await Bun.sleep(350)
    const held = await js(`window.asks`)
    await Bun.sleep(450)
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
    await cdp('Page.removeScriptToEvaluateOnNewDocument', { identifier })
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
    await Bun.sleep(200)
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

  // Guards: hydra's notices showing their Markdown as written.
  test('draws a notice as Markdown', async () => {
    await open()
    expect(await js(`document.querySelector('.msgs .m.quiet .tx b')?.textContent`)).toBe('otter')
  })

  // Guards: a terminal that can't be read for a moment being blanked, called ended, or never asked for again.
  test('keeps the last screen while it cannot be read', async () => {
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

  // Guards: a session stopped by one stray click.
  test('sends a command from the menu, and Stop only once confirmed', async () => {
    await chat('pixel')
    const menu = () => click('[aria-label="Session menu"]')
    const sends = fake.keys.length
    await menu()
    await click('.more button', 'Stop')
    await click('.more button', 'Cancel')
    await click('.more button', 'Stop')
    await press('Escape', 27)
    await Bun.sleep(500)
    expect(fake.keys.length).toBe(sends)
    await menu()
    await click('.more button', 'Stop')
    await click('.more button', 'Yes, stop it')
    await until(`[...document.querySelectorAll('.msgs .m.mine')].at(-1)?.textContent.includes('kill')`)
    await menu()
    await click('.more button', 'Hand off')
    await until(`[...document.querySelectorAll('.msgs .m.mine')].at(-1)?.textContent.includes('handoff')`)
    expect(fake.keys.length).toBe(sends + 2)
  }, 20_000)

  // Guards: "Try again" on a failed Stop stopping whoever holds the chat by then, unasked.
  test('offers no second try of a command that failed', async () => {
    await make('fail')
    await click('[aria-label="Session menu"]')
    await click('.more button', 'Fork')
    await until(`!!document.querySelector('.msgs .failed')`)
    expect(await js(`document.querySelector('.msgs .failed button').textContent`)).toBe('Dismiss')
    await click('.msgs .failed button')
    await until(`!document.querySelector('.msgs .failed')`)
  }, 20_000)

  // Guards: a phone opening on the panel instead of the chat, keeping it over the next chat, or losing the reader's place under it.
  test('starts shut on a phone, and closes on Escape and on another chat', async () => {
    await cdp('Emulation.setDeviceMetricsOverride', { width: 390, height: 700, deviceScaleFactor: 1, mobile: false })
    // A fresh page, as a phone would load it.
    await cdp('Page.navigate', { url: 'about:blank' })
    await open()
    expect(await js(`!!${panel}`)).toBe(false)
    // Scrolled in the frame the question is first drawn, the log takes it for its own resizing.
    await until(`!!document.querySelector('.pin')`)
    await Bun.sleep(200)
    await js(`${log}.scrollTop = 0`)
    // The page hears of a scroll a frame later.
    await Bun.sleep(200)
    await click('.ico.flip')
    await until(`!!${panel}`)
    await press('Escape', 27)
    await until(`!${panel}`)
    expect(await js(`${log}.scrollTop`)).toBe(0)
    await click('.ico.flip')
    await chat('pixel')
    await chat('otter')
    expect(await js(`!!${panel}`)).toBe(false)
    // A command's outcome shows in the chat, so the panel over it closes.
    await click('.ico.flip')
    await click('[aria-label="Session menu"]')
    await click('.more button', 'Fork')
    await until(`!${panel}`)
    await cdp('Emulation.setDeviceMetricsOverride', { width: 1100, height: 700, deviceScaleFactor: 1, mobile: false })
    expect(thrown).toEqual([])
  }, 20_000)

  const size = (width: number, mobile = false) => cdp('Emulation.setDeviceMetricsOverride', { width, height: 700, deviceScaleFactor: 1, mobile })
  const wide = (selector: string) => js(`Math.round(document.querySelector('${selector}').getBoundingClientRect().width)`) as Promise<number>
  /** Presses on the line and lets go at `x`, which may be off the window. */
  const dragTo = async (x: number) => {
    const at = await js(`(r => ({ x: r.x, y: r.y + r.height / 2 }))(document.querySelector('.divide').getBoundingClientRect())`)
    const mouse = (type: string, to: number) => cdp('Input.dispatchMouseEvent', { type, x: to, y: at.y, button: 'left', buttons: 1, clickCount: 1 })
    await mouse('mousePressed', at.x)
    // In steps, as a hand moves: one jump selects nothing even where a drag would.
    for (let i = 1; i <= 8; i++) await mouse('mouseMoved', at.x + (x - at.x) * i / 8)
    await mouse('mouseReleased', x)
  }
  const reopen = async (width: number) => {
    await size(width)
    await cdp('Page.navigate', { url: 'about:blank' })
    await open()
    await until(`!!${panel}`)
  }

  // Guards: a drag that moves one side only, selects the chat's words, or is forgotten on reload. The reflow check needs the chat's
  // long history, which the specs above send.
  test('dragging the line sizes both sides and is remembered; a double click and the keys work too', async () => {
    await reopen(1400)
    const design = await wide('.work'), chat0 = await wide('.chat')
    await dragTo(700)
    expect(await wide('.work')).toBe(700)
    expect(await wide('.chat')).toBeLessThan(chat0)
    expect(await js(`String(getSelection())`)).toBe('')
    // A chat at its newest message stays there as it narrows.
    await until(`${log}.scrollHeight - ${log}.scrollTop - ${log}.clientHeight < 40`)
    await js(`location.reload()`)
    await until(`!!document.querySelector('.work') && !!document.querySelector('.divide')`)
    expect(await wide('.work')).toBe(700)
    await js(`document.querySelector('.divide').focus()`)
    await press('ArrowLeft', 37)
    await until(`document.querySelector('.divide').getAttribute('aria-valuenow') === '724'`)
    await press('ArrowRight', 39)
    await press('ArrowRight', 39)
    await until(`document.querySelector('.divide').getAttribute('aria-valuenow') === '676'`)
    await press('Enter', 13)
    await until(`Math.round(${panel}.getBoundingClientRect().width) === ${design}`)
    await dragTo(800)
    for (const type of ['mousePressed', 'mouseReleased', 'mousePressed', 'mouseReleased']) await cdp('Input.dispatchMouseEvent', { type, x: 800, y: 300, button: 'left', clickCount: 2 })
    await until(`Math.round(${panel}.getBoundingClientRect().width) === ${design}`)
  }, 30_000)

  // Guards: a width saved on a big window squeezing either side on a small one, or the small one overwriting it.
  test('holds both sides to their smallest when the window shrinks, keeping what was saved', async () => {
    await reopen(1500)
    await dragTo(400)
    const saved = await wide('.work')
    await size(960)
    await until(`document.querySelector('.chat').getBoundingClientRect().width >= 319.5`)
    expect(await wide('.work')).toBeGreaterThanOrEqual(300)
    // Asking for wider where there is no room changes nothing, the saved width included.
    await js(`document.querySelector('.divide').focus()`)
    await press('ArrowLeft', 37)
    await size(1500)
    await until(`Math.round(${panel}.getBoundingClientRect().width) === ${saved}`)
    // Past the panel's smallest but short of closing, it stops there.
    await dragTo(1500 - 250)
    expect(await wide('.work')).toBe(300)
  }, 30_000)

  // Guards: a panel closed by dragging reopening at its smallest, and a line left on a phone.
  test('closes when dragged past the edge, reopens at the last width, and has no line on a phone', async () => {
    await reopen(1400)
    await dragTo(900)
    await dragTo(1600)
    await until(`!${panel}`)
    await click('.ico.flip')
    await until(`!!${panel}`)
    expect(await wide('.work')).toBe(500)
    await size(390, true)
    await cdp('Page.navigate', { url: 'about:blank' })
    await open()
    await click('.ico.flip')
    await until(`!!${panel}`)
    expect([await js(`!!document.querySelector('.divide')`), await wide('.work')]).toEqual([false, 390])
    await js(`localStorage.clear()`)
    await size(1100)
    // The page hears of its new width a frame later. Left open here, the next spec could find this phone's panel still drawn, and lose it.
    await cdp('Page.navigate', { url: 'about:blank' })
  }, 30_000)

  const hit = async (key: string, modifiers = 0) => {
    const k = { key, modifiers, windowsVirtualKeyCode: ({ Enter: 13, Tab: 9, ArrowDown: 40, Escape: 27 } as Record<string, number>)[key] ?? key.toUpperCase().charCodeAt(0) }
    await cdp('Input.dispatchKeyEvent', { type: 'keyDown', ...(key.length === 1 && !modifiers && { text: key }), ...k })
    await cdp('Input.dispatchKeyEvent', { type: 'keyUp', ...k })
  }
  const clickIn = async (selector: string) => {
    const [x, y] = await js(`(r => [r.x + 20, r.y + 20])(document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect())`)
    for (const t of ['mousePressed', 'mouseReleased']) await cdp('Input.dispatchMouseEvent', { type: t, x, y, button: 'left', clickCount: 1 })
  }
  const focused = `document.activeElement === ${term}`
  /** What arrived, characters joined and named keys in brackets. */
  const typed = () => fake.typedKeys.map(k => 'text' in k ? k.text : `<${k.key}>`.repeat(k.times ?? 1)).join('')
  const arrived = async (ms = 400) => { await Bun.sleep(ms); return typed() }
  const waitTyped = async (want: string, quietMs = 200) => {
    for (let w = 0; w < 8000 && typed() !== want; w += 15) await Bun.sleep(15)
    if (quietMs) await Bun.sleep(quietMs)
    return typed()
  }
  const terminal = async (name: string) => {
    await chat(name)
    if (!await js(`!!${panel}`)) await click('.ico.flip')
    await click('.ptabs button', 'Terminal')
    await until(`!!${term}?.textContent`)
    fake.typedKeys.length = 0
  }

  // Guards: keys lost, repeated or reordered, text read as a key name, and the chat box's typing reaching a terminal.
  test('types into the terminal only while it has focus, in order', async () => {
    await open()
    await terminal('otter')
    expect(await js(focused)).toBe(false)
    await hit('z')
    await clickIn('.term pre')
    await until(`${panel}.textContent.includes("Typing into otter's terminal")`)
    expect(await js(`${focused} && String(getSelection()) === ''`)).toBe(true)
    for (const c of 'Enter; C-c') await hit(c)
    await hit('c', 2)
    await hit('d', 2)
    for (const k of ['ArrowDown', 'Enter', 'Escape', 'Tab']) await hit(k)
    expect(await waitTyped('Enter; C-c<Down><Enter><Escape><Tab>')).toBe('Enter; C-c<Down><Enter><Escape><Tab>')
    expect([fake.mostTyping(), new Set(fake.typedKeys.map(k => `${k.thread} ${k.session}`)).size, fake.typedKeys[0]!.session]).toEqual([1, 1, 's-web-otter'])
    expect(fake.typedKeys.length).toBeLessThan(10)
    fake.typedKeys.length = 0
    await hit('Tab', 8)
    expect(await js(focused)).toBe(false)
    await clickIn('.send textarea')
    await hit('q')
    expect(await arrived()).toBe('')
    await js(`document.querySelector('.send textarea').value = ''; document.querySelector('.send textarea').dispatchEvent(new Event('input', { bubbles: true }))`)
    expect(thrown).toEqual([])
  }, 30_000)

  // Guards: a held key falling behind, one request per press, or joining changing the order.
  test('joins the presses of a held key, in order', async () => {
    await terminal('otter')
    await clickIn('.term pre')
    for (const k of ['a', 'ArrowDown', 'ArrowDown', 'ArrowDown', 'Enter', 'ArrowDown', 'b']) await hit(k)
    await waitTyped('a<Down><Down><Down><Enter><Down>b')
    expect(fake.typedKeys.map(k => 'text' in k ? k.text : [k.key, k.times ?? 1])).toEqual(['a', ['Down', 3], ['Enter', 1], ['Down', 1], 'b'])
  }, 20_000)

  // Guards: the click that takes focus also selecting text, and text that can no longer be selected to copy.
  test('selects nothing with the first press, and selects by dragging after', async () => {
    await terminal('otter')
    await js(`document.activeElement.blur(); getSelection().removeAllRanges()`)
    const drag = async () => {
      const [x, y] = await js(`(r => [r.x + 30, r.y + 22])(document.querySelector('.term pre').getBoundingClientRect())`)
      const mouse = (type: string, dx: number) => cdp('Input.dispatchMouseEvent', { type, x: x + dx, y, button: 'left', buttons: 1, clickCount: 1 })
      await mouse('mousePressed', 0)
      await mouse('mouseMoved', 120)
      await mouse('mouseReleased', 120)
      return js(`String(getSelection())`)
    }
    expect(await drag()).toBe('')
    expect(await js(focused)).toBe(true)
    await Bun.sleep(600)   // not a double click
    expect(await drag()).not.toBe('')
  }, 20_000)

  // Guards: half a word going in after its first half was refused, with nothing left on screen to say so.
  test('stops at a failure and says so until a key goes in', async () => {
    await terminal('otter')
    await clickIn('.term pre')
    await make('fail')
    for (const c of 'abc') await hit(c)
    await until(`${panel}.textContent.includes('the session is paused, so nothing was typed')`)
    await hit('d')
    expect(await arrived()).toBe('')
    expect(await js(`${panel}.textContent.includes('nothing was typed')`)).toBe(true)
    await clickIn('.term pre')
    await hit('e')
    expect(await waitTyped('e')).toBe('e')
    expect(await js(`${panel}.textContent.includes('nothing was typed')`)).toBe(false)
  }, 30_000)

  // Guards: a switch of view building a second queue (keys out of order, a failure never told), and an unsure send read as not typed.
  test('keeps one queue for a chat through a switch of view', async () => {
    await terminal('otter')
    await clickIn('.term pre')
    for (const c of 'ab') await hit(c)
    await click('.ptabs button', 'Summary')
    await click('.ptabs button', 'Terminal')
    await until(`!!${term}`)
    await clickIn('.term pre')
    await hit('c')
    expect(await waitTyped('abc')).toBe('abc')
    expect(fake.mostTyping()).toBe(1)
    await make('unsure')
    await hit('d')
    await click('.ptabs button', 'Summary')
    await Bun.sleep(500)
    await click('.ptabs button', 'Terminal')
    await until(`!!${panel}.querySelector('[role=alert]')`)
    expect(await js(`${panel}.querySelector('[role=alert]').textContent`)).toBe('no answer from the terminal: the keys may or may not have gone in')
    await until(`!!${term}`)
    await clickIn('.term pre')
    await hit('e')
    await waitTyped('abce', 0)
    await until(`!${panel}.querySelector('[role=alert]')`)
    expect(await js(`!!${panel}.querySelector('[role=alert]')`)).toBe(false)
  }, 30_000)

  // Guards: a paste going to text selected in the chat, and nothing said.
  test('pastes into the terminal with text selected elsewhere', async () => {
    await terminal('otter')
    await js(`document.activeElement.blur(); getSelection().selectAllChildren(document.querySelector('.msgs .tx'))`)
    await clickIn('.term pre')
    await cdp('Browser.grantPermissions', { permissions: ['clipboardReadWrite', 'clipboardSanitizedWrite'] })
    await js(`navigator.clipboard.writeText('two\\nlines')`)
    await cdp('Input.dispatchKeyEvent', { type: 'keyDown', key: 'v', windowsVirtualKeyCode: 86, modifiers: 4, commands: ['paste'] })
    expect(await waitTyped('two\nlines')).toBe('two\nlines')
    await cdp('Input.dispatchKeyEvent', { type: 'keyDown', key: 'a', windowsVirtualKeyCode: 65, modifiers: 4, commands: ['selectAll'] })
    expect(await js(`${term}.contains(getSelection().anchorNode)`)).toBe(true)
  }, 20_000)

  // Guards: keys carrying over to the session that took this one's place.
  test('drops focus when the session is replaced', async () => {
    await terminal('pixel')
    await make('plain?thread=web-pixel')
    await until(`${term}.textContent.includes('web-pixel')`)
    await clickIn('.term pre')
    expect(await js(focused)).toBe(true)
    await make('handoff?thread=web-pixel')
    await until(`${term}.textContent === 'a fresh session'`)
    await until(`!(${focused})`)
    await hit('x')
    expect(await arrived()).toBe('')
    await clickIn('.term pre')
    await hit('y')
    await waitTyped('y', 200)
    expect(fake.typedKeys.map(k => k.session)).toEqual(['fresh-web-pixel'])
  }, 30_000)

  // Guards: a phone with no way to answer a menu.
  test('gives a phone four keys under the terminal', async () => {
    await cdp('Emulation.setDeviceMetricsOverride', { width: 390, height: 700, deviceScaleFactor: 1, mobile: false })
    await cdp('Page.navigate', { url: 'about:blank' })
    await open()
    await terminal('otter')
    expect(await js(`[...document.querySelectorAll('.keys button')].every(b => b.getBoundingClientRect().bottom <= innerHeight && b.getBoundingClientRect().height >= 44)`)).toBe(true)
    for (const k of ['Down', 'Enter']) await click(`.keys button[aria-label="${k}"]`)
    expect(await waitTyped('<Down><Enter>')).toBe('<Down><Enter>')
    // Refused: a tap at once is dropped, and one a second after the refusal goes in, however recent the last tap.
    fake.typedKeys.length = 0
    await make('fail')
    const tap = () => click('.keys button[aria-label="Down"]')
    await tap()
    await until(`!!${panel}.querySelector('[role=alert]')`)
    await Bun.sleep(500)
    await tap()
    await Bun.sleep(700)
    await tap()
    expect(await waitTyped('<Down>', 400)).toBe('<Down>')
    await cdp('Emulation.setDeviceMetricsOverride', { width: 1100, height: 700, deviceScaleFactor: 1, mobile: false })
  }, 30_000)

  // Guards: a question on Home missing from its chat or outliving it there, a guest's passing for the session's own, or the block pushing the newest message out of sight.
  test('shows above the box what Home says needs the operator, until it is answered', async () => {
    const pin = `[...document.querySelectorAll('.pin h2')].map(h => h.textContent).join('|')`
    const home = async (name: string) => { await js(`location.hash = '#/home'`); await until(`!!document.querySelector('.home')`); return await js(`[...document.querySelectorAll('.item')].find(e => e.querySelector('.nm b')?.textContent === '${name}').querySelector('.need').textContent`) }
    await fresh('#/home')
    await until(`!!document.querySelector('.item')`)
    const first = (await home('otter')).replace('Needs you: ', '').replace(/ \(\+\d+ more\)$/, '')
    expect(first).not.toBe('')
    await chat('otter')
    await until(`${pin}.split('|')[0] === ${JSON.stringify(first)}`)
    await make(`ask?id=otter&text=${'a+long+question+'.repeat(20)}&since=5`)
    await until(`document.querySelector('.pin h2:last-child')?.textContent.startsWith('a long')`)
    // The block shrinks the messages, and a scroll already on its way can land before the page hears of the new size.
    await js(`${log}.style.maxHeight = '200px'; ${log}.dispatchEvent(new Event('scroll'))`)
    await Bun.sleep(300)
    expect(await js(`${log}.scrollHeight - ${log}.scrollTop - ${log}.clientHeight < 2`)).toBe(true)
    await make('guest')
    await js(`location.hash = '#/s/web-quiet'`)
    await until(`${pin}.includes('moth: May I?')`)
    await make('answered?id=otter')
    await chat('otter')
    await until(`!document.querySelector('.pin')`)
    expect(await home('otter')).toBe('')
    await make('ask?id=otter&text=Merge+PR+212?&since=5')   // as the other tests know it
  }, 20_000)

  // Guards: the line missing or misplaced after a reload, shown when nothing is new, or put above a message that came while the chat was on screen.
  test('marks what came since the chat was last on screen', async () => {
    const after = `document.querySelector('.m.new')?.nextElementSibling?.textContent`
    await open()
    await until(`${log}.getAttribute('aria-busy') === 'false'`)
    await make('reply')
    await Bun.sleep(300)
    expect(await js(`!!document.querySelector('.m.new')`)).toBe(false)
    await js(`location.hash = '#/home'`)
    await until(`!!document.querySelector('.home')`)
    await say('First while away')
    await say('Second while away')
    await fresh('#/s/web-otter')
    await until(`${after}?.includes('First while away')`)
    await fresh('#/s/web-otter')
    await until(`${log}?.getAttribute('aria-busy') === 'false'`)
    await Bun.sleep(300)
    expect(await js(`!!document.querySelector('.m.new')`)).toBe(false)
    await hide(true)
    await say('While hidden')
    await hide(false)
    await until(`${after}?.includes('While hidden')`)
    // Kept by the page from before, so what came while it was hidden is only in the read that opening it starts.
    await js(`location.hash = '#/home'`)
    await until(`!!document.querySelector('.home')`)
    await hide(true)
    await say('Missed by the page')
    await hide(false)
    await chat('otter')
    await until(`${after}?.includes('Missed by the page')`)
    // On a phone the panel hides the chat.
    await cdp('Emulation.setDeviceMetricsOverride', { width: 390, height: 780, deviceScaleFactor: 1, mobile: true })
    await until(`document.querySelector('.flip').ariaLabel === 'Open panel'`)
    await click('.flip')
    await until(`document.querySelector('.flip').ariaLabel === 'Close panel'`)
    await say('Behind the panel')
    await Bun.sleep(300)
    await click('.flip')
    await until(`${after}?.includes('Behind the panel')`)
    await click('.flip')
    await until(`document.querySelector('.flip').ariaLabel === 'Close panel'`)
    await click('.flip')
    await until(`document.querySelector('.flip').ariaLabel === 'Open panel'`)
    await Bun.sleep(150)
    expect(await js(after)).toContain('Behind the panel')
    await cdp('Emulation.setDeviceMetricsOverride', { width: 1100, height: 700, deviceScaleFactor: 1, mobile: false })
    // Opened in a background tab, it has not been seen.
    await js(`location.hash = '#/home'`)
    await until(`!!document.querySelector('.home')`)
    await say('Before the tab was looked at')
    await cdp('Page.enable')
    const { identifier } = await cdp('Page.addScriptToEvaluateOnNewDocument', { source: `Object.defineProperty(document, 'hidden', { configurable: true, get: () => true })` })
    await fresh('#/s/web-otter')
    await until(`${log}?.getAttribute('aria-busy') === 'false'`)
    expect(await js('document.hidden')).toBe(true)
    await cdp('Page.removeScriptToEvaluateOnNewDocument', { identifier })
    await hide(false)
    await Bun.sleep(300)
    await until(`${after}?.includes('Before the tab was looked at')`)
  }, 20_000)

  // Guards: an opened line shutting itself at the next read, its text becoming elements, and a running one standing still.
  test('opens a line of work, keeps it open through reads, and ticks while it runs', async () => {
    await cdp('Page.navigate', { url: 'about:blank' })
    await open()
    await make('work?thread=web-otter')
    const line = `document.querySelector('.msgs details')`
    await until(`${line}?.querySelector('summary').textContent === 'Worked for 1 h 35 min'`)
    await js(`${line}.querySelector('summary').click()`)
    await make('work?thread=web-otter&running')
    await until(`${line}.querySelectorAll('li').length === 3`)
    expect(await js(`[${line}.open, ${line}.querySelectorAll('b').length, ${line}.querySelector('li').textContent, ${line}.querySelector('li:last-child').textContent]`)).toEqual([true, 0, 'Read 1 <b>files</b>', 'and 3 more'])
    const before = await js(`${line}.querySelector('summary').textContent`)
    expect(before).toContain('Working for 1 h 35 min')
  }, 20_000)

  // Guards: a working session's line appearing only when its turn ends, and a hidden or idle page reading for ever.
  test('reads a working chat again while it is seen, and no other', async () => {
    const read = (name: string) => fake.reads.filter(p => p === `/api/chats/web-${name}`).length
    // The page's 15 s between reads, as 0.4 s.
    await cdp('Page.enable')
    const { identifier } = await cdp('Page.addScriptToEvaluateOnNewDocument', { source: `{ const real = setInterval; window.setInterval = (fn, ms) => real(fn, ms === 15000 ? 400 : ms) }` })
    await make('ask?id=otter&text=Which+one&since=5')
    await fresh('#/home')
    await until(`!!document.querySelector('.item')`)
    await cdp('Page.removeScriptToEvaluateOnNewDocument', { identifier })
    await chat('pixel')
    await Bun.sleep(150)
    let n = read('pixel')
    await Bun.sleep(650)
    expect(read('pixel')).toBe(n + 1)
    await hide(true)
    n = read('pixel')
    await Bun.sleep(650)
    expect(read('pixel')).toBe(n)
    await hide(false)
    await chat('birch')   // crashed
    await Bun.sleep(150)
    n = read('birch')
    await Bun.sleep(650)
    expect(read('birch')).toBe(n)
  }, 20_000)

  // Guards: a phone with no way to send, or one whose Return sends half a message.
  test('sends from a phone with a button, and Return there is a new line', async () => {
    await cdp('Emulation.setTouchEmulationEnabled', { enabled: true })
    await cdp('Emulation.setDeviceMetricsOverride', { width: 390, height: 780, deviceScaleFactor: 1, mobile: true })
    try {
      await fresh('#/s/web-pixel')
      await until(`!!document.querySelector('.send textarea')`)
      expect(await js(`!!document.querySelector('.send button')`)).toBe(false)
      const before = fake.keys.length
      await type('.send textarea', 'one')
      const enter = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 }
      await cdp('Input.dispatchKeyEvent', { type: 'keyDown', text: '\r', ...enter })
      await cdp('Input.dispatchKeyEvent', { type: 'keyUp', ...enter })
      await cdp('Input.insertText', { text: 'two' })
      await until(`document.querySelector('.send textarea').value === 'one\\ntwo'`)
      expect(fake.keys.length).toBe(before)
      await click('.send button', 'Send')
      await until(`[...document.querySelectorAll('.m.mine')].at(-1)?.textContent.includes('two') && document.querySelector('.send textarea').value === ''`)
      expect(fake.keys.length).toBe(before + 1)
      await js(`location.hash = '#/home'`)
      await until(`!!document.querySelector('.home .box')`)
      await type('.home .box', 'count the geese')
      await click('.home .go button', 'Start')
      await until(`location.hash.startsWith('#/s/')`)
    } finally {
      await cdp('Emulation.setTouchEmulationEnabled', { enabled: false })
      await cdp('Emulation.setDeviceMetricsOverride', { width: 1100, height: 700, deviceScaleFactor: 1, mobile: false })
    }
  }, 20_000)

  // Guards: main's chat looking fine while it is down, with no way there to bring it back.
  test('says in main\'s chat and on Home that main is down, and restarts it from there', async () => {
    await fresh('#/s/web-main')
    await until(`!!document.querySelector('.msgs')`)
    await make('maindown')
    await until(`document.querySelector('.pin[data-s=stuck] h2')?.textContent.startsWith("main isn't running")`)
    await js(`location.hash = '#/home'`)
    await until(`[...document.querySelectorAll('.item .need[data-s=stuck]')].some(e => e.textContent.includes("main isn't running"))`)
    await js(`location.hash = '#/s/web-main'`)
    await until(`!!document.querySelector('.pin')`)
    expect(await js(`document.querySelector('.pin .btn').offsetWidth > 0`)).toBe(true)
    await click('.pin .btn', 'Restart')
    await until(`document.querySelector('.pin')?.textContent.includes('Restarting…')`)
    await until(`!document.querySelector('.pin')`)
    expect(fake.fixed).toContain('main crashed')
  }, 20_000)
  // Guards: a phone's panel listing something other than the desk's sidebar, staying over the chat picked from it, or costing the chat its
  // draft and place; focus lost on Escape; New task not opening the keyboard; and a swipe that blocks a scroll, takes a sideways one, leaves
  // the panel half open, or moves the page behind.
  test('slides the sessions over a phone\'s screen, and leaves the chat as it was', async () => {
    const names = `[...document.querySelectorAll('.side .row:not(.newtask) .sid')].map(e => e.textContent).join()`
    const shown = `getComputedStyle(document.querySelector('.side')).visibility === 'visible'`
    const at = (width: number) => cdp('Emulation.setDeviceMetricsOverride', { width, height: 700, deviceScaleFactor: 1, mobile: false })
    await at(1100)
    await cdp('Page.navigate', { url: 'about:blank' })
    await open()
    await until(`${names}.includes('otter')`)
    const desk = await js(names)
    await at(390)
    await cdp('Page.navigate', { url: 'about:blank' })
    // A chat opened is read twice, once more as the event stream comes up; a scroll made before that lands is taken back to the end.
    const reads = () => fake.reads.filter(p => p === '/api/chats/web-otter').length
    const before = reads()
    await open()
    while (reads() < before + 2) await Bun.sleep(50)
    await until(`${log}.getAttribute('aria-busy') === 'false'`)
    await Bun.sleep(100)
    expect(await js(shown)).toBe(false)
    await type('.send textarea', 'half a thought')
    await js(`${log}.scrollTop = 0`)
    await Bun.sleep(200)
    // The keyboard is up: the screen is short until the panel takes the focus.
    await cdp('Emulation.setDeviceMetricsOverride', { width: 390, height: 420, deviceScaleFactor: 1, mobile: false })
    await Bun.sleep(200)
    await click('.menubtn')
    await until(shown)
    await at(390)
    await until(`document.querySelector('.side').contains(document.activeElement)`)
    expect(await js(`[${names}, document.querySelector('main').inert, document.querySelector('.side').contains(document.activeElement)]`)).toEqual([desk, true, true])
    await press('Escape', 27)
    await until(`!(${shown}) && document.activeElement.classList.contains('menubtn')`)
    expect(await js(`[document.querySelector('.send textarea').value, ${log}.scrollTop, document.activeElement.className]`)).toEqual(['half a thought', 0, 'ico menubtn'])
    await click('.menubtn')
    await until(shown)
    // The box has the focus within the tap itself: nothing is awaited between it and the look.
    expect(await js(`document.querySelector('.newtask').click(); document.activeElement.className`)).toBe('box')
    await click('.menubtn')
    await until(shown)
    await click('.side .row', 'pixel')
    await until(`!(${shown}) && ${log}.getAttribute('aria-label') === 'Messages with pixel'`)
    // A finger from the left edge opens it, one going back shuts it, and one going up or down only scrolls.
    const swipe = async (from: [number, number], to: [number, number]) => {
      await cdp('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: from[0], y: from[1] }] })
      for (let i = 1; i <= 5; i++) await cdp('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: from[0] + (to[0] - from[0]) * i / 5, y: from[1] + (to[1] - from[1]) * i / 5 }] })
      await cdp('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
      await Bun.sleep(400)
    }
    await cdp('Emulation.setTouchEmulationEnabled', { enabled: true })
    await swipe([10, 300], [30, 500])
    await swipe([200, 300], [380, 300])
    expect(await js(shown)).toBe(false)
    await swipe([10, 300], [250, 310])
    expect(await js(shown)).toBe(true)
    await swipe([250, 300], [20, 310])
    expect(await js(shown)).toBe(false)
    // A second finger mid-swipe puts it back.
    const touches = (type: string, ...points: [number, number][]) => cdp('Input.dispatchTouchEvent', { type, touchPoints: points.map(([x, y], id) => ({ x, y, id })) })
    await touches('touchStart', [10, 300])
    await touches('touchMove', [120, 300])
    await touches('touchStart', [120, 300], [200, 400])
    await touches('touchEnd')
    await Bun.sleep(400)
    expect(await js(`[${shown}, document.querySelector('.side').style.transform]`)).toEqual([false, ''])
    // What is touched may leave the page before the finger does.
    await js(`const gone = document.createElement('div'); gone.id = 'gone'; gone.style.cssText = 'position:fixed;left:0;top:250px;width:100px;height:100px;z-index:2'; document.querySelector('.msgs').append(gone)`)
    await touches('touchStart', [10, 300])
    await touches('touchMove', [160, 300])
    await js(`document.querySelector('#gone').remove()`)
    await touches('touchEnd')
    await Bun.sleep(400)
    expect(await js(`[${shown}, document.querySelector('.side').style.transform]`)).toEqual([true, ''])
    await swipe([250, 300], [20, 310])
    // A guest's row leads to the chat already open: nothing changes but the panel, which shuts.
    await make('guest')
    await click('.menubtn')
    await until(`[...document.querySelectorAll('.side .row')].some(e => e.textContent.includes('wasp'))`)
    await click('.side .row', 'wasp')
    await until(`!(${shown})`)
    // Something scrolled sideways keeps a finger from the edge.
    await js(`const tx = document.querySelector('.msgs'); const wide = document.createElement('div'); wide.id = 'wide'; wide.style.cssText = 'position:fixed;left:0;top:200px;width:200px;height:200px;overflow:auto;z-index:2'; wide.innerHTML = '<div style="width:900px;height:200px"></div>'; tx.append(wide); wide.scrollLeft = 300`)
    await swipe([20, 300], [250, 300])
    expect(await js(shown)).toBe(false)
    // A Home scrolled down stays there through a swipe open and shut.
    await cdp('Emulation.setDeviceMetricsOverride', { width: 390, height: 300, deviceScaleFactor: 1, mobile: false })
    await js(`location.hash = '#/home'`)
    await until(`!!document.querySelector('.home')`)
    await js(`scrollTo(0, 150)`)
    const down = await js(`scrollY`)
    expect(down).toBeGreaterThan(0)
    await swipe([10, 150], [250, 150])
    expect(await js(shown)).toBe(true)
    await swipe([250, 150], [20, 150])
    expect(await js(`[${shown}, scrollY]`)).toEqual([false, down])
    await cdp('Emulation.setTouchEmulationEnabled', { enabled: false })
    await js(`sessionStorage.clear()`)
    await at(1100)
    await cdp('Page.navigate', { url: 'about:blank' })
    expect(thrown).toEqual([])
  }, 40_000)

  // Guards: a picture taking its place after it was sent counted as the reader scrolling up, so the answer arrives out of sight.
  test('stays at the end after a picture is sent', async () => {
    const end = `${log}.scrollHeight - ${log}.scrollTop - ${log}.clientHeight < 2 && !document.querySelector('.newer')`
    await fresh('#/s/web-otter')
    await until(`${log}?.querySelectorAll('.m').length > 10`)
    await js(`(async () => { const c = document.createElement('canvas'); c.width = 900; c.height = 300; const d = new DataTransfer()
      d.items.add(new File([await new Promise(r => c.toBlob(r))], 'wide.png')); d.items.add(new File(['a,b'], 'costs.csv'))
      const i = document.querySelector('.clip input'); i.files = d.files; i.dispatchEvent(new Event('change', { bubbles: true })) })()`)
    await until(`document.querySelector('.send .btn')?.disabled === false`)
    await click('.send .btn', 'Send')
    await until(`[...document.querySelectorAll('.m.mine .pic img')].at(-1)?.naturalWidth === 900`)
    await until(end)
    // The scroll that following it made can land once the message has grown.
    await js(`[...document.querySelectorAll('.m')].at(-1).style.paddingBottom = '80px'; ${log}.dispatchEvent(new Event('scroll'))`)
    await make('reply')
    await Bun.sleep(300)
    expect(await js(end)).toBe(true)
  }, 20_000)

  // Guards: a file that finished going up after a look at another chat staying "Attaching…", with Send off; and a file copied in Finder pasting only its name.
  test('sends a file whose upload ended while another chat was open, and one pasted', async () => {
    await fresh('#/s/web-otter')
    await until(`!!document.querySelector('.clip input')`)
    await js(`(() => { const d = new DataTransfer(); d.items.add(new File(['x'], 'slow.txt')); const i = document.querySelector('.clip input'); i.files = d.files; i.dispatchEvent(new Event('change', { bubbles: true })) })()`)
    await chat('pixel')
    await chat('otter')
    await until(`document.querySelector('.held')?.textContent.includes('slow.txt') && document.querySelector('.send .btn')?.disabled === false`)
    const paste = (html: string) => js(`(() => { const d = new DataTransfer(); d.setData('text/plain', 'copied.txt'); ${html} d.items.add(new File(['x'], 'copied.txt')); document.querySelector('textarea').dispatchEvent(new ClipboardEvent('paste', { clipboardData: d, bubbles: true, cancelable: true })) })()`)
    await paste(`d.setData('text/html', '<b>cells</b>');`)
    expect(await js(`document.querySelectorAll('.held .file').length`)).toBe(1)
    await paste('')
    await until(`document.querySelectorAll('.held .file').length === 2`)
  }, 20_000)

  // Guards: a failed upload that can't be tried again, or goes twice or not with the message once it is; and the button on a file that can never fit.
  test('tries a failed upload again, and offers that only where it can help', async () => {
    await fresh('#/s/web-otter')
    await until(`!!document.querySelector('.clip input')`)
    await js(`(() => { window.uploads = 0; const real = fetch; window.fetch = (u, o) => String(u).includes('/files?') && ++uploads === 1 ? Promise.reject(new TypeError('no signal')) : real(u, o)
      const d = new DataTransfer(); d.items.add(new File(['x'], 'again.txt')); d.items.add(new File([new Uint8Array(26 * 1024 * 1024)], 'huge.bin'))
      const i = document.querySelector('.clip input'); i.files = d.files; i.dispatchEvent(new Event('change', { bubbles: true })) })()`)
    const rows = `[...document.querySelectorAll('.held .file')].map(f => [f.querySelector('b').textContent, f.textContent.includes('Try again')])`
    await until(`document.querySelector('.held .btn') !== null`)
    expect(await js(rows)).toEqual([['again.txt', true], ['huge.bin', false]])
    await click('.held .btn', 'Try again')
    await click('.held button[aria-label="Remove huge.bin"]')
    await until(`document.querySelector('.send .btn')?.disabled === false`)
    await click('.send .btn', 'Send')
    await until(`[...document.querySelectorAll('.m.mine a.file')].some(f => f.textContent === 'again.txt')`)
    expect(await js(`uploads`)).toBe(2)
  }, 20_000)

  // Guards: a picture of the chat, dragged by accident and let go over it, attached to the next message.
  test('does not attach a picture of the chat dragged back onto it', async () => {
    await fresh('#/s/web-otter')
    await until(`!!document.querySelector('.clip input')`)
    await make('files')
    await until(`document.querySelector('.pic img')?.naturalWidth > 0`)
    await js(`document.querySelector('.pic img').scrollIntoView({ block: 'center' })`)
    const [x, y] = await js(`(r => [r.x + r.width / 2, r.y + r.height / 2])(document.querySelector('.pic img').getBoundingClientRect())`) as [number, number]
    const mouse = (type: string, dx = 0, dy = 0) => cdp('Input.dispatchMouseEvent', { type, x: x + dx, y: y + dy, button: 'left', buttons: type === 'mouseReleased' ? 0 : 1, clickCount: 1 })
    await mouse('mousePressed')
    for (const d of [10, 30, 60]) await mouse('mouseMoved', d, d)
    await mouse('mouseReleased', 60, 60)
    await Bun.sleep(300)
    expect(await js(`document.querySelectorAll('.held .file').length`)).toBe(0)
  }, 20_000)

  // Guards: a download of a picture that fails saying nothing, as if the tap were lost.
  test('says when a large picture could not be downloaded', async () => {
    await fresh('#/s/web-otter')
    await until(`!!document.querySelector('.clip input')`)
    await make('files')
    await until(`document.querySelector('.pic img')?.naturalWidth > 0`)
    await js(`window.fetch = () => Promise.reject(new TypeError('no signal'))`)
    await click('.pic')
    await click('.large .btn', 'Download')
    await until(`document.querySelector('.large')?.textContent.includes("Didn't work")`)
  }, 20_000)

  // Guards: arrow keys that stop after one picture, the button they were on having been rebuilt under them.
  test('steps through the pictures of a message by the arrow keys', async () => {
    await fresh('#/s/web-otter')
    await until(`!!document.querySelector('.clip input')`)
    await js(`(async () => { const d = new DataTransfer(), c = document.createElement('canvas')
      for (const name of ['a.png', 'b.png']) d.items.add(new File([await new Promise(r => c.toBlob(r))], name))
      const i = document.querySelector('.clip input'); i.files = d.files; i.dispatchEvent(new Event('change', { bubbles: true })) })()`)
    await until(`document.querySelector('.send .btn')?.disabled === false`)
    await click('.send .btn', 'Send')
    await until(`!!document.querySelector('.m.mine [aria-label="Open a.png"]')`)
    await js(`document.querySelector('.m.mine [aria-label="Open a.png"]').click()`)
    await until(`document.querySelector('.large')?.open`)
    await js(`document.querySelector('.large [aria-label="Copy image"]').focus()`)
    const shown = () => js(`document.querySelector('.large img').alt`)
    await press('ArrowRight', 39)
    await until(`document.querySelector('.large img').alt === 'b.png'`)
    await press('ArrowRight', 39)
    await Bun.sleep(100)
    expect(await shown()).toBe('a.png')
  }, 20_000)

  // Guards: a session that needs the operator missing from Needs you, its parent folded or no row holding it.
  test('filters Home to what needs the operator, folded or not', async () => {
    await fresh('#/home')
    await until(`!!document.querySelector('.filters')`)
    await click('[aria-label="Hide sessions under lead"]')
    const names = `[...document.querySelectorAll('.item .nm b')].map(b => b.textContent)`
    await click('.filters button', 'Needs you')
    await until(`!${names}.includes('pixel')`)
    expect(await js(names)).toEqual(expect.arrayContaining(['lead', 'otter', 'sparrow', 'birch']))
    await click('.filters button', 'All')
    await click('[aria-label="Show sessions under lead"]')
  }, 20_000)

  // Guards: Enter in the message box running a command nobody chose, or not sending what only looks like one.
  test('offers commands after a slash, and takes one only once it is chosen', async () => {
    await fresh('#/s/web-otter')
    await until(`!!document.querySelector('.send textarea')`)
    const type = async (words: string) => {
      await js(`(() => { const t = document.querySelector('.send textarea'); t.focus(); t.value = ''; t.dispatchEvent(new Event('input', { bubbles: true })) })()`)
      await cdp('Input.insertText', { text: words })
      await Bun.sleep(100)
    }
    const offered = () => js(`document.querySelectorAll('.suggest button').length`)
    const value = () => js(`document.querySelector('.send textarea').value`)
    // The real review, not the template line that would start one with a colon for its topic.
    await type('/rev')
    expect(await js(`[...document.querySelectorAll('.suggest b')].map(b => b.textContent)`)).toEqual(['review [N] [model:] [+mods] [topic]'])
    await type('/Users/sam')
    expect(await offered()).toBe(0)
    await type('/hand')
    expect(await offered()).toBe(1)
    await press('ArrowDown', 40)
    await press('Enter', 13)
    await until(`document.querySelector('.send textarea').value === 'handoff '`)
    await type('/hand')
    await press('Enter', 13)
    await until(`document.querySelector('.send textarea').value === ''`)
    await until(`[...document.querySelectorAll('.m.mine')].some(m => m.textContent.includes('/hand'))`)
    expect(await value()).toBe('')
  }, 20_000)

  // Guards: a star in the list opening the chat instead, or not coming off again.
  test('stars a session from the list without opening it, and takes the star off', async () => {
    await fresh('#/home')
    const names = `[...document.querySelectorAll('.side .srow .sid')].map(e => e.textContent)`
    await until(`${names}.includes('pixel')`)
    const before = await js(names) as string[]
    const star = '[aria-label="Star pixel: keep at the top"]'
    await click(star)
    await until(`${names}[0] === 'pixel'`)
    expect(await js(`[location.hash, document.activeElement.getAttribute('aria-pressed')]`)).toEqual(['#/home', 'true'])
    await click(star)
    await until(`${names}[0] !== 'pixel'`)
    expect(await js(names)).toEqual(before)
  }, 20_000)

  // Guards: every button on a phone's chat dead until the app is restarted. iOS leaves the page scrolled once its keyboard is gone, and
  // judges taps by that. Chrome has no such keyboard, so the page is made tall and scrolled by hand.
  test('a phone chat puts a page left scrolled back once nothing is typed in, and leaves it while there is', async () => {
    await cdp('Emulation.setDeviceMetricsOverride', { width: 390, height: 780, deviceScaleFactor: 1, mobile: true })
    await fresh('#/s/web-otter')
    await until(`!!document.querySelector('.send textarea')`)
    await js(`document.body.style.minHeight = '2000px'; document.querySelector('.send textarea').focus({ preventScroll: true }); void scrollTo(0, 80)`)
    await Bun.sleep(150)
    expect(await js('scrollY')).toBe(80)
    // A Chrome with no window sends no focusout of its own.
    await js(`(() => { const t = document.querySelector('.send textarea'); t.blur(); t.dispatchEvent(new FocusEvent('focusout', { bubbles: true })) })()`)
    await until('scrollY === 0')
    await cdp('Emulation.setDeviceMetricsOverride', { width: 1100, height: 700, deviceScaleFactor: 1, mobile: false })
  }, 20_000)

  // Guards: ⌘K or ⌘J typed into a session's terminal or left in a draft, and the next that needs the operator being skipped.
  test('switches sessions by ⌘K and ⌘J, with nothing reaching a terminal or a draft', async () => {
    await cdp('Page.navigate', { url: 'about:blank' })
    await open()
    await terminal('otter')
    await clickIn('.term pre')
    const command = async (key: string) => {
      const k = { key, code: `Key${key.toUpperCase()}`, modifiers: process.platform === 'darwin' ? 4 : 2, windowsVirtualKeyCode: key.toUpperCase().charCodeAt(0) }
      await cdp('Input.dispatchKeyEvent', { type: 'keyDown', ...k })
      await cdp('Input.dispatchKeyEvent', { type: 'keyUp', ...k })
    }
    const finder = `document.querySelector('.finder')`
    await command('k')
    await until(`${finder}.open`)
    await cdp('Input.insertText', { text: 'group the board' })
    await until(`${finder}.querySelectorAll('li').length === 1`)
    await press('Enter', 13)
    await until(`${log}.getAttribute('aria-label') === 'Messages with pixel' && !${finder}.open`)
    expect(await arrived()).toBe('')
    await js(`document.querySelector('.send textarea').focus()`)
    await command('k')
    await press('Escape', 27)
    await until(`!${finder}.open`)
    expect(await js(`[document.activeElement.tagName, document.querySelector('.send textarea').value]`)).toEqual(['TEXTAREA', ''])
    // From a chat that needs nothing, the first in Home's order that does; then each in turn and round, a guest's chat once.
    await make('guest')
    await make('ask?id=wasp&text=A+visit&since=3')
    await make('ask?id=pixel&text=Which+one&since=4')
    await until(`[...document.querySelectorAll('.side .row')].some(e => e.textContent.includes('wasp'))`)
    await Bun.sleep(500)
    const seen: string[] = []
    for (let i = 0; i < 6; i++) {
      const was = await js(`location.hash`)
      await command('j')
      await until(`location.hash !== ${JSON.stringify(was)}`)
      // The address changes before the chat is drawn, and the next press goes from what is drawn.
      await Bun.sleep(200)
      seen.push(await js(`location.hash.slice(8)`))
    }
    const round = seen.slice(0, seen.indexOf('otter', 1))
    expect([seen[0], new Set(round).size === round.length, round.length > 2, seen[round.length]]).toEqual(['otter', true, true, 'otter'])
    // The one arrowed to stays picked when a question re-sorts the list under it.
    await command('k')
    await until(`${finder}.open`)
    const picked = `${finder}.querySelector('[aria-selected=true] b').textContent`
    for (let i = 0; i < 3; i++) await press('ArrowDown', 40)
    await Bun.sleep(200)
    const mine = await js(picked)
    await make('ask?id=lead&text=And+me&since=1')
    await until(`[...${finder}.querySelectorAll('li')].find(e => e.querySelector('b').textContent === 'lead').querySelector('.dot')`)
    expect(await js(picked)).toBe(mine)
    await press('Escape', 27)
    // Over a panel that lies on the chat, the box's Escape is not the panel's.
    await cdp('Emulation.setDeviceMetricsOverride', { width: 780, height: 700, deviceScaleFactor: 1, mobile: false })
    await cdp('Page.navigate', { url: 'about:blank' })
    await open()
    await click('.ico.flip')
    await until(`!!${panel}`)
    await command('k')
    await press('Escape', 27)
    await until(`!${finder}.open`)
    expect(await js(`!!${panel}`)).toBe(true)
    await cdp('Emulation.setDeviceMetricsOverride', { width: 1100, height: 700, deviceScaleFactor: 1, mobile: false })
    await cdp('Page.navigate', { url: 'about:blank' })
    await open()
    await until(`/^\\(\\d+\\) hydra$/.test(document.title)`)
  }, 30_000)

  // Guards: a copy that is not the message as it was written.
  test('copies a message as it was written', async () => {
    await cdp('Page.navigate', { url: 'about:blank' })
    await open()
    await js(`window.copied = []; navigator.clipboard.writeText = t => { window.copied.push(t); return Promise.resolve() }`)
    await js(`[...document.querySelectorAll('.msgs .m')].find(e => e.textContent.includes('real clock')).querySelector('.copy').click()`)
    await until(`document.querySelector('.msgs [role=status]')?.parentElement.textContent.includes('Copied') || [...document.querySelectorAll('.msgs .m .vh')].some(e => e.textContent === 'Copied')`)
    expect(await js(`window.copied[0]`)).toStartWith('The test read the **real clock**.')
  }, 20_000)

  // Guards: the tab's number standing still while the tab is in the background, which is when it is read.
  test('keeps the tab\'s number true while it is hidden', async () => {
    await cdp('Page.enable')
    // The page's 20 s between reads, as 0.3 s.
    const { identifier } = await cdp('Page.addScriptToEvaluateOnNewDocument', { source: `{ const real = setInterval; window.setInterval = (fn, ms) => real(fn, ms === 20000 ? 300 : ms) }` })
    await cdp('Page.navigate', { url: 'about:blank' })
    await open()
    await cdp('Page.removeScriptToEvaluateOnNewDocument', { identifier })
    await until(`/^\\(\\d+\\) hydra$/.test(document.title)`)
    const was = await js(`document.title`)
    await hide(true)
    await make('ask?id=unseen&text=Still+there&since=2')
    await until(`document.title !== ${JSON.stringify(was)}`)
    await hide(false)
  }, 20_000)

  // Guards: an answer that was never sent folded away with the status lines, and the step under way not named.
  test('folds a status line, keeps an unsent answer open, and names the step under way', async () => {
    await cdp('Page.navigate', { url: 'about:blank' })
    await open()
    await make('words')
    await until(`[...document.querySelectorAll('.msgs details.folded .gist')].some(e => e.textContent.includes('Left a status'))`)
    expect(await js(`[...document.querySelectorAll('.msgs .m')].find(e => e.textContent.includes('Never sent')).tagName`)).toBe('DIV')
    await make('running')
    await js(`location.hash = '#/s/web-pixel'`)
    await until(`document.querySelector('.doing .step')?.textContent === 'pixel: Ran the relaunch test 50 times'`)
    await cdp('Page.navigate', { url: 'about:blank' })
    await open()
  }, 20_000)

  // Guards: what the floating box covers being taken for seen by the keys, and the box covering the header.
  test('leaves the keys and the header clear of the floating box', async () => {
    await cdp('Page.navigate', { url: 'about:blank' })
    await open()
    // With the question in the box and measured.
    await until(`!!document.querySelector('.dock>.pin') && parseFloat(${log}.style.getPropertyValue('--_dock')) === document.querySelector('.dock').offsetHeight`)
    expect(await js(`(() => {
      const el = ${log}, dock = document.querySelector('.dock'), link = document.createElement('a')
      link.href = '#'; link.textContent = 'under'; link.style.flex = 'none'
      el.append(link)
      el.scrollTop = 0
      el.scrollTop += link.getBoundingClientRect().top - dock.getBoundingClientRect().top - 10
      link.focus()
      const under = link.getBoundingClientRect().bottom - dock.getBoundingClientRect().top
      link.remove()
      el.scrollTop = el.scrollHeight
      return under
    })()`)).toBeLessThanOrEqual(1)
    await cdp('Emulation.setDeviceMetricsOverride', { width: 1100, height: 420, deviceScaleFactor: 1, mobile: false })
    await js(`(() => { const tall = document.createElement('div'); tall.style.cssText = 'height:600px;flex:none'; document.querySelector('.dock>.pin').append(tall) })()`)
    await Bun.sleep(200)
    const fits = await js(`(() => { const chat = document.querySelector('.chat').getBoundingClientRect(); return [document.querySelector('.dock').getBoundingClientRect().top >= chat.top - 1, document.querySelector('.send').getBoundingClientRect().bottom <= chat.bottom + 1] })()`)
    await cdp('Emulation.setDeviceMetricsOverride', { width: 1100, height: 700, deviceScaleFactor: 1, mobile: false })
    await cdp('Page.navigate', { url: 'about:blank' })
    await open()
    expect(fits).toEqual([true, true])
  }, 20_000)

  // Guards: a chat that opens short and then fills keeping its new scrollbar under the box, which did not change size.
  test('leaves the scrollbar clear when a short chat fills', async () => {
    await cdp('Page.navigate', { url: 'about:blank' })
    await open()
    await js(`location.hash = '#/s/web-quiet'`)
    await until(`parseFloat(${log}?.style.getPropertyValue('--_dock')) > 0 && ${log}.getAttribute('aria-label').includes('session')`)
    await Bun.sleep(200)
    await js(`(() => { const tall = document.createElement('div'); tall.id = 'tall'; tall.style.cssText = 'height:2000px;flex:none'; ${log}.append(tall) })()`)
    await Bun.sleep(200)
    const hit = await js(`(() => { const r = ${log}.getBoundingClientRect(); return ${log}.contains(document.elementFromPoint(r.right - 4, r.bottom - 10)) })()`)
    await cdp('Page.navigate', { url: 'about:blank' })
    await open()
    expect(hit).toBe(true)
  }, 20_000)

  // Guards: Interrupt, drawn as small as the words beside it, losing its finger-sized target, taking taps meant for the box or a message,
  // or being pushed off the screen by a long step.
  test('keeps Interrupt on screen, with a 44px target inside its row', async () => {
    await cdp('Page.navigate', { url: 'about:blank' })
    await open()
    await make('running')
    await js(`location.hash = '#/s/web-pixel'`)
    await until(`!!document.querySelector('.interrupt button') && !!document.querySelector('.doing .step')`)
    await Bun.sleep(200)
    expect(await js(`(() => {
      const button = document.querySelector('.interrupt button'), box = document.querySelector('.send textarea')
      document.querySelector('.doing .step').textContent = 'a long step '.repeat(40)
      const r = button.getBoundingClientRect(), x = r.x + r.width / 2, under = box.getBoundingClientRect().top, over = document.querySelector('.doing').getBoundingClientRect().top
      return [document.elementFromPoint(x, r.bottom + 7) === button, document.elementFromPoint(x, r.bottom - 35) === button, document.elementFromPoint(x, under + 1) === button, r.right <= box.closest('.chat').getBoundingClientRect().right, document.elementFromPoint(x, over - 1) === button]
    })()`)).toEqual([true, true, false, true, false])
    await cdp('Page.navigate', { url: 'about:blank' })
    await open()
  }, 20_000)

  // Guards: the newest message hidden under the box that now floats over the chat, and a message's copy button drawn over that box.
  test('keeps the newest message above the floating box', async () => {
    await cdp('Page.navigate', { url: 'about:blank' })
    await open()
    const clear = `(() => { const last = [...document.querySelectorAll('.msgs > .m')].at(-1).getBoundingClientRect(); return last.bottom <= document.querySelector('.dock').getBoundingClientRect().top + 1 })()`
    await until(clear)
    await type('.send textarea', 'one\ntwo\nthree\nfour')
    await Bun.sleep(400)
    expect(await js(`[document.querySelector('.send textarea').offsetHeight > 80, ${clear}]`)).toEqual([true, true])
    await type('.send textarea', '')
    // A button scrolled under the box is behind it: it would otherwise take the tap meant for the box.
    expect(await js(`(() => {
      const button = [...document.querySelectorAll('.msgs > .m .copy')].at(-1), dock = document.querySelector('.dock')
      button.style.pointerEvents = 'auto'
      document.querySelector('.msgs').scrollTop += button.getBoundingClientRect().top - document.querySelector('.send textarea').getBoundingClientRect().top
      const r = button.getBoundingClientRect()
      return [r.top > dock.getBoundingClientRect().top, dock.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2))]
    })()`)).toEqual([true, true])
  }, 20_000)
})
