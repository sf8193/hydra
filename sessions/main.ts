import { PLATFORM, STATE_DIR } from '../infra/config.js'
import { byteTmuxName } from '../shared/constants.js'
import { readMainRecord } from '../infra/main-record.js'
import { tmuxSync } from '../infra/tmux.js'
import { exactTarget } from '../infra/tmux-target.js'
import { claudeEngine } from './engine-instances.js'
import type { InboundMessage } from '../gateways/gateway.js'
import { nowMs } from '../shared/clock.js'

// Main (the byte) is launched by `hydra up`, not spawned by the daemon, so it has no registry record,
// and a registered one would run every registry loop's thread/lifecycle logic on it. These are the few
// questions the features that opt in (usage, peek, alerts, handoff) ask about it, answered from its
// tmux pane and the record `hydra up` wrote when it launched main (infra/main-record.ts). Main is always
// Claude, so it is asked through ClaudeSubject: no forged SessionInfo. The recorded model lets usage() read
// main's transcript on the same scale as every other session's; with none, it falls back to the pane footer.
export const mainTmux = (): string => byteTmuxName(PLATFORM)
/** The model `hydra up` launched main on ([main] model, else the spawn default); undefined when no record was written. */
export const mainLaunchModel = (): string | undefined => readMainRecord(STATE_DIR)?.model
/** The sign-in main's launch took. */
export const mainSignInVia = () => readMainRecord(STATE_DIR)?.signInVia
export const mainSubject = () => {
  const model = mainLaunchModel()
  return { tmuxName: mainTmux(), ...(model ? { sessionMetadata: { model } } : {}) }
}
export const mainAlive = (): boolean => claudeEngine.liveness(mainSubject()) !== 'dead'

/** Context used, as "N%", or null when neither the transcript nor the pane says. */
export function mainContext(): string | null {
  const u = claudeEngine.usage(mainSubject())
  return u ? `${u.percent}%` : null
}

/** When the byte's tmux session started, in ms; undefined if tmux won't say. */
export function mainCreatedAt(): number | undefined {
  try {
    const sec = Number(tmuxSync(['display-message', '-p', '-t', exactTarget(mainTmux()), '#{session_created}']))
    if (sec > 0) return sec * 1000
  } catch {}
  return undefined
}
/** The same, or now. */
export const mainStartedAt = (): number => mainCreatedAt() ?? nowMs()

/**
 * Whether usage/peek/handoff typed here are about main: any message outside a thread, which the router
 * sends to main. Narrower than the router on purpose: a message in a thread whose session died is routed
 * to main too, but there `usage` says ❌ (the thread has no session) rather than answering about main.
 */
export const isForMain = (msg: Pick<InboundMessage, 'isThread'>): boolean => !msg.isThread

// Where main's own notices (context alert) go: the channel it was last messaged in.
// Empty until the first message after a daemon start; nothing is sent until then.
let lastChannel = ''
export const noteMainChannel = (channelId: string): void => { lastChannel = channelId }
export const mainChannel = (): string => lastChannel
export { hearerOf, hearerThread, heardMeta } from './hears.js'
