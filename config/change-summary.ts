// What a hydra.toml change means, said in plain words: the loaded config before against the loaded config after, never the text.
// A text diff can hide meaning (a `"""` string that swallows the lines below it shows those lines as unchanged context), so the
// operator reads this above the diff. `loud` is every change to who hydra obeys or hears, who may reach what, how a specialist is
// confined, and what a session is told or runs; `plain` is the rest; `newWarnings` are the loader's warnings the change adds.
//
// Coverage is by the loaded config's own fields (TOP, SPECIALIST, SCHEDULE, SLACK_APP below). Each map is typed as a Record over its
// type's keys, so a field the loader gains does not compile until it is classed here; a field met at run time that no map names is loud.

import { createHash } from 'crypto'
import { resolve } from 'path'
import { placeKey, type HydraConfig, type Rule, type Schedule, type SlackApp, type Specialist } from './types.js'
import type { ConfigIssue } from './types.js'

/** A loader warning can run long; the message shows its start, and `hydra config check` on the proposed file shows it whole. */
const WARNING_SHOWN = 240
/** A value longer than this is cut in the summary; the diff below it has the whole text. */
const VALUE_SHOWN = 160
/** How much of a kickoff file the summary shows. */
const FILE_SHOWN = 400

export type ChangeSummary = { loud: string[]; plain: string[]; newWarnings: string[] }
/** What the summary may read from the machine: a file a changed path names (absent: not read). */
export type SummaryFiles = { read(path: string): string | undefined }

/** A value from the file, as one code span: the file's text can hold markdown, a fence or a mention, and a code span holds it inert. */
export const q = (v: unknown): string => {
  const s = (typeof v === 'string' ? v : stable(v)).replace(/[`\r\n]+/g, ' ')
  return '`' + (s.length > VALUE_SHOWN ? `${s.slice(0, VALUE_SHOWN)}…` : s) + '`'
}

/** JSON with keys sorted, so two loads of the same meaning compare equal whatever order the file wrote them in. */
function stable(v: unknown): string {
  if (v === undefined) return 'none'
  if (Array.isArray(v)) return `[${v.map(stable).join(',')}]`
  if (v && typeof v === 'object') return `{${Object.keys(v).sort().filter(k => (v as Record<string, unknown>)[k] !== undefined).map(k => `${JSON.stringify(k)}:${stable((v as Record<string, unknown>)[k])}`).join(',')}}`
  return JSON.stringify(v) ?? 'null'
}
const same = (a: unknown, b: unknown) => stable(a) === stable(b)
const list = (xs: readonly string[] | undefined) => xs?.length ? xs.map(q).join(', ') : 'none'
const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)

/** `loud`/`plain`: said generically, field by field. `own`: said by code of its own below. */
type Class = 'loud' | 'plain' | 'own'
type KeysOf<T> = T extends unknown ? keyof T : never

export const TOP: Record<keyof HydraConfig, Class> = {
  operator: 'own', people: 'own', specialists: 'own', channels: 'own', places: 'own', rules: 'own', slackApps: 'own', schedules: 'own',
  // Who hydra hears and as whom: a repo is a source, a token variable is an identity, the guard and the gate decide delivery.
  connectors: 'loud', gateways: 'loud', gateSettings: 'loud', guard: 'loud',
  // What confined specialists may use, and what the operator's CLI may destroy.
  mcpServers: 'loud', offLimits: 'loud', allowUnprovenMacos: 'loud', allowThreadDestroy: 'loud',
  main: 'plain', slackLineEmoji: 'plain', vitals: 'plain', events: 'plain',
}
export const SPECIALIST: Record<KeysOf<Specialist>, Class> = {
  restricted: 'own', canOnlyWriteTo: 'own', cannotRead: 'own', denyCommands: 'own', browserProfile: 'own', tools: 'own', mcpServerNames: 'own', sendsTo: 'own',
  reachableBy: 'own', id: 'own',
  // What its sessions are told, run with, can write to, and whose messages they answer.
  workdir: 'loud', kickoff: 'loud', kickoffFile: 'loud', envFile: 'loud', pinnedTo: 'loud',
  speaksAs: 'plain', homePlace: 'plain', sessions: 'plain', maxSessions: 'plain', idleMs: 'plain', model: 'plain', emoji: 'plain', engine: 'plain',
  renamedFrom: 'plain', handoffAtPct: 'plain', handoffProtocol: 'plain',
}
export const SCHEDULE: Record<keyof Schedule, Class> = {
  id: 'own',
  // Who is sent what, and what runs first.
  target: 'loud', spawn: 'loud', message: 'loud', check: 'loud', workdir: 'loud', envFile: 'loud',
  cron: 'plain', runner: 'plain', paused: 'plain', timezone: 'plain', needs: 'plain', alertAfterMs: 'plain',
}
export const SLACK_APP: Record<keyof SlackApp, Class> = {
  id: 'own',
  // Which bot an app id is, what it may read as the operator, and where its untaken tags go.
  botTokenEnv: 'loud', socketTokenEnv: 'loud', operatorTokenEnv: 'loud', router: 'loud',
  displayName: 'plain', description: 'plain',
}

/** How confined a specialist is, strongest first: what its session can reach. */
const LEVEL = { restricted: 2, 'write-confined': 1, none: 0 } as const
type Level = keyof typeof LEVEL
const levelOf = (s: Specialist): Level => s.restricted ? 'restricted' : s.canOnlyWriteTo ? 'write-confined' : 'none'

/** A specialist's confinement in words: the loaded form of its `RESTRICTION_KEYS`. */
export function confinementOf(s: Specialist): string {
  if (s.restricted) return `restricted (tools ${list(s.tools)}; servers ${list(s.mcpServerNames)}; sends to ${list(s.sendsTo)})`
  if (s.canOnlyWriteTo) return `write-confined to its workdir (cannot read ${list(s.cannotRead)}; denied commands ${list(s.denyCommands)}; servers ${list(s.mcpServerNames)}${s.tools ? `; tools ${list(s.tools)}` : ''}${s.browserProfile ? `; browser profile ${q(s.browserProfile)}` : ''})`
  return "not confined (operator access: the operator's whole account, tools and files)"
}

/** A target and a role as hydra.toml writes them (the loader keeps them bare). */
const targetText = (t: string) => q(t === 'main' || t.includes(':') ? t : `specialist:${t}`)
const roles = (xs: readonly string[]) => list(xs.map(r => `role:${r}`))
const ruleText = (r: Rule) => `${r.place ? q(placeKey(r.place)) : 'every place'}${r.app ? ` through app ${q(r.app)}` : ''}${r.person ? ` from ${q(r.person)}` : ''} → ${targetText(r.target)}`

/** Keys added, removed and kept in both, of two records. */
function keys(a: object | undefined, b: object | undefined) {
  const ka = Object.keys(a ?? {}), kb = Object.keys(b ?? {})
  return { added: kb.filter(k => !ka.includes(k)), removed: ka.filter(k => !kb.includes(k)), kept: ka.filter(k => kb.includes(k)), all: [...new Set([...ka, ...kb])] }
}

/** Every leaf that differs under `label`, as `label.path: before → after`: a table is walked, any other value is said whole. */
function leaves(label: string, a: unknown, b: unknown, out: string[]): void {
  if (same(a, b)) return
  if (isRecord(a) && isRecord(b)) { for (const k of keys(a, b).all) leaves(`${label}.${k}`, a[k], b[k], out); return }
  out.push(`${q(label)}: ${q(a)} → ${q(b)}`)
}

export function summarizeChange(before: { config: HydraConfig; warnings: ConfigIssue[] }, after: { config: HydraConfig; warnings: ConfigIssue[] }, files?: SummaryFiles): ChangeSummary {
  const a = before.config, b = after.config
  const loud: string[] = [], plain: string[] = []
  const into = (c: Class | undefined) => c === 'plain' ? plain : loud
  /** A path whose file's contents are what a session is told or runs with: the operator sees what is there now, or why not. */
  const fileNote = (kind: 'kickoff' | 'secret', path: string | undefined, base: string | undefined): string => {
    if (!path) return ''
    const at = resolve(base ?? '/', path)
    const text = files?.read(at)
    if (text === undefined) return ` (${q(at)} could not be read now: review it before approving)`
    if (kind === 'secret') return ` (${q(at)} holds variables, so its contents are not shown: sha256 ${createHash('sha256').update(text).digest('hex').slice(0, 12)}; review it before approving)`
    return ` (${q(at)} holds now: ${q(text.length > FILE_SHOWN ? `${text.slice(0, FILE_SHOWN)}…` : text)}; it can change after approval)`
  }

  if (a.operator !== b.operator) loud.push(`the operator changes from ${q(a.operator ?? 'none')} to ${q(b.operator ?? 'none')}: the operator approves these proposals and reaches every specialist`)

  // People: their addresses are who hydra takes them to be, and their roles are who may reach what.
  const ppl = keys(a.people, b.people)
  const opNote = (id: string) => id === b.operator || id === a.operator ? ': an operator address, which could approve future proposals' : ''
  for (const id of ppl.added) loud.push(`adds person ${q(id)} with addresses ${list(b.people[id].addresses)} and roles ${list(b.people[id].roles)}${opNote(id)}`)
  for (const id of ppl.removed) loud.push(`removes person ${q(id)} (addresses ${list(a.people[id].addresses)})`)
  for (const id of ppl.kept) {
    const pa = a.people[id], pb = b.people[id]
    const add = pb.addresses.filter(x => !pa.addresses.includes(x)), rem = pa.addresses.filter(x => !pb.addresses.includes(x))
    if (add.length) loud.push(`adds ${list(add)} to person ${q(id)}${opNote(id)}`)
    if (rem.length) loud.push(`removes ${list(rem)} from person ${q(id)}`)
    if (!same([...pa.roles].sort(), [...pb.roles].sort())) loud.push(`person ${q(id)}'s roles: ${list(pa.roles)} → ${list(pb.roles)} (roles decide who may reach which specialist)`)
    if (pa.name !== pb.name) plain.push(`person ${q(id)}'s display name: ${q(pa.name ?? 'none')} → ${q(pb.name ?? 'none')}`)
  }

  // Specialists: what each may reach (its confinement), who may reach it, what it is told and runs with, and the rest.
  const sp = keys(a.specialists, b.specialists)
  for (const id of sp.added) {
    const s = b.specialists[id]
    const paths = `${s.kickoffFile ? `; kickoff file ${q(s.kickoffFile)}${fileNote('kickoff', s.kickoffFile, s.workdir)}` : ''}${s.envFile ? `; env file ${q(s.envFile)}${fileNote('secret', s.envFile, s.workdir)}` : ''}`
    ;(levelOf(s) === 'none' || paths ? loud : plain).push(`adds specialist ${q(id)} in ${q(s.workdir)}: ${confinementOf(s)}, reachable by ${roles(s.reachableBy)}${paths}`)
  }
  for (const id of sp.removed) plain.push(`removes specialist ${q(id)}`)
  for (const id of sp.kept) {
    const sa = a.specialists[id] as Record<string, unknown> & Specialist, sb = b.specialists[id] as Record<string, unknown> & Specialist
    const ca = confinementOf(sa), cb = confinementOf(sb)
    if (LEVEL[levelOf(sb)] < LEVEL[levelOf(sa)]) loud.push(`confinement removed from specialist ${q(id)}: ${ca} → ${cb}`)
    else if (ca !== cb) loud.push(`specialist ${q(id)}'s confinement changes: ${ca} → ${cb}`)
    if (!same(sa.reachableBy, sb.reachableBy)) loud.push(`who may reach specialist ${q(id)}: ${roles(sa.reachableBy)} → ${roles(sb.reachableBy)}`)
    for (const k of keys(sa, sb).all) {
      const c = (SPECIALIST as Record<string, Class>)[k]
      if (c === 'own' || same(sa[k], sb[k])) continue
      const note = k === 'kickoffFile' ? fileNote('kickoff', sb.kickoffFile, sb.workdir) : k === 'envFile' ? fileNote('secret', sb.envFile, sb.workdir) : ''
      into(c).push(`specialist ${q(id)}'s ${k}: ${q(sa[k])} → ${q(sb[k])}${note}`)
    }
  }

  // Where hydra listens and who it hears there, and where each message goes.
  for (const [name, part] of [['access at', 'channels'], ['place options at', 'places']] as const) {
    const pa = a[part] as Record<string, unknown> | undefined, pb = b[part] as Record<string, unknown> | undefined
    const k = keys(pa, pb)
    for (const key of k.added) loud.push(`adds ${name} ${q(key)}: ${q(pb![key])}`)
    for (const key of k.removed) loud.push(`removes ${name} ${q(key)}`)
    for (const key of k.kept) if (!same(pa![key], pb![key])) loud.push(`${name} ${q(key)}: ${q(pa![key])} → ${q(pb![key])}`)
  }
  const ra = a.rules.map(stable), rb = b.rules.map(stable)
  for (const r of b.rules.filter((_, i) => !ra.includes(rb[i]))) loud.push(`adds rule ${ruleText(r)}`)
  for (const r of a.rules.filter((_, i) => !rb.includes(ra[i]))) loud.push(`removes rule ${ruleText(r)}`)
  // The first rule that matches takes a message: rules both versions keep, in a new order, can send a message somewhere else.
  const keptA = ra.filter(r => rb.includes(r)), keptB = rb.filter(r => ra.includes(r))
  if (!same(keptA, keptB)) {
    const moved = keptB.flatMap((r, i) => keptA.indexOf(r) === i ? [] : [`${ruleText(b.rules[rb.indexOf(r)])} (was ${keptA.indexOf(r) + 1} of these, now ${i + 1})`])
    loud.push(`changes the order of the rules it keeps, so a message can go to a different target (the first rule that matches takes it): ${moved.join('; ')}`)
  }

  // Slack apps: which bot each id is, what it reads as the operator, and where its untaken tags go.
  const apps = keys(a.slackApps, b.slackApps)
  for (const id of apps.added) loud.push(`adds Slack app ${q(id)}: ${q(b.slackApps[id])}`)
  for (const id of apps.removed) loud.push(`removes Slack app ${q(id)}`)
  for (const id of apps.kept) for (const k of keys(a.slackApps[id], b.slackApps[id]).all) {
    const va = (a.slackApps[id] as Record<string, unknown>)[k], vb = (b.slackApps[id] as Record<string, unknown>)[k]
    if (!same(va, vb)) into((SLACK_APP as Record<string, Class>)[k]).push(`Slack app ${q(id)}'s ${k}: ${q(va)} → ${q(vb)}`)
  }

  // Schedules: who is sent what, and what runs first.
  const sch = keys(a.schedules, b.schedules)
  for (const id of sch.added) {
    const s = b.schedules[id]
    loud.push(`adds schedule ${q(id)} (${q(s.cron)}) sending ${s.target ? targetText(s.target) : s.spawn ? 'a fresh session' : 'nobody (a sensor)'} ${q(s.message)}${s.check ? `, running ${q(s.check)} first` : ''}${s.envFile ? `; env file ${q(s.envFile)}${fileNote('secret', s.envFile, s.workdir)}` : ''}`)
  }
  for (const id of sch.removed) plain.push(`removes schedule ${q(id)}`)
  for (const id of sch.kept) for (const k of keys(a.schedules[id], b.schedules[id]).all) {
    const sa = b.schedules[id], va = (a.schedules[id] as Record<string, unknown>)[k], vb = (sa as Record<string, unknown>)[k]
    if (same(va, vb)) continue
    into((SCHEDULE as Record<string, Class>)[k]).push(`schedule ${q(id)}'s ${k}: ${q(va)} → ${q(vb)}${k === 'envFile' ? fileNote('secret', sa.envFile, sa.workdir) : ''}`)
  }

  // Every other top-level part, field by field: classed in TOP, and loud when a part is met that TOP does not name.
  for (const k of keys(a, b).all) {
    const c = (TOP as Record<string, Class>)[k]
    if (c === 'own') continue
    leaves(k, (a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k], into(c))
  }

  const had = new Set(before.warnings.map(w => `${w.path}\n${w.message}`))
  const newWarnings = after.warnings.filter(w => !had.has(`${w.path}\n${w.message}`)).map(w => `${w.path ? `${q(w.path)}: ` : ''}${q(w.message.length > WARNING_SHOWN ? `${w.message.slice(0, WARNING_SHOWN)}… (in full: hydra config check)` : w.message)}`)
  return { loud, plain, newWarnings }
}
