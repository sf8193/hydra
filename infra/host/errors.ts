import type { WireOp } from '../../shared/host-wire.js'

/** The far side did not answer: the link is down, disconnected, superseded, or the call outlived its deadline. Nothing is queued. */
export class HostUnreachableError extends Error {
  /** `why`: optional diagnostic detail from the transport. */
  constructor(readonly host: string, why = '') { super(`host ${host} is not answering${why ? `: ${why}` : ''}`) }
}

/** The far side answered, but not as the wire protocol says (bad JSON, wrong version, wrong shape, or the op failed there). Never read as 'dead' or empty. */
export class HostProtocolError extends Error {
  constructor(readonly host: string, op: WireOp, why: string) { super(`host ${host}: ${op}: ${why}`) }
}
