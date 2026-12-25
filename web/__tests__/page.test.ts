import { describe, expect, it } from 'bun:test'
import { readdirSync, readFileSync } from 'fs'
import { join } from 'path'
import type { VNode } from 'preact'
import type { BoardSession, HomeBoard, HomeStatus } from '../../shared/home-board.js'
import { buildPage } from '../build.js'
import { markdown } from '../markdown.js'
import { apply, finishLoad, startLoad, unshown } from '../store.js'
import { rows, waiting } from '../tree.js'
// @ts-expect-error the two checks are plain scripts that also run under node
import { check } from '../style/check-theme.mjs'
// @ts-expect-error as above
import { lint } from '../style/lint-raw.mjs'

/** Every element drawn, as `tag` or `a href`. */
const elements = (node: unknown): string[] => {
  if (Array.isArray(node)) return node.flatMap(elements)
  if (!node || typeof node !== 'object') return []
  const { type, props } = node as VNode<{ href?: string; children?: unknown; dangerouslySetInnerHTML?: unknown }>
  expect(props.dangerouslySetInnerHTML).toBeUndefined()
  return [props.href ? `${String(type)} ${props.href}` : String(type), ...elements(props.children)]
}
const msg = (id: string, at: string, text = id) => ({ id, at, from: { who: 'session' as const }, text, files: [] })

describe('page', () => {
  // Guards: a message from an agent or another person running script, loading a picture or linking to a script.
  it('draws message text as elements only, with no image and no unsafe link', () => {
    const hostile = '<img src=x onerror=alert(1)> [a](javascript:alert(1)) [b](data:text/html,x) ![p](https://x.test/p.png) [c](https://x.test)'
    expect(elements(markdown(hostile))).toEqual(['p', 'a https://x.test/p.png', 'a https://x.test'])
  })

  // Guards: a slow read wiping what arrived while it was out, losing hydra's notices, or showing a late delivery out of order.
  it('keeps events that arrived during a read, and notices, in the order sent', () => {
    let chat = apply(startLoad(undefined), { type: 'notice', thread: 't', id: 'n', at: '2', text: 'handed off' })
    chat = apply(chat, { type: 'message', thread: 't', message: msg('c', '3') })
    chat = apply(chat, { type: 'edit', thread: 't', id: 'a', text: 'fixed' })
    chat = finishLoad(chat, { messages: [msg('a', '1'), msg('d', '4')], notices: [] })
    expect(chat.entries.map(e => [e.id, e.text])).toEqual([['a', 'fixed'], ['n', 'handed off'], ['c', 'c'], ['d', 'd']])
  })

  // Guards: a sent message showing twice, once as sent by the page and once as hydra echoes it.
  it('stops showing a send once the chat holds its id', () => {
    const out = [{ key: 'k', thread: 't', text: 'x', state: 'sent' as const, id: '7' }]
    expect([unshown(out, 't', []).length, unshown(out, 't', [msg('7', '1')]).length, unshown(out, 'u', []).length]).toEqual([1, 0, 0])
  })

  // Guards: a child drawn away from its parent, what needs the operator sinking below what does not, or a stuck session looking fine.
  it('nests sessions under their parent, what needs the operator first', () => {
    const s = (name: string, state: HomeStatus, parent?: string) => ({ sessionId: name, name, status: { state }, holds: state === 'needs_you', ...(parent && { parent: { name: parent } }) }) as BoardSession
    const board = { sessions: [s('quiet', 'working'), s('lead', 'working'), s('kid', 'idle', 'lead'), s('asks', 'needs_you', 'lead'), s('stuck', 'login_required')], onYou: null } as HomeBoard
    expect(rows(board, new Set()).map(r => [r.s.name, r.depth, r.mark])).toEqual(
      [['lead', 0, 'working'], ['asks', 1, 'you'], ['kid', 1, 'others'], ['stuck', 0, 'stuck'], ['quiet', 0, 'working']])
    // Folded, it still says what is under it, and the count of who needs the operator does not change.
    expect(waiting(board).map(r => r.s.name)).toEqual(['asks', 'stuck'])
    expect(rows(board, new Set(['lead']))[0]!.hiddenNeeds).toBe(1)
  })

  // Guards: the page reaching another origin, or its own script being refused by the policy it ships with.
  it('is one file whose policy allows exactly its own script', async () => {
    const html = await buildPage()
    const script = html.slice(html.indexOf('<script type="module">') + 22, html.lastIndexOf('</script>'))
    expect(html).toContain(`script-src 'sha256-${new Bun.CryptoHasher('sha256').update(script).digest('base64')}'`)
    expect(script).not.toContain('</script')
    expect(html).not.toMatch(/<link |<script src=|url\(["']?https?:/)
    expect(html).toContain("font-family:'Figtree';")
  })

  // Guards: a theme that makes the page unreadable, or a colour written into the page where a theme cannot change it.
  it('has readable themes and no raw colour, font or corner', () => {
    const style = join(import.meta.dir, '../style')
    for (const theme of readdirSync(join(style, 'themes'))) expect([theme, check(readFileSync(join(style, 'themes', theme), 'utf8')).errs]).toEqual([theme, []])
    const files = ['components.css', 'layout.css', 'page.css', '../main.tsx', '../home.tsx', '../chat.tsx', '../frame.tsx', '../markdown.tsx']
    expect(files.flatMap(f => lint(f, readFileSync(join(style, f), 'utf8')))).toEqual([])
  })
})
