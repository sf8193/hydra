/** `hydra init` leaves this file in the state dir. The first time main connects after that, the daemon consumes it and main greets the operator. */
export const WELCOME_PENDING_FILE = 'welcome-pending'

export function welcomeInstruction(operatorChannel: string): string {
  return `First start: hydra init just finished and this is your first connection. Load the hydra:guide skill and send the operator its welcome with the reply tool (chat_id ${operatorChannel}). Then go back to waiting.`
}
