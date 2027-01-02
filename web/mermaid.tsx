// A Mermaid diagram, drawn by hydra (app/web-mermaid.ts) and shown only as a picture, where nothing in it can run. One that is not drawn,
// by an older hydra, with no signal or for what it says, stays its source.

import { useEffect, useState } from 'preact/hooks'
import type { MermaidRequest, MermaidResponse } from '../shared/web-api.js'
import { Copy } from './copy.js'
import { Full } from './full.js'
import { useHydra } from './hydra.js'
import { FULL } from './to-preview.js'
import { Zoom } from './zoom.js'

const NAME = 'Mermaid diagram', NIGHT = '(prefers-color-scheme: dark)'

/** The look the page has now, and again as the device's or the chosen one changes. */
function useTheme(): 'light' | 'dark' {
  const now = (): 'light' | 'dark' => { const chosen = document.documentElement.dataset.theme; return chosen === 'light' || chosen === 'dark' ? chosen : matchMedia(NIGHT).matches ? 'dark' : 'light' }
  const [theme, set] = useState(now)
  useEffect(() => {
    const night = matchMedia(NIGHT), read = () => set(now())
    const forced = new MutationObserver(read)
    forced.observe(document.documentElement, { attributeFilter: ['data-theme'] })
    night.addEventListener('change', read)
    return () => { forced.disconnect(); night.removeEventListener('change', read) }
  }, [])
  return theme
}

/** The drawing's address once it is known to show; the last one stays up while another look is drawn. */
function useDrawing(source: string): string | undefined {
  const hydra = useHydra(), theme = useTheme()
  const [url, setUrl] = useState<string>()
  useEffect(() => {
    let left = false
    void (async () => {
      let next: string | undefined
      try {
        const { svg } = await hydra.call<MermaidResponse>('/api/mermaid', { source, theme } satisfies MermaidRequest)
        next = URL.createObjectURL(new Blob([svg], { type: 'image/svg+xml' }))
        const test = new Image()
        await new Promise((shows, fails) => { test.onload = shows; test.onerror = fails; test.src = next! })
        if (!left) return setUrl(next)
      } catch { if (!left) setUrl(undefined) }
      if (next) URL.revokeObjectURL(next)
    })()
    return () => { left = true }
  }, [source, theme])
  useEffect(() => () => { if (url) URL.revokeObjectURL(url) }, [url])
  return url
}

/** One in a Markdown file. */
export function MermaidBlock({ source }: { source: string }) {
  const url = useDrawing(source)
  const [code, setCode] = useState(false), [full, setFull] = useState(false)
  return <div class="card-code">
    <div class="cardhead"><span>mermaid</span>
      {url && <><button class="mmt" onClick={() => setCode(!code)}>{code ? 'Diagram' : 'Code'}</button>
        <button class="mmt" aria-label="Expand diagram" title="Expand" onClick={() => setFull(true)}>{FULL}</button></>}
      <Copy text={source} what="code" />
    </div>
    {url && !code ? <button class="mermaid-box" aria-label={`Open ${NAME}`} onClick={() => setFull(true)}><img src={url} alt={NAME} /></button> : <pre><code>{source}</code></pre>}
    {url && full && <Full name={NAME} close={() => setFull(false)}><Zoom src={url} name={NAME} themed /></Full>}
  </div>
}

/** A file that is one. `toggle`: where nothing around it leads to its source. */
export function MermaidFile({ text, name, toggle }: { text: string; name: string; toggle?: boolean }) {
  const url = useDrawing(text)
  const [source, setSource] = useState(false)
  return <>
    {url && !source ? <Zoom src={url} name={name} themed /> : <div class="pvw"><pre>{text}</pre></div>}
    {url && toggle && <div class="pvn sm"><span /><button onClick={() => setSource(!source)}>{source ? 'Diagram' : 'Source'}</button></div>}
  </>
}
