// Main has no record and no row, so nothing on the board says when it is gone. This says it to the web page, and brings main back.

import { execFile } from 'child_process'
import { join } from 'path'
import { DEFAULT_SESSION_CHANNEL, PLATFORM } from '../infra/config.js'
import { hosts } from '../infra/host/pool.js'
import { transport } from '../sessions/bridge-transport.js'
import { mainTmux } from '../sessions/main.js'
import { bridgeWaitMs } from '../sessions/occupancy.js'
import { nowMs } from '../shared/clock.js'
import { troubleAskId } from '../shared/home-board.js'
import type { BoardResponse } from '../shared/web-api.js'

/** Longer than a start or a restart of main or of the daemon takes. */
const GRACE_MS = 45_000
const RESTART_WAIT_MS = 60_000
const RESTART_POLL_MS = 250

/** Since when main has been gone (ms), once that is longer than a restart. */
export function mainDownSince(now = nowMs()): number | undefined {
  const { connected, droppedAt } = transport.bridgeState('main')
  const waited = connected ? 0 : bridgeWaitMs(droppedAt ?? 0, now)
  return waited > GRACE_MS ? droppedAt ?? now - waited : undefined
}

/** The page's board, with main on it as a crashed session while it is down. */
export function withMain(res: BoardResponse, since = mainDownSince()): BoardResponse {
  if (since === undefined) return res
  const onYou = res.board.onYou ?? { needs: [], more: 0, pastDay: 0 }
  const need = { session: { sessionId: 'main', name: 'main', url: '' }, askId: troubleAskId('main', 'crashed'), text: "main isn't running. Messages wait until it's back.", state: true as const, since }
  return {
    ...res, board: { ...res.board, onYou: { ...onYou, needs: [...onYou.needs, need] } },
    threads: { ...res.threads, main: DEFAULT_SESSION_CHANNEL }, own: [...res.own, 'main'], crashed: [...res.crashed, 'main'],
  }
}

const liveDeps = {
  connected: () => transport.has('main'),
  end: () => hosts.local.stop(mainTmux()),
  /** One tick of the background check, which starts a main whose tmux session is gone. Resolves with what it said on failing. */
  tick: () => new Promise<string | undefined>(resolve => {
    execFile(process.execPath, [join(import.meta.dir, '..', 'cli', 'hydra.ts'), 'watchdog', PLATFORM], { timeout: RESTART_WAIT_MS },
      (err, _out, stderr) => resolve(err ? stderr.trim() || err.message : undefined))
  }),
  waitMs: RESTART_WAIT_MS,
}
/** Ends what is left of main and starts it again; why it did not come back, or undefined. */
export async function restartMain({ connected, end, tick, waitMs }: typeof liveDeps = liveDeps): Promise<string | undefined> {
  if (connected()) return undefined
  await end()
  const failed = await tick()
  if (failed) return `main didn't start: ${failed}`
  for (const until = nowMs() + waitMs; nowMs() < until; await Bun.sleep(RESTART_POLL_MS)) if (connected()) return undefined
  return "main didn't come back; see the watchdog log"
}
