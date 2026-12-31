// `hydra slack auto-enable-events`: the operator hands over the token hydra turns a Slack app's live events back on with, once.

import { mkdirSync } from 'fs'
import { configTokenPath, AUTO_ENABLE_EVENTS, SlackConfigToken } from '../connectors/slack/config-token.js'
import { atomicWriteFileSync } from '../infra/atomic-write.js'
import { nowMs } from '../shared/clock.js'
import type { FetchLike } from './init-http.js'
import { InputClosedError } from './init.js'

export type AutoEnableEventsIO = { ask: (prompt: string, opts?: { secret?: boolean }) => Promise<string>; close: () => void; log: (line: string) => void; error: (line: string) => void; fetch: FetchLike; stateDir: string }

export const AUTO_ENABLE_EVENTS_USAGE = `usage: hydra [--daemon <name>|--state-dir <dir>] slack ${AUTO_ENABLE_EVENTS}   (it asks for the token, or reads it from stdin; never pass it as an argument)`

/** Its exit code. */
export async function autoEnableEvents(io: AutoEnableEventsIO): Promise<number> {
  const file = configTokenPath(io.stateDir)
  const fail = (why: string): number => { io.error(`error: ${why}`); return 1 }
  try {
    io.log([
      'When Slack switches off a Slack app\'s live events, hydra can switch them back on by itself. It needs a token from you, once.',
      '1. Open https://api.slack.com/apps and find "Your App Configuration Tokens".',
      '2. Click Generate Token and pick the workspace your app is in.',
      '3. Copy the Refresh Token (it starts with xoxe-) and paste it here.',
      'The token can change the settings of every app you manage in that workspace. Hydra uses it only to send an app its own settings back.',
    ].join('\n'))
    const token = await io.ask('Refresh token: ', { secret: true })
    if (/^xoxe\.xoxp-/.test(token)) return fail('that is the access token. Copy the one called Refresh Token; it starts with xoxe-. Nothing was saved.')
    if (!/^xoxe-\S+$/.test(token)) return fail('that is not a refresh token: it starts with xoxe-. Nothing was saved.')
    mkdirSync(io.stateDir, { recursive: true, mode: 0o700 })
    const taken = await new SlackConfigToken({ file: () => file, write: atomicWriteFileSync, fetch: io.fetch, now: nowMs, log: io.error }).take(token)
    if (!taken.ok) return fail(taken.sure
      ? `that token was not taken: ${taken.error}. Generate a new one and run this again. Nothing was saved.`
      : `that token could not be checked: ${taken.error}. Run this again; if Slack then refuses the token, generate a new one. Nothing was saved.`)
    io.log(`✓ On. Hydra will turn live events back on for your apps in that workspace, and tell you when it does. No restart needed.\n  To turn this off, delete ${file}`)
    return 0
  } catch (err) {
    if (err instanceof InputClosedError) return fail('no token was given. Nothing was saved.')
    throw err
  } finally { io.close() }
}
