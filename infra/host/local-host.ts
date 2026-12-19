import type { HostName, HostView } from '../../shared/host-protocol.js'
import { tmuxLiveness } from '../tmux.js'

/** This machine. Asks tmux directly on every call: local liveness must never be a cached answer. */
export class LocalHost {
  readonly name = 'local' as HostName
  view(): HostView {
    return { liveness: tmuxName => tmuxLiveness(tmuxName) }
  }
}
