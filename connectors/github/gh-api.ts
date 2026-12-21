// GitHub's REST API through fetch, with the token `gh` is logged in with: non-blocking and rate-limit aware.
import { execSync } from 'child_process'
import { nowMs } from '../../shared/clock.js'

let ghToken: string | null = null
let rateLimitWarned = false

export function loadGhToken(): string | null {
  if (ghToken) return ghToken
  try {
    ghToken = execSync('gh auth token 2>/dev/null', { encoding: 'utf8', timeout: 5000, killSignal: 'SIGKILL' }).trim()
    return ghToken
  } catch {
    process.stderr.write('daemon: pr-watch: failed to get gh auth token\n')
    return null
  }
}

type Cached = { etag: string; body: unknown; usedAt: number }
const cache = new Map<string, Cached>()
const CACHE_IDLE_MS = 15 * 60 * 1000

// null: no token, the rate limit spent, or the call failed (each logged); the caller holds its read position.
export async function ghApiFetch(endpoint: string): Promise<unknown> {
  const token = loadGhToken()
  if (!token) return null

  const hit = cache.get(endpoint)
  try {
    const resp = await fetch(`https://api.github.com/${endpoint}`, {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        ...hit && { 'If-None-Match': hit.etag },
      },
      signal: AbortSignal.timeout(15_000),
    })

    // Rate-limit awareness
    const remaining = resp.headers.get('X-RateLimit-Remaining')
    if (remaining !== null) {
      const rem = parseInt(remaining)
      if (rem < 100 && !rateLimitWarned) {
        rateLimitWarned = true
        process.stderr.write(`daemon: pr-watch: rate limit low (${rem} remaining) — consider reducing watch count\n`)
      } else if (rem >= 500) {
        rateLimitWarned = false
      }
      if (rem === 0) {
        const resetAt = resp.headers.get('X-RateLimit-Reset')
        const resetIn = resetAt ? Math.max(0, parseInt(resetAt) - Math.floor(nowMs() / 1000)) : '?'
        process.stderr.write(`daemon: pr-watch: rate limited — resets in ${resetIn}s, skipping poll cycle\n`)
        return null
      }
    }

    const now = nowMs()
    if (resp.status === 304 && hit) {
      hit.usedAt = now
      return hit.body
    }

    if (!resp.ok) {
      process.stderr.write(`daemon: pr-watch: gh api ${resp.status} for ${endpoint}: ${(await resp.text()).slice(0, 200)}\n`)
      return null
    }

    const body = await resp.json()
    const etag = resp.headers.get('ETag')
    if (etag) cache.set(endpoint, { etag, body, usedAt: now })
    for (const [key, entry] of cache) if (entry.usedAt < now - CACHE_IDLE_MS) cache.delete(key)
    return body
  } catch (err) {
    process.stderr.write(`daemon: pr-watch: gh api failed for ${endpoint}: ${err instanceof Error ? err.message : err}\n`)
    return null
  }
}

// A PR on GitHub: what a WatchEntry and a parsed PR URL both carry.
export type PrRef = { owner: string; repo: string; prNumber: number }

let login: string | undefined
/** The account the token is logged in as: asked once, and again after an ask that failed. */
export async function ghLogin(api: (endpoint: string) => Promise<unknown> = ghApiFetch): Promise<string | undefined> {
  login ??= ((await api('user')) as { login?: string } | null)?.login
  return login
}
export const _resetGhLoginForTesting = (): void => { login = undefined }
export const _setGhTokenForTesting = (token: string | null): void => { ghToken = token }
export const _clearGhCacheForTesting = (): void => { cache.clear() }
