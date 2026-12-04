// What a hydra.toml change means, said in plain words: the loaded config before against the loaded config after, never the text.
// A text diff can hide meaning (a `"""` string that swallows the lines below it shows those lines as unchanged context), so the
// operator reads this above the diff. `loud` is every change to who hydra obeys or hears, who may reach what, and how a specialist is
// confined; `plain` is the rest; `newWarnings` are the loader's warnings the change adds.

import { placeKey, type HydraConfig, type Rule, type Specialist } from './types.js'
import type { ConfigIssue } from './types.js'

/** A loader warning can run long; the message shows its start, and `hydra config check` on the proposed file shows it whole. */
const WARNING_SHOWN = 240

export type ChangeSummary = { loud: string[]; plain: string[]; newWarnings: string[] }

/** A value from the file, as one code span: the file's text can hold markdown, a fence or a mention, and a code span holds it inert. */
export const q = (v: unknown): string => '`' + (typeof v === 'string' ? v : stable(v)).replace(/[`\r\n]+/g, ' ') + '`'

/** JSON with keys sorted, so two loads of the same meaning compare equal whatever order the file wrote them in. */
function stable(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stable).join(',')}]`
  if (v && typeof v === 'object') return `{${Object.keys(v).sort().filter(k => (v as Record<string, unknown>)[k] !== undefined).map(k => `${JSON.stringify(k)}:${stable((v as Record<string, unknown>)[k])}`).join(',')}}`
  return JSON.stringify(v) ?? 'null'
}
const same = (a: unknown, b: unknown) => stable(a) === stable(b)
const list = (xs: readonly string[] | undefined) => xs?.length ? xs.map(q).join(', ') : 'none'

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
function keys<T>(a: Record<string, T> | undefined, b: Record<string, T> | undefined) {
  const ka = Object.keys(a ?? {}), kb = Object.keys(b ?? {})
  return { added: kb.filter(k => !ka.includes(k)), removed: ka.filter(k => !kb.includes(k)), kept: ka.filter(k => kb.includes(k)) }
}

/** The top-level parts this summary reads one by one; any other part that changes is named in `plain`. */
const READ = ['operator', 'main', 'people', 'specialists', 'channels', 'places', 'rules', 'slackApps', 'gateSettings', 'mcpServers', 'offLimits', 'allowUnprovenMacos', 'allowThreadDestroy'] as const

export function summarizeChange(before: { config: HydraConfig; warnings: ConfigIssue[] }, after: { config: HydraConfig; warnings: ConfigIssue[] }): ChangeSummary {
  const a = before.config, b = after.config
  const loud: string[] = [], plain: string[] = []
  const operatorAfter = b.operator, operatorBefore = a.operator

  if (operatorBefore !== operatorAfter) loud.push(`the operator changes from ${q(operatorBefore ?? 'none')} to ${q(operatorAfter ?? 'none')}: the operator approves these proposals and reaches every specialist`)
  if (!same(a.main, b.main)) plain.push(`main's model: ${q(a.main?.model ?? 'default')} → ${q(b.main?.model ?? 'default')}`)

  // People: their addresses are who hydra takes them to be, and their roles are who may reach what.
  const ppl = keys(a.people, b.people)
  const opNote = (id: string) => id === operatorAfter || id === operatorBefore ? ": an operator address, which could approve future proposals" : ''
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

  // Specialists: what each may reach (its confinement), who may reach it, and the rest.
  const sp = keys(a.specialists, b.specialists)
  for (const id of sp.added) {
    const s = b.specialists[id]
    ;(levelOf(s) === 'none' ? loud : plain).push(`adds specialist ${q(id)}: ${confinementOf(s)}, reachable by ${roles(s.reachableBy)}`)
  }
  for (const id of sp.removed) plain.push(`removes specialist ${q(id)}`)
  for (const id of sp.kept) {
    const sa = a.specialists[id], sb = b.specialists[id]
    const ca = confinementOf(sa), cb = confinementOf(sb)
    if (LEVEL[levelOf(sb)] < LEVEL[levelOf(sa)]) loud.push(`confinement removed from specialist ${q(id)}: ${ca} → ${cb}`)
    else if (ca !== cb) loud.push(`specialist ${q(id)}'s confinement changes: ${ca} → ${cb}`)
    if (!same(sa.reachableBy, sb.reachableBy)) loud.push(`who may reach specialist ${q(id)}: ${roles(sa.reachableBy)} → ${roles(sb.reachableBy)}`)
    if (sa.workdir !== sb.workdir) (levelOf(sb) === 'none' ? plain : loud).push(`specialist ${q(id)}'s workdir: ${q(sa.workdir)} → ${q(sb.workdir)}${levelOf(sb) === 'none' ? '' : ' (the folder its confinement allows)'}`)
    if (sa.model !== sb.model) plain.push(`specialist ${q(id)}'s model: ${q(sa.model ?? 'default')} → ${q(sb.model ?? 'default')}`)
    const read = ['restricted', 'canOnlyWriteTo', 'cannotRead', 'denyCommands', 'browserProfile', 'tools', 'mcpServerNames', 'sendsTo', 'reachableBy', 'workdir', 'model']
    const other = [...new Set([...Object.keys(sa), ...Object.keys(sb)])].filter(k => !read.includes(k) && !same((sa as Record<string, unknown>)[k], (sb as Record<string, unknown>)[k]))
    if (other.length) plain.push(`specialist ${q(id)} also changes: ${other.join(', ')}`)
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
  if (ra.length === rb.length && ra.every(r => rb.includes(r)) && !same(ra, rb)) loud.push('reorders the rules (the first rule that matches a message takes it)')

  const apps = keys(a.slackApps, b.slackApps)
  for (const id of [...apps.added, ...apps.kept]) if (a.slackApps[id]?.router !== b.slackApps[id].router) loud.push(`Slack app ${q(id)}'s router: ${q(a.slackApps[id]?.router ?? 'none')} → ${q(b.slackApps[id].router ?? 'none')}`)
  const noRouter = (x: HydraConfig['slackApps']) => Object.fromEntries(Object.entries(x).map(([k, v]) => [k, { ...v, router: undefined }]))
  if (!same(noRouter(a.slackApps), noRouter(b.slackApps))) plain.push(`Slack apps change (now ${list(Object.keys(b.slackApps))}): tokens, names or descriptions`)
  if (!same(a.gateSettings, b.gateSettings)) loud.push(`gate settings (who and what the gateways hear): ${q(a.gateSettings ?? {})} → ${q(b.gateSettings ?? {})}`)
  if (!same(a.mcpServers, b.mcpServers)) loud.push(`the servers specialists may use change (\`[mcp_servers]\`): ${list(Object.keys(a.mcpServers ?? {}))} → ${list(Object.keys(b.mcpServers ?? {}))}`)
  if (!same(a.offLimits, b.offLimits)) loud.push(`folders off limits to restricted specialists: ${list(a.offLimits)} → ${list(b.offLimits)}`)
  if (a.allowUnprovenMacos !== b.allowUnprovenMacos) loud.push(`\`[restricted] allow_unproven_macos\`: ${q(a.allowUnprovenMacos ?? false)} → ${q(b.allowUnprovenMacos ?? false)}`)
  if (a.allowThreadDestroy !== b.allowThreadDestroy) loud.push(`\`[threads] allow_destroy\`: ${q(a.allowThreadDestroy ?? false)} → ${q(b.allowThreadDestroy ?? false)}`)

  const rest = [...new Set([...Object.keys(a), ...Object.keys(b)])].filter(k => !(READ as readonly string[]).includes(k) && !same((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]))
  if (rest.length) plain.push(`also changes: ${rest.join(', ')}`)

  const had = new Set(before.warnings.map(w => `${w.path}\n${w.message}`))
  const newWarnings = after.warnings.filter(w => !had.has(`${w.path}\n${w.message}`)).map(w => `${w.path ? `${q(w.path)}: ` : ''}${q(w.message.length > WARNING_SHOWN ? `${w.message.slice(0, WARNING_SHOWN)}… (in full: hydra config check)` : w.message)}`)
  return { loud, plain, newWarnings }
}
