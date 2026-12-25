// `hydra config propose`: a session proposes a new hydra.toml, or a new copy of one of the operator's rules files (hydra.toml's
// `[operator_rules] files`), and nothing is written until an operator approves it with a button.
//
// What makes the approval real: a button click reaches hydra as the platform's own interaction, carrying the clicker's account id as
// the platform reports it (gateways/*: ButtonClick.userId), never text from a message, and no bot token or session can click. So
// "this is dan" in a message counts for nothing; a click from an address of hydra.toml's operator is the only yes.
// What it is: an audited, approved path for a change. It is not a guard. Only a caller that reaches the daemon socket can propose:
// the operator's shell and sessions that are not write-confined, which run as the same OS user and could edit hydra.toml directly.
// A write-confined or restricted session cannot reach the socket (its sandbox allows no unix socket), so it cannot propose.
//
// The message the operator approves says first what the change means (config/change-summary.ts: the loaded config before against
// the loaded config after, with every change to access, the operator, people's addresses, rules, confinement and what a session is
// told or runs marked ⚠️, and any loader warning the change adds), then shows hydra's own diff of the file as it is now against the proposed file. Approving writes
// exactly the proposed file, only if hydra.toml is still what the diff was taken from (else nothing is written). Waiting proposals
// are saved to `config-proposals.json` in the state dir (`0600`, atomic rename) so their cards survive a daemon restart;
// `loadConfigProposals()` reads them back at boot, checking each against its `sha256` in `config-changes.jsonl` and dropping any
// that expired, already ended, or do not match.
//
// The proposer, and only it, may void a proposal still waiting (`hydra config void <id>`, or `config propose --replaces <id>`,
// which voids it once the new one has reached the operator): its cards lose their buttons and say so, and nothing is written.
//
// The operator sees every line of the change they approve. A diff too long for the message goes whole on the same message as an attached file, with the
// lines it adds and removes counted in the text; where the platform cannot attach one there, the proposal is refused, never cut.

import { createHash, randomBytes } from 'crypto'
import { appendFileSync, closeSync, constants, copyFileSync, existsSync, fstatSync, lstatSync, openSync, readFileSync, readSync, realpathSync, rmSync, statSync } from 'fs'
import { basename, join } from 'path'
import { STATE_DIR, gateway, PLATFORM } from '../infra/config.js'
import { BUSY, withHydraTomlLock, writeKeepingMode } from '../infra/append.js'
import { HYDRA_TOML } from '../config/toml-doc.js'
import { hydraTomlInUse } from '../infra/migrate.js'
import { formatIssues, loadHydraConfig } from '../config/load.js'
import { currentHydraConfig, decisionsEnabled, hydraLoadEnv, reloadHydraConfig } from '../infra/hydra-config.js'
import { atomicWriteFileSync } from '../infra/atomic-write.js'
import { approveRules, approvedRules } from '../infra/rules-approval.js'
import { appendLog, missLine, unreviewedMisses } from '../infra/decision-log.js'
import { operatorIds, postToOperator } from '../sessions/access.js'
import { OUTCOME_ROOM } from '../shared/constants.js'
import { lineDiff } from '../shared/line-diff.js'
import { ENV_FILE_MAX, summarizeChange, type ChangeSummary, type SummaryFiles } from '../config/change-summary.js'
import type { ButtonClick, ButtonDef, OutboundFile, SentMessage } from '../gateways/gateway.js'
import { nowMs } from '../shared/clock.js'

export const PROPOSAL_TTL_MS = 24 * 3_600_000
/** Proposals waiting at once; one more is refused until one is decided or expires. */
export const MAX_PENDING = 10
/** Proposals one proposer may have waiting at once, so one session cannot fill the queue for everyone. */
export const MAX_PENDING_PER_PROPOSER = 3
export const MAX_WHY_CHARS = 300
export const MAX_TOML_BYTES = 256 * 1024
/** The largest diff attached: as large as the file it is of may be. */
export const MAX_DIFF_BYTES = MAX_TOML_BYTES
/** Each decision, one JSON line: who proposed, why, who decided (or that its proposer voided it), the diff, the backup. */
export const CONFIG_CHANGES_LOG = 'config-changes.jsonl'
/** Proposals still waiting for the operator, kept across a daemon restart (0600, atomic rename). */
export const CONFIG_PROPOSALS_FILE = 'config-proposals.json'

const ID_HEX = '[0-9a-f]{10}'
const ID_RE = new RegExp(`^${ID_HEX}$`)
const CLICK_RE = new RegExp(`^cfgprop:(approve|reject):(${ID_HEX})$`)

/** `by`: who proposed, as messages name it. `session`: the proposing session's id, which alone may void it (a name is reused, an id is not);
 *  absent, with `thread`, for a caller with no session token. `thread`: the proposing session's thread, told the outcome. `file`: a rules file the
 *  text replaces, with `target`, where it really is when proposed (a rules file may be kept as a link), and `cites`, the decision misses it answers (`missLines`: each in one line, for the operator, who sees what Approve marks as seen), and `disk`, only when the file as it is now is not the text last approved: the diff from it, since `diff` is from the approved text (`onRecord`: there is one; with none, `diff` is the whole text, so `disk` is there only if lines go); absent: hydra.toml, with `summary`, what the change means. */
export type Proposal = { id: string; by: string; session?: string; thread?: string; why: string; base: string; text: string; at: number; diff: string[]; card?: Card } &
  ({ file?: undefined; summary: ChangeSummary } | { file: string; target: string; cites: string[]; missLines: string[]; disk?: { onRecord: boolean; diff: string[] } })
/** The messages the operator was sent, one per operator address it reached, and their text: set once they are sent, so a void can close them.
 *  Each message holds all of `text`: `presentation` keeps it to one message, so the operator's DM is never split. */
type Card = { messages: SentMessage[]; text: string }
/** The file a proposal changes, as messages name it. */
const target = (p: { file?: string }) => p.file ?? 'hydra.toml'
const pending = new Map<string, Proposal>()

/** Tests: forget every proposal in memory, and remove the saved file unless `keepFile` is set (as a restart does). */
export function _clearProposalsForTesting(keepFile = false, stateDir = STATE_DIR): void {
  pending.clear()
  replacing.clear()
  if (!keepFile) rmSync(join(stateDir, CONFIG_PROPOSALS_FILE), { force: true })
}

const isStrings = (v: unknown): v is string[] => Array.isArray(v) && v.every(x => typeof x === 'string')
const isCard = (v: unknown): v is Card => {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false
  const c = v as Record<string, unknown>
  return typeof c.text === 'string' && Array.isArray(c.messages) && c.messages.every(m =>
    !!m && typeof m === 'object' && !Array.isArray(m) && typeof (m as SentMessage).id === 'string' && typeof (m as SentMessage).channelId === 'string')
}
const isSummary = (v: unknown): v is ChangeSummary => {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false
  const s = v as Record<string, unknown>
  return isStrings(s.loud) && isStrings(s.plain) && isStrings(s.newWarnings)
}
const isDisk = (v: unknown): v is { onRecord: boolean; diff: string[] } => {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false
  const d = v as Record<string, unknown>
  return typeof d.onRecord === 'boolean' && isStrings(d.diff)
}

/** SHA-256 of the proposal as posted to the operator, recorded on its `proposed` line in `config-changes.jsonl` and checked at boot
 *  so a tampered `config-proposals.json` cannot slip unshown text or a forged proposer/target into Approve or Void. */
function proposalHash(p: Proposal & { card: Card }): string {
  return createHash('sha256').update(JSON.stringify([
    p.id, p.by, p.session ?? null, p.thread ?? null, p.why, p.base, p.text, p.at, p.diff,
    p.card.text, p.card.messages.map(m => [m.id, m.channelId]),
    p.file === undefined
      ? ['toml', p.summary.loud, p.summary.plain, p.summary.newWarnings]
      : ['rules', p.file, p.target, p.cites, p.missLines, p.disk ? [p.disk.onRecord, p.disk.diff] : null],
  ])).digest('hex')
}

function parseProposal(v: unknown): (Proposal & { card: Card }) | undefined {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return undefined
  const o = v as Record<string, unknown>
  if (typeof o.id !== 'string' || !ID_RE.test(o.id) || typeof o.by !== 'string' || !o.by) return undefined
  if (o.session !== undefined && typeof o.session !== 'string') return undefined
  if (o.thread !== undefined && typeof o.thread !== 'string') return undefined
  if (typeof o.why !== 'string' || typeof o.base !== 'string' || typeof o.text !== 'string') return undefined
  if (typeof o.at !== 'number' || !Number.isFinite(o.at) || !isStrings(o.diff)) return undefined
  if (!isCard(o.card)) return undefined
  const common = {
    id: o.id, by: o.by,
    ...(o.session !== undefined && { session: o.session }),
    ...(o.thread !== undefined && { thread: o.thread }),
    why: o.why, base: o.base, text: o.text, at: o.at, diff: o.diff,
    card: { text: o.card.text, messages: o.card.messages.map(m => ({ id: m.id, channelId: m.channelId })) },
  }
  if (o.file === undefined) {
    if (!isSummary(o.summary)) return undefined
    return { ...common, summary: { loud: o.summary.loud, plain: o.summary.plain, newWarnings: o.summary.newWarnings } }
  }
  if (typeof o.file !== 'string' || typeof o.target !== 'string' || !isStrings(o.cites) || !isStrings(o.missLines)) return undefined
  if (o.disk !== undefined && !isDisk(o.disk)) return undefined
  return { ...common, file: o.file, target: o.target, cites: o.cites, missLines: o.missLines, ...(o.disk !== undefined && { disk: { onRecord: o.disk.onRecord, diff: o.disk.diff } }) }
}

/** Writes every sent waiting proposal to `config-proposals.json` (0600, atomic rename); a write error is logged and memory stands. */
function savePending(stateDir: string): void {
  const path = join(stateDir, CONFIG_PROPOSALS_FILE)
  const sent = [...pending.values()].filter((p): p is Proposal & { card: Card } => p.card !== undefined)
  try { atomicWriteFileSync(path, JSON.stringify({ proposals: sent }, null, 1) + '\n', 0o600) } catch (e) {
    process.stderr.write(`daemon: config proposals: could not save ${path}: ${(e as Error).message}\n`)
  }
}

/** Boot, before the CLI socket and gateway start: restores waiting proposals from `config-proposals.json`, dropping any that expired,
 *  already have a decision in `config-changes.jsonl`, fail schema checks, or do not match their recorded `sha256`. Returns how many were restored. */
export function loadConfigProposals(stateDir = STATE_DIR, now = nowMs()): number {
  const path = join(stateDir, CONFIG_PROPOSALS_FILE)
  if (!existsSync(path)) return 0
  let raw: unknown
  try { raw = JSON.parse(readFileSync(path, 'utf8')) } catch (e) {
    process.stderr.write(`daemon: config proposals: could not read ${path}: ${(e as Error).message}\n`)
    return 0
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || !Array.isArray((raw as { proposals?: unknown }).proposals)) {
    process.stderr.write(`daemon: config proposals: could not read ${path}: expected { proposals: [...] }\n`)
    return 0
  }
  const { events, hashes } = logState(stateDir)
  let pruned = false
  let restored = 0
  for (const entry of (raw as { proposals: unknown[] }).proposals) {
    const p = parseProposal(entry)
    if (!p) {
      pruned = true
      process.stderr.write(`daemon: config proposals: skipped invalid saved entry in ${path}\n`)
      continue
    }
    if (now - p.at > PROPOSAL_TTL_MS || events.get(p.id) !== 'proposed') {
      pruned = true
      continue
    }
    const expected = hashes.get(p.id)
    if (!expected || expected !== proposalHash(p)) {
      pruned = true
      process.stderr.write(`daemon: config proposals: refused saved proposal ${p.id}: content does not match ${CONFIG_CHANGES_LOG}\n`)
      continue
    }
    if (pending.has(p.id)) { pruned = true; continue }
    pending.set(p.id, p)
    restored++
  }
  if (pruned) savePending(stateDir)
  return restored
}

/** A diff line that holds ``` would end the message's code block early: a zero-width space between the backticks of any run of three or more keeps it inside, and looks the same. */
const fenceSafe = (line: string) => line.replace(/`{3,}/g, run => [...run].join('\u200B'))

/**
 * Characters that change what a line shows without showing themselves (format characters such as right-to-left overrides and
 * zero-width spaces, the other default-ignorable ones such as variation selectors and fillers, line and paragraph separators, and
 * control characters, C0 but tab and C1 (U+0080-U+009F) alike), written as `\u{…}`: the operator sees every character Approve writes.
 */
const HIDDEN = /[\p{Default_Ignorable_Code_Point}\p{Cf}\p{Zl}\p{Zp}\x00-\x08\x0b-\x1f\x7f-\x9f]/gu
const showHidden = (line: string) => line.replace(HIDDEN, c => `\\u{${c.codePointAt(0)!.toString(16).toUpperCase()}}`)

/** The proposal as the operator reads it. `attached`: the name of the file on this message that holds the diff; absent, the diff is in the text. */
export function proposalMessage(p: Proposal, attached?: string): string {
  // Only what came from the file or the proposer is written out: hydra's own lines (a ⚠️ is an emoji and its variation selector) are not.
  const fromProposer = [p.why, ...(p.file === undefined ? [...p.summary.loud, ...p.summary.newWarnings, ...p.summary.plain] : [...(p.target === p.file ? [] : [p.target]), ...(p.disk?.diff ?? [])]), ...p.diff]
  return [
    `📝 **${p.file === undefined ? 'hydra.toml' : `\`${p.file}\``} change proposed** by \`${p.by}\` (\`${p.id}\`)`,
    // The proposer's own words, shown as words: one line in a code span, which no markdown, fence or mention inside can leave.
    `Why, in the proposer's words: \`${showHidden(p.why.replace(/[`\r\n]+/g, ' '))}\``,
    ...(p.file === undefined ? meaning(p.summary) : [...(p.target === p.file ? [] : [`⚠️ The path resolves elsewhere: Approve writes \`${showHidden(p.target.replace(/[`\r\n]+/g, ' '))}\`, where it points now.`]), ...citedMisses(p.missLines), ...onDisk(p.disk, attached)]),
    ...(attached === undefined
      ? [p.file !== undefined && p.disk ? 'The text change, from the text you last approved (an empty file if none):' : 'The text change:', ...fenced(p.diff)]
      : [`📎 **The text change is attached whole, too long to show here:** \`${attached}\`, ${lineCounts(p.diff)}${p.file === undefined ? '' : ' against the text you last approved (an empty file if none)'}. Read it before you approve.`]),
    ...(fromProposer.some(l => new RegExp(HIDDEN.source, 'u').test(l)) ? [`⚠️ The lines above${attached === undefined ? '' : ' or in the attached file'} hold characters that do not show; each is written as \`\\u{…}\`, and Approve writes the characters themselves.`] : []),
    `Approve writes exactly this change (a backup of the file is kept first). It expires in ${PROPOSAL_TTL_MS / 3_600_000} h.`,
  ].join('\n')
}

const fenced = (diff: string[]): string[] => ['```diff', ...diff.map(l => fenceSafe(showHidden(l))), '```']
const marked = (diff: string[], sign: '+' | '-'): number => diff.filter(l => l.startsWith(sign)).length
const lines = (k: number): string => `${k} line${k === 1 ? '' : 's'}`
const lineCounts = (diff: string[]): string => `${lines(marked(diff, '+'))} added and ${lines(marked(diff, '-'))} removed`

/** What Approve does to a rules file edited outside a proposal: a line it would remove, or put back, that the diff from the approved text cannot show. */
function onDisk(disk: { onRecord: boolean; diff: string[] } | undefined, attached?: string): string[] {
  if (!disk) return []
  const edited = disk.onRecord ? 'The file was edited since you last approved it.' : 'The proposal is not the file as it is now.'
  if (!disk.diff.length) return [`⚠️ **${edited}** Approve leaves it as it is now.`]
  const says = `⚠️ **${edited} Approve ${marked(disk.diff, '-') ? 'removes or changes lines that are in it now' : 'only adds lines to it'}`
  return attached === undefined ? [`${says}:**`, ...fenced(disk.diff)] : [`${says}.** The attached file shows this first.`]
}

/** The attached file. A diff line starts with a space, `+`, `-` or `@@`, so no text in either file can pass for one of these headings. */
const attachedLines = (p: Proposal): string[] => p.file !== undefined && p.disk?.diff.length
  ? ['=== What Approve does to the file as it is now ===', ...p.disk.diff, '', '=== What changes from the text you last approved (an empty file if none) ===', ...p.diff]
  : p.diff

/** How the operator is shown all of a proposal: in one message, else in one message with the whole diff attached, else not at all, with why. */
function presentation(p: Proposal, d: Pick<ProposeDeps, 'maxMessage' | 'attaches'>): { text: string; file?: OutboundFile } | { error: string } {
  const room = d.maxMessage - OUTCOME_ROOM
  const inline = proposalMessage(p)
  if (inline.length <= room) return { text: inline }
  if (!d.attaches) return { error: `the change takes ${inline.length} characters to show, and one approval message holds ${room}; the operator must see all of it before approving, and ${PLATFORM} can't attach the diff to that message, so propose it in smaller steps` }
  const file = { name: `${basename(target(p)).replace(/[^\w.-]/g, '_')}.diff`, data: Buffer.from(attachedLines(p).map(l => showHidden(l) + '\n').join('')) }
  if (file.data.length > MAX_DIFF_BYTES) return { error: `the diff is over ${MAX_DIFF_BYTES / 1024} KB, too large to attach for the operator; propose it in smaller steps` }
  const text = proposalMessage(p, file.name)
  if (text.length > room) return { error: `what the change means takes ${text.length} characters to say, even with the diff attached, and one approval message holds ${room}; the operator must see all of it before approving, so propose it in smaller steps` }
  return { text, file }
}

/** The most misses one rules edit may cite: the operator is shown every one Approve marks, so they must fit the message. */
export const CITES_MAX = 8

/** The misses a rules edit cites, one line each, as words the proposer cannot turn into markup: Approve marks them seen. */
function citedMisses(lines: string[]): string[] {
  if (!lines.length) return []
  return ['Approve marks these decisions, where your choice differed from the session\'s pick, as reviewed:', ...lines.map(l => `• \`${showHidden(l.replace(/[`\r\n]+/g, ' ').slice(0, 200))}\``)]
}

/** What the change means, above its text: the loud part first, so a change to access or confinement can't pass as context lines. */
function meaning(s: ChangeSummary): string[] {
  const bullets = (xs: string[]) => xs.map(x => `• ${showHidden(x)}`)
  return [
    ...(s.loud.length ? ['⚠️ **This changes who hydra obeys or hears, who may reach what, how a specialist is confined, or what a session is told or runs:**', ...bullets(s.loud)] : []),
    ...(s.newWarnings.length ? ['⚠️ **hydra.toml would load with new warnings:**', ...bullets(s.newWarnings)] : []),
    ...(s.plain.length ? ['What else it changes:', ...bullets(s.plain)] : []),
    ...(!s.loud.length && !s.plain.length ? ['No change in what hydra does: comments or formatting only.'] : []),
  ]
}

/** What the summary may learn of a file a changed path names: a kickoff file's size, an env file's line count; never a byte of either. */
export const summaryFiles = (stateDir: string): SummaryFiles => ({
  stateDir,
  size: path => { try { return statSync(path).size } catch { return undefined } },
  lines: path => envFileLines(path),
})

/** An env file's line count, read only when it is a regular file of at most ENV_FILE_MAX bytes. It is opened without following a link
 *  and without blocking, and checked on the open file, so a FIFO, a device or a file swapped in after a check cannot hang the daemon. */
function envFileLines(path: string): number | { refused: string } | undefined {
  let fd: number
  try { fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW) } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ELOOP' ? { refused: 'a symbolic link, not a regular file' } : undefined
  }
  try {
    const st = fstatSync(fd)
    if (!st.isFile()) return { refused: 'not a regular file' }
    if (st.size > ENV_FILE_MAX) return { refused: `too large (${st.size} bytes; lines are counted in at most ${ENV_FILE_MAX} bytes)` }
    const buf = Buffer.alloc(st.size)
    const text = buf.subarray(0, readSync(fd, buf, 0, st.size, 0)).toString('utf8')
    return text ? text.split('\n').length - (text.endsWith('\n') ? 1 : 0) : 0
  } catch { return undefined } finally { closeSync(fd) }
}

/** `notify`: the messages that reached the operator, undefined when none did. `attaches`: whether the platform can put a file on the
 *  approval message itself. `close`: takes a card's buttons off and gives it this text. */
export type ProposeDeps = { notify(text: string, buttons: ButtonDef[], file?: OutboundFile): Promise<SentMessage[] | undefined>; close(m: SentMessage, text: string): Promise<void>; attaches: boolean; now: number; maxMessage: number; stateDir: string }
const liveDeps = (): ProposeDeps => ({
  notify: postToOperator, close: async (m, text) => { await gateway.edit(m.channelId, m.id, text, { clearButtons: true }) },
  attaches: !!gateway.sendDMWithFile, now: nowMs(), maxMessage: gateway.maxMessageLength, stateDir: STATE_DIR,
})

/** Checks a proposal, posts it to the operator with Approve and Reject, and keeps it until one is clicked, its proposer voids it, or it
 *  expires. `replaces`: one of the proposer's own waiting proposals, voided once this one reaches the operator (it does not count
 *  against the limits meanwhile); if this one is refused, it stays waiting. `attached`: its diff went as a file on that message. */
export async function proposeConfigChange(input: { by: string; session?: string; thread?: string; why: string; text: string; file?: string; cites?: string[]; replaces?: string }, d: ProposeDeps = liveDeps()): Promise<{ ok: true; id: string; attached: boolean; replaced?: string; notReplaced?: string } | { ok: false; error: string }> {
  const why = input.why.trim()
  if (!why) return { ok: false, error: '--why is required: say what the change is for; the operator reads it beside the diff' }
  if (why.length > MAX_WHY_CHARS) return { ok: false, error: `--why is ${why.length} characters; at most ${MAX_WHY_CHARS}` }
  if (Buffer.byteLength(input.text) > MAX_TOML_BYTES) return { ok: false, error: `the proposed file is over ${MAX_TOML_BYTES / 1024} KB` }
  if (!operatorIds().length) return { ok: false, error: `hydra.toml names no operator address on ${PLATFORM}, so nobody could approve it` }
  // A rules file is a decisions feature: off, a proposal names only hydra.toml.
  if (input.file !== undefined && !decisionsEnabled()) return { ok: false, error: '--file names a rules file, which belongs to decisions; they are turned off ([decisions] enabled in hydra.toml)' }
  const cites = input.cites ?? []
  if (cites.length && input.file === undefined) return { ok: false, error: '--cites goes with --file: it names the decision misses a rules edit answers' }
  dropExpired(d.now, d.stateDir)
  const replaced = input.replaces === undefined ? undefined : ownWaiting(input.replaces, input.session, input.by, d.stateDir)
  if (replaced && 'error' in replaced) return { ok: false, error: `--replaces: ${replaced.error}` }
  // Held while this one is made and sent, so a second --replaces of it is refused instead of both leaving it out of the limits.
  if (replaced) replacing.add(replaced.id)
  try { return await sendProposal(input, cites, replaced, d) } finally { if (replaced) replacing.delete(replaced.id) }
}

async function sendProposal(input: { by: string; session?: string; thread?: string; why: string; text: string; file?: string }, cites: string[], replaced: Proposal | undefined, d: ProposeDeps): Promise<{ ok: true; id: string; attached: boolean; replaced?: string; notReplaced?: string } | { ok: false; error: string }> {
  const others = [...pending.values()].filter(p => p.id !== replaced?.id)
  if (others.filter(p => p.by === input.by).length >= MAX_PENDING_PER_PROPOSER) return { ok: false, error: `${MAX_PENDING_PER_PROPOSER} of your proposals are already waiting for the operator; wait until one is decided or expires${input.session ? ', or void one (hydra config void <id>)' : ''}` }
  if (others.length >= MAX_PENDING) return { ok: false, error: `${MAX_PENDING} proposals are already waiting for the operator; wait until one is decided or expires` }
  const made = input.file === undefined ? tomlProposal(input, d) : rulesProposal({ ...input, file: input.file, cites }, others, d)
  if (!made.ok) return made
  const p = made.p
  const shown = presentation(p, d)
  if ('error' in shown) return { ok: false, error: shown.error }
  pending.set(p.id, p)
  const buttons: ButtonDef[] = [
    { id: `cfgprop:approve:${p.id}`, label: 'Approve', style: 'success', emoji: '✅' },
    { id: `cfgprop:reject:${p.id}`, label: 'Reject', style: 'danger', emoji: '❌' },
  ]
  const messages = await d.notify(shown.text, buttons, shown.file)
  if (!messages) {
    pending.delete(p.id)
    return { ok: false, error: `the proposal could not be sent to the operator; nothing is waiting${replaced ? `, and ${replaced.id} still is` : ''}` }
  }
  const card: Card = { messages: messages.map(m => ({ id: m.id, channelId: m.channelId })), text: shown.text }
  p.card = card
  // Voided only now, so the operator always has one of the two to decide. A click on it while this one was sent took it first, and
  // stands: the proposer is told how it ended. Nothing awaits between this check and the void taking it.
  const voids = !!replaced && pending.get(replaced.id) === replaced
  record(d.stateDir, { event: 'proposed', id: p.id, by: p.by, why: p.why, at: new Date(d.now).toISOString(), sha256: proposalHash({ ...p, card }), ...(p.file === undefined ? { summary: p.summary } : { file: p.file, cites: p.cites, ...(p.disk && { disk: p.disk.diff }) }), ...(shown.file && { attached: shown.file.name }), ...(voids && { replaces: replaced.id }), diff: p.diff })
  if (voids) await closeVoided(replaced, d, p.id)
  else if (pending.get(p.id) === p) savePending(d.stateDir)
  return { ok: true, id: p.id, attached: !!shown.file, ...(replaced && (voids ? { replaced: replaced.id } : { notReplaced: notWaiting(d.stateDir, replaced.id) })) }
}

function dropExpired(now: number, stateDir: string): void {
  let dropped = false
  for (const [id, p] of pending) if (now - p.at > PROPOSAL_TTL_MS) { pending.delete(id); dropped = true }
  if (dropped) savePending(stateDir)
}

/** What `config-changes.jsonl` says of each proposal id: the event that ended it (or `proposed` when none did; an operator can decide
 *  one before the last DM is sent, so a terminal event can appear before `proposed`), and the `sha256` from its `proposed` line. */
function logState(stateDir: string): { events: Map<string, string>; hashes: Map<string, string> } {
  const events = new Map<string, string>()
  const hashes = new Map<string, string>()
  let text: string
  try { text = readFileSync(join(stateDir, CONFIG_CHANGES_LOG), 'utf8') } catch { return { events, hashes } }
  for (const line of text.split('\n')) {
    if (!line.trim()) continue
    try {
      const e = JSON.parse(line) as { id?: unknown; event?: unknown; sha256?: unknown }
      if (typeof e.id !== 'string' || typeof e.event !== 'string') continue
      if (e.event !== 'proposed' || !events.has(e.id)) events.set(e.id, e.event)
      if (e.event === 'proposed' && typeof e.sha256 === 'string') hashes.set(e.id, e.sha256)
    } catch { /* a torn line says nothing */ }
  }
  return { events, hashes }
}

/** Why a proposal no longer waits, in words, from its last logged event. */
const ENDED: Record<string, string> = {
  applied: 'the operator approved it and it was applied', 'not-applied': 'the operator approved it, and it could not be applied',
  rejected: 'the operator rejected it', voided: 'its proposer voided it',
}
function notWaiting(stateDir: string, id: string): string {
  const event = logState(stateDir).events.get(id)
  if (event === undefined) return `no proposal ${id} was made (check the id: \`hydra config propose\` printed it)`
  return `proposal ${id} is no longer waiting: ${(Object.hasOwn(ENDED, event) ? ENDED[event] : undefined) ?? 'it expired'}`
}

/** Proposals a `--replaces` holds while its new proposal is made and sent. */
const replacing = new Set<string>()

/** A proposal still waiting that the session `session` (named `by`) made, or why it cannot be voided: the one ownership check for a void,
 *  by either path. Fail closed: a caller with no session (undefined) owns nothing, and a proposal made with none has no owner but the operator. */
function ownWaiting(id: string, session: string | undefined, by: string, stateDir: string): Proposal | { error: string } {
  const p = pending.get(id)
  if (!p) return { error: notWaiting(stateDir, id) }
  if (p.session === undefined) return { error: `proposal ${id} was made with no session token, so no session can void it; only the operator can end it, with Reject` }
  // A name is reused (a revive, a handoff, a later session given it): a session of the same name is not the one that proposed it.
  if (p.session !== session) return { error: p.by === by
    ? `proposal ${id} was made by an earlier session named ${p.by}, not this one; only the session that made a proposal can void it, so only the operator can end this one, with Reject`
    : `proposal ${id} is ${p.by}'s; only the session that proposed it can void it` }
  if (replacing.has(id)) return { error: `proposal ${id} is already being replaced by another proposal of yours` }
  // Set before its id is returned to anyone (and before it is persisted), so a proposer can only name one that has it.
  if (!p.card) return { error: `proposal ${id} is still being sent to the operator; try again in a moment` }
  return p
}

/** Takes a voided proposal: logged, and each of its cards loses its buttons and says so. `replacedBy`: the proposal that replaces it.
 *  Resolves to how many of its cards were closed. */
async function closeVoided(p: Proposal, d: Pick<ProposeDeps, 'close' | 'now' | 'stateDir'>, replacedBy?: string): Promise<number> {
  pending.delete(p.id)
  record(d.stateDir, { event: 'voided', id: p.id, by: p.by, ...(p.file !== undefined && { file: p.file }), why: p.why, at: new Date(d.now).toISOString(), ...(replacedBy && { replacedBy }), diff: p.diff })
  savePending(d.stateDir)
  process.stderr.write(`daemon: config proposal ${p.id} voided by its proposer ${p.by}${replacedBy ? `, replaced by ${replacedBy}` : ''}\n`)
  const line = `\n🚫 Voided by its proposer${replacedBy ? `, replaced by \`${replacedBy}\`` : ''}. Nothing was written.`
  // An edit that fails leaves a card with buttons: a click on it then says the proposal is no longer waiting.
  const closed = await Promise.all(p.card!.messages.map(m => d.close(m, p.card!.text + line).then(() => true, (e: Error) => {
    process.stderr.write(`daemon: config proposal ${p.id}: could not close the operator's card ${m.id}: ${e.message}\n`)
    return false
  })))
  return closed.filter(Boolean).length
}

/** `hydra config void <id>`: the session that proposed it takes it back while it waits. Nothing is written; its cited misses stay
 *  unreviewed. `closed` of `cards`: the operator's cards that now say so (one whose edit failed keeps its buttons, and a click on it is refused). */
export async function voidProposal(input: { session: string; by: string; id: string }, d: Pick<ProposeDeps, 'close' | 'now' | 'stateDir'> = liveDeps()): Promise<{ ok: true; closed: number; cards: number } | { ok: false; error: string }> {
  dropExpired(d.now, d.stateDir)
  const p = ownWaiting(input.id, input.session, input.by, d.stateDir)
  if ('error' in p) return { ok: false, error: p.error }
  return { ok: true, closed: await closeVoided(p, d), cards: p.card!.messages.length }
}

type Made = { ok: true; p: Proposal } | { ok: false; error: string }
const head = (input: { by: string; session?: string; thread?: string; why: string; text: string }, d: ProposeDeps) =>
  ({ id: randomBytes(5).toString('hex'), by: input.by, ...(input.session && { session: input.session }), ...(input.thread && { thread: input.thread }), why: input.why.trim(), text: input.text, at: d.now })

function tomlProposal(input: { by: string; session?: string; thread?: string; why: string; text: string }, d: ProposeDeps): Made {
  if (!hydraTomlInUse(d.stateDir)) return { ok: false, error: `${join(d.stateDir, HYDRA_TOML)} isn't in use on this machine; there is nothing to change` }
  const base = readFileSync(join(d.stateDir, HYDRA_TOML), 'utf8')
  if (input.text === base) return { ok: false, error: 'the proposed file is the same as hydra.toml now; nothing to propose' }
  const loaded = loadHydraConfig(input.text, hydraLoadEnv())
  if (!loaded.ok) return { ok: false, error: `the proposed hydra.toml wouldn't load:\n${formatIssues(loaded.errors)}` }
  // What it means is read from both loads, never from the text: a diff can show a line as unchanged that no longer means what it did.
  const now = loadHydraConfig(base, hydraLoadEnv())
  if (!now.ok) return { ok: false, error: `hydra.toml as it is now doesn't load, so what the change means can't be shown:\n${formatIssues(now.errors)}` }
  const diff = lineDiff(base, input.text)
  if (!diff) return { ok: false, error: 'the change is too large to show as a diff; propose it in smaller steps' }
  const summary = summarizeChange(now, loaded, summaryFiles(d.stateDir))
  return { ok: true, p: { ...head(input, d), base, diff, summary } }
}

/** A rules file: no load or summary, since hydra reads none of it; it must be listed, and each cited id an unreviewed miss. */
function rulesProposal(input: { by: string; session?: string; thread?: string; why: string; text: string; file: string; cites: string[] }, others: Proposal[], d: ProposeDeps): Made {
  const files = currentHydraConfig().operatorRules ?? []
  if (!files.includes(input.file)) return { ok: false, error: `--file is one of hydra.toml's [operator_rules] files: ${files.join(', ') || 'none is listed'}` }
  // A miss stays unreviewed until the operator applies an edit citing it (a rejected edit marks nothing); one waiting edit cites it at a time. The session
  // that asked a decision may not cite it when it identifies itself: it would be explaining its own guess. A caller with no token is labelled as such and is not refused here: the proposal says so, and only Approve marks a miss.
  const waiting = new Set(others.flatMap(p => p.file === undefined ? [] : p.cites))
  const open = unreviewedMisses(d.stateDir)
  const misses = new Map(open.map(m => [m.decision.id, m.decision.session]))
  if (input.cites.length > CITES_MAX) return { ok: false, error: `--cites names ${input.cites.length} misses; one edit may cite at most ${CITES_MAX}, because Approve marks each one the operator is shown. Propose the rest in another edit` }
  const stray = input.cites.filter(id => !misses.has(id) || waiting.has(id) || misses.get(id) === input.by)
  if (stray.length) return { ok: false, error: `--cites names misses (an ask answered against its pick, an act overridden or outside its rule) that no review has seen, no waiting edit cites, and you did not ask; not one: ${stray.join(', ')}` }
  let base: string
  try { base = readFileSync(input.file, 'utf8') } catch (e) { return { ok: false, error: `can't read ${input.file}: ${(e as Error).message}` } }
  // The diff is against what the operator last approved, not the file as it is: a line a session added straight to the file is then part of
  // what they are asked to approve. With none on record the whole file is shown. `base` stays the file as it is, for the check at the write.
  // A line added to the file by hand and not proposed is in neither text, and one deleted by hand and proposed is in both: `disk` shows what Approve does to them.
  const target = realpathSync(input.file)   // read above, so it exists
  const approved = approvedRules(d.stateDir, input.file)
  const diff = lineDiff(approved ?? '', input.text), fromDisk = approved === base ? [] : lineDiff(base, input.text)
  if (!fromDisk) return { ok: false, error: `${input.file} as it is now differs too much from the proposed text to show the operator what Approve would do to it: the size is in the file, not only in your change, so smaller steps may not help; ask the operator to look at the file` }
  if (!diff) return { ok: false, error: 'the change is too large to show as a diff; propose it in smaller steps' }
  if (!diff.length) return { ok: false, error: `the proposed file is what the operator last approved for ${input.file}; nothing new to approve` }
  const onRecord = approved !== undefined
  const disk = approved !== base && (onRecord || marked(fromDisk, '-')) ? { onRecord, diff: fromDisk } : undefined
  return { ok: true, p: { ...head(input, d), base, diff, ...(disk && { disk }), file: input.file, target, cites: input.cites, missLines: input.cites.map(id => missLine(open.find(m => m.decision.id === id)!)) } }
}

export type ClickDecision =
  | { kind: 'not-ours' }
  | { kind: 'refuse'; text: string }
  | { kind: 'approve' | 'reject'; p: Proposal }

/** What a button click means. Only an address of hydra.toml's operator, as the platform reports the clicker, decides. */
export function decideConfigClick(customId: string, userId: string, now: number): ClickDecision {
  const m = CLICK_RE.exec(customId)
  if (!m) return { kind: 'not-ours' }
  if (!operatorIds().includes(userId)) return { kind: 'refuse', text: "Not authorized: only hydra.toml's operator can approve or reject a change to it." }
  const p = pending.get(m[2])
  if (!p) return { kind: 'refuse', text: 'This proposal is no longer waiting: it was decided, its proposer voided it, or it expired. Ask for a fresh one.' }
  if (now - p.at > PROPOSAL_TTL_MS) return { kind: 'refuse', text: 'This proposal expired. Ask for a fresh one.' }
  return { kind: m[1] as 'approve' | 'reject', p }
}

/** Writes the proposed file only if the file is still the one the diff was taken from. Backs it up first. */
export function applyProposal(p: Proposal, stateDir: string, now: number): { ok: true; backup: string } | { ok: false; error: string } {
  // A file that is gone or a disk that is full throws: said as the outcome, so the click is still answered and recorded.
  try { return p.file === undefined ? applyLocked(p, stateDir, now) : applyRules(p, stateDir, now) } catch (e) { return { ok: false, error: `could not write ${target(p)}: ${(e as Error).message}` } }
}

const backupName = (stateDir: string, name: string, now: number, id: string) => join(stateDir, `${name}.bak-${new Date(now).toISOString().replace(/[:.]/g, '-')}-${id}`)

/** A rules file takes no lock: no other hydra command writes one, and nothing awaits between the base check and the write. */
function applyRules(p: Proposal & { file: string }, stateDir: string, now: number): { ok: true; backup: string } | { ok: false; error: string } {
  // hydra.toml may have dropped the file since it was proposed: the list is checked again at the write.
  if (!(currentHydraConfig().operatorRules ?? []).includes(p.file)) return { ok: false, error: `${p.file} is no longer in hydra.toml's [operator_rules] files. Nothing was written.` }
  // The operator approved a write to p.target, where the file really was when proposed (a rules file sits where a session can write, and may be a link
  // from the start, into a dotfiles repo, say). Anywhere else it resolves now, or a link in place of that target, is refused: nothing else is written.
  const real = realpathSync(p.file)
  if (real !== p.target || lstatSync(p.target).isSymbolicLink()) return { ok: false, error: `${p.file} now resolves to ${real}, not ${p.target}, where it was when this was proposed; it may have been replaced by a link. Nothing was written. Ask for a fresh proposal.` }
  if (readFileSync(p.file, 'utf8') !== p.base) return { ok: false, error: `${p.file} changed after this was proposed, so the diff above no longer says what approving would do. Nothing was written; ask for a fresh proposal.` }
  // A proposal accepting a hand edit (`p.text === p.base`) leaves the file equal to `p.base`: check the recorded approval so a crash
  // between `approveRules` and removing the proposal cannot apply it a second time.
  if (p.text === p.base && approvedRules(stateDir, p.file) === p.text) return { ok: false, error: `${p.file} already holds this approved text. Nothing was written.` }
  const backup = backupName(stateDir, basename(p.file), now, p.id)
  copyFileSync(p.file, backup)
  // To the approved place, not through the path: a rules file kept as a symlink stays one, and its target takes the edit.
  // A link swapped in between the check above and this rename is not caught: a session that can win that race can already write the file itself.
  atomicWriteFileSync(p.target, p.text, statSync(p.target).mode & 0o777)
  // The operator approved this text: the rules in it back confirm-first and act (infra/rules-approval.ts). The file is written by now, so a
  // failure here is said as that: its rules back nothing until the same text is proposed and approved again.
  try { approveRules(stateDir, p.file, p.text) } catch (e) {
    return { ok: false, error: `${p.file} was written, but its approval could not be recorded (${(e as Error).message}; the file before is at ${backup}), so its rules back nothing until a proposal for it is approved again.` }
  }
  return { ok: true, backup }
}

function applyLocked(p: Proposal & { file?: undefined }, stateDir: string, now: number): { ok: true; backup: string } | { ok: false; error: string } {
  return withHydraTomlLock(stateDir, () => {
    const path = join(stateDir, HYDRA_TOML)
    if (readFileSync(path, 'utf8') !== p.base) return { ok: false as const, error: 'hydra.toml changed after this was proposed, so the diff above no longer says what approving would do. Nothing was written; ask for a fresh proposal.' }
    const loaded = loadHydraConfig(p.text, hydraLoadEnv())
    if (!loaded.ok) return { ok: false as const, error: `it no longer loads:\n${formatIssues(loaded.errors)}` }
    const backup = backupName(stateDir, HYDRA_TOML, now, p.id)
    copyFileSync(path, backup)
    writeKeepingMode(stateDir, p.text)
    return { ok: true as const, backup }
  }, error => ({ ok: false as const, error }))
}

function record(stateDir: string, entry: Record<string, unknown>): void {
  try { appendFileSync(join(stateDir, CONFIG_CHANGES_LOG), JSON.stringify(entry) + '\n', { mode: 0o600 }) } catch (e) {
    process.stderr.write(`daemon: config proposal: could not record ${String(entry.event)} of ${String(entry.id)}: ${(e as Error).message}\n`)
  }
}

/** The operator has seen the misses a rules edit cited once it is applied or rejected, so the daily review stops offering them. */
function markReviewed(p: Proposal, stateDir: string, now: number): void {
  if (p.file === undefined || !p.cites.length) return
  try { appendLog(stateDir, { event: 'reviewed', ids: p.cites, by: p.by, at: new Date(now).toISOString() }) } catch (e) {
    process.stderr.write(`daemon: config proposal ${p.id}: could not mark ${p.cites.join(', ')} reviewed: ${(e as Error).message}\n`)
  }
}

/** Tells the proposing session's thread how its proposal ended (app/button-clicks.ts gives the live one): an error, or undefined. */
export type TellProposer = (thread: string, text: string) => Promise<string | undefined>

async function tellProposer(p: Proposal, outcome: string, tell: TellProposer): Promise<void> {
  if (!p.thread) return
  const failed = await tell(p.thread, `Your ${target(p)} proposal \`${p.id}\` (${p.why}): ${outcome}`)
  if (failed) process.stderr.write(`daemon: config proposal ${p.id}: could not tell ${p.by} the outcome: ${failed}\n`)
}

/** Edits or answers the click's message. A Slack click's response link expires long before a proposal does (it would throw on a late
 *  click): said in the log, and the decision, its record and the proposer's message stand. */
async function onMessage(id: string, edit: () => Promise<void>): Promise<void> {
  try { await edit() } catch (e) { process.stderr.write(`daemon: config proposal ${id}: could not update the operator's message: ${(e as Error).message}\n`) }
}

/** Carries out a click's decision: the first decision takes the proposal, and the message keeps its diff with the outcome below it. */
export async function onConfigClick(click: ButtonClick, now: number, stateDir: string, tell: TellProposer): Promise<void> {
  // hydra posts a proposal once and edits it only to say how it ended, so a message edited before that is not the one the operator
  // should approve under (a bridge edit keeps its buttons). Asked before the decision: nothing may await between it and the write.
  const edited = /^cfgprop:approve:/.test(click.customId) ? await (click.edited?.() ?? Promise.resolve(undefined)).catch(() => undefined) : false
  const d = decideConfigClick(click.customId, click.userId, now)
  if (d.kind === 'not-ours') return
  if (d.kind === 'refuse') return onMessage(click.customId, () => click.respond(d.text))
  if (d.kind === 'approve' && edited !== false) return onMessage(d.p.id, () => click.respond(edited
    ? 'This message was edited after hydra posted it, so it may not show the change Approve would write. Nothing was written; reject it, or ask for a fresh proposal.'
    : "hydra can't tell whether this message was edited after it was posted, so it can't be sure it shows the change Approve would write. Nothing was written; reject it, or ask for a fresh proposal."))
  const who = `<@${click.userId}>`
  const base = { id: d.p.id, by: d.p.by, ...(d.p.file !== undefined && { file: d.p.file }), why: d.p.why, decidedBy: click.userId, at: new Date(now).toISOString(), diff: d.p.diff }
  if (d.kind === 'reject') {
    pending.delete(d.p.id)
    record(stateDir, { event: 'rejected', ...base })   // the cited misses stay unreviewed: no edit answered them
    savePending(stateDir)
    process.stderr.write(`daemon: config proposal ${d.p.id} from ${d.p.by} rejected by ${click.userId}\n`)
    // The message first: the platform gives a click's update a few seconds, and telling the proposer can take longer.
    await onMessage(d.p.id, () => click.clearButtons(`${click.messageContent}\n❌ Rejected by ${who}. Nothing was written.`))
    return tellProposer(d.p, `rejected by the operator. ${target(d.p)} was not changed.`, tell)
  }
  // Applied before it is taken: a lock another hydra command holds leaves it waiting for the next click (the base check refuses
  // a second write). Nothing awaits between the decision and here, so two clicks cannot both get this far.
  const r = applyProposal(d.p, stateDir, now)
  if (!r.ok && r.error === BUSY) return onMessage(d.p.id, () => click.respond('Another hydra command is writing hydra.toml right now. Nothing was written; the proposal is still waiting, so click Approve again in a moment.'))
  pending.delete(d.p.id)
  if (!r.ok) {
    record(stateDir, { event: 'not-applied', ...base, error: r.error })
    savePending(stateDir)
    process.stderr.write(`daemon: config proposal ${d.p.id} from ${d.p.by} approved by ${click.userId} but not applied: ${r.error}\n`)
    const line = `\n⚠️ Approved by ${who}, not applied: ${r.error}`
    await onMessage(d.p.id, () => click.clearButtons(click.messageContent + (line.length > OUTCOME_ROOM ? `${line.slice(0, OUTCOME_ROOM - 40)}… (in full: ${CONFIG_CHANGES_LOG})` : line)))
    return tellProposer(d.p, `approved, but not applied: ${r.error}`, tell)
  }
  record(stateDir, { event: 'applied', ...base, backup: r.backup })
  savePending(stateDir)
  if (d.p.file === undefined) reloadHydraConfig()
  markReviewed(d.p, stateDir, now)
  process.stderr.write(`daemon: config proposal ${d.p.id} from ${d.p.by} applied, approved by ${click.userId}; backup ${r.backup}\n`)
  await onMessage(d.p.id, () => click.clearButtons(`${click.messageContent}\n✅ Applied, approved by ${who}. Backup: \`${r.backup}\``))
  return tellProposer(d.p, d.p.file === undefined ? 'approved by the operator and applied; hydra.toml is reloaded.' : `approved by the operator and applied to ${d.p.file} (not committed).`, tell)
}
