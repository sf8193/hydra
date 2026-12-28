// Fails PRs that touch web UI files without a hosted screenshot embedded in the PR body.
//   echo "web/settings.tsx" | PR_BODY="..." bun scripts/check-ui-screenshots.ts

export type CheckResult =
  | { ok: true; skipped?: boolean }
  | { ok: false; uiFiles: string[]; message: string }

const CODE_FENCE = /^ {0,3}(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:^ {0,3}\1[ \t]*(?=\r?\n|$)|(?![\s\S]))/gm
const INLINE_CODE = /(`+)[\s\S]*?\1/g
const HTML_COMMENT = /<!--(?:>|->|[\s\S]*?(?:-->|$))/g
const MD_IMAGE = /(?<!\\)(?:\\\\)*!\[[^\]]*\]\(\s*https?:\/\/[^)\s]+(?:\s+(?:"[^"]*"|'[^']*'))?\s*\)/i
const HTML_IMG = /<img\s(?:[^>]*\s)?src=(["'])\s*https?:\/\/[^"'\s]+\s*\1[^>]*>/i

const isUiFile = (path: string) =>
  path === 'web/build.ts'
  || /^web\/style\/.+\.css$/.test(path)
  || /^web\/(?!__tests__\/).+\.tsx$/.test(path)

const hasEmbeddedScreenshot = (prBody: string) => {
  const visible = prBody.replace(CODE_FENCE, '').replace(INLINE_CODE, '').replace(HTML_COMMENT, '')
  return MD_IMAGE.test(visible) || HTML_IMG.test(visible)
}

export function checkUiScreenshots(files: readonly string[], body: string): CheckResult {
  const uiFiles = files.map(f => f.trim()).filter(isUiFile)
  if (uiFiles.length === 0) return { ok: true, skipped: true }
  if (hasEmbeddedScreenshot(body)) return { ok: true }
  const list = uiFiles.map(f => `  - ${f}`).join('\n')
  return {
    ok: false,
    uiFiles,
    message: `UI screenshot check failed: PR changes web UI file(s) with no hosted screenshot in the PR body.\n${list}\n\nEmbed dark and light phone (390×844) and desktop (1440×900) PNGs in the PR description (drag-and-drop on GitHub or an orphan pr-assets/<slug> branch).`,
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
