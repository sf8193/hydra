import { existsSync, rmSync } from 'fs'
import { join } from 'path'
import { DEFAULT_SESSION_CHANNEL, STATE_DIR } from '../infra/config.js'
import { on } from '../infra/event-bus.js'
import { WELCOME_PENDING_FILE, welcomeInstruction } from '../shared/welcome.js'
import { deliverToTarget } from './targets.js'

type Send = (text: string) => Promise<unknown>

/** Consumes the pending file before sending, so a welcome goes out at most once (queued if main drops off in between). With no operator DM channel it keeps the file for the next connect. */
export function greetOperator(stateDir: string, operatorChannel: string, send: Send): void {
  const pending = join(stateDir, WELCOME_PENDING_FILE)
  if (!operatorChannel || !existsSync(pending)) return
  rmSync(pending)
  void send(welcomeInstruction(operatorChannel))
}

export function bindWelcome(): void {
  on('main:bridge-registered', () => greetOperator(STATE_DIR, DEFAULT_SESSION_CHANNEL, text => deliverToTarget({ to: 'main' }, text, { initiator: 'welcome', source: 'welcome', queue: true })), 'welcome: greet the operator the first time main connects after init')
}
