// The markdown a message is drawn with. Message text comes from agents and other people, so it only ever becomes elements and text
// nodes: no HTML is parsed, no image is loaded, and a link is followed only to the web or a mail address.

import type { ComponentChildren } from 'preact'
import { parsePrUrl } from '../shared/pr-url.js'
import { NO_REFS, type ChatRefs, type Pr } from './chatrefs.js'
import { Copy } from './copy.js'

const SAFE_URL = /^(https?:|mailto:)/i
/**
 * In order: code, bold, italic, a link or image, a bare address, a number like #629. The lengths are bounded so that a run of openers with
 * no closer stays fast.
 */
const INLINE = /`([^`\n]+)`|\*\*([^\n]{1,2000}?)\*\*|(?<![\w*])\*(?!\s)([^*\n]+?)\*(?![\w*])|(?<![\w_])_(?!\s)([^_\n]+?)_(?![\w_])|!?\[([^\]\n]{0,500})\]\(<?([^)\s>]{1,2000})>?\)|(https?:\/\/[^\s<>()]+[^\s<>().,;:!?'"])|(?<![\w\/#&])#(\d{1,7})(?![\w])/g

const link = (url: string, label: ComponentChildren) => <a href={url} target="_blank" rel="noreferrer noopener">{label}</a>

/** A pull request whose state is known is drawn as a chip that says it. */
const STATE = { success: 'passed', failure: 'failed', pending: 'running', unknown: undefined }
const chip = (pr: Pr, label: ComponentChildren) => pr.check && STATE[pr.check]
  ? <a class="chip" href={pr.url} target="_blank" rel="noreferrer noopener">{label}<span class={pr.check === 'failure' ? 'state bad' : 'state'}>{STATE[pr.check]}</span></a>
  : link(pr.url, label)

function inline(text: string, refs: ChatRefs): ComponentChildren[] {
  const out: ComponentChildren[] = []
  let from = 0
  for (const m of text.matchAll(INLINE)) {
    const [all, code, bold, star, under, label, url, bare, number] = m
    out.push(text.slice(from, m.index))
    // A name alone in code leads to that session's chat; in running text it is only a word.
    // `main` is the git branch far more often than the session.
    const chat = code === undefined || code === 'main' ? undefined : refs.chats.get(code)
    const prAt = (u: string) => refs.prs.find(p => p.url === u)
    if (chat !== undefined) out.push(<a class="who-link" href={chat}><code>{code}</code></a>)
    else if (code !== undefined) out.push(<code>{code}</code>)
    else if (bold !== undefined) out.push(<b>{inline(bold, refs)}</b>)
    else if (star ?? under) out.push(<i>{inline((star ?? under)!, refs)}</i>)
    else if (url !== undefined) out.push(!SAFE_URL.test(url) ? all : prAt(url) ? chip(prAt(url)!, label || url) : link(url, label || url))
    // An address written out keeps its repo: #92 alone can be two different pull requests.
    else if (bare !== undefined) out.push(prAt(bare) ? chip(prAt(bare)!, `${parsePrUrl(bare)?.repo ?? ''} #${prAt(bare)!.number}`.trim()) : link(bare, bare))
    else {
      // A bare number can mean another repo: only one that matches exactly one of this session's, in this session's words.
      const [pr, other] = refs.numbers ? refs.prs.filter(p => p.number === number) : []
      out.push(pr && !other ? chip(pr, all) : all)
    }
    from = m.index + all.length
  }
  out.push(text.slice(from))
  return out
}

const ITEM = /^(\s*)([-*+]|\d+[.)])\s+/
/** The line under a table's head. */
const isRule = (line: string) => /^[\s|:-]+$/.test(line) && line.includes('-') && line.includes('|')
const cells = (line: string) => line.trim().replace(/^\||\|$/g, '').split('|').map(c => c.trim())

/** The items from `at` on that sit at its indent or deeper, the deeper ones as a list inside the item above. */
function list(items: string[], at: number, refs: ChatRefs): [ComponentChildren, number] {
  const indent = (i: number) => ITEM.exec(items[i]!)![1]!.length
  const own = indent(at), first = items[at]!.trim()
  const rows: ComponentChildren[] = []
  let i = at
  while (i < items.length && indent(i) >= own) {
    const text = items[i]!.replace(ITEM, '')
    let inner: ComponentChildren
    const next = i + 1
    if (next < items.length && indent(next) > indent(i)) [inner, i] = list(items, next, refs)
    else i = next
    rows.push(<li>{inline(text, refs)}{inner}</li>)
  }
  const List = /^\d/.test(first) ? 'ol' : 'ul'
  return [<List start={/^\d/.test(first) ? parseInt(first) : undefined}>{rows}</List>, i]
}

export function markdown(source: string, refs: ChatRefs = NO_REFS): ComponentChildren[] {
  const lines = source.split('\n')
  const out: ComponentChildren[] = []
  let para: string[] = []
  const flush = () => { if (para.length) out.push(<p>{inline(para.join('\n'), refs)}</p>); para = [] }
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    // A fence is a run of backticks with none after it on the line. It closes on a line of backticks alone, at least as many, and its own
    // indent comes off the code, as under a list item.
    const fence = /^( *)(`{3,})([^`]*)$/.exec(line)
    if (fence) {
      flush()
      const [, indent, ticks, info] = fence
      const code: string[] = [], language = /^\s*([\w+#.-]{1,20})/.exec(info!)?.[1]
      const closes = (l: string) => /^\s*`+\s*$/.test(l) && l.trim().length >= ticks!.length
      while (++i < lines.length && !closes(lines[i]!)) code.push(lines[i]!.replace(new RegExp(`^ {0,${indent!.length}}`), ''))
      const text = code.join('\n')
      out.push(<div class="card-code">
        <div class="cardhead"><span>{language}</span><Copy text={text} what="code" /></div>
        <pre><code>{text}</code></pre>
      </div>)
    } else if (line.includes('|') && isRule(lines[i + 1] ?? '')) {
      flush()
      const head = cells(line), rule = cells(lines[i + 1]!), body: string[][] = []
      for (i += 2; i < lines.length && lines[i]!.includes('|'); i++) body.push(cells(lines[i]!))
      i--
      // Figures line up at the right: where the rule says so (--:), or where every cell of a column starts with a number.
      const right = head.map((_, n) => !rule[n]?.startsWith(':') && (/-:$/.test(rule[n] ?? '') || body.length > 0 && body.every(r => /^[-+~]?\$?\d/.test(r[n] ?? ''))))
      const side = (n: number) => right[n] ? 'num' : undefined
      out.push(<div class="scrolls"><table>
        <thead><tr>{head.map((c, n) => <th class={side(n)}>{inline(c, refs)}</th>)}</tr></thead>
        <tbody>{body.map(r => <tr>{r.map((c, n) => <td class={side(n)}>{inline(c, refs)}</td>)}</tr>)}</tbody>
      </table></div>)
    } else if (ITEM.test(line)) {
      flush()
      const items = [line]
      while (ITEM.test(lines[i + 1] ?? '')) items.push(lines[++i]!)
      for (let at = 0; at < items.length;) {
        const [drawn, next] = list(items, at, refs)
        out.push(drawn)
        at = next
      }
    } else if (/^#{1,6}\s/.test(line)) {
      flush()
      const level = line.length - line.replace(/^#+/, '').length
      // The page's own h1 is the chat's title, so a message's headings start below it.
      const Heading = (['h3', 'h4', 'h5'] as const)[Math.min(2, level - 1)]!
      out.push(<Heading>{inline(line.replace(/^#+\s+/, ''), refs)}</Heading>)
    } else if (/^>( |$)/.test(line)) {
      flush()
      const quoted = [line]
      while (/^>( |$)/.test(lines[i + 1] ?? '')) quoted.push(lines[++i]!)
      out.push(<blockquote>{markdown(quoted.map(q => q.slice(2)).join('\n'), refs)}</blockquote>)
    } else if (/^(-{3,}|\*{3,})\s*$/.test(line)) {
      flush()
      out.push(<hr />)
    } else if (!line.trim()) flush()
    else para.push(line)
  }
  flush()
  return out
}
