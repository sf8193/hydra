// One session bridge's connection as the daemon sees it, carried over its host's single WSS link (`WsHost.openBridge`).

import type { BridgeSocket } from '../../shared/bridge-protocol.js'

/** Virtual `BridgeSocket` multiplexed over a host's single WSS connection. */
export class VirtualBridgeSocket implements BridgeSocket {
  private closed = false
  private writeBuf = ''
  private idleTimer: ReturnType<typeof setTimeout> | undefined
  private readonly dataListeners: Array<(data: Buffer | string) => void> = []
  private readonly endListeners: Array<() => void> = []
  private readonly errorListeners: Array<(err: Error) => void> = []

  constructor(
    /** Hands one line to the host's link; false when the link is gone and the line was not taken. */
    private readonly sendLine: (line: string) => boolean,
    private readonly sendClose: (reason?: string) => void,
    private readonly onRemoved: () => void,
    private readonly isBackpressured: () => boolean,
    idleMs: number,
  ) {
    this.idleTimer = setTimeout(() => {
      if (!this.closed) this.destroy(new Error('virtual bridge idle timeout'))
    }, idleMs)
    this.idleTimer.unref()
  }

  get destroyed(): boolean { return this.closed }
  get writableEnded(): boolean { return this.closed }

  /** As `net.Socket.write`: false says the link is not keeping up. The lines were lost only if this socket is then `destroyed` too. */
  write(data: string): boolean {
    if (this.closed) return false
    this.writeBuf += data
    let nl: number
    while (!this.closed && (nl = this.writeBuf.indexOf('\n')) !== -1) {
      const line = this.writeBuf.slice(0, nl)
      this.writeBuf = this.writeBuf.slice(nl + 1)
      if (line.length > 0 && !this.sendLine(line)) return false
    }
    return !this.closed && !this.isBackpressured()
  }

  end(): void {
    if (this.closed) return
    this.closeInternal(true, undefined, 'end')
  }

  destroy(err?: Error): void {
    if (this.closed) return
    this.closeInternal(true, err, err ? err.message : 'destroyed')
  }

  on(event: 'data', listener: (data: Buffer | string) => void): unknown
  on(event: 'end', listener: () => void): unknown
  on(event: 'error', listener: (err: Error) => void): unknown
  on(event: 'data' | 'end' | 'error', listener: ((data: Buffer | string) => void) | (() => void) | ((err: Error) => void)): unknown {
    if (event === 'data') this.dataListeners.push(listener as (data: Buffer | string) => void)
    else if (event === 'end') this.endListeners.push(listener as () => void)
    else this.errorListeners.push(listener as (err: Error) => void)
    return this
  }

  receiveLine(line: string): void {
    if (this.closed) return
    if (line.trim().length > 0) this.clearIdle()
    const buf = Buffer.from(line + '\n', 'utf8')
    for (const fn of [...this.dataListeners]) fn(buf)
  }

  receiveClose(_reason?: string): void {
    if (this.closed) return
    this.closeInternal(false, undefined, undefined)
  }

  private clearIdle(): void {
    if (this.idleTimer !== undefined) {
      clearTimeout(this.idleTimer)
      this.idleTimer = undefined
    }
  }

  private closeInternal(notifyRemote: boolean, err: Error | undefined, reason: string | undefined): void {
    this.closed = true
    this.clearIdle()
    this.onRemoved()
    if (notifyRemote) {
      try { this.sendClose(reason) } catch {}
    }
    // Match net.Socket's async close delivery so callers like bridge-server.ts can install a replacement
    // via transport.set() right after existing.socket.end() without handleSocketClose treating it as owner.
    queueMicrotask(() => {
      if (err) {
        for (const fn of [...this.errorListeners]) fn(err)
      } else {
        for (const fn of [...this.endListeners]) fn()
      }
    })
  }
}
