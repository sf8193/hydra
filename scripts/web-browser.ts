// Shared headless Chrome/CDP helper and screen/viewport table for browser tests and scripts/capture-ui.ts.
import { existsSync, mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

export type CdpResult = Record<string, unknown>

export const UI_VIEWPORTS = [
  { name: 'phone', width: 390, height: 844, deviceScaleFactor: 2, mobile: true },
  { name: 'desktop', width: 1440, height: 900, deviceScaleFactor: 1, mobile: false },
] as const

export const findChrome = () =>
  [process.env.CHROME, '/usr/bin/google-chrome', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'].find(p => p && existsSync(p))

/**
 * Opens a headless Chrome page controlled over CDP.
 * `unpaced`: frames drawn as soon as asked for, not at a screen's rate.
 */
export async function openBrowserPage({ chrome, unpaced = false, onException }: {
  chrome: string
  unpaced?: boolean
  onException?: (message: string) => void
}) {
  const profile = mkdtempSync(join(tmpdir(), 'hydra-page-'))
  // A mouse on every machine: a CI runner has none, and Chrome would tell the page so (a hover card is then never shown).
  const mouse = '--blink-settings=primaryHoverType=2,availableHoverTypes=2,primaryPointerType=4,availablePointerTypes=4'
  const browser = Bun.spawn([chrome, '--headless=new', mouse, ...(unpaced ? ['--disable-frame-rate-limit', '--disable-gpu-vsync'] : []), '--remote-debugging-port=0', `--user-data-dir=${profile}`, ...(process.env.CI ? ['--no-sandbox', '--disable-gpu'] : []), 'about:blank'], { stdin: 'ignore', stdout: 'ignore', stderr: 'pipe' })
  let socket: WebSocket | undefined
  let closedErr: Error | undefined
  const waiting = new Map<number, { resolve: (result: CdpResult) => void; reject: (err: Error) => void }>()
  const rejectPending = (err: Error) => {
    closedErr ??= err
    for (const [id, entry] of waiting) {
      waiting.delete(id)
      entry.reject(closedErr)
    }
  }
  const close = async () => {
    rejectPending(new Error('CDP page closed'))
    socket?.close()
    browser.kill()
    await browser.exited
    rmSync(profile, { recursive: true, force: true, maxRetries: 3 })
  }
  try {
    // Chrome prints the port it took.
    let said = ''
    for await (const chunk of browser.stderr) { said += new TextDecoder().decode(chunk); if (/DevTools listening on \S+/.test(said)) break }
    const port = /127\.0\.0\.1:(\d+)/.exec(said)![1]
    const pages = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json() as { type: string; webSocketDebuggerUrl: string }[]
    socket = new WebSocket(pages.find(p => p.type === 'page')!.webSocketDebuggerUrl)
    await new Promise<void>((resolve, reject) => {
      let opened = false
      socket!.onopen = () => { opened = true; resolve() }
      socket!.onerror = () => {
        const err = new Error('CDP WebSocket error')
        if (!opened) reject(err)
        rejectPending(err)
      }
      socket!.onclose = () => {
        const err = new Error('CDP WebSocket closed')
        if (!opened) reject(err)
        rejectPending(err)
      }
    })
    let calls = 0
    socket.onmessage = ({ data }) => {
      const m = JSON.parse(data as string) as { id?: number; method?: string; result?: CdpResult; error?: { message?: string }; params?: { exceptionDetails?: { exception?: { description?: string }; text?: string } } }
      if (m.id !== undefined) {
        const entry = waiting.get(m.id)
        if (entry) {
          waiting.delete(m.id)
          if (m.error) entry.reject(new Error(m.error.message ?? JSON.stringify(m.error)))
          else entry.resolve(m.result ?? {})
        }
      } else if (m.method === 'Runtime.exceptionThrown' && onException) {
        const d = m.params?.exceptionDetails
        onException(d?.exception?.description ?? d?.text ?? '')
      }
    }
    const cdp = (method: string, params: object = {}): Promise<CdpResult> => {
      if (closedErr) return Promise.reject(closedErr)
      if (socket!.readyState !== WebSocket.OPEN) return Promise.reject(new Error('CDP WebSocket is not open'))
      return new Promise((resolve, reject) => {
        const id = ++calls
        waiting.set(id, { resolve, reject })
        try { socket!.send(JSON.stringify({ id, method, params })) }
        catch (err) { waiting.delete(id); reject(err instanceof Error ? err : new Error(String(err))) }
      })
    }
    const js = async (expression: string): Promise<unknown> => {
      const res = await cdp('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
      return (res.result as { value?: unknown } | undefined)?.value
    }
    const until = async (expression: string, timeoutMs = 8000): Promise<void> => {
      for (let waited = 0; waited < timeoutMs; waited += 50) {
        try { if (await js(expression)) return } catch (err) {
          // A poll landing mid-reload rejects transiently; retry until the new document settles or the socket actually closes.
          if (closedErr || !/Inspected target navigated|Execution context was destroyed/.test(String(err))) throw err
        }
        await Bun.sleep(50)
      }
      throw new Error(`never true: ${expression}`)
    }
    const frames = (n = 2): Promise<unknown> =>
      js(`new Promise(done => { let n = ${n}; const step = () => n-- ? requestAnimationFrame(step) : done(1); step() })`)
    return { cdp, js, until, frames, close }
  } catch (err) {
    await close()
    throw err
  }
}
