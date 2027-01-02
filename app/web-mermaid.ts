// POST /api/mermaid: a Mermaid diagram's source in, its drawing out, in the page's colours.

import { readFileSync } from 'fs'
import { join } from 'path'
import type { DiagramColors } from 'beautiful-mermaid'
import { MAX_DIAGRAM, type MermaidRequest, type MermaidResponse } from '../shared/web-api.js'
import { THEME } from '../web/build.js'

const KEPT = 64
/** An ordinary diagram takes a fifth of a second; this repo's largest, docs/topology.mmd, one. */
const DRAW_TIMEOUT_MS = 5_000

type Theme = NonNullable<MermaidRequest['theme']>
type Drawn = { svg: string } | { error: string }

/** The theme file's own colours, so a diagram changes with it. */
function coloursOf(theme: Theme): DiagramColors {
  const css = readFileSync(join(import.meta.dir, `../web/style/themes/${THEME}.css`), 'utf8')
  const of = (name: string) => new RegExp(`--${name}:light-dark\\((#\\w+),(#\\w+)\\)`).exec(css)![theme === 'light' ? 1 : 2]!
  return { bg: of('surface-page'), fg: of('text'), line: of('text-muted'), accent: of('link'), muted: of('text-muted'), surface: of('surface-raised'), border: of('text-muted') }
}

/** Undefined: it was stopped or failed by itself, which a busy computer can cause, so the next ask tries again. */
async function draw(source: string, theme: Theme): Promise<Drawn | undefined> {
  const run = Bun.spawn([process.execPath, join(import.meta.dir, 'mermaid-draw.ts')], {
    stdin: new Blob([JSON.stringify({ source, colours: coloursOf(theme) })]), stdout: 'pipe', stderr: 'inherit', timeout: DRAW_TIMEOUT_MS, killSignal: 'SIGKILL', env: {},
  })
  const [out, code] = await Promise.all([new Response(run.stdout).text(), run.exited])
  return code === 0 ? JSON.parse(out) as Drawn : undefined
}

/** By theme and source, the longest unused first. */
const kept = new Map<string, Promise<Drawn | undefined>>()
/** One at a time: a plan can hold many diagrams, and each is a process. */
let last: Promise<unknown> = Promise.resolve()

function drawn(source: string, theme: Theme): Promise<Drawn | undefined> {
  const key = `${theme}\0${source}`
  const had = kept.get(key), answer = had ?? last.then(() => draw(source, theme))
  kept.delete(key)
  kept.set(key, answer)
  if (had) return had
  const forget = () => { if (kept.get(key) === answer) kept.delete(key) }
  last = answer.then(d => { if (!d) forget() }, forget)
  if (kept.size > KEPT) kept.delete(kept.keys().next().value!)
  return answer
}

const refuse = (status: number, error: string) => Response.json({ error }, { status })

export async function mermaidRoute(req: Request): Promise<Response> {
  const { source, theme = 'dark' } = (await req.json().catch(() => undefined) ?? {}) as Partial<Record<keyof MermaidRequest, unknown>>
  if (typeof source !== 'string' || !source.trim() || (theme !== 'light' && theme !== 'dark')) return refuse(400, 'send {"source": "...", "theme": "light" | "dark"}')
  if (source.length > MAX_DIAGRAM) return refuse(400, `a diagram is at most ${MAX_DIAGRAM} characters`)
  const got = await drawn(source, theme) ?? { error: 'it could not be drawn' }
  return 'error' in got ? refuse(422, got.error) : Response.json(got satisfies MermaidResponse)
}
