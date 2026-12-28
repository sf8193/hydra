// Fails PRs that touch web UI files without an embedded screenshot in the PR body.
//   echo "web/settings.tsx" | PR_BODY="..." bun scripts/check-ui-screenshots.ts

export type CheckResult =
  | { ok: true; skipped?: boolean }
  | { ok: false; uiFiles: string[]; message: string }

const CAPTURE_CMD = 'bun scripts/capture-ui.ts /tmp/shots <routes>'
const HTML_COMMENT = /<!--[\s\S]*?-->/g
const MD_IMAGE = /!\[[^\]]*\]\(\s*(?:https?:\/\/|\.?\/)[^)\s]+\s*\)/i
const HTML_IMG = /<img\s[^>]*\bsrc=["']\s*[^"'\s][^"']*["']/i

export function isUiFile(path: string): boolean {
  const p = path.replace(/^\.\//, '')
  return p === 'web/index.html'
    || /^web\/style\/.+\.css$/.test(p)
    || /^web\/(?!__tests__\/).+\.tsx$/.test(p)
}

export function hasEmbeddedScreenshot(prBody: string): boolean {
  const visible = prBody.replace(HTML_COMMENT, '')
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
    message: `UI screenshot check failed: PR changes web UI file(s) with no embedded screenshot in the PR body.\n${list}\n\nCapture screenshots and embed them in the PR description:\n  ${CAPTURE_CMD}`,
  }
}

if (import.meta.main) {
  const raw = process.env.CHANGED_FILES !== undefined
    ? process.env.CHANGED_FILES
    : await Bun.stdin.text()
  const files = raw.split(/\r?\n/).filter(Boolean)
  const result = checkUiScreenshots(files, process.env.PR_BODY ?? '')
  if (!result.ok) {
    console.error(result.message)
    process.exit(1)
  }
  console.log(result.skipped ? 'No web UI files changed; screenshot check skipped.' : 'UI screenshot check passed.')
}
