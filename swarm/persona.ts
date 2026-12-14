// Personas (swarm/personas.toml), the prompt a persona agent runs on, and the JSON report it must end with.

import { readFileSync } from 'fs'
import { LOCAL_NAME_RE } from '../shared/gateways/local.js'

export type Goal = { goal: string; success: string }
export type Persona = {
  id: string; name: string; profile: string; patience: string
  setup_done: boolean; power_user: boolean; goal: Goal[]
}

/** Every persona in the file, checked once here so the runner trusts them. Throws on a malformed file (the operator's input). */
export function loadPersonas(path: string): Persona[] {
  const raw = Bun.TOML.parse(readFileSync(path, 'utf8')) as { persona?: unknown }
  if (!Array.isArray(raw.persona)) throw new Error(`${path}: no [[persona]] entries`)
  return raw.persona.map((p: Persona, i) => {
    const at = `${path}: persona ${i + 1} (${p?.id ?? 'no id'})`
    if (typeof p.id !== 'string' || !LOCAL_NAME_RE.test(p.id) || p.id === 'hydra') throw new Error(`${at}: id must be a local chat user id`)
    for (const k of ['name', 'profile', 'patience'] as const) if (typeof p[k] !== 'string' || !p[k].trim()) throw new Error(`${at}: ${k} is required`)
    if (typeof p.setup_done !== 'boolean' || typeof p.power_user !== 'boolean') throw new Error(`${at}: setup_done and power_user must be true or false`)
    if (!Array.isArray(p.goal) || p.goal.length < 1 || p.goal.length > 3 || p.goal.some(g => typeof g?.goal !== 'string' || typeof g?.success !== 'string')) {
      throw new Error(`${at}: needs 1-3 [[persona.goal]] with goal and success`)
    }
    return p
  })
}

export const REACHED = ['yes', 'partly', 'no'] as const
export const WHERE = ['onboarding', 'chat', 'feature'] as const
export const SEVERITY = ['blocked', 'slow', 'confusing', 'annoying'] as const
export const ATTENTION = ['answer', 'check', 'unblock', 're-explain', 'wait', 'verify'] as const

/** What the persona agent writes. The runner adds persona, transcripts and run around it. */
export type AgentReport = {
  goals: Array<{ goal: string; reached: typeof REACHED[number]; minutes: number; steps: number }>
  frictions: Array<{ what: string; where: typeof WHERE[number]; severity: typeof SEVERITY[number]; fix: string }>
  praise: string[]
  /** Every moment hydra took the persona's attention: the operator's goal is leverage over finite human attention. */
  attention: Array<{ what: string; minutes: number; kind: typeof ATTENTION[number]; hydra_could_have: string }>
  /** Why `attention` is empty; present only then. */
  attention_empty_reason?: string
  org_gaps?: Array<{ gap: string; proposal: string }>
}

const REPORT_SHAPE = `{
  "goals": [{"goal": "<your goal, as written>", "reached": "yes|partly|no", "minutes": <number>, "steps": <commands or messages it took>}],
  "frictions": [{"what": "<what happened, concrete: the exact command or message and what came back>", "where": "onboarding|chat|feature",
                 "severity": "blocked|slow|confusing|annoying", "fix": "<what would have helped>"}],
  "praise": ["<what worked well>"],
  "attention": [{"what": "<the moment, concrete>", "minutes": <number>, "kind": "answer|check|unblock|re-explain|wait|verify",
                 "hydra_could_have": "<how hydra could have absorbed it, or \"nothing: needed me\" and why>"}]ORG
}`
const ORG_SHAPE = `,
  "org_gaps": [{"gap": "<what kept hydra from working like a team without you>", "proposal": "<a concrete change to hydra>"}]`

/** The persona agent's prompt. */
export function personaPrompt(p: Persona, o: { minutes: number; hydraDir: string; workDir: string }): string {
  const chat = `bun ${o.hydraDir}/scripts/local-chat.ts`
  const setup = p.setup_done
    ? `Hydra is already set up and running for you: you are \`${p.id}\` in its local chat (\`local:${p.id}\` in hydra.toml), and its CLI is \`hydra\`.`
    : `Hydra is not set up yet. Its code is cloned at ${o.hydraDir} and \`bun install\` has run there (the README's first step). Set it up yourself, the way its README says, using the local chat platform (\`local\`). Pick \`${p.id}\` as your chat user id.`
  return `You are ${p.name}. Stay in character for this whole session: act and judge as this person would.

${p.profile.trim()}
Patience: ${p.patience}

You are trying hydra, a tool that lets you talk to many Claude Code sessions from a chat. This is your own Mac; your home folder is ~ and your project is ${o.workDir} (a git repo whose origin is your team's git server).
${setup}

Instead of Slack or Discord, hydra talks to you here through its local chat. You use it from the terminal:
  ${chat} channels --as ${p.id}
  ${chat} send --as ${p.id} --to dm:${p.id} "hi"          (your DM with the bot; in a channel, write @hydra to tag it)
  ${chat} send --as ${p.id} --thread-on <message id> "..."  (reply in a thread)
  ${chat} read --in dm:${p.id} --as ${p.id} --since <cursor> --wait 60   (waits up to 60 s for new messages; prints a cursor to pass back)
  ${chat} click --as ${p.id} <message id> <button id>
Hydra's sessions can take a few minutes to answer: wait with --wait rather than giving up after one read.

About this test machine (not hydra's fault, do not report these): background services are off, so where hydra's docs say its watchdog starts hydra by itself, run \`hydra up local\` yourself. sudo is not available; answer no if setup offers to use it. Claude sign-in for hydra's sessions is already provided; answer no if setup offers to sign you in to Claude. There is no GitHub here and gh is logged out. There is no browser: a link hydra opens is written to ~/opened-urls.log. Only your home folder and $TMPDIR are writable (not /tmp), and \`ps\` does not work here.

Rules:
- Use only the Bash tool, like a person at a terminal. Read hydra's README, its docs/ folder and \`--help\` output as much as you like. Never read hydra's source code (.ts files) or edit its files: if you would need the source to get past something, that is a friction to report.
- Note every place you were stuck, slowed down, confused or annoyed, with the exact command or message.
- You have ${o.minutes} minutes in total. Check the time with \`date\` now and then. With 3 minutes left, stop and write your report, even if goals are unfinished.

Your goals, in order:
${p.goal.map((g, i) => `${i + 1}. ${g.goal}\n   You reached it when: ${g.success}`).join('\n')}

When you are done, your last message must be only this JSON report in a \`\`\`json block:
${REPORT_SHAPE.replace('ORG', p.power_user ? ORG_SHAPE : '')}
One "goals" entry per goal above, in order.
"attention" lists every moment you had to spend attention on hydra: answering its question, checking on progress, unblocking it, re-explaining, waiting on it, verifying its work. What matters most is how much a person's limited attention hydra saves, so be honest and complete; small moments count. If it is truly empty, add "attention_empty_reason": "<one line why>".${p.power_user ? ' org_gaps is required: list each thing that made you step in or kept hydra from running like a team that works without you, with a concrete proposal.' : ''}`
}

export const FINAL_ASK = 'Time is up. Stop working now and reply with only your JSON report in a ```json block, exactly in the format you were given.'

const isStr = (v: unknown): v is string => typeof v === 'string' && v.trim() !== ''
const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0
const oneOf = <T extends string>(set: readonly T[], v: unknown): v is T => (set as readonly unknown[]).includes(v)

/** The report in the agent's last message (the last ```json block, or the whole text), checked; or every reason it is not one. */
export function parseReport(text: string, o: { goals: number; powerUser: boolean }): { ok: true; report: AgentReport } | { ok: false; errors: string[] } {
  const blocks = [...text.matchAll(/```json\s*\n([\s\S]*?)```/g)]
  const body = blocks.length ? blocks[blocks.length - 1][1] : text
  let r: Record<string, unknown>
  try { r = JSON.parse(body) } catch (err) { return { ok: false, errors: [`not JSON: ${(err as Error).message}`] } }
  if (!r || typeof r !== 'object' || Array.isArray(r)) return { ok: false, errors: ['not a JSON object'] }
  const errors: string[] = []
  const list = (k: string) => {
    if (Array.isArray(r[k])) return r[k] as Array<Record<string, unknown>>
    errors.push(`${k} must be a list`)
    return []
  }
  const goals = list('goals')
  if (Array.isArray(r.goals) && goals.length !== o.goals) errors.push(`goals has ${goals.length} entries, want ${o.goals}`)
  goals.forEach((g, i) => {
    if (!isStr(g?.goal) || !oneOf(REACHED, g.reached) || !isNum(g.minutes) || !isNum(g.steps)) errors.push(`goals[${i}] needs goal, reached (yes|partly|no), minutes and steps`)
  })
  list('frictions').forEach((f, i) => {
    if (!isStr(f?.what) || !oneOf(WHERE, f.where) || !oneOf(SEVERITY, f.severity) || !isStr(f.fix)) errors.push(`frictions[${i}] needs what, where (${WHERE.join('|')}), severity (${SEVERITY.join('|')}) and fix`)
  })
  if (!list('praise').every(isStr)) errors.push('praise must be a list of strings')
  const attention = list('attention')
  attention.forEach((a, i) => {
    if (!isStr(a?.what) || !isNum(a.minutes) || !oneOf(ATTENTION, a.kind) || !isStr(a.hydra_could_have)) errors.push(`attention[${i}] needs what, minutes, kind (${ATTENTION.join('|')}) and hydra_could_have`)
  })
  if (Array.isArray(r.attention) && attention.length === 0 && (!isStr(r.attention_empty_reason) || /\n/.test(r.attention_empty_reason))) errors.push('attention is empty: give attention_empty_reason, one line')
  if (o.powerUser || r.org_gaps !== undefined) {
    const gaps = list('org_gaps')
    if (o.powerUser && Array.isArray(r.org_gaps) && gaps.length === 0) errors.push('org_gaps must list at least one gap')
    gaps.forEach((g, i) => { if (!isStr(g?.gap) || !isStr(g.proposal)) errors.push(`org_gaps[${i}] needs gap and proposal`) })
  }
  if (errors.length) return { ok: false, errors }
  const report: AgentReport = {
    goals: r.goals as AgentReport['goals'], frictions: r.frictions as AgentReport['frictions'], praise: r.praise as string[],
    attention: r.attention as AgentReport['attention'],
  }
  if (attention.length === 0) report.attention_empty_reason = r.attention_empty_reason as string
  if (r.org_gaps !== undefined) report.org_gaps = r.org_gaps as AgentReport['org_gaps']
  return { ok: true, report }
}
