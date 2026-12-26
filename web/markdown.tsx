// The markdown a message is drawn with. Message text comes from agents and other people, so it only ever becomes elements and text
// nodes: no HTML is parsed, no image is loaded, and a link is followed only to the web or a mail address.

import type { ComponentChildren } from 'preact'

const SAFE_URL = /^(https?:|mailto:)/i
/** In order: code, bold, italic, a link or image, a bare address. The lengths are bounded so that a run of openers with no closer stays fast. */
const INLINE = /`([^`\n]+)`|\*\*([^\n]{1,2000}?)\*\*|(?<![\w*])\*(?!\s)([^*\n]+?)\*(?![\w*])|(?<![\w_])_(?!\s)([^_\n]+?)_(?![\w_])|!?\[([^\]\n]{0,500})\]\(<?([^)\s>]{1,2000})>?\)|(https?:\/\/[^\s<>()]+[^\s<>().,;:!?'"])/g

const link = (url: string, label: ComponentChildren) => <a href={url} target="_blank" rel="noreferrer noopener">{label}</a>

function inline(text: string): ComponentChildren[] {
  const out: ComponentChildren[] = []
  let from = 0
  for (const m of text.matchAll(INLINE)) {
    const [all, code, bold, star, under, label, url, bare] = m
    out.push(text.slice(from, m.index))
    if (code !== undefined) out.push(<code>{code}</code>)
    else if (bold !== undefined) out.push(<b>{inline(bold)}</b>)
    else if (star ?? under) out.push(<i>{inline((star ?? under)!)}</i>)
    else if (url !== undefined) out.push(SAFE_URL.test(url) ? link(url, label || url) : all)
    else out.push(link(bare!, bare))
    from = m.index + all.length
  }
  out.push(text.slice(from))
  return out
}

const ITEM = /^\s*([-*+]|\d+[.)])\s+/
/** The line under a table's head. */
const isRule = (line: string) => /^[\s|:-]+$/.test(line) && line.includes('-') && line.includes('|')
const cells = (line: string) => line.trim().replace(/^\||\|$/g, '').split('|').map(c => c.trim())

export function markdown(source: string): ComponentChildren[] {
  const lines = source.split('\n')
  const out: ComponentChildren[] = []
  let para: string[] = []
  const flush = () => { if (para.length) out.push(<p>{inline(para.join('\n'))}</p>); para = [] }
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    if (line.startsWith('```')) {
      flush()
      const code: string[] = []
      while (++i < lines.length && !lines[i]!.startsWith('```')) code.push(lines[i]!)
      out.push(<pre><code>{code.join('\n')}</code></pre>)
    } else if (line.includes('|') && isRule(lines[i + 1] ?? '')) {
      flush()
      const head = cells(line), body: string[][] = []
      for (i += 2; i < lines.length && lines[i]!.includes('|'); i++) body.push(cells(lines[i]!))
      i--
      out.push(<div class="scrolls"><table>
        <thead><tr>{head.map(c => <th>{inline(c)}</th>)}</tr></thead>
        <tbody>{body.map(r => <tr>{r.map(c => <td>{inline(c)}</td>)}</tr>)}</tbody>
      </table></div>)
    } else if (ITEM.test(line)) {
      flush()
      const ordered = /^\s*\d/.test(line), items = [line]
      while (ITEM.test(lines[i + 1] ?? '')) items.push(lines[++i]!)
      const List = ordered ? 'ol' : 'ul'
      out.push(<List start={ordered ? parseInt(line.trim()) : undefined}>{items.map(t => <li>{inline(t.replace(ITEM, ''))}</li>)}</List>)
    } else if (/^#{1,6}\s/.test(line)) {
      flush()
      out.push(<p><b>{inline(line.replace(/^#+\s+/, ''))}</b></p>)
    } else if (/^>( |$)/.test(line)) {
      flush()
      const quoted = [line]
      while (/^>( |$)/.test(lines[i + 1] ?? '')) quoted.push(lines[++i]!)
      out.push(<blockquote>{markdown(quoted.map(q => q.slice(2)).join('\n'))}</blockquote>)
    } else if (/^(-{3,}|\*{3,})\s*$/.test(line)) {
      flush()
      out.push(<hr />)
    } else if (!line.trim()) flush()
    else para.push(line)
  }
  flush()
  return out
}
