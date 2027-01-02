// The markdown a message is drawn with. Message text comes from agents and other people, so it only ever becomes elements and text
// nodes: no HTML is parsed, no image is loaded, and a link is followed only to the web or a mail address.

import type { ComponentChildren } from 'preact'
import { useMemo } from 'preact/hooks'
import { parsePrUrl } from '../shared/pr-url.js'
import { NO_REFS, type ChatRefs } from './chatrefs.js'
import { Copy } from './copy.js'
import type { Pr } from './links.js'
import { MermaidBlock } from './mermaid.js'

const SAFE_URL = /^(https?:|mailto:)/i
/**
 * In order: code, bold, italic, a link or image, a bare address, a number like #629. The lengths are bounded so that a run of openers with
 * no closer stays fast.
 */
const INLINE = /`([^`\n]+)`|\*\*([^\n]{1,2000}?)\*\*|(?<![\w*])\*(?!\s)([^*\n]+?)\*(?![\w*])|(?<![\w_])_(?!\s)([^_\n]+?)_(?![\w_])|!?\[([^\]\n]{0,500})\]\(<?([^)\s>]{1,2000})>?\)|(https?:\/\/[^\s<>()]+[^\s<>().,;:!?'"])|(?<![\w\/#&])#(\d{1,7})(?![\w])/g

const link = (url: string, label: ComponentChildren) => <a href={url} target="_blank" rel="noreferrer noopener">{label}</a>

/** A pull request whose state is known is drawn as a chip that says it. */
const STATE = { success: 'passed', failure: 'failed', pending: 'running', unknown: undefined }
const chip = (pr: Pr | undefined, url: string, label: ComponentChildren) => pr?.check && STATE[pr.check]
  ? <a class="chip" href={url} target="_blank" rel="noreferrer noopener">{label}<span class={pr.check === 'failure' ? 'state bad' : 'state'}>{STATE[pr.check]}</span></a>
  : link(url, label)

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
    const file = code === undefined ? undefined : refs.files?.get(code)
    if (file) out.push(<button class="filelink" onClick={e => { e.stopPropagation(); file() }}><code>{code}</code></button>)
    else if (chat !== undefined) out.push(<a class="who-link" href={chat}><code>{code}</code></a>)
    else if (code !== undefined) out.push(<code>{code}</code>)
    else if (bold !== undefined) out.push(<b>{inline(bold, refs)}</b>)
    else if (star ?? under) out.push(<i>{inline((star ?? under)!, refs)}</i>)
    else if (url !== undefined) out.push(SAFE_URL.test(url) ? chip(prAt(url), url, label || url) : all)
    // An address written out keeps its repo: #92 alone can be two different pull requests.
    else if (bare !== undefined) {
      const pr = prAt(bare)
      out.push(chip(pr, bare, pr ? `${parsePrUrl(bare)?.repo ?? ''} #${pr.number}`.trim() : bare))
    }
    else {
      // A bare number can mean another repo: only one that matches exactly one of this session's, in this session's words.
      const [pr, other] = refs.numbers ? refs.prs.filter(p => p.number === number) : []
      out.push(pr && !other ? chip(pr, pr.url, all) : all)
    }
    from = m.index + all.length
  }
  out.push(text.slice(from))
  return out
}

const ITEM = /^(\s*)([-*+]|\d+[.)])\s+/
/** A run of backticks with none after it on the line, by itself or first in a list item. */
const FENCE = /^( *(?:(?:[-*+]|\d+[.)]) +)?)(`{3,})([^`]*)$/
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
    const head = i++, inner: ComponentChildren[] = []
    while (i < items.length && indent(i) > indent(head)) {
      const [drawn, next] = list(items, i, refs)
      inner.push(drawn)
      i = next
    }
    rows.push(<li>{inline(items[head]!.replace(ITEM, ''), refs)}{inner}</li>)
  }
  const List = /^\d/.test(first) ? 'ol' : 'ul'
  return [<List start={/^\d/.test(first) ? parseInt(first) : undefined}>{rows}</List>, i]
}

export function markdown(source: string, refs: ChatRefs = NO_REFS, diagrams = false): ComponentChildren[] {
  const lines = source.split('\n')
  const out: ComponentChildren[] = []
  let para: string[] = []
  const flush = () => { if (para.length) out.push(<p>{inline(para.join('\n'), refs)}</p>); para = [] }
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    const fence = FENCE.exec(line)
    if (fence) {
      flush()
      const [, before, ticks, info] = fence
      // The column its backticks stand in: that much indent comes off the code, and a closer is at most three further in.
      const column = before!.length
      const code: string[] = [], language = /^\s*([\w+#.-]{1,20})/.exec(info!)?.[1]
      const closes = new RegExp(`^ {0,${column + 3}}\`{${ticks!.length},}\\s*$`)
      while (++i < lines.length && !closes.test(lines[i]!)) code.push(lines[i]!.replace(new RegExp(`^ {0,${column}}`), ''))
      const text = code.join('\n')
      out.push(diagrams && language === 'mermaid' ? <MermaidBlock source={text} /> : <div class="card-code">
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
      while (ITEM.test(lines[i + 1] ?? '') && !FENCE.test(lines[i + 1]!)) items.push(lines[++i]!)
      for (let at = 0; at < items.length;) {
        const [drawn, next] = list(items, at, refs)
        out.push(drawn)
        at = next
      }
    } else if (/^#{1,6}\s/.test(line)) {
      flush()
      const level = /^#+/.exec(line)![0].length
      // The page's own h1 is the chat's title, so a message's headings start below it.
      const Heading = (['h3', 'h4', 'h5'] as const)[Math.min(2, level - 1)]!
      out.push(<Heading>{inline(line.replace(/^#+\s+/, ''), refs)}</Heading>)
    } else if (/^>( |$)/.test(line)) {
      flush()
      const quoted = [line]
      while (/^>( |$)/.test(lines[i + 1] ?? '')) quoted.push(lines[++i]!)
      out.push(<blockquote>{markdown(quoted.map(q => q.slice(2)).join('\n'), refs, diagrams)}</blockquote>)
    } else if (/^(-{3,}|\*{3,})\s*$/.test(line)) {
      flush()
      out.push(<hr />)
    } else if (!line.trim()) flush()
    else para.push(line)
  }
  flush()
  return out
}

/** Parsed once per text and what it can link to, not on every keystroke in the box below. `diagrams`: draws Mermaid blocks, which changes their height as they come, so a chat leaves it out. */
export function Text({ text, refs = NO_REFS, diagrams }: { text: string; refs?: ChatRefs; diagrams?: boolean }) {
  return <div class="tx">{useMemo(() => markdown(text, refs, diagrams), [text, refs.key, diagrams])}</div>
}
