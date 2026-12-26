// The Antigravity subscription's quota, from `agy usage`, which makes no model call. Read for the web Fleet page alone. A session on an API
// key does not draw on it, and with a key agy refuses to say. Each ask starts the MCP servers in agy's config, as any run of agy does.

import { mkdirSync } from 'fs'
import { join } from 'path'
import { STATE_DIR } from '../infra/config.js'
import { nowMs } from '../shared/clock.js'
import type { Limit } from '../shared/web-fleet.js'
import { engineCommand } from './engine-program.js'

/** The least time between two asks. Longer than the time limit on one. */
const ASK_EVERY_MS = 5 * 60_000
const TIMEOUT_MS = 10_000
/** How long the last good reading outlives the asks that fail after it. */
const KEEP_MS = 30 * 60_000

/** What `agy usage --json` printed, or undefined when it could not be run. Its own empty folder: no project's settings apply. */
async function ask(): Promise<string | undefined> {
  try {
    const cwd = join(STATE_DIR, 'agy-usage')
    mkdirSync(cwd, { recursive: true, mode: 0o700 })
    const { GEMINI_API_KEY: _, ...env } = process.env
    const run = Bun.spawn([engineCommand('agy')!, 'usage', '--json'], { cwd, env: { ...env, AGY_CLI_DISABLE_AUTO_UPDATE: '1' }, stdin: 'ignore', stdout: 'pipe', stderr: 'ignore', timeout: TIMEOUT_MS, killSignal: 'SIGKILL' })
    const out = await new Response(run.stdout).text()
    return await run.exited === 0 ? out : undefined
  } catch { return undefined }
}

type Bucket = { window?: unknown; remaining_fraction?: unknown; reset_time?: unknown }
type Usage = { status?: unknown; command?: { data?: { groups?: { name?: unknown; buckets?: Bucket[] }[] } } }

/** Each group's windows; undefined for anything but agy's successful answer. */
function parse(out: string, at: number): Limit[] | undefined {
  try {
    const usage = JSON.parse(out) as Usage
    const groups = usage.command?.data?.groups
    if (usage.status !== 'SUCCESS' || !groups) return undefined
    return groups.flatMap(group => (group.buckets ?? []).flatMap(({ window, remaining_fraction: left, reset_time: resets }) => {
      if (typeof window !== 'string' || typeof left !== 'number') return []
      const label = `Antigravity subscription, ${window}${groups.length > 1 ? ` (${group.name})` : ''}`
      return [{ label, left: Math.round(left * 1000) / 10, ...(typeof resets === 'string' && { resets }), at }]
    }))
  } catch { return undefined }
}

/** `keyed`: agy sessions here run on an API key, so the figure is not theirs. */
export function agyUsage(keyed: () => boolean, run: () => Promise<string | undefined> = ask) {
  let good: { limits: Limit[]; at: number } | undefined
  let askedAt = -Infinity, failing = false
  /** The last reading, at once: an ask it starts is for a later call. */
  return (): Limit[] => {
    const now = nowMs()
    if (now - askedAt >= ASK_EVERY_MS) {
      askedAt = now
      void run().then(out => {
        const at = nowMs(), limits = out === undefined ? undefined : parse(out, at)
        if (limits) good = { limits, at }
        // Said once when the asks start failing, not at every one.
        else if (!failing) process.stderr.write('daemon: agy: `agy usage --json` failed, so Fleet drops its quota once the last reading is old\n')
        failing = !limits
      })
    }
    if (!good || now - good.at >= KEEP_MS) return []
    const unused = keyed() ? { unused: 'sessions here use the API key' } : {}
    return good.limits.filter(l => !(Date.parse(l.resets ?? '') <= now)).map(l => ({ ...l, ...unused }))
  }
}
