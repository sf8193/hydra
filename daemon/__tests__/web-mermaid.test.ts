// POST /api/mermaid: a diagram's source drawn in the page's colours, whole or not at all.
import { afterAll, beforeAll, expect, spyOn, test } from 'bun:test'
import { readFileSync } from 'fs'
import { join } from 'path'
import { liveDeps, startWebServer } from '../../app/web-server.js'
import { WebGateway } from '../../gateways/web.js'
import { THEME } from '../../web/build.js'

let server: ReturnType<typeof startWebServer>
beforeAll(() => { server = startWebServer(Object.assign(new WebGateway('/unused'), { operators: () => ['sam'] }).page, 0, '<meta name="hydra-page" content="abc123">', { ...liveDeps, takes: () => false }) })
afterAll(() => server.stop())

const ask = async (body: unknown) => {
  const res = await fetch(`http://127.0.0.1:${server.port}/api/mermaid`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
  return { status: res.status, ...await res.json() as { svg?: string; error?: string } }
}
const arrows = (svg = '') => svg.match(/ class="(edge|message|class-relationship|er-relationship)"/g)?.length ?? 0

// Guards: an arrow lost without a word. The library reads `A-->B` as one box, skips a line it does not know, and fails on a comment before the kind.
test.each([
  ['flowchart LR\nA-->B-->C', 2],
  ['graph\nA---->B;B-. maybe .->C;', 2],
  ['flowchart TD\nA["x --> y"]--yes-->B{ok?}\nB -->|no| A', 2],
  ['%%{init: {"theme":"dark"}}%%\n%% why\nsequenceDiagram\nA->>B:hi\nB-->>A: yo', 2],
  ['---\r\ntitle: x\r\n---\r\nflowchart LR\r\nA-->B', 1],
  ['flowchart LR\nA-->B\nclick[Click]-->B\nclick A "https://x.y"', 2],
  ['flowchart LR\nA[a &amp; b]-->|x;y|B;subgraph My Group\nB-->C;end\nMy-->C', 3],
  ['sequenceDiagram\nbox ->> A: hi', 1],
  ['classDiagram\nnote --|> Foo', 1],
  ['stateDiagram-v2\n[*]-->A\nA-->B:go', 2],
  ['classDiagram\nA <|-- B : is', 1],
  ['erDiagram\nA ||--o{ B : has', 1],
])('draws every arrow of %j', async (source, want) => {
  const { status, svg } = await ask({ source })
  expect([status, arrows(svg)]).toEqual([200, want])
  // Guards: a diagram that asks another site for its fonts.
  expect(svg).not.toContain('@import')
})

// Guards: a label or a group written after its node's first mention, and a label past a bracket in it, lost without a word.
test('draws each node with its own label, in its group', async () => {
  const { svg } = await ask({ source: 'flowchart LR\nA:::hot-->B-->E\nA["Start [now] (ok)"]\nsubgraph G [Hydra]\nE[(DB)]\nend;' })
  expect([...svg!.matchAll(/class="node" data-id="(\w+)" data-label="([^"]*)"/g)].map(m => m.slice(1).join(':')).sort()).toEqual(['A:Start [now] (ok)', 'B:B', 'E:DB'])
  // An empty group is drawn with no size.
  expect(Number(/<g class="subgraph" data-id="G" data-label="Hydra">\s*<rect[^>]* width="([\d.]+)"/.exec(svg!)?.[1])).toBeGreaterThan(0)
})

// Guards: half a diagram, an empty picture, or a crash, where the source would do.
test.each(['hello', 'gantt\ntitle x', 'flowchart LR', 'sequenceDiagram\nwhat', 'flowchart LR\nA --x B', 'flowchart TD\ndirection LR\nA-->B', 'classDiagram\nA <|-- B\nnote "lost"', 'flowchart LR\nA@{ shape: cyl } --> B', 'classDiagram\nA<|--B\nA <|-- C', 'stateDiagram-v2\nA --> B\nnote right of A: lost'])('refuses %j', async source => {
  const { status, error } = await ask({ source })
  expect([status, typeof error]).toEqual([422, 'string'])
})

// Guards: an unbounded source, and a look that is not one.
test('refuses what is not a source or is too long', async () => {
  const sent = [{}, { source: 1 }, { source: ' ' }, { source: 'flowchart LR\nA --> B', theme: 'blue' }, { source: `flowchart LR\nA --> B\n%%${'x'.repeat(50_000)}` }, null]
  expect(await Promise.all(sent.map(async b => (await ask(b)).status))).toEqual(sent.map(() => 400))
})

// Guards: a diagram in the other look's colours, or in ones the theme no longer has.
test('draws in the colours of the look asked for', async () => {
  const [, light, dark] = /--surface-page:light-dark\((#\w+),(#\w+)\)/.exec(readFileSync(join(import.meta.dir, `../../web/style/themes/${THEME}.css`), 'utf8'))!
  const source = 'flowchart LR\nA --> B'
  const [day, night] = [await ask({ source, theme: 'light' }), await ask({ source, theme: 'dark' })]
  expect([day.svg, night.svg].map(s => /--bg:(#\w+)/.exec(s!)?.[1])).toEqual([light, dark])
})

// Guards: a few words of source that keep the layout busy for minutes stopping hydra, and a process for every look at the same diagram.
test('stays up while one never ends, then gives it up, and draws the same one once', async () => {
  const spawns = spyOn(Bun, 'spawn')
  try {
    const many = (of: string) => Array.from({ length: 40 }, (_, i) => `${of}${i}`).join(' & ')
    const endless = ask({ source: `flowchart LR\n${many('a')} --> ${many('b')}` })
    await fetch(`http://127.0.0.1:${server.port}/api/here`)
    expect(await Promise.race([endless, 'still drawing'])).toBe('still drawing')
    expect((await endless).status).toBe(422)
    spawns.mockClear()
    const source = 'flowchart LR\nonce --> only'
    await Promise.all([ask({ source }), ask({ source })])
    expect([(await ask({ source })).status, spawns.mock.calls.length]).toEqual([200, 1])
  } finally { spawns.mockRestore() }
}, 20_000)

// Guards: a diagram already drawn, asked for again, letting the next one start beside the one under way.
test('draws one at a time', async () => {
  const real = Bun.spawn, kept = { source: 'flowchart LR\nkept --> x' }
  await ask(kept)
  let running = 0, most = 0
  const spawns = spyOn(Bun, 'spawn').mockImplementation(((...args: Parameters<typeof real>) => {
    const run = real(...args)
    most = Math.max(most, ++running)
    void run.exited.then(() => running--)
    return run
  }) as typeof real)
  try {
    const first = ask({ source: 'flowchart LR\nfirst --> x' })
    while (!running) await Bun.sleep(1)
    await ask(kept)
    await Promise.all([first, ask({ source: 'flowchart LR\nsecond --> x' })])
    expect([spawns.mock.calls.length, most]).toEqual([2, 1])
  } finally { spawns.mockRestore() }
})
