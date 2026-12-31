/** Slack's own count of one app's open Socket Mode connections, as each new connection is told it. Pure: the listener feeds it and acts on what it returns. */

/**
 * How long Slack may still count a socket of this daemon's after it ended. One Slack closed itself (it says so first, in a `disconnect` frame) is
 * taken to be gone in ten seconds: shorter than the SDK's wait before its own reconnect (SLACK_CLIENT_PING_TIMEOUT_MS), so the count told then is
 * sure. One that ended any other way (the network, a sleep, hydra replacing it) may be open at Slack's end until Slack notices, and is given ten
 * minutes. Both are assumptions: Slack does not say how soon it stops counting a socket.
 */
export const CLOSED_BY_SLACK_MS = 10_000
export const DROPPED_MS = 10 * 60_000

/** `sure`: no other socket of this daemon's can be in the count, so above one is an extra connection. A count of one always is. */
export type CountReading = { count: number; at: number; sure: boolean }

export class ConnectionCount {
  /** This daemon's sockets that have not ended, each with whether Slack has said it is closing it. */
  private readonly open = new Map<object, boolean>()
  private ownGoneAt: number
  latest: CountReading | null = null
  lastSure: CountReading | null = null

  /** How the socket of the daemon this one replaced ended is not known, so the start counts as a drop. */
  constructor(private readonly now: () => number) { this.ownGoneAt = now() + DROPPED_MS }

  opened(socket: object): void { this.open.set(socket, false) }
  closingBySlack(socket: object): void { if (this.open.has(socket)) this.open.set(socket, true) }
  closed(socket: object): void {
    const bySlack = this.open.get(socket)
    if (bySlack === undefined) return
    this.open.delete(socket)
    this.ownGoneAt = Math.max(this.ownGoneAt, this.now() + (bySlack ? CLOSED_BY_SLACK_MS : DROPPED_MS))
  }

  /** What Slack told `socket` as it connected. */
  read(socket: object, count: number): CountReading {
    const at = this.now()
    const sure = count <= 1 || (![...this.open.keys()].some(s => s !== socket) && at >= this.ownGoneAt)
    this.latest = { count, at, sure }
    if (sure) this.lastSure = this.latest
    return this.latest
  }
}
