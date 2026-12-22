// `hydra config propose --why "<reason>" [--file <rules file> [--cites <id,...>]] <file | ->`: send a whole proposed hydra.toml, or a
// whole proposed copy of one of hydra.toml's [operator_rules] files, to the daemon, which shows the operator its diff with Approve and
// Reject buttons and writes it only on Approve (app/config-proposals.ts). Nothing here touches either file.

import { randomUUID } from 'crypto'
import { readFileSync } from 'fs'
import { homedir } from 'os'
import { resolve } from 'path'
import { sendRequest } from './helpers.js'

export const CONFIG_PROPOSE_USAGE = 'usage: hydra config propose --why "<what it is for>" [--file <rules file> [--cites <decision id,...>]] <proposed file | ->'

/** `file`: the proposed text's path (or `-`); `target`: the rules file it replaces, absolute; absent: hydra.toml. */
export function parseProposeArgs(args: string[]): { why: string; file: string; target?: string; cites?: string } | { error: string } {
  const flags: Record<string, string> = {}
  const rest: string[] = []
  for (let i = 0; i < args.length; i++) {
    if (['--why', '--file', '--cites'].includes(args[i])) { if (i + 1 >= args.length) return { error: CONFIG_PROPOSE_USAGE }; flags[args[i]] = args[++i] } else rest.push(args[i])
  }
  const why = flags['--why']
  if (!why?.trim() || rest.length !== 1 || (rest[0] !== '-' && rest[0].startsWith('-')) || (flags['--cites'] && !flags['--file'])) return { error: CONFIG_PROPOSE_USAGE }
  return { why, file: rest[0], ...(flags['--file'] && { target: resolve(flags['--file'].replace(/^~(?=\/|$)/, homedir())) }), ...(flags['--cites'] && { cites: flags['--cites'] }) }
}

/** What the proposer is told. `attached`: the diff was too long for the message, so it is a file on it (absent from a daemon older than that). */
export const proposedLine = ({ id, attached }: { id: string; attached?: boolean }, target = 'hydra.toml'): string =>
  `proposed as ${id}: the operator has the ${attached ? 'whole diff as an attached file (it is too long for the message)' : 'diff'} with Approve and Reject buttons; ${target} changes only if they approve (it expires in 24 h); a session hears the outcome in its thread`

export async function configProposeCommand(args: string[], socket: () => string): Promise<number> {
  const parsed = parseProposeArgs(args)
  if ('error' in parsed) { console.error(parsed.error); console.error('  the file is the whole hydra.toml (or, with --file, the whole rules file) as it should be after the change: copy it, edit the copy, propose the copy'); return 1 }
  let text: string
  try { text = readFileSync(parsed.file === '-' ? 0 : resolve(parsed.file), 'utf8') } catch (e) { console.error(`error: can't read ${parsed.file}: ${(e as Error).message}`); return 1 }
  const r = await sendRequest(socket(), { type: 'cli', command: 'config-propose', id: randomUUID(), params: { text, why: parsed.why, ...(parsed.target && { file: parsed.target }), ...(parsed.cites && { cites: parsed.cites }) } })
  if (!r.ok) { console.error(`error: ${r.error}`); return 1 }
  console.log(proposedLine(r.data as { id: string; attached?: boolean }, parsed.target))
  return 0
}
