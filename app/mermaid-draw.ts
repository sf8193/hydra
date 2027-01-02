// Draws one Mermaid diagram as an SVG. Run as a program it reads `{source, colours}` from stdin and writes `{svg}`, or `{error}`
// for one it will not draw: a few words of source can keep the layout busy for minutes, so hydra runs it apart and can stop it (web-mermaid.ts).

import { renderMermaidSVG, type DiagramColors } from 'beautiful-mermaid'

/** A node: its id, then its shape with its label, then its class. */
const NODE = /(?<id>\w+(?:-\w+)*)(?<shape>\[(?:"[^"]*"|[^\]"])*\]+|\((?:"[^"]*"|[^)"])*\)+|\{(?:"[^"]*"|[^}"])*\}+|>(?:"[^"]*"|[^\]"])*\])?(?<style>:::\w+(?:-\w+)*)?/
/** An arrow with its label inside (`-- yes -->`), or a plain one with its label after it or none. */
const ARROW = /(?<two><)?(?:(?:--|==|-\.)(?![xo]\s)\s*(?<label>[^-=.>|\s][^|]*?)\s*(?<close>-{2,}>|-{3,}|={2,}>|={3,}|\.+->?)|(?<plain>-{2,}>|-{3,}|={2,}>|={3,}|-\.+->?)\s*(?<piped>\|[^|]*\|)?)/
/** One step of a flowchart's line. What matches nothing else is what the library has not, such as `--x`. */
const STEP = new RegExp(`${ARROW.source}|${NODE.source}|(?<between>[\\s&])|(?<unread>.)`, 'g')
/** What ends a statement, or words that may hold a `;`. */
const ENDS = /"[^"]*"|\|[^|]*\||\[[^\]]*\]|\([^)]*\)|\{[^}]*\}|;/g
/** Flowchart lines that hold no node to draw. */
const STYLING = /^(classDef|class|style|linkStyle|direction)\s+\w/
/** An arrow in the other kinds of diagram, in what stands before its label. */
const LINKS = { statediagram: /-->/, sequencediagram: /--?(>|x|\))/, classdiagram: /--|\.\./, erdiagram: /--|\.\./ } as const
/** What the library leaves out or misreads without a word. */
const UNREAD = { statediagram: /^note\s+["\w]/im, sequencediagram: /<<-|^(box|create|destroy)(\s+[^-<\s]|$)/im, classdiagram: /^(note|namespace)\s+["\w]/im } as const

/** The one length of each arrow that the library reads: a longer one only asks for more room. */
const short = (arrow: string) => arrow.replace(/^-{2,}>/, '-->').replace(/^-{3,}/, '---').replace(/^={2,}>/, '==>').replace(/^={3,}/, '===').replace(/^-?\.+-/, '-.-')

/** A closing bracket in a quoted label ends the label for the library, so it goes through as another character. */
const CLOSERS = ')]}', HELD = '\uE000\uE001\uE002'
const swap = (text: string, from: string, to: string) => [...text].map(c => to[from.indexOf(c)] ?? c).join('')
const quoted = (shape: string) => shape.replace(/"[^"]*"/g, q => swap(q, CLOSERS, HELD))

/**
 * A flowchart as the library reads it, and how many arrows and nodes it has. To the library `A-->B` without spaces is one node, and a node has the
 * label and the group of its first mention only: so each is written out whole at its first mention, and at its first in a group.
 */
function flowchart(source: string[]): { lines: string[]; arrows: number; nodes: number } {
  const [head = '', ...rest] = source.flatMap(l => l.replace(ENDS, w => w === ';' ? '\n' : w).split('\n')).map(l => l.trim()).filter(Boolean)
  const kind = /^(?:graph|flowchart)\s*(\w*)$/i.exec(head)
  const body = rest.filter(l => !/^(click\s+\w|accTitle\s*:|accDescr\s*:)/.test(l))
  const steps = (l: string) => [...l.matchAll(STEP)].map(m => m.groups as Record<string, string | undefined>)
  const isText = (l: string) => STYLING.test(l) || /^(subgraph\s|end$)/.test(l)
  const groups = new Set(body.flatMap(l => /^subgraph\s+([\w-]+)\s*(?:\[.*\])?$/.exec(l)?.[1] ?? []))
  const shapes = new Map(body.filter(l => !isText(l)).flatMap(steps).flatMap(s => s.id && s.shape ? [[s.id, s.shape] as const] : []))
  const named = new Set<string>(), grouped = new Set<string>()
  let arrows = 0, depth = 0
  const node = ({ id, style = '' }: Record<string, string | undefined>) => {
    if (groups.has(id!)) return id + style
    const whole = !named.has(id!) || (depth > 0 && !grouped.has(id!))
    named.add(id!)
    if (depth) grouped.add(id!)
    return id + (whole ? quoted(shapes.get(id!) ?? `[${id}]`) : '') + style
  }
  const lines = body.map(l => {
    if (isText(l)) { depth += l === 'end' ? -1 : l.startsWith('subgraph') ? 1 : 0; return l }
    return steps(l).map(s => {
      if (s.unread) throw new Error(`"${l.slice(0, 80)}" cannot be drawn here`)
      if (s.id) return node(s)
      if (s.between) return s.between
      arrows++
      return ` ${s.two ?? ''}${short((s.close ?? s.plain)!)}${s.label ? `|${s.label}|` : s.piped ?? ''} `
    }).join('')
  })
  return { lines: [kind ? `flowchart ${kind[1] || 'TD'}` : head, ...lines], arrows, nodes: named.size }
}

/** Throws for anything it cannot draw whole: a diagram with an arrow missing says something its source does not. */
function drawMermaid(source: string, colours: DiagramColors): string {
  const bare = source.replace(/^\s*---\r?\n[\s\S]*?\n---\r?\n/, '').replace(/^\s*%%\{[\s\S]*?\}%%/gm, '')
  const all = bare.split('\n').map(l => l.trim()).filter(l => l && !l.startsWith('%%'))
  const kind = (/^(\w+)/.exec(all[0] ?? '')?.[1] ?? '').toLowerCase().replace(/^graph$/, 'flowchart')
  const flow = kind === 'flowchart' ? flowchart(all) : undefined
  const link = LINKS[kind as keyof typeof LINKS]
  const arrows = flow ? flow.arrows : link ? all.filter(l => link.test(l.replace(/"[^"]*"/g, '').split(':')[0]!)).length : 0
  const text = (flow?.lines ?? all).join('\n')
  if (UNREAD[kind as keyof typeof UNREAD]?.test(text)) throw new Error('it uses Mermaid syntax that cannot be drawn here')
  // Its fonts come from Google; nothing hydra shows asks another site.
  const svg = swap(renderMermaidSVG(text, { ...colours, padding: 16 }), HELD, CLOSERS).replace(/@import url\([^)]*\);/g, '')
  if (/<svg [^>]*viewBox="0 0 0 0"/.test(svg)) throw new Error('it has nothing in it')
  const drawn = svg.match(/ class="(edge|message|class-relationship|er-relationship)"/g)?.length ?? 0
  if (drawn < arrows) throw new Error(`only ${drawn} of its ${arrows} arrows can be drawn`)
  const boxes = svg.match(/ class="node"/g)?.length ?? 0
  if (flow && boxes !== flow.nodes) throw new Error(`${boxes} nodes would be drawn, not its ${flow.nodes}`)
  return svg
}

if (import.meta.main) {
  const { source, colours } = await Bun.stdin.json()
  let out: { svg: string } | { error: string }
  try { out = { svg: drawMermaid(source, colours) } } catch (err) { out = { error: err instanceof Error ? err.message : String(err) } }
  await Bun.write(Bun.stdout, JSON.stringify(out))
}
