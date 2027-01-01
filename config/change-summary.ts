// What a hydra.toml change means, said in plain words: the loaded config before against the loaded config after, never the text.
// A text diff can hide meaning (a `"""` string that swallows the lines below it shows those lines as unchanged context), so the
// operator reads this above the diff. `loud` is every change to who hydra obeys or hears, who may reach what, how a specialist is
// confined, and what a session is told or runs; `plain` is the rest; `newWarnings` are the loader's warnings the change adds.
//
// Coverage is by the loaded config's own fields (TOP, SPECIALIST, SCHEDULE, SLACK_APP below). Each map is typed as a Record over its
// type's keys, so a field the loader gains does not compile until it is classed here; a field met at run time that no map names is loud.

import { join, resolve } from 'path'
import { DEFAULT_SESSION_NOTES } from '../shared/rolling-notes.js'
import { declaredSpecialist, placeKey, type HydraConfig, type Rule, type Schedule, type SlackApp, type Specialist } from './types.js'
import type { ConfigIssue } from './types.js'

/** A loader warning can run long; the message shows its start, and `hydra config check` on the proposed file shows it whole. */
const WARNING_SHOWN = 240
/** A string longer than this is shown around where it changes, not whole; a change itself longer than this is cut, and said to be. */
const SPAN_SHOWN = 300
/** Characters kept on each side of a long string's change. */
const CONTEXT = 40

export type ChangeSummary = { loud: string[]; plain: string[]; newWarnings: string[] }
/** What the summary may learn from the machine about a file a changed path names: never a byte of its contents, only a kickoff
 *  file's size and an env file's line count (no part of an env file is shown: a line that looks like a name can be a secret).
 *  `lines` counts the lines of a regular file of at most ENV_FILE_MAX bytes, gives `{ refused }` for anything else (a FIFO or a device
 *  could hang the daemon), and undefined when there is none. `stateDir`: hydra's own folder, whose `.env` holds the bot tokens. */
export type SummaryFiles = { size(path: string): number | undefined; lines(path: string): number | { refused: string } | undefined; stateDir: string }
/** The largest env file whose lines are counted for the summary. */
export const ENV_FILE_MAX = 64 * 1024

/** A value from the file, whole, as one code span: the file's text can hold markdown, a fence or a mention, and a code span holds it inert. */
export const q = (v: unknown): string => '`' + (typeof v === 'string' ? v : stable(v)).replace(/[`\r\n]+/g, ' ') + '`'

/** JSON with keys sorted, so two loads of the same meaning compare equal whatever order the file wrote them in. */
function stable(v: unknown): string {
  if (v === undefined) return 'none'
  if (Array.isArray(v)) return `[${v.map(stable).join(',')}]`
  if (v && typeof v === 'object') return `{${Object.keys(v).sort().filter(k => (v as Record<string, unknown>)[k] !== undefined).map(k => `${JSON.stringify(k)}:${stable((v as Record<string, unknown>)[k])}`).join(',')}}`
  return JSON.stringify(v) ?? 'null'
}
const same = (a: unknown, b: unknown) => stable(a) === stable(b)
/** None and an empty list say the same: a new entry's empty list is no change. */
const empty = (v: unknown) => v === undefined || (Array.isArray(v) && !v.length)
const list = (xs: readonly string[] | undefined) => xs?.length ? xs.map(q).join(', ') : 'none'
const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)

/** One changed value in words. `cut`: part of the change itself could not be shown (the line then goes under the warning, saying so). */
type Said = { text: string; cut: boolean }
/** A string's change: whole when short; else the part that differs, with CONTEXT characters around it, and where it starts. */
function stringChange(a: string | undefined, b: string): Said {
  if (a === undefined) return b.length > SPAN_SHOWN ? { text: `\`none\` → ${q(b.slice(0, SPAN_SHOWN))}… (${b.length} characters)`, cut: true } : { text: `\`none\` → ${q(b)}`, cut: false }
  if (a.length <= SPAN_SHOWN && b.length <= SPAN_SHOWN) return { text: `${q(a)} → ${q(b)}`, cut: false }
  let p = 0
  while (p < a.length && p < b.length && a[p] === b[p]) p++
  let s = 0
  while (s < a.length - p && s < b.length - p && a[a.length - 1 - s] === b[b.length - 1 - s]) s++
  const from = Math.max(0, p - CONTEXT)
  const around = (x: string) => { const to = Math.min(x.length, x.length - s + CONTEXT); return { part: x.slice(from, to), more: to < x.length } }
  const ea = around(a), eb = around(b)
  const cut = ea.part.length > SPAN_SHOWN + 2 * CONTEXT || eb.part.length > SPAN_SHOWN + 2 * CONTEXT
  const show = (e: { part: string; more: boolean }) => `${from ? '…' : ''}${q(cut ? e.part.slice(0, SPAN_SHOWN) : e.part)}${cut || e.more ? '…' : ''}`
  return { text: `from character ${p + 1}: ${show(ea)} → ${show(eb)}`, cut }
}
/** A list's change: the members added and removed, or that only their order changed. */
function listChange(a: unknown[], b: unknown[]): Said {
  const sa = a.map(stable), sb = b.map(stable)
  const add = b.filter((_, i) => !sa.includes(sb[i])), rem = a.filter((_, i) => !sb.includes(sa[i]))
  if (!add.length && !rem.length) return { text: `the same members in a new order: ${q(b)}`, cut: false }
  return { text: [add.length ? `adds ${add.map(q).join(', ')}` : '', rem.length ? `removes ${rem.map(q).join(', ')}` : ''].filter(Boolean).join('; '), cut: false }
}
/**
 * Every leaf that differs under `label`, each as `label: what changed`: a table is walked field by field (a new one against none), a
 * list by its members, a long string around its change. Nothing that changed is left out; what had to be cut goes to `loud`, saying so.
 */
function leaves(label: string, a: unknown, b: unknown, out: string[], loud: string[]): void {
  if (same(a, b) || (empty(a) && empty(b))) return
  if ((isRecord(a) || a === undefined) && (isRecord(b) || b === undefined) && (a !== undefined || b !== undefined)) {
    const ra = (a ?? {}) as Record<string, unknown>, rb = (b ?? {}) as Record<string, unknown>
    if (b === undefined) { out.push(`${q(label)}: removed (it was ${q(a)})`); return }
    for (const k of keys(ra, rb).all) leaves(`${label}.${k}`, ra[k], rb[k], out, loud)
    return
  }
  const said: Said = Array.isArray(a) || Array.isArray(b) ? listChange(Array.isArray(a) ? a : [], Array.isArray(b) ? b : [])
    : typeof b === 'string' && (a === undefined || typeof a === 'string') ? stringChange(a as string | undefined, b)
    : { text: `${q(a)} → ${q(b)}`, cut: false }
  if (said.cut) loud.push(`${q(label)}: ${said.text} (cut here, it is too long to show whole: read it in the diff below)`)
  else out.push(`${q(label)}: ${said.text}`)
}

/** `loud`/`plain`: said generically, field by field. `own`: said by code of its own below. */
type Class = 'loud' | 'plain' | 'own'
type KeysOf<T> = T extends unknown ? keyof T : never

export const TOP: Record<keyof HydraConfig, Class> = {
  operator: 'own', people: 'own', specialists: 'own', channels: 'own', places: 'own', rules: 'own', slackApps: 'own', schedules: 'own',
  // Who hydra hears and as whom: a repo is a source, a token variable is an identity, the guard and the gate decide delivery.
  connectors: 'loud', gateways: 'loud', gateSettings: 'loud', tailscaleLogin: 'loud', tailscaleDevices: 'loud', hydras: 'loud', pages: 'loud', guard: 'loud', slackDeliverEdits: 'loud',
  // What confined specialists may use, and what the operator's CLI may destroy.
  mcpServers: 'loud', offLimits: 'loud', operatorRules: 'loud', operatorRuleCeilings: 'loud', allowUnprovenMacos: 'loud', allowThreadDestroy: 'loud', agyLinkClaude: 'loud',
  main: 'plain', sessionNotes: 'plain', slackLineEmoji: 'plain', vitals: 'plain', events: 'plain', home: 'plain', linkIcons: 'plain', tickets: 'plain', groups: 'plain',
  // Whether sessions may put choices to the operator, and what hydra writes and draws for them.
  decisions: 'loud',
  // Opt-in experiments that change how sessions interact with the operator.
  experiments: 'loud',
  // Whose words stop a session's call, and which calls.
  standards: 'loud',
  // Which machines run sessions, and how many each takes.
  hostServer: 'loud', hosts: 'loud',
  // Who can read what sessions say of their work.
  feeds: 'loud', latestStatus: 'loud', voice: 'loud',
}
export const SPECIALIST: Record<KeysOf<Specialist>, Class> = {
  restricted: 'own', canOnlyWriteTo: 'own', cannotRead: 'own', denyCommands: 'own', browserProfile: 'own', tools: 'own', mcpServerNames: 'own', sendsTo: 'own',
  reachableBy: 'own', id: 'own',
  // What its sessions are told, run with, can write to, and whose messages they answer: `renamed_from` takes another id's
  // conversations, `sessions` decides whether conversations share one session, `home_place` and `speaks_as` where it posts and as whom.
  workdir: 'loud', kickoff: 'loud', kickoffFile: 'loud', envFile: 'loud', pinnedTo: 'loud', renamedFrom: 'loud', sessions: 'loud', homePlace: 'loud', speaksAs: 'loud',
  // How many, how long, on what (the loader refuses an engine that cannot confine a confined specialist), and how it looks.
  maxSessions: 'plain', idleMs: 'plain', model: 'plain', emoji: 'plain', homeLayout: 'plain', engine: 'plain', handoffAtPct: 'plain', handoffProtocol: 'plain',
}
export const SCHEDULE: Record<keyof Schedule, Class> = {
  id: 'own',
  // Who is sent what, and what runs first.
  target: 'loud', spawn: 'loud', message: 'loud', check: 'loud', workdir: 'loud', envFile: 'loud',
  cron: 'plain', runner: 'plain', paused: 'plain', timezone: 'plain', needs: 'plain', alertAfterMs: 'plain', sessionName: 'plain',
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

export function summarizeChange(before: { config: HydraConfig; warnings: ConfigIssue[] }, after: { config: HydraConfig; warnings: ConfigIssue[] }, files?: SummaryFiles): ChangeSummary {
  // The loader does not store the default, and "none" would read as "no notes".
  const filled = (c: HydraConfig): HydraConfig => ({ ...c, sessionNotes: c.sessionNotes ?? DEFAULT_SESSION_NOTES })
  const a = filled(before.config), b = filled(after.config)
  const loud: string[] = [], plain: string[] = []
  const into = (c: Class | undefined) => c === 'plain' ? plain : loud
  /** A path a session is told from or runs with: its size, or an env file's line count, never its contents. */
  const fileNote = (kind: 'kickoff' | 'env', path: string | undefined, base: string | undefined): string => {
    if (!path) return ''
    const at = resolve(base ?? '/', path)
    if (kind === 'kickoff') {
      const size = files?.size(at)
      return size === undefined ? ` (${q(at)} does not exist now: review it before approving)` : ` (${q(at)}, ${size} bytes now; its contents are not shown: review it before approving)`
    }
    const n = files?.lines(at)
    if (n === undefined) return ` (${q(at)} could not be read now: review it before approving)`
    if (typeof n !== 'number') return ` (${q(at)} is ${n.refused}: review it before approving)`
    const own = files && at === join(files.stateDir, '.env') ? "; it is hydra's own .env, which holds the bot tokens" : ''
    return ` (${q(at)}, ${n} line${n === 1 ? '' : 's'}; the variables it sets are not shown; review the file before approving${own})`
  }
  /** One entry's fields, each into its class (loud for a field the class map does not name): a new entry against none. */
  const fields = (label: string, ea: Record<string, unknown>, eb: Record<string, unknown>, classes: Record<string, Class>, note: (k: string) => string = () => '') => {
    for (const k of keys(ea, eb).all) {
      const c = classes[k]
      if (c === 'own' || same(ea[k], eb[k])) continue
      const out: string[] = []
      leaves(`${label}.${k}`, ea[k], eb[k], out, loud)
      into(c).push(...out.map((l, i) => i === out.length - 1 ? l + note(k) : l))
    }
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

  // Specialists: what each may reach (its confinement), who may reach it, and every other field by its class; a new one against none.
  const sp = keys(a.specialists, b.specialists)
  for (const id of sp.removed) {
    const heir = declaredSpecialist(b, id)
    if (heir) loud.push(`removes specialist ${q(id)}, and specialist ${q(heir.id)} takes its conversations, sessions and owed messages (\`renamed_from\`)`)
    else plain.push(`removes specialist ${q(id)}`)
  }
  for (const id of [...sp.added, ...sp.kept]) {
    const sb = b.specialists[id] as Record<string, unknown> & Specialist
    const sa = (a.specialists[id] ?? {}) as Record<string, unknown> & Specialist
    const cb = confinementOf(sb)
    if (!a.specialists[id]) loud.push(`adds specialist ${q(id)}: ${cb}, reachable by ${roles(sb.reachableBy)}`)
    else {
      const ca = confinementOf(sa)
      if (LEVEL[levelOf(sb)] < LEVEL[levelOf(sa)]) loud.push(`confinement removed from specialist ${q(id)}: ${ca} → ${cb}`)
      else if (ca !== cb) loud.push(`specialist ${q(id)}'s confinement changes: ${ca} → ${cb}`)
      if (!same(sa.reachableBy, sb.reachableBy)) loud.push(`who may reach specialist ${q(id)}: ${roles(sa.reachableBy)} → ${roles(sb.reachableBy)}`)
    }
    // An id it now takes (`renamed_from`) hands it that id's conversations: guests talking to a confined specialist would talk to this one.
    for (const old of sb.renamedFrom.filter(o => !(sa.renamedFrom ?? []).includes(o))) {
      const was = declaredSpecialist(a, old)
      if (!was || confinementOf(was) === cb) continue
      const how = LEVEL[levelOf(sb)] < LEVEL[levelOf(was)] ? 'confinement removed' : 'confinement changes'
      loud.push(`${how} for ${q(old)}'s conversations: specialist ${q(id)} takes them (\`renamed_from\`), ${confinementOf(was)} → ${cb}`)
    }
    fields(`specialists.${id}`, sa, sb, SPECIALIST, k => k === 'kickoffFile' ? fileNote('kickoff', sb.kickoffFile, sb.workdir) : k === 'envFile' ? fileNote('env', sb.envFile, sb.workdir) : '')
  }

  // Where hydra listens and who it hears there, and where each message goes.
  for (const part of ['channels', 'places'] as const) for (const key of keys(a[part], b[part]).all) {
    const out: string[] = []
    leaves(`${part}.${key}`, a[part]?.[key], b[part]?.[key], out, loud)
    loud.push(...out)
  }
  const ra = a.rules.map(stable), rb = b.rules.map(stable)
  // A rule's place in the list says what it takes: one above others takes what they would have.
  b.rules.forEach((r, i) => { if (!ra.includes(rb[i])) loud.push(`adds rule ${ruleText(r)} as rule ${i + 1} of ${b.rules.length}`) })
  for (const r of a.rules.filter((_, i) => !rb.includes(ra[i]))) loud.push(`removes rule ${ruleText(r)}`)
  // The first rule that matches takes a message: rules both versions keep, in a new order, can send a message somewhere else.
  const keptA = ra.filter(r => rb.includes(r)), keptB = rb.filter(r => ra.includes(r))
  if (!same(keptA, keptB)) {
    const moved = keptB.flatMap((r, i) => keptA.indexOf(r) === i ? [] : [`${ruleText(b.rules[rb.indexOf(r)])} (was ${keptA.indexOf(r) + 1} of these, now ${i + 1})`])
    loud.push(`changes the order of the rules it keeps, so a message can go to a different target (the first rule that matches takes it): ${moved.join('; ')}`)
  }

  // Slack apps (which bot each id is, what it reads as the operator, where its untaken tags go) and schedules (who is sent what, and
  // what runs first, where): each field by its class, a new one against none.
  const apps = keys(a.slackApps, b.slackApps)
  for (const id of apps.removed) loud.push(`removes Slack app ${q(id)}`)
  for (const id of apps.added) loud.push(`adds Slack app ${q(id)}`)
  for (const id of [...apps.added, ...apps.kept]) fields(`slackApps.${id}`, (a.slackApps[id] ?? {}) as Record<string, unknown>, b.slackApps[id] as Record<string, unknown>, SLACK_APP)
  const sch = keys(a.schedules, b.schedules)
  for (const id of sch.removed) plain.push(`removes schedule ${q(id)}`)
  for (const id of [...sch.added, ...sch.kept]) {
    const sb = b.schedules[id]
    fields(`schedules.${id}`, (a.schedules[id] ?? {}) as Record<string, unknown>, sb as Record<string, unknown>, SCHEDULE, k => k === 'envFile' ? fileNote('env', sb.envFile, sb.workdir) : '')
  }

  // Every other top-level part, field by field: classed in TOP, and loud when a part is met that TOP does not name.
  for (const k of keys(a, b).all) {
    const c = (TOP as Record<string, Class>)[k]
    if (c === 'own') continue
    leaves(k, (a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k], into(c), loud)
  }

  const had = new Set(before.warnings.map(w => `${w.path}\n${w.message}`))
  const newWarnings = after.warnings.filter(w => !had.has(`${w.path}\n${w.message}`)).map(w => `${w.path ? `${q(w.path)}: ` : ''}${q(w.message.length > WARNING_SHOWN ? `${w.message.slice(0, WARNING_SHOWN)}… (in full: hydra config check)` : w.message)}`)
  return { loud, plain, newWarnings }
}
