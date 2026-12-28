// What the Slack connector remembers having told the operator, kept across daemon restarts: per app, the scopes it said were missing, and that Slack counts an extra connection.
import { existsSync, readFileSync } from 'fs'
import { atomicWriteFileSync } from '../../infra/util.js'

/** What a listener remembers across daemon restarts about what it has told the operator: per app id, the scopes it said were missing; under `extraConnectionKey`, that Slack counts more than one connection. */
export type ToldScopes = { get(app: string): string | undefined; set(app: string, key: string | null): void }

/** Where an app's extra-connection notice is remembered: an app id has no space, so it is never one. */
export const extraConnectionKey = (app: string): string => `${app} connections`

/** The scopes already said to be missing, kept in `file` per app, so a restart does not say them again (an episode lasts until the token is complete). */
export function toldScopesIn(file: () => string, log: (line: string) => void): ToldScopes {
  return {
    get: app => { try { return existsSync(file()) ? (JSON.parse(readFileSync(file(), 'utf8')) as Record<string, string>)[app] : undefined } catch { return undefined } },
    set: (app, key) => {
      try {
        const all: Record<string, string> = existsSync(file()) ? JSON.parse(readFileSync(file(), 'utf8')) : {}
        if (key === null) delete all[app]; else all[app] = key
        atomicWriteFileSync(file(), JSON.stringify(all, null, 2) + '\n')
      } catch (err) { log(`daemon: slack connector: saving what was said failed: ${err}\n`) }
    },
  }
}
