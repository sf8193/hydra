import { statSync, writeFileSync } from 'fs'

const changedAt = (path: string): bigint => statSync(path, { bigint: true }).ctimeNs

/**
 * Writes over a file until its change time has moved on. On Linux two writes within about 4 ms can share one, and a test that has set
 * the clock ahead has switched off the rule that covers that in infra/unchanged-read.ts (a file changed in the last second is read again).
 */
export function rewrite(path: string, text: string): void {
  const before = changedAt(path)
  do writeFileSync(path, text); while (changedAt(path) === before)
}
