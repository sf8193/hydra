// The PR a working directory's branch has open, found with `gh pr view` there: for a bare `watch` or a `watch_pr` with no URL.
import { parsePrUrl } from './pr-watch.js'

export const WATCH_ERRORS = {
  NO_SESSION: 'bare `watch` only works in a session thread — provide a PR URL',
  NO_CWD: 'no URL provided and could not determine session cwd — provide a PR URL',
  NO_PR: 'no open PR found on current branch — provide a PR URL',
  PR_CLOSED: (url: string, state: string) => `PR ${url} is ${state} — provide a URL for the current PR`,
  INVALID_URL: (url: string) => `detected URL from current branch but it doesn't look like a GitHub PR: ${url}`,
} as const

export type DetectResult =
  | { ok: true; url: string }
  | { ok: false; reason: string }

export async function detectPrUrl(cwd: string): Promise<DetectResult> {
  process.stderr.write(`daemon: pr-watch: detecting PR from cwd=${cwd}\n`)
  try {
    const proc = Bun.spawn(['gh', 'pr', 'view', '--json', 'url,state', '-q', '[.url, .state] | join("\\t")'], {
      cwd,
      stdout: 'pipe',
      stderr: 'pipe',
    })
    const result = await Promise.race([
      (async () => {
        const stdout = await new Response(proc.stdout).text()
        const exitCode = await proc.exited
        return { stdout, exitCode }
      })(),
      new Promise<never>((_, reject) =>
        setTimeout(() => { proc.kill(); reject(new Error('timeout')) }, 15_000)
      ),
    ])
    if (result.exitCode !== 0) return { ok: false, reason: WATCH_ERRORS.NO_PR }

    const [url, state] = result.stdout.trim().split('\t')
    if (!url || !url.startsWith('https://')) return { ok: false, reason: WATCH_ERRORS.NO_PR }

    if (!parsePrUrl(url)) return { ok: false, reason: WATCH_ERRORS.INVALID_URL(url) }

    if (state && state.toLowerCase() !== 'open') {
      return { ok: false, reason: WATCH_ERRORS.PR_CLOSED(url, state) }
    }

    return { ok: true, url }
  } catch {
    return { ok: false, reason: WATCH_ERRORS.NO_PR }
  }
}

/** The PR a `watch` names: the given URL, else the one open on the branch checked out in `cwd`. */
export async function resolvePrUrl(url: string | undefined, cwd: string | undefined): Promise<DetectResult> {
  if (url) return { ok: true, url }
  if (!cwd) return { ok: false, reason: WATCH_ERRORS.NO_CWD }
  return detectPrUrl(cwd)
}
