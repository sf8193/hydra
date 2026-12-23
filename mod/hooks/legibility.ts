// Two-layer legibility gate for outgoing chat messages (experimental).
// Pure decision logic: no I/O, no work at import. `register.ts` calls this before a gated
// tool call runs, asks the daemon (`report_legibility_gate`) whether `[experiments] legibility_gate`
// is on and logs the event, and enforces hard blocks / attaches soft notes only when on.

export type GatedTool =
  | 'reply'
  | 'edit_message'
  | 'decision'
  | 'send_to_thread'
  | 'slack_send_message'
  | 'slack_send_message_draft'
  | 'slack_schedule_message'

export type Audience = 'operator' | 'others'

export type RuleSeverity = 'hard' | 'soft'

export type SkipRule =
  | 'send_to_thread_progress'
  | 'send_to_thread_private'
  | 'progress_only'
  | 'empty_text'
  | 'short_message'

export type Layer1RuleId =
  | 'first_line_bold'
  | 'first_line_words'
  | 'paragraph_sentences'
  | 'bullet_words'
  | 'no_filler'
  | 'bare_url'
  | 'id_before_word'

export type AudienceProfile = {
  readonly hardRules: readonly Layer1RuleId[]
  readonly softRules: readonly Layer1RuleId[]
  readonly layer2Questions: readonly string[]
}

export type Layer1Violation = {
  rule: Layer1RuleId
  severity: RuleSeverity
  line: number
  detail: string
  quote: string
}

export type LegibilityReportArgs = {
  tool: GatedTool
  audience: Audience
  layer?: 1 | 2
  rules_fired: Layer1RuleId[]
  hard_rules_fired: Layer1RuleId[]
  soft_rules_fired: Layer1RuleId[]
  len_before: number
  first_line_before: string
  passed: boolean
  len_after?: number
  first_line_after?: string
  changed?: boolean
}

export type LegibilityDecision =
  | { action: 'allow'; softNote?: string; logEntry: LegibilityReportArgs; commit: () => void }
  | { action: 'deny'; layer: 1 | 2; denyReason: string; logEntry: LegibilityReportArgs; commit: () => void }

/**
 * One table for every tunable threshold, phrase list, allowlist, and audience profile.
 * Tuning any limit, phrase, or audience profile is a one-line change here.
 */
export const LEGIBILITY_RULES = {
  shortMessageMaxChars: 200,
  firstLineMaxWords: 25,
  paragraphMaxSentences: 2,
  bulletMaxWords: 18,
  layer2MinChars: 800,
  passWindowMs: 10 * 60 * 1000,
  firstLineLogMaxChars: 200,
  quoteSnippetMaxChars: 120,
  audiences: {
    operator: {
      hardRules: ['no_filler', 'bare_url', 'id_before_word'],
      softRules: ['first_line_bold', 'first_line_words', 'paragraph_sentences', 'bullet_words'],
      layer2Questions: [
        "Did you answer what was asked, in the reader's words, first?",
        'Is every term and number explained (a number with something to compare it to), or cut?',
        'With a choice: your pick and why, in one line?',
        'Read it as it renders on a phone: is there anything the reader must decode?',
      ],
    },
    others: {
      hardRules: ['no_filler', 'bare_url', 'id_before_word'],
      softRules: [],
      layer2Questions: [
        "Would the recipient, who hasn't seen our work, understand this cold, and does it read as the operator wrote it?",
      ],
    },
  } as Readonly<Record<Audience, AudienceProfile>>,
  fillerOpeners: [
    "I'll",
    'I will',
    "I'm going to",
    'I am going to',
    'Let me',
    'Great',
    'Perfect',
    'Sure',
    'Certainly',
    'Absolutely',
    'Of course',
    'Happy to',
  ],
  signOffs: [
    'Hope this helps',
    'Hope that helps',
    'Feel free to',
    'Happy to help',
    "Don't hesitate to",
    'Reach out if',
    'Ping me if',
  ],
  // Uppercase standards/tech prefixes that look like `TICKET-123` but are plain terms, not opaque IDs.
  nonIdPrefixes: [
    'UTF', 'SHA', 'GPT', 'TLS', 'SSL', 'HTTP', 'ISO', 'RFC', 'AES', 'RSA', 'MD',
    'ARM', 'USB', 'PCI', 'SOC', 'BASE', 'EC', 'ASCII', 'ECMA', 'POSIX', 'IEEE',
    'ANSI', 'MIME', 'IMAP', 'SMTP', 'SNMP', 'LDAP', 'ICMP', 'JSON', 'YAML',
    'TOML', 'HTML', 'XHTML', 'WASM', 'CUDA', 'ROCM', 'AVX', 'SSE', 'IPV',
  ],
} as const

// Hydra tools are pinned to Hydra's MCP servers (or bare names in unit tests); Slack tools match by
// suffix across Slack MCP plugins and Runlayer (`__<hex>` suffix) forms.
const HYDRA_GATED_TOOL_RE = /^(?:mcp__(?:plugin_discord_discord|hydra)__)?(reply|edit_message|decision|send_to_thread)$/
const SLACK_GATED_TOOL_RE = /(?:^|__)(slack_send_message|slack_send_message_draft|slack_schedule_message)(?:__[0-9a-f]{4,})?$/

export const LEGIBILITY_REPORTER_RE = /(?:^|__)report_legibility_gate$/

export function isLegibilityReporterTool(toolName: string): boolean {
  return LEGIBILITY_REPORTER_RE.test(toolName)
}

export function matchGatedTool(toolName: string): GatedTool | undefined {
  const h = HYDRA_GATED_TOOL_RE.exec(toolName)
  if (h) return h[1] as GatedTool
  const s = SLACK_GATED_TOOL_RE.exec(toolName)
  return s ? (s[1] as GatedTool) : undefined
}

const SLACK_ARCHIVE_RE = /^https?:\/\/[^/]*\.slack\.com\//i
const strArg = (v: unknown): string => typeof v === 'string' ? v.trim() : ''

/**
 * Stable key identifying the destination of a gated call so a free pass after a block
 * applies only to the resend of that same (tool, target), never to an unrelated call.
 */
export function targetKeyOf(tool: GatedTool, args: Record<string, unknown>): string {
  switch (tool) {
    case 'reply':
      return `reply:${strArg(args.chat_id)}`
    case 'edit_message':
      return `edit_message:${strArg(args.chat_id) || strArg(args.link)}:${strArg(args.message_id)}`
    case 'decision':
      return `decision:${strArg(args.case)}:${strArg(args.topic)}`
    case 'send_to_thread':
      return `send_to_thread:${strArg(args.target)}`
    case 'slack_send_message':
    case 'slack_send_message_draft':
    case 'slack_schedule_message':
      return `${tool}:${strArg(args.channel_id)}:${strArg(args.thread_ts)}`
  }
}

/**
 * Who reads this outgoing message:
 * - `others`: Slack sends, drafts, schedules, and connector-conversation replies/edits (`chat_id` starting with `slack:` or Slack archive link).
 * - `operator`: replies/edits in an operator thread, decision cards, and public question/result `send_to_thread` calls.
 */
export function audienceOf(tool: GatedTool, args: Record<string, unknown>): Audience {
  if (tool === 'slack_send_message' || tool === 'slack_send_message_draft' || tool === 'slack_schedule_message') {
    return 'others'
  }
  if (tool === 'reply' || tool === 'edit_message') {
    const chatId = strArg(args.chat_id)
    const link = strArg(args.link)
    if (chatId.startsWith('slack:') || SLACK_ARCHIVE_RE.test(link)) return 'others'
  }
  return 'operator'
}

/** Extracts the human-facing text as it will render in chat. */
export function extractGatedText(tool: GatedTool, args: Record<string, unknown>): string {
  if (tool === 'decision') {
    const question = typeof args.question === 'string' ? args.question.trim() : ''
    if (!question) return ''
    const context = typeof args.context === 'string' ? args.context.trim() : ''
    // Decision cards bold the question automatically (app/decisions.ts decisionMessage) and draw context below it.
    return context ? `**${question}**\n\n${context}` : `**${question}**`
  }
  if (tool === 'slack_send_message' || tool === 'slack_send_message_draft' || tool === 'slack_schedule_message') {
    if (typeof args.message === 'string') return args.message
    return typeof args.text === 'string' ? args.text : ''
  }
  return typeof args.text === 'string' ? args.text : ''
}

export type GatedCallTarget =
  | { skip: true; rule: SkipRule }
  | { skip: false; text: string; audience: Audience; targetKey: string }

export function hasActiveDeny(state: LegibilityState, targetKey: string, now: number): boolean {
  const pending = state.pendingDenies.get(targetKey)
  return pending !== undefined && now - pending.at <= LEGIBILITY_RULES.passWindowMs
}

/** Named skip rules applied before any check or daemon call. While a hard deny is pending for the same (tool, target), short resends are NOT skipped so the rewrite is logged and clears the pending deny. */
export function checkSkipRules(
  tool: GatedTool,
  args: Record<string, unknown>,
  opts: { hasPendingDeny?: boolean } = {},
): GatedCallTarget {
  if (tool === 'send_to_thread') {
    const type = typeof args.type === 'string' ? args.type.trim() : ''
    if (type !== 'question' && type !== 'result') return { skip: true, rule: 'send_to_thread_progress' }
    if (args.visibility === 'private') return { skip: true, rule: 'send_to_thread_private' }
  }
  const text = extractGatedText(tool, args)
  const trimmed = text.trim()
  if (!trimmed) {
    if (tool === 'reply' && args.progress !== undefined && args.progress !== null) {
      return { skip: true, rule: 'progress_only' }
    }
    return { skip: true, rule: 'empty_text' }
  }
  if (!opts.hasPendingDeny && trimmed.length < LEGIBILITY_RULES.shortMessageMaxChars) {
    return { skip: true, rule: 'short_message' }
  }
  return { skip: false, text, audience: audienceOf(tool, args), targetKey: targetKeyOf(tool, args) }
}

// ---------------------------------------------------------------------------
// Rendered-Markdown line parser (skips code fences; checks only first line of quote blocks)
// ---------------------------------------------------------------------------

type ParsedLine = {
  lineNo: number
  raw: string
  content: string
  kind: 'prose' | 'bullet' | 'heading' | 'table' | 'source' | 'separator'
  quoted: boolean
}

// Allow any leading indentation so fenced blocks nested under bullets (4+ spaces) are also skipped.
const FENCE_RE = /^\s*(`{3,}|~{3,})/
const QUOTE_RE = /^\s*>\s?(.*)$/
const BULLET_RE = /^\s*(?:[-*+]|\d+[.)])\s+(.+)$/
const HEADING_RE = /^\s*#{1,6}\s+(.+)$/
const TABLE_SEP_RE = /^\s*\|[\s|:-]+\|\s*$/
const HR_RE = /^\s*(?:[-*_]\s*){3,}$/
// Matches `[label](url)`, `[label](url "title")`, `[label](url 'title')`, `[label](<url> "title")`, and nested parens in URLs.
const MASKED_LINK_RE = /\[([^\]]*)\]\(\s*(?:<https?:\/\/[^>\n]+>|(?:[^()\s]+|\([^()\s]*\))+)(?:\s+(?:"[^"\n]*"|'[^'\n]*'|\([^)\n]*\)))?\s*\)/g
const SLACK_MRKDWN_LINK_RE = /<https?:\/\/[^>\s|]+\|([^>]+)>/g
const ANGLE_URL_RE = /<https?:\/\/[^>\s|]+>/g
const BARE_URL_RE = /https?:\/\/[^\s<>()]+/g
const INLINE_CODE_RE = /`([^`]+)`/g

function isSourceListLine(line: string): boolean {
  if (!ANGLE_URL_RE.test(line)) return false
  ANGLE_URL_RE.lastIndex = 0
  const stripped = line
    .replace(BULLET_RE, '$1')
    .replace(ANGLE_URL_RE, '')
    .replace(/^(?:sources?|links?|refs?|references?)\s*:\s*/i, '')
    .replace(/[\s,;·|—–-]+/g, '')
  return stripped.length === 0
}

export function parseRenderedLines(text: string): ParsedLine[] {
  const lines = text.replace(/\r\n?/g, '\n').split('\n')
  const out: ParsedLine[] = []
  let fenceChar = ''
  let fenceLen = 0
  let inQuote = false
  let quoteChecked = false

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i] ?? ''
    const lineNo = i + 1

    const fence = FENCE_RE.exec(raw)
    if (fence) {
      const marker = fence[1] ?? ''
      if (!fenceChar) {
        fenceChar = marker[0] ?? ''
        fenceLen = marker.length
        inQuote = false
        quoteChecked = false
        continue
      }
      if (marker[0] === fenceChar && marker.length >= fenceLen && raw.trim().slice(marker.length).trim() === '') {
        fenceChar = ''
        fenceLen = 0
        continue
      }
    }
    if (fenceChar) continue

    const quote = QUOTE_RE.exec(raw)
    if (quote) {
      const body = (quote[1] ?? '').trim()
      if (!inQuote) {
        inQuote = true
        quoteChecked = false
      }
      // In a quote block, check only the first non-empty line.
      if (quoteChecked || !body) continue
      quoteChecked = true
      out.push(classifyLine(lineNo, raw, body, true))
      continue
    }
    inQuote = false
    quoteChecked = false

    const trimmed = raw.trim()
    if (!trimmed) continue
    out.push(classifyLine(lineNo, raw, trimmed, false))
  }
  return out
}

function classifyLine(lineNo: number, raw: string, content: string, quoted: boolean): ParsedLine {
  if (HR_RE.test(content) || TABLE_SEP_RE.test(content)) return { lineNo, raw, content, kind: 'separator', quoted }
  if (content.startsWith('|') && content.endsWith('|')) return { lineNo, raw, content, kind: 'table', quoted }
  if (isSourceListLine(content)) return { lineNo, raw, content, kind: 'source', quoted }
  if (HEADING_RE.test(content)) return { lineNo, raw, content, kind: 'heading', quoted }
  if (BULLET_RE.test(content)) return { lineNo, raw, content, kind: 'bullet', quoted }
  return { lineNo, raw, content, kind: 'prose', quoted }
}

/** Strips Markdown syntax so word counts reflect what a reader sees. */
export function renderedPlainText(line: string): string {
  return line
    .replace(MASKED_LINK_RE, '$1')
    .replace(SLACK_MRKDWN_LINK_RE, '$1')
    .replace(ANGLE_URL_RE, 'link')
    .replace(INLINE_CODE_RE, '$1')
    .replace(/\*\*([^*\n]+)\*\*/g, '$1')
    .replace(/__([^_\n]+)__/g, '$1')
    .replace(/~~([^~\n]+)~~/g, '$1')
    .replace(/(^|[\s(])\*([^*\n]+)\*(?=[\s).,!?:;]|$)/g, '$1$2')
    .replace(/(^|[\s(])_([^_\n]+)_(?=[\s).,!?:;]|$)/g, '$1$2')
    .trim()
}

export function countWords(text: string): number {
  const plain = renderedPlainText(text)
  if (!plain) return 0
  return plain.split(/\s+/).filter(tok => /[\p{L}\p{N}]/u.test(tok)).length
}

const ABBREVIATIONS = new Set([
  'e.g', 'i.e', 'etc', 'vs', 'mr', 'mrs', 'ms', 'dr', 'jr', 'sr', 'st',
  'no', 'fig', 'approx', 'dept', 'est', 'min', 'max', 'vol', 'pp', 'cf', 'inc', 'ltd',
])

/** Counts sentences in a prose paragraph without splitting on file names, decimals, versions or abbreviations. */
export function countSentences(paragraph: string): number {
  const prepared = paragraph
    .replace(INLINE_CODE_RE, 'CODE')
    .replace(MASKED_LINK_RE, '$1')
    .replace(SLACK_MRKDWN_LINK_RE, '$1')
    .replace(ANGLE_URL_RE, 'LINK')
    .replace(/\*\*|__|~~/g, '')
    .trim()
  if (!prepared) return 0

  let sentences = 0
  const re = /([.!?]+)(?=\s|$|["')\]])/g
  let lastEnd = 0
  let m: RegExpExecArray | null
  while ((m = re.exec(prepared)) !== null) {
    const punct = m[1] ?? ''
    const idx = m.index
    // Require whitespace or end-of-string right after optional closing quote/bracket so `hydra.toml` or `3.14` never splits.
    const afterPunct = prepared.slice(idx + punct.length)
    const afterClose = afterPunct.replace(/^["')\]]+/, '')
    if (afterClose.length > 0 && !/^\s/.test(afterClose)) continue
    if (punct === '.') {
      const before = prepared.slice(0, idx)
      const wordMatch = /([A-Za-z](?:\.[A-Za-z])*)$/.exec(before)
      const matchedWord = wordMatch?.[1]
      if (matchedWord) {
        const w = matchedWord.toLowerCase()
        if (ABBREVIATIONS.has(w) || (matchedWord.length === 1 && /^[A-Z]$/.test(matchedWord))) continue
      }
    }
    const seg = prepared.slice(lastEnd, idx).trim()
    if (/[\p{L}\p{N}]/u.test(seg)) sentences++
    lastEnd = idx + punct.length
  }
  const tail = prepared.slice(lastEnd).trim()
  if (/[\p{L}\p{N}]/u.test(tail)) sentences++
  return sentences
}

// ---------------------------------------------------------------------------
// Layer 1 rule checks (driven by audience profile severity)
// ---------------------------------------------------------------------------

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const LEADING_EMOJI_RE = /^(?:[\p{Extended_Pictographic}\uFE0F\u200D]+\s*)+/u
const BOLD_START_RE = /^(?:[\p{Extended_Pictographic}\uFE0F\u200D]+\s*)*\*\*[^*\n]+\*\*/u
const FILLER_OPENER_RE = new RegExp(`^(${LEGIBILITY_RULES.fillerOpeners.map(escapeRe).join('|')})(?=\\b|[!,.:;—–-])`, 'i')
// "Now" is narration only when used as a discourse transition ("Now, ...", "Now I'll...", "Now let's...", "Now checking..."), not status leads ("Now live: ...").
const NOW_NARRATION_RE = /^(Now)(?=[,!—–-]|\s+(?:I\b|I'll\b|I'm\b|we\b|we'll\b|let\b|let's\b|[a-z]{3,}ing\b))/i
const SIGN_OFF_RE = new RegExp(`^(${LEGIBILITY_RULES.signOffs.map(escapeRe).join('|')})\\b`, 'i')
// "Let me know" is a filler sign-off when closing a message without a concrete ask ("Let me know if you need anything", "Let me know!"), not a question like "Let me know which option...".
const LET_ME_KNOW_SIGN_OFF_RE = /^((?:Please\s+|Just\s+)?Let me know)(?:\s*[!.]?\s*$|\s+(?:if\s+you\s+(?:need|have|want|would\s+like|run\s+into)|if\s+there(?:'s|\s+is)\s+anything|if\s+anything\s+else|what\s+you\s+think)\b)/i
const NON_ID_PREFIXES = new Set<string>(LEGIBILITY_RULES.nonIdPrefixes)
// Ids that must be preceded by a plain word on their line:
// - #1295
// - TICKET-143 (checked against NON_ID_PREFIXES so UTF-8, SHA-256, GPT-4 pass)
// - UUID
// - 7-40 hex commit SHA requiring BOTH a digit and a-f (so plain numbers like 1500000 or dates like 20261223 pass)
// - Slack ID starting with C/D/G/U/W + digit
// - 17-20 digit Discord snowflake
const LEADING_ID_RE = /^(?:#\d+\b|([A-Z]{2,10})-\d+\b|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b|(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,40}\b|[CDGUW](?=[A-Z0-9]*\d)[A-Z0-9]{8,}\b|\d{17,20}\b)/

const clipSnippet = (s: string, max: number = LEGIBILITY_RULES.quoteSnippetMaxChars): string =>
  s.length > max ? `${s.slice(0, max - 1)}…` : s

function severityOf(profile: AudienceProfile, rule: Layer1RuleId): RuleSeverity | undefined {
  if (profile.hardRules.includes(rule)) return 'hard'
  if (profile.softRules.includes(rule)) return 'soft'
  return undefined
}

function addIfEnabled(
  profile: AudienceProfile,
  out: Layer1Violation[],
  rule: Layer1RuleId,
  line: number,
  detail: string,
  quote: string,
): void {
  const severity = severityOf(profile, rule)
  if (severity) out.push({ rule, severity, line, detail, quote })
}

function checkFirstLine(first: ParsedLine, profile: AudienceProfile, out: Layer1Violation[]): void {
  const content = first.content
  const isBold = first.kind === 'heading' || BOLD_START_RE.test(content)
  if (!isBold) {
    addIfEnabled(profile, out, 'first_line_bold', first.lineNo, 'first line must be bold (**...**) with the answer', clipSnippet(content))
  }
  const stripped = first.kind === 'heading' ? content.replace(HEADING_RE, '$1')
    : first.kind === 'bullet' ? content.replace(BULLET_RE, '$1') : content
  const words = countWords(stripped)
  if (words > LEGIBILITY_RULES.firstLineMaxWords) {
    addIfEnabled(profile, out, 'first_line_words', first.lineNo, `(${words} words): the first line is at most ${LEGIBILITY_RULES.firstLineMaxWords} words`, clipSnippet(content))
  }
  const openerPlain = renderedPlainText(stripped).replace(LEADING_EMOJI_RE, '').trim()
  const opener = FILLER_OPENER_RE.exec(openerPlain) ?? NOW_NARRATION_RE.exec(openerPlain)
  if (opener) {
    addIfEnabled(profile, out, 'no_filler', first.lineNo, `remove filler opener ("${opener[1]}")`, clipSnippet(content))
  }
}

function checkParagraphs(lines: ParsedLine[], rawLines: string[], profile: AudienceProfile, out: Layer1Violation[]): void {
  if (!severityOf(profile, 'paragraph_sentences')) return
  let i = 0
  while (i < lines.length) {
    const first = lines[i]
    if (!first || first.kind !== 'prose') { i++; continue }
    const group: ParsedLine[] = [first]
    let j = i + 1
    while (j < lines.length) {
      const curr = lines[j]
      const prev = lines[j - 1]
      if (!curr || !prev || curr.kind !== 'prose' || curr.quoted || prev.quoted) break
      let blankBetween = false
      for (let ln = prev.lineNo; ln < curr.lineNo - 1; ln++) {
        if (rawLines[ln]?.trim() === '') { blankBetween = true; break }
      }
      if (blankBetween) break
      group.push(curr)
      j++
    }
    const text = group.map(l => l.content).join(' ')
    const sentences = countSentences(text)
    if (sentences > LEGIBILITY_RULES.paragraphMaxSentences) {
      addIfEnabled(profile, out, 'paragraph_sentences', first.lineNo, `(${sentences} sentences): a paragraph is at most ${LEGIBILITY_RULES.paragraphMaxSentences} sentences`, clipSnippet(first.content))
    }
    i = j
  }
}

function checkLineRules(lines: ParsedLine[], profile: AudienceProfile, out: Layer1Violation[]): void {
  for (const line of lines) {
    if (line.kind === 'separator') continue

    if (line.kind === 'bullet') {
      const body = line.content.replace(BULLET_RE, '$1')
      const words = countWords(body)
      if (words > LEGIBILITY_RULES.bulletMaxWords) {
        addIfEnabled(profile, out, 'bullet_words', line.lineNo, `(${words} words): a bullet is at most ${LEGIBILITY_RULES.bulletMaxWords} words`, clipSnippet(line.content))
      }
    }

    // Bare URL check: inline code, `[label](url)`, `<url>`, and `<url|label>` are all valid wrapped/masked forms.
    if (line.kind !== 'source') {
      const stripped = line.content
        .replace(INLINE_CODE_RE, '')
        .replace(MASKED_LINK_RE, '')
        .replace(SLACK_MRKDWN_LINK_RE, '')
        .replace(ANGLE_URL_RE, '')
      const hasBare = BARE_URL_RE.test(stripped)
      BARE_URL_RE.lastIndex = 0
      if (hasBare) {
        addIfEnabled(profile, out, 'bare_url', line.lineNo, 'mask bare URL as [text](url) or <url>', clipSnippet(line.content))
      }
    }

    if (line.kind !== 'table' && line.kind !== 'source') {
      const body = line.kind === 'bullet' ? line.content.replace(BULLET_RE, '$1')
        : line.kind === 'heading' ? line.content.replace(HEADING_RE, '$1')
        : line.content
      const plain = renderedPlainText(body).replace(LEADING_EMOJI_RE, '').replace(/^[([{"'`]+/, '').trim()
      const id = LEADING_ID_RE.exec(plain)
      if (id && !(id[1] && NON_ID_PREFIXES.has(id[1]))) {
        addIfEnabled(profile, out, 'id_before_word', line.lineNo, `put a plain word before id "${id[0]}"`, clipSnippet(line.content))
      }
    }
  }

  // Sign-off filler check: closing line only (never flags mid-message prose or concrete questions).
  const last = [...lines].reverse().find(l => l.kind !== 'separator')
  if (last && last.kind === 'prose' && !last.quoted) {
    const plain = renderedPlainText(last.content).replace(LEADING_EMOJI_RE, '').trim()
    const signOff = SIGN_OFF_RE.exec(plain) ?? LET_ME_KNOW_SIGN_OFF_RE.exec(plain)
    if (signOff) {
      addIfEnabled(profile, out, 'no_filler', last.lineNo, `remove sign-off ("${signOff[1]}")`, clipSnippet(last.content))
    }
  }
}

export function checkLayer1(text: string, audience: Audience = 'operator'): Layer1Violation[] {
  const profile = LEGIBILITY_RULES.audiences[audience]
  const rawLines = text.replace(/\r\n?/g, '\n').split('\n')
  const lines = parseRenderedLines(text)
  const first = lines[0]
  if (!first) return []
  const out: Layer1Violation[] = []
  checkFirstLine(first, profile, out)
  checkParagraphs(lines, rawLines, profile, out)
  checkLineRules(lines, profile, out)
  return out
}

export function firstLineOf(text: string): string {
  const lines = parseRenderedLines(text)
  const raw = lines[0]?.content ?? text.trim().split(/\r?\n/, 1)[0] ?? ''
  return clipSnippet(raw, LEGIBILITY_RULES.firstLineLogMaxChars)
}

const formatViolation = (v: Layer1Violation): string =>
  `- line ${v.line}${v.detail.startsWith('(') ? ` ${v.detail}` : `: ${v.detail}`} — "${v.quote}"`

export function formatLayer1Deny(hard: readonly Layer1Violation[], soft: readonly Layer1Violation[] = []): string {
  const parts = [`Legibility gate (Layer 1) — fix these and resend (your next send passes):\n${hard.map(formatViolation).join('\n')}`]
  if (soft.length > 0) parts.push(`Soft notes (non-blocking):\n${soft.map(formatViolation).join('\n')}`)
  return parts.join('\n')
}

export function formatSoftNote(soft: readonly Layer1Violation[]): string {
  return `Legibility note (soft, message was sent):\n${soft.map(formatViolation).join('\n')}`
}

export function formatLayer2Deny(length: number, audience: Audience, soft: readonly Layer1Violation[] = []): string {
  const qs = LEGIBILITY_RULES.audiences[audience].layer2Questions.map(q => `- ${q}`).join('\n')
  const parts = [`Legibility gate (Layer 2, ${length} chars > ${LEGIBILITY_RULES.layer2MinChars}) — review before resending (a resend, changed or not, passes):\n${qs}`]
  if (soft.length > 0) parts.push(`Soft notes (non-blocking):\n${soft.map(formatViolation).join('\n')}`)
  return parts.join('\n')
}

// ---------------------------------------------------------------------------
// Per-session state & never-block-twice decision engine
// ---------------------------------------------------------------------------

/** Pure 64-bit dual-lane FNV-1a hex hash (no node:crypto import needed in mod sandbox). */
export function hashText(text: string): string {
  let h1 = 0x811c9dc5
  let h2 = 0x9e3779b9
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i)
    h1 ^= c
    h1 = Math.imul(h1, 0x01000193)
    h2 ^= c ^ (i & 0xff)
    h2 = Math.imul(h2, 0x85ebca6b)
  }
  return (h1 >>> 0).toString(16).padStart(8, '0') + (h2 >>> 0).toString(16).padStart(8, '0')
}

type PendingDeny = {
  hash: string
  at: number
  audience: Audience
  layer: 1 | 2
  hardRulesFired: Layer1RuleId[]
  softRulesFired: Layer1RuleId[]
  len: number
  firstLine: string
}

export type LegibilityState = {
  pendingDenies: Map<string, PendingDeny>
  deniedHashes: Map<string, number>
  passedHashes: Set<string>
  layer2PassedEdits: Map<string, number>
  reset: () => void
}

export function createLegibilityState(): LegibilityState {
  const state: LegibilityState = {
    pendingDenies: new Map(),
    deniedHashes: new Map(),
    passedHashes: new Set(),
    layer2PassedEdits: new Map(),
    reset() {
      state.pendingDenies.clear()
      state.deniedHashes.clear()
      state.passedHashes.clear()
      state.layer2PassedEdits.clear()
    },
  }
  return state
}

const uniqueRules = (vs: readonly Layer1Violation[]): Layer1RuleId[] => [...new Set(vs.map(v => v.rule))]

/**
 * Pure decision: evaluates Layer 1 (hard + soft) and Layer 2 against the audience profile and
 * per-session state without mutating it. Call `decision.commit()` only after the daemon confirms
 * the gate is enabled and recorded the event.
 */
export function evaluateLegibility(
  state: LegibilityState,
  tool: GatedTool,
  audience: Audience,
  targetKey: string,
  text: string,
  now: number,
): LegibilityDecision {
  const hash = hashText(text)
  const len = text.length
  const firstLine = firstLineOf(text)

  // Next gated call to the same (tool, target) within 10 minutes of a hard deny passes, whatever its text.
  const prev = state.pendingDenies.get(targetKey)
  if (prev && now - prev.at <= LEGIBILITY_RULES.passWindowMs) {
    const rulesFired = [...prev.hardRulesFired, ...prev.softRulesFired]
    const logEntry: LegibilityReportArgs = {
      tool,
      audience,
      layer: prev.layer,
      rules_fired: rulesFired,
      hard_rules_fired: prev.hardRulesFired,
      soft_rules_fired: prev.softRulesFired,
      len_before: prev.len,
      first_line_before: prev.firstLine,
      passed: true,
      len_after: len,
      first_line_after: firstLine,
      changed: hash !== prev.hash,
    }
    return {
      action: 'allow',
      logEntry,
      commit: () => {
        state.pendingDenies.delete(targetKey)
        state.passedHashes.add(hash)
        if (tool === 'edit_message' && prev.layer === 2) state.layer2PassedEdits.set(targetKey, now)
      },
    }
  }

  // A text already passed passes again; an exact denied text within 10 minutes also passes (never block twice).
  const deniedAt = state.deniedHashes.get(hash)
  const recentlyDenied = deniedAt !== undefined && now - deniedAt <= LEGIBILITY_RULES.passWindowMs
  if (state.passedHashes.has(hash) || recentlyDenied) {
    const logEntry: LegibilityReportArgs = {
      tool,
      audience,
      rules_fired: [],
      hard_rules_fired: [],
      soft_rules_fired: [],
      len_before: len,
      first_line_before: firstLine,
      passed: true,
    }
    return {
      action: 'allow',
      logEntry,
      commit: () => {
        if (prev) state.pendingDenies.delete(targetKey)
        state.passedHashes.add(hash)
      },
    }
  }

  // Layer 1: deterministic rules for this audience, split into hard (blocking) and soft (nudge).
  const violations = checkLayer1(text, audience)
  const hard = violations.filter(v => v.severity === 'hard')
  const soft = violations.filter(v => v.severity === 'soft')
  const hardRulesFired = uniqueRules(hard)
  const softRulesFired = uniqueRules(soft)
  const rulesFired = [...hardRulesFired, ...softRulesFired]

  if (hard.length > 0) {
    const logEntry: LegibilityReportArgs = {
      tool,
      audience,
      layer: 1,
      rules_fired: rulesFired,
      hard_rules_fired: hardRulesFired,
      soft_rules_fired: softRulesFired,
      len_before: len,
      first_line_before: firstLine,
      passed: false,
    }
    return {
      action: 'deny',
      layer: 1,
      denyReason: formatLayer1Deny(hard, soft),
      logEntry,
      commit: () => {
        state.pendingDenies.set(targetKey, { hash, at: now, audience, layer: 1, hardRulesFired, softRulesFired, len, firstLine })
        state.deniedHashes.set(hash, now)
      },
    }
  }

  // Layer 2 (hard): judgment questions once for messages over 800 characters.
  // For edit_message on the same message id, do not re-trigger Layer 2 within 10 minutes after an edit already cleared it.
  const editLayer2At = tool === 'edit_message' ? state.layer2PassedEdits.get(targetKey) : undefined
  const editClearedLayer2 = editLayer2At !== undefined && now - editLayer2At <= LEGIBILITY_RULES.passWindowMs
  if (len > LEGIBILITY_RULES.layer2MinChars && !editClearedLayer2) {
    const logEntry: LegibilityReportArgs = {
      tool,
      audience,
      layer: 2,
      rules_fired: rulesFired,
      hard_rules_fired: [],
      soft_rules_fired: softRulesFired,
      len_before: len,
      first_line_before: firstLine,
      passed: false,
    }
    return {
      action: 'deny',
      layer: 2,
      denyReason: formatLayer2Deny(len, audience, soft),
      logEntry,
      commit: () => {
        state.pendingDenies.set(targetKey, { hash, at: now, audience, layer: 2, hardRulesFired: [], softRulesFired, len, firstLine })
        state.deniedHashes.set(hash, now)
      },
    }
  }

  // Soft-only violations: allow the call and return the failing lines as a note in hook context.
  if (soft.length > 0) {
    const logEntry: LegibilityReportArgs = {
      tool,
      audience,
      layer: 1,
      rules_fired: rulesFired,
      hard_rules_fired: [],
      soft_rules_fired: softRulesFired,
      len_before: len,
      first_line_before: firstLine,
      passed: true,
    }
    return {
      action: 'allow',
      softNote: formatSoftNote(soft),
      logEntry,
      commit: () => {
        if (prev) state.pendingDenies.delete(targetKey)
        state.passedHashes.add(hash)
      },
    }
  }

  // Clean pass.
  const logEntry: LegibilityReportArgs = {
    tool,
    audience,
    rules_fired: [],
    hard_rules_fired: [],
    soft_rules_fired: [],
    len_before: len,
    first_line_before: firstLine,
    passed: true,
  }
  return {
    action: 'allow',
    logEntry,
    commit: () => {
      if (prev) state.pendingDenies.delete(targetKey)
      state.passedHashes.add(hash)
    },
  }
}
