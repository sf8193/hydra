// `hydra web key`: one phone subscribes under one key, so the hydras its page shows must all sign alerts with the same one. Piped from the
// first to each other: `hydra web key | ssh <other> hydra web key --set`.

import { createECDH } from 'crypto'
import { join } from 'path'
import { readKeys, takeKeys } from '../app/web-alerts.js'
import type { VapidKeys } from '../shared/web-push.js'

const fileIn = (stateDir: string) => join(stateDir, 'web-push.json')

/** The key pair on one line, or undefined where none was made yet. */
export const webKey = (stateDir: string): string | undefined => { const keys = readKeys(fileIn(stateDir)); return keys && JSON.stringify(keys) }

/** A pair that belongs together: half of one, or two halves of different ones, would sign alerts Apple refuses. */
function pairFrom(text: string): VapidKeys | undefined {
  try {
    const { publicKey, privateKey } = JSON.parse(text) as VapidKeys
    const ecdh = createECDH('prime256v1')
    ecdh.setPrivateKey(Buffer.from(privateKey, 'base64url'))
    return ecdh.getPublicKey().toString('base64url') === publicKey ? { publicKey, privateKey } : undefined
  } catch { return undefined }
}

/** Whether that hydra runs: it holds the old key in memory, and would write it back. */
const running = (stateDir: string) => Bun.connect({ unix: join(stateDir, 'daemon.sock'), socket: { data() {} } }).then(s => { s.end(); return true }, () => false)

/** Takes the key pair in `text`; true once it is the one in use from the next start. */
export async function setWebKey(stateDir: string, text: string, say: (line: string) => void = console.log): Promise<boolean> {
  const pair = pairFrom(text), file = fileIn(stateDir)
  if (!pair) { say('That is not a key: pipe in what `hydra web key` prints on the other computer.'); return false }
  if (readKeys(file)?.publicKey === pair.publicKey) { say('It already has this key.'); return true }
  if (await running(stateDir)) { say('This web hydra is running, and would undo it: stop it, run this again, then start it.'); return false }
  const forgot = takeKeys(file, pair)
  say(`Key set.${forgot ? ` Alerts were on for ${forgot} phone${forgot === 1 ? '' : 's'} under the old key: turn them on again there.` : ''}`)
  return true
}

/** Its exit code. */
export async function webKeyCommand(stateDir: string, set: boolean): Promise<number> {
  if (set) return await setWebKey(stateDir, await Bun.stdin.text()) ? 0 : 1
  // Its private half belongs on no screen and in no log.
  if (process.stdout.isTTY) { console.error('This prints a private key, so it only goes into a pipe: hydra web key | ssh <other> hydra web key --set'); return 64 }
  const key = webKey(stateDir)
  if (!key) { console.error('No key yet: it is made when the web hydra first starts with tailscale_login set.'); return 1 }
  console.log(key)
  return 0
}
