// Fails PRs that touch web UI files without a hosted screenshot embedded in the PR body.
//   echo "web/settings.tsx" | PR_BODY="..." bun scripts/check-ui-screenshots.ts

export type CheckResult =
  | { ok: true; skipped?: boolean }
  | { ok: false; uiFiles: string[]; message: string }

const FENCE_OPEN = /^ {0,3}(?:(`{3,})[^`\n]*|(~{3,})[^\n]*)$/
const MD_IMAGE = /(?<!\\)(?:\\\\)*!\[[^\]]*\]\(\s*https?:\/\/[^)\s]+(?:\s+(?:"[^"]*"|'[^']*'))?\s*\)/i
const HTML_ATTR = String.raw`[^>\s="'/]+(?:=(?:"[^"]*"|'[^']*'|[^\s>"']+))?`
const HTML_IMG = new RegExp(`<img\\s+(?:${HTML_ATTR}\\s+)*src=(["'])\\s*https?:\\/\\/[^"'\\s]+\\s*\\1(?:\\s+${HTML_ATTR})*\\s*\\/?>`, 'i')

const isUiFile = (path: string) =>
  path === 'web/build.ts'
  || /^web\/style\/.+\.css$/.test(path)
  || /^web\/(?!__tests__\/).+\.tsx$/.test(path)

function readLine(src: string, start: number): { line: string; next: number } {
  const nl = src.indexOf('\n', start)
  const end = nl === -1 ? src.length : nl
  const lineEnd = end > start && src[end - 1] === '\r' ? end - 1 : end
  return { line: src.slice(start, lineEnd), next: nl === -1 ? src.length : nl + 1 }
}

function findClosingTicks(src: string, start: number, n: number): number {
  let j = start
  while (j < src.length) {
    if (src[j] === '\n') {
      // Inline code spans never cross a blank line, a block-start HTML comment, or a fenced code block.
      const { line } = readLine(src, j + 1)
      if (/^[ \t]*$|^[ \t]*<!--/.test(line) || FENCE_OPEN.test(line)) return -1
      j++
      continue
    }
    if (src[j] === '`') {
      let m = 0
      while (src[j + m] === '`') m++
      if (m === n) return j
      j += m
      continue
    }
    j++
  }
  return -1
}

function stripHidden(src: string): string {
  let out = ''
  let i = 0
  while (i < src.length) {
    const ch = src[i]!
    if ((i === 0 || src[i - 1] === '\n') && (ch === ' ' || ch === '`' || ch === '~')) {
      const { line, next } = readLine(src, i)
      const m = line.match(FENCE_OPEN)
      if (m) {
        const run = m[1] ?? m[2]!
        const closeRe = new RegExp(`^ {0,3}${run[0]!}{${run.length},}[ \\t]*$`)
        let j = next
        while (j < src.length) {
          const cur = readLine(src, j)
          j = cur.next
          if (closeRe.test(cur.line)) break
        }
        i = j
        continue
      }
    }
    if (ch === '<' && src.startsWith('<!--', i)) {
      out += '\n'
      if (src.startsWith('<!-->', i)) { i += 5; continue }
      if (src.startsWith('<!--->', i)) { i += 6; continue }
      const end = src.indexOf('-->', i + 4)
      i = end === -1 ? src.length : end + 3
      continue
    }
    if (ch === '`') {
      let slashes = 0
      for (let k = i - 1; k >= 0 && src[k] === '\\'; k--) slashes++
      if (slashes % 2 === 1) { out += ch; i++; continue }
      let n = 0
      while (src[i + n] === '`') n++
      const close = findClosingTicks(src, i + n, n)
      if (close !== -1) { out += '\n'; i = close + n; continue }
      out += src.slice(i, i + n)
      i += n
      continue
    }
    out += ch
    i++
  }
  return out
}

export function checkUiScreenshots(files: readonly string[], body: string): CheckResult {
  const uiFiles = files.map(f => f.trim()).filter(isUiFile)
  if (uiFiles.length === 0) return { ok: true, skipped: true }
  const visible = stripHidden(body)
  if (MD_IMAGE.test(visible) || HTML_IMG.test(visible)) return { ok: true }
  const list = uiFiles.map(f => `  - ${f}`).join('\n')
  return {
    ok: false,
    uiFiles,
    message: `UI screenshot check failed: PR changes web UI file(s) with no hosted screenshot in the PR body.\n${list}\n\nGenerate dark and light phone (390×844) and desktop (1440×900) PNGs with \`bun scripts/capture-ui.ts /tmp/shots [routes...]\` and embed them in the PR description (drag-and-drop on GitHub or an orphan pr-assets/<slug> branch).`,
  }
}

if (import.meta.main) {
  const files = (await Bun.stdin.text()).split(/\r?\n/).filter(Boolean)
  const result = checkUiScreenshots(files, process.env.PR_BODY ?? '')
  if (!result.ok) {
    console.error(result.message)
    process.exit(1)
  }
  console.log(result.skipped ? 'No web UI files changed; screenshot check skipped.' : 'UI screenshot check passed.')
}
