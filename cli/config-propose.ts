// `hydra config propose --why "<reason>" <file | ->`: send a whole proposed hydra.toml to the daemon, which shows the operator its diff
// with Approve and Reject buttons and writes it only on Approve (app/config-proposals.ts). Nothing here touches hydra.toml.

import { randomUUID } from 'crypto'
import { readFileSync } from 'fs'
import { resolve } from 'path'
import { sendRequest } from './helpers.js'

export const CONFIG_PROPOSE_USAGE = 'usage: hydra config propose --why "<what it is for>" <proposed-hydra.toml | ->'

export function parseProposeArgs(args: string[]): { why: string; file: string } | { error: string } {
  let why: string | undefined
  const rest: string[] = []
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--why') { if (i + 1 >= args.length) return { error: CONFIG_PROPOSE_USAGE }; why = args[++i] } else rest.push(args[i])
  }
  if (!why?.trim() || rest.length !== 1 || (rest[0] !== '-' && rest[0].startsWith('-'))) return { error: CONFIG_PROPOSE_USAGE }
  return { why, file: rest[0] }
}

export async function configProposeCommand(args: string[], socket: () => string): Promise<number> {
  const parsed = parseProposeArgs(args)
  if ('error' in parsed) { console.error(parsed.error); console.error('  the file is the whole hydra.toml as it should be after the change: copy it, edit the copy, propose the copy'); return 1 }
  let text: string
  try { text = readFileSync(parsed.file === '-' ? 0 : resolve(parsed.file), 'utf8') } catch (e) { console.error(`error: can't read ${parsed.file}: ${(e as Error).message}`); return 1 }
  const r = await sendRequest(socket(), { type: 'cli', command: 'config-propose', id: randomUUID(), params: { text, why: parsed.why } })
  if (!r.ok) { console.error(`error: ${r.error}`); return 1 }
  console.log(`proposed as ${(r.data as { id: string }).id}: the operator has the diff with Approve and Reject buttons; hydra.toml changes only if they approve (it expires in 24 h); a session hears the outcome in its thread`)
  return 0
}
