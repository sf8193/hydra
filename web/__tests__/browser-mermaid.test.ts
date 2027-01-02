import { expect, test } from 'bun:test'
import { describeBrowser } from './browser-harness.js'

describeBrowser('Mermaid diagrams in a browser', (h) => {
  const { cdp, js, until, click, fresh, press } = h
  const send = (name: string, body: string, thread: string) => fetch(`${h.fake.url}/_fake/file?thread=${thread}&name=${name}`, { method: 'POST', body })
  const width = (width: number) => cdp('Emulation.setDeviceMetricsOverride', { width, height: 800, deviceScaleFactor: 1, mobile: false })
  const plan = (block: string) => `## The plan\n\n\`\`\`mermaid\n${block}\n\`\`\`\n\nAfter.`
  const FLOW = 'flowchart LR\n  A[Edit]-->B{Checks pass?}\n  B-->|yes| C[Merge]'
  const box = `document.querySelector('.pv .mermaid-box img')`
  const open = async (name: string, body: string, thread: string) => { await width(1920); await send(name, body, thread); await fresh(`#/s/${thread}`) }
  /** Answers every ask for a drawing with `how`, a script, from the next page load. */
  const answering = async (how: string) => {
    const { identifier } = await cdp('Page.addScriptToEvaluateOnNewDocument', { source: `{ const real = window.fetch; window.asks = 0; window.fetch = (u, o) => String(u).endsWith('/api/mermaid') ? (window.asks++, ${how}) : real(u, o) }` })
    return () => cdp('Page.removeScriptToEvaluateOnNewDocument', { identifier })
  }

  // Guards: a diagram left as code, put in the page as markup, its source out of reach, and no way to see a wide one large.
  test('draws a block in a Markdown file, shows its code, and zooms', async () => {
    await open('HANDOFF.md', plan(FLOW), 'web-pixel')
    await until(`!!${box}?.naturalWidth`)
    expect(await js(`[${box}.src.startsWith('blob:'), !!document.querySelector('.pv .mermaid-box svg'), document.querySelector('.pv .cardhead').textContent]`)).toEqual([true, false, 'mermaidCode'])
    await click('.pv .mmt', 'Code')
    await until(`!${box}`)
    expect(await js(`document.querySelector('.pv .card-code pre code').textContent`)).toBe(FLOW)
    await click('.pv .mmt', 'Diagram')
    for (const opener of ['.pv .mermaid-box', '.pv [aria-label="Expand diagram"]']) {
      await until(`!!${box}`)
      await click(opener)
      await until(`!!document.querySelector('dialog.pv[open] .zoom.themed img')?.naturalWidth`)
      await press('Escape', 27)
      await until(`!document.querySelector('dialog.pv')`)
    }
  }, 20_000)

  // Guards: a diagram in the last look's colours after the look changes, by hand or by the device, and blob addresses never let go.
  test('draws it again as the look changes', async () => {
    await cdp('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'light' }] })
    await open('look.md', plan(FLOW), 'web-maple')
    await until(`!!${box}?.naturalWidth`)
    await js(`window.let = []; window.realRevoke = URL.revokeObjectURL; URL.revokeObjectURL = u => { window.let.push(u); return window.realRevoke.call(URL, u) }`)
    /** The colour of its corner, as drawn. */
    const ground = () => js(`(() => { const c = document.createElement('canvas').getContext('2d'); c.drawImage(${box}, 0, 0); return c.getImageData(1, 1, 1, 1).data.join() })()`)
    const seen: string[] = []
    const turn = async (how: () => Promise<unknown>) => {
      const was = await js(`${box}.src`)
      await how()
      await until(`${box} && ${box}.src !== ${JSON.stringify(was)} && window.let.includes(${JSON.stringify(was)})`)
      seen.push(await ground())
    }
    try {
      await turn(() => js(`document.documentElement.dataset.theme = 'dark'`))
      await turn(() => js(`document.documentElement.dataset.theme = 'auto'`))
      await turn(() => cdp('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'dark' }] }))
      expect(seen).toEqual(['17,16,14,255', '246,244,239,255', '17,16,14,255'])
    } finally { await cdp('Emulation.setEmulatedMedia', { features: [] }) }
  }, 20_000)

  // Guards: a broken picture, an error or nothing at all where the source belongs: a bad diagram, an older hydra, no signal, a drawing that is not one.
  test('leaves the source where there is no drawing', async () => {
    const code = `document.querySelector('.pv .card-code pre code')?.textContent`
    for (const [how, block] of [
      [`real(u, o)`, 'flowchart LR\n  A --x B'],
      [`Promise.resolve(Response.json({ error: 'no such path' }, { status: 404 }))`, FLOW],
      [`Promise.reject(new TypeError('Failed to fetch'))`, FLOW],
      [`Promise.resolve(Response.json({ svg: '<svg' }))`, FLOW],
    ] as const) {
      const undo = await answering(how)
      try {
        await open('bad.md', plan(block), 'web-birch')
        await until(`window.asks > 0 && ${code} === ${JSON.stringify(block)}`)
        // Time enough for a drawing to have taken its place.
        await js(`fetch('/api/mermaid', { method: 'POST', headers: { 'content-type': 'application/json' }, body: ${JSON.stringify(JSON.stringify({ source: block, theme: 'light' }))} }).catch(() => {})`)
        await h.frames(3)
        expect([how, await js(`[${code}, document.querySelectorAll('.pv img, .pv .mmt').length]`)]).toEqual([how, [block, 0]])
      } finally { await undo() }
    }
  }, 30_000)

  // Guards: a .mmd file shown as plain text, sent or named, or with no way to its source.
  test('draws a .mmd file, sent or named', async () => {
    await open('flow.mmd', FLOW, 'web-sparrow')
    await until(`!!document.querySelector('.pv .zoom.themed img')?.naturalWidth`)
    await click('.pv .pvn button', 'Source')
    await until(`document.querySelector('.pv .pvw pre')?.textContent === ${JSON.stringify(FLOW)} && !document.querySelector('.pv .zoom')`)
    await click('.pv .pvn button', 'Diagram')
    await until(`!!document.querySelector('.pv .zoom')`)

    await fresh('#/s/web-otter')
    await until(`!!document.querySelector('.msgs .m')`)
    await h.make('reply?text=' + encodeURIComponent('See `relaunch.mmd`.'))
    await until(`!!document.querySelector('.filelink')`)
    await click('.filelink')
    await until(`!!document.querySelector('.pv .zoom.themed img')?.naturalWidth`)
    await click('.pvh .btn', 'Source')
    await until(`document.querySelector('.pvc pre')?.textContent.includes('flowchart LR')`)
    await click('.pvh .btn', 'Rendered')
    await until(`!!document.querySelector('.pv .zoom img')`)
  }, 20_000)

  // Guards: a cited Markdown file's block left as code, and a chat that grows under the reader as a diagram is drawn.
  test('draws in a named Markdown file, and never in a chat message', async () => {
    const undo = await answering('real(u, o)')
    try {
      await width(1920)
      await fresh('#/s/web-otter')
      await until(`!!document.querySelector('.msgs .m')`)
      await h.make('reply?text=' + encodeURIComponent(`${plan(FLOW)}\n\nSee \`relaunch.md\`.`))
      await until(`[...document.querySelectorAll('.filelink')].some(b => b.textContent === 'relaunch.md')`)
      await h.frames(3)
      expect(await js(`[window.asks, [...document.querySelectorAll('.msgs .card-code pre')].at(-1).textContent, document.querySelectorAll('.msgs .mmt').length]`)).toEqual([0, FLOW, 0])
      await click('.filelink', 'relaunch.md')
      await until(`!!${box}?.naturalWidth`)
      expect(await js(`document.querySelectorAll('.msgs .mermaid-box').length`)).toBe(0)
    } finally { await undo() }
  }, 20_000)
})
