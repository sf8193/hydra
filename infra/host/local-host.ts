import type { HostView } from '../../shared/host-protocol.js'
import { tmuxLiveness } from '../tmux.js'
import { vitalsSnapshot, type VitalsSnapshot } from '../vitals-snapshot.js'

/** This machine. Asks tmux directly on every call: local liveness must never be a cached answer. */
export class LocalHost {
  view(): HostView {
    return { liveness: tmuxName => tmuxLiveness(tmuxName) }
  }

  /** One async read of this machine's processes, panes and pressure: the vitals tick's reading, asked of the host. */
  snapshot(): Promise<VitalsSnapshot> {
    return vitalsSnapshot()
  }
}
