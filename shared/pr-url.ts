const ADDRESS = /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+/.source
/** A PR's https address on github.com, and nothing that only mentions one. */
export const PR = new RegExp(`${ADDRESS}(?:[/?#]|$)`)
const PAGE = new RegExp(`${ADDRESS}(?:/files)?/*(?:\\?[^#]*)?$`)
const onGithub = (raw: string): string => raw.replace(/^https?:\/\/github\.com\//i, 'https://github.com/')

/** The owner, repo and number a GitHub PR URL names, or null when it is not one. */
export function parsePrUrl(url: string): { owner: string; repo: string; prNumber: number } | null {
  const match = url.match(/github\.com\/([^/]+)\/([^/]+)\/pull\/(\d+)/)
  if (match) {
    return { owner: match[1], repo: match[2], prNumber: parseInt(match[3]) }
  }
  return null
}

/** Validates a GitHub PR URL (accepting http:// or https://) and returns its canonical lowercase https URL and number. */
export function canonicalPr(raw: string): { prUrl: string; prNumber: number } | null {
  const normalized = onGithub(raw)
  if (!PR.test(normalized)) return null
  const parsed = parsePrUrl(normalized)
  if (!parsed) return null
  return { prUrl: `https://github.com/${parsed.owner.toLowerCase()}/${parsed.repo.toLowerCase()}/pull/${parsed.prNumber}`, prNumber: parsed.prNumber }
}

/** One name for a PR however its address is spelled; any other address is its own. */
export const prKey = (url: string): string => canonicalPr(url)?.prUrl ?? url

/** Whether an address is the PR's own page, or its /files, whatever its query: not a comment or a commit in it. */
export const isPrPage = (url: string): boolean => PAGE.test(onGithub(url))
