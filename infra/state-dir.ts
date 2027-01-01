// Where this daemon's state is. Apart from config.ts, which makes the gateway, so what the gateway needs can read it too.

import { homedir } from 'os'
import { basename, join } from 'path'
import { platformStateDir } from '../shared/constants.js'
import { GATEWAY_PLATFORMS } from '../shared/gateways/index.js'
import { isUnder } from './path-containment.js'

// Under bun test the preload (test-setup.ts, found via bunfig.toml at the repo root)
// points state at a temp dir. Run from a subdirectory, bun skips it and tests would read
// and write the live daemon's state (it happened: Sep 28, 2026). Refuse instead.
const isTestEntry = /\.(?:test|spec)\.[jt]sx?$/.test(Bun.main) || basename(Bun.main) === '[eval]'
if (process.env.NODE_ENV === 'test' && process.env.HYDRA_TEST_PRELOADED !== '1' && isTestEntry) {
  throw new Error('bun test without test-setup.ts preload: run it from the repo root so state is isolated')
}

export const STATE_DIR = process.env.HYDRA_STATE_DIR
  ?? process.env.DISCORD_STATE_DIR
  ?? platformStateDir(process.env.CHAT_PLATFORM ?? 'discord')

/**
 * Whether this process may write the daemon's state. The daemon may (its entry file is daemon.ts), and so may
 * anything pointed at a state dir that isn't a live one: a test's temp dir, or a scratch dir. Anything else only
 * reads. A one-off `bun -e "import './daemon/…'"` run from a hydra session inherits the live HYDRA_STATE_DIR, and
 * importing must never write live state: it once stamped every live session dead.
 */
export const STATE_WRITABLE = ['daemon.ts', 'daemon.js'].includes(basename(Bun.main)) || ![join(homedir(), '.claude', 'channels'), ...GATEWAY_PLATFORMS.map(platformStateDir)].some(live => isUnder(STATE_DIR, live, { realpath: true }))

/** Where each launch's stderr and spawn logs go. */
export const SPAWN_LOGS_DIR = join(STATE_DIR, 'spawn-logs')
export const SOCK_PATH = join(STATE_DIR, 'daemon.sock')
export const INBOX_DIR = join(STATE_DIR, 'inbox')
/** Single owner of the per-host handoff letters directory under `stateDir`. */
export const handoffsDirOf = (stateDir: string): string => join(stateDir, 'handoffs')
