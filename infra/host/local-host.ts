import type { HostView, PaneTarget, ScreenOpts } from '../../shared/host-protocol.js'
import { tmuxAsync, tmuxLiveness } from '../tmux.js'
import { vitalsSnapshot, type VitalsSnapshot } from '../vitals-snapshot.js'

/** A pane's text may be large (a long `-J` tail on a loaded machine): it keeps the 5 s the pane probe always gave it. */
const SCREEN_TIMEOUT_MS = 5_000

/** This machine. Asks tmux directly on every call: local liveness must never be a cached answer. */
export class LocalHost {
  view(): HostView {
    return { liveness: tmuxName => tmuxLiveness(tmuxName) }
  }

  /** One async read of this machine's processes, panes and pressure: the vitals tick's reading, asked of the host. */
  snapshot(): Promise<VitalsSnapshot> {
    return vitalsSnapshot()
  }

  /** A pane's text as tmux prints it (callers trim); `lines` unset or 0 is the visible screen. Rejects when tmux fails or does not answer in time. */
  screen(target: PaneTarget, opts: ScreenOpts = {}): Promise<string> {
    const pane = target.window ? `${target.tmuxName}:${target.window}` : target.tmuxName
    return tmuxAsync(
      ['capture-pane', '-t', pane, ...(opts.ansi ? ['-e'] : []), '-p', ...(opts.joinWrapped ? ['-J'] : []), ...(opts.lines ? ['-S', `-${opts.lines}`] : [])],
      SCREEN_TIMEOUT_MS,
    )
  }
}
