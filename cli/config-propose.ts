// `hydra config propose --why "<reason>" [--file <rules file> [--cites <id,...>]] [--replaces <id>] <file | ->`: send a whole proposed
// hydra.toml, or a whole proposed copy of one of hydra.toml's [operator_rules] files, to the daemon, which shows the operator its diff with
// Approve and Reject buttons and writes it only on Approve (app/config-proposals.ts). `hydra config void <id>`: the session that
// proposed a change takes it back while it waits. Nothing here touches either file.

import { randomUUID } from 'crypto'
import { readFileSync } from 'fs'
import { homedir } from 'os'
import { resolve } from 'path'
import { sendRequest } from './helpers.js'

export const CONFIG_PROPOSE_USAGE = 'usage: hydra config propose --why "<what it is for>" [--file <rules file> [--cites <decision id,...>]] [--replaces <your waiting proposal id>] <proposed file | ->'
export const CONFIG_VOID_USAGE = 'usage: hydra config void <proposal id>'

/** `file`: the proposed text's path (or `-`); `target`: the rules file it replaces, absolute; absent: hydra.toml. */
export function parseProposeArgs(args: string[]): { why: string; file: string; target?: string; cites?: string; replaces?: string } | { error: string } {
  const flags: Record<string, string> = {}
  const rest: string[] = []
  for (let i = 0; i < args.length; i++) {
    if (['--why', '--file', '--cites', '--replaces'].includes(args[i])) { if (i + 1 >= args.length) return { error: CONFIG_PROPOSE_USAGE }; flags[args[i]] = args[++i] } else rest.push(args[i])
  }
  const why = flags['--why']
  if (!why?.trim() || rest.length !== 1 || (rest[0] !== '-' && rest[0].startsWith('-')) || (flags['--cites'] && !flags['--file']) || flags['--replaces']?.trim() === '') return { error: CONFIG_PROPOSE_USAGE }
  return { why, file: rest[0], ...(flags['--file'] && { target: resolve(flags['--file'].replace(/^~(?=\/|$)/, homedir())) }), ...(flags['--cites'] && { cites: flags['--cites'] }), ...(flags['--replaces'] && { replaces: flags['--replaces'].trim() }) }
}

/** What the proposer is told. `attached`: the diff was too long for the message, so it is a file on it (absent from a daemon older than that).
 *  `replaced`: the proposal `--replaces` named, now voided. `notReplaced`: why it was not (the operator decided it while this one was sent). */
export const proposedLine = ({ id, attached, replaced, notReplaced }: { id: string; attached?: boolean; replaced?: string; notReplaced?: string }, target = 'hydra.toml'): string =>
  `proposed as ${id}: the operator has the ${attached ? 'whole diff as an attached file (it is too long for the message)' : 'diff'} with Approve and Reject buttons; ${target} changes only if they approve (it expires in 24 h); a session hears the outcome in its thread${replaced ? `. ${replaced} is voided` : ''}${notReplaced ? `. Nothing was voided: ${notReplaced}` : ''}`

export async function configProposeCommand(args: string[], socket: () => string): Promise<number> {
  const parsed = parseProposeArgs(args)
  if ('error' in parsed) { console.error(parsed.error); console.error('  the file is the whole hydra.toml (or, with --file, the whole rules file) as it should be after the change: copy it, edit the copy, propose the copy'); return 1 }
  let text: string
  try { text = readFileSync(parsed.file === '-' ? 0 : resolve(parsed.file), 'utf8') } catch (e) { console.error(`error: can't read ${parsed.file}: ${(e as Error).message}`); return 1 }
  const r = await sendRequest(socket(), { type: 'cli', command: 'config-propose', id: randomUUID(), params: { text, why: parsed.why, ...(parsed.target && { file: parsed.target }), ...(parsed.cites && { cites: parsed.cites }), ...(parsed.replaces && { replaces: parsed.replaces }) } })
  if (!r.ok) { console.error(`error: ${r.error}`); return 1 }
  console.log(proposedLine(r.data as { id: string; attached?: boolean; replaced?: string; notReplaced?: string }, parsed.target))
  return 0
}

export async function configVoidCommand(args: string[], socket: () => string): Promise<number> {
  if (args.length !== 1 || args[0].startsWith('-')) { console.error(CONFIG_VOID_USAGE); return 1 }
  const r = await sendRequest(socket(), { type: 'cli', command: 'config-void', id: randomUUID(), params: { id: args[0] } })
  if (!r.ok) { console.error(`error: ${r.error}`); return 1 }
  console.log(voidedLine(args[0], r.data as { closed: number; cards: number }))
  return 0
}

/** What the session is told: what the operator's cards now show. */
export const voidedLine = (id: string, { closed, cards }: { closed: number; cards: number }): string =>
  `voided ${id}; nothing was written. ${closed === cards ? "The operator's card says so and has no buttons" : `${cards - closed} of the operator's ${cards} cards could not be updated and still show buttons; a click on one is refused as no longer waiting`}`
