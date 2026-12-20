// The daemon's half of the bridge link heartbeat (constants and the decision: shared/bridge-protocol.ts).
// A ping is link traffic only: it never touches a session's lastActive or any idle timer, and a pong only clears the miss count.

import { BRIDGE_PING_INTERVAL_MS, heartbeatAction } from '../shared/bridge-protocol.js'
import { transport, type BridgeConn } from '../sessions/bridge-transport.js'

/** One heartbeat step for each connection: drop the one that has left too many pings unanswered, ping the rest. */
export function heartbeatTick(conns: Iterable<BridgeConn>): void {
  for (const conn of conns) {
    if (conn.socket.destroyed) continue
    const unanswered = conn.unanswered ?? 0
    if (heartbeatAction({ answeredOnce: conn.answeredOnce === true, unanswered }) === 'drop') {
      process.stderr.write(`daemon: bridge for ${conn.sessionId} (host ${conn.sourceHost}) answered none of ${unanswered} pings — dropping the link\n`)
      // With an error, so the server's 'error' handler runs the one close path (transport.delete, death check) a dropped socket needs.
      conn.socket.destroy(new Error('bridge link heartbeat lost'))
      continue
    }
    conn.unanswered = unanswered + 1
    conn.pingSeq = (conn.pingSeq ?? 0) + 1
    // Not sendToBridge: it queues what it cannot send, and a ping must never be delivered late.
    try { conn.socket.write(JSON.stringify({ type: 'ping', seq: conn.pingSeq }) + '\n') } catch {}
  }
}

export function notePong(conn: BridgeConn): void {
  conn.unanswered = 0
  conn.answeredOnce = true
}

/** Every registered bridge, session and control alike. */
function registeredConns(): BridgeConn[] {
  return [...transport.bridges.values(), ...[...transport.controlBridges.values()].flatMap(c => [...c])]
}

export function startBridgeHeartbeat(): ReturnType<typeof setInterval> {
  return setInterval(() => heartbeatTick(registeredConns()), BRIDGE_PING_INTERVAL_MS).unref()
}
