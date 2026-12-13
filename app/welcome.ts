import { existsSync, rmSync } from 'fs'
import { join } from 'path'
import { transport } from '../sessions/bridge-transport.js'
import { DEFAULT_SESSION_CHANNEL, STATE_DIR } from '../infra/config.js'
import { on } from '../infra/event-bus.js'
import { WELCOME_PENDING_FILE, welcomeInstruction } from '../shared/welcome.js'
import { deliverToTarget } from './targets.js'

type Send = (text: string) => Promise<{ ok: boolean; reason?: string }>

/**
 * Sends the welcome once main is connected and the operator's DM channel is known; both can come first (the DM is looked up after
 * the gateway starts, main may connect before), so each calls this. Consumes the pending file before sending, so it goes out at most once; a delivery that fails is logged, not retried.
 */
export function greetOperator(stateDir: string, operatorDm: string, mainConnected: boolean, send: Send): void {
  const pending = join(stateDir, WELCOME_PENDING_FILE)
  if (!operatorDm || !mainConnected || !existsSync(pending)) return
  rmSync(pending)
  void send(welcomeInstruction(operatorDm)).then(r => { if (!r.ok) process.stderr.write(`daemon: welcome not delivered to main: ${r.reason ?? 'unknown'}\n`) })
}

export function bindWelcome(): void {
  const greet = () => greetOperator(STATE_DIR, DEFAULT_SESSION_CHANNEL, transport.has('main'), text => deliverToTarget({ to: 'main' }, text, { initiator: 'welcome', source: 'welcome', queue: true }))
  on('main:bridge-registered', greet, 'welcome: greet the operator the first time main connects after init')
  on('operator-dm:resolved', greet, 'welcome: greet the operator once their DM channel is known, if main connected first')
}
