// What a session did between a chat's messages, in a few words a step, gathered while its log is read for the messages (claude-chat.ts, codex-chat.ts, agy-chat.ts).

import { basename } from 'path'
import { BRIDGE_MCP_SERVER_KEY } from '../infra/plugin-manifest.js'
import type { Activity } from '../shared/web-api.js'

const MAX_STEPS = 40
const MAX_COMMAND = 80
const MAX_LINE = 200
/** No pattern sees more of a text than this: several are quadratic on a long run of one character. */
const MAX_SCANNED = 2000
const HYDRA = `mcp__${BRIDGE_MCP_SERVER_KEY.replaceAll(':', '_')}__`
/** Hydra's own tools that are the chat itself or housekeeping: not work. */
const NOT_WORK = new Set(['reply', 'edit_message', 'delete_message', 'react', 'set_description', 'set_progress', 'fetch_messages'])

// What follows one of these names looks like a secret. The name stays, so the line still says what was done.
// A quoted value may have lost its closing quote to MAX_SCANNED.
const NAMED = /((?:TOKEN|KEY|SECRET|PASSWORD)=|--[\w-]{0,40}(?:token|password|secret|key)(?:=|\s+)(?:<<<\s*)?|(?:api-key|-token):\s*|(?:password|token|secret|key)\\?["']\s*:\s*|Authorization:\s*(?:[A-Za-z]+\s+)?|Bearer\s+|(?:-u|--user)\s+(?=[^\s:]+:))("[^"]*"?|'[^']*'?|[^\s"']+)/gi
/** A password in an address, and tokens known by how they start. */
const BARE = /(?<=:\/\/)[^/\s"'@]+(?=@)|\b(?:sk-[\w-]{8,}|gh[pousr]_\w{8,}|github_pat_\w+|xox[a-z]-[\w-]+|AKIA[0-9A-Z]{12,})/g
const hide = (text: string): string => text.replace(NAMED, '$1…').replace(BARE, '…')
/** A command's first line that says something: not a comment, and without the backslash that carries it on. */
const firstLine = (command: string): string => (command.split('\n').find(l => !/^\s*(#|$)/.test(l)) ?? '').replace(/\s*\\$/, '')

type Input = Record<string, unknown>
/** Steps with one `key` in a row are one line; `file` is the path a read or a change counts. */
export type Step = { key: string; line: string; file?: string; failed?: true }

const word = (value: unknown): string => (typeof value === 'string' ? hide(value.slice(0, MAX_SCANNED)) : '')

/** One tool call as a line, from its name and its safest field; null for what is not work. */
export function stepOf(name: string, input: Input): Step | null {
  const said = (text: string): Step => { const line = text.slice(0, MAX_LINE); return { key: line, line } }
  const fileStep = (verb: 'Read' | 'Changed'): Step => {
    const file = word(input.file_path)
    return { key: verb, line: `${verb} ${basename(file)}`, file }
  }
  if (name === 'ToolSearch') return null
  // Hidden before it is cut, so a cut cannot leave a part of a secret with nothing to know it by.
  if (name === 'Bash') return said(word(input.description) || firstLine(word(input.command)).slice(0, MAX_COMMAND) || 'Ran a command')
  if (name === 'Read') return fileStep('Read')
  if (name === 'Edit' || name === 'Write') return fileStep('Changed')
  if (name === 'Agent') return said(`Started a helper: ${word(input.description)}`)
  if (name === 'Skill') return said(`Used ${word(input.skill)}`)
  if (name.startsWith(HYDRA)) {
    const tool = name.slice(HYDRA.length)
    if (NOT_WORK.has(tool)) return null
    if (tool === 'send_to_thread') return said(`${input.type === 'question' ? 'Asked' : input.type === 'result' ? 'Answered' : 'Told'} ${word(input.target)}`)
    if (tool === 'spawn_session') return { key: 'spawn', line: 'Started a session' }   // its name is in the result
  }
  const mcp = /^mcp__(.+?)__(.+)$/.exec(name)
  return said(mcp ? `Used ${mcp[2]} (${mcp[1]})` : `Used ${name}`)
}

/** The same step once its result is in. */
export function finished(step: Step, failed: boolean, result: string): void {
  if (failed) step.failed = true
  if (failed && step.key === 'spawn') step.line = 'Starting a session'
  const started = step.key === 'spawn' && /^session spawned \(name: ([^,)]+)/.exec(result)?.[1]
  if (started) Object.assign(step, { key: `spawn ${started}`, line: `Started ${started}` })
}

function fold(steps: readonly Step[]): string[] {
  const runs: Step[][] = []
  for (const step of steps) {
    const last = runs.at(-1)
    if (last && last[0]!.key === step.key && last[0]!.failed === step.failed) last.push(step)
    else runs.push([step])
  }
  return runs.map(run => {
    const first = run[0]!, files = new Set(run.map(s => s.file)).size
    const line = first.file !== undefined && files > 1 ? `${first.key} ${files} files` : run.length > 1 ? `${first.line} (${run.length} times)` : first.line
    return first.failed ? `${line}, failed` : line
  })
}

/** `named`: the chat the delivery that started the turn names. */
type Turn = { named?: string; replied: Set<string>; /** Only a reply says whose it is. */ byReply?: true }
type Span = { turn: Turn; since: string; until: string; /** ms of it spent waiting on the operator. */ waited: number; steps: Map<string, Step> }

/** The chat a log is read for: its id, or with it the ids the thread had before (ThreadMetadata.formerThreadIds). */
export type ChatIds = string | ReadonlySet<string>
export const inChat = (chat: ChatIds, id: string | undefined): boolean => typeof chat === 'string' ? id === chat : id !== undefined && chat.has(id)

/**
 * Follows a log's turns and cuts their work where a message of `chat` appears. `own`: the log is of a session whose own chat this is, so
 * a turn that names no chat is that chat's unless it replies elsewhere; main talks in several, so for it only a reply says whose it is.
 */
export function activityOf(chat: ChatIds, own: boolean) {
  const items: (Span | 'cut')[] = []
  let span: Span | undefined
  let turn: Turn | undefined   // absent between turns
  let last: Turn | undefined
  const close = () => { if (span?.steps.size) items.push(span); span = undefined }
  const open = (at: string) => { span = { turn: turn!, since: at, until: at, waited: 0, steps: new Map() } }
  const mine = (t: Turn) => (t.named !== undefined ? inChat(chat, t.named) : [...t.replied].some(to => inChat(chat, to)) || (own && !t.byReply && t.replied.size === 0))
  const begin = (at: string, next: Turn) => { close(); turn = last = next; open(at) }
  /** The turn goes on, or the one before it does, in its chat. */
  const resume = (at: string) => { if (!turn) return begin(at, { ...last, replied: new Set(last?.replied) }); close(); open(at) }
  const questions = new Map<string, string>()   // asked of the operator and not answered: when
  return {
    resume,
    running: (): boolean => turn !== undefined,
    /** Whether what is said now, to no chat by name, is said in `chat`. */
    here: (): boolean => { const now = turn ?? last; return now ? mine(now) : own },
    start(at: string, named: string | undefined): void { begin(at, { named, replied: new Set() }) },
    /** A message from another chat reached the turn: what it does next is that chat's, or whichever it replies to. */
    moved(at: string, to: string): void {
      if (inChat(chat, to)) begin(at, { named: to, replied: new Set() })
      else if (to !== turn!.named) begin(at, { replied: new Set(), byReply: true })
    },
    asked(id: string, at: string): void { questions.set(id, at) },
    answered(id: string, at: string): void {
      const since = questions.get(id)
      if (since !== undefined && span) span.waited += Date.parse(at) - Date.parse(since)
      questions.delete(id)
    },
    end(): void { close(); turn = undefined },
    line(at: string): void { if (span) span.until = at },
    // A call after a turn ended on an API error, and was retried, goes on with it.
    step(id: string, step: Step, at: string): void { if (!turn) resume(at); span!.steps.set(id, step) },
    replied(to: string): void { turn?.replied.add(to) },
    cut(at: string): void { close(); items.push('cut'); if (turn) open(at) },
    /** `shown`: when the status kept as the chat's newest message was said, which cuts there too. */
    result(shown?: string): Activity[] {
      const running = turn && span?.steps.size ? span : undefined
      const out: Activity[] = []
      let spans: Span[] = []
      const flush = () => {
        const steps = spans.flatMap(s => [...s.steps])
        if (steps.length) {
          const did = fold(steps.map(([, step]) => step))
          out.push({
            id: steps[0]![0], from: spans[0]!.since, to: spans.at(-1)!.until,
            ms: spans.reduce((sum, s) => sum + Date.parse(s.until) - Date.parse(s.since) - s.waited, 0),
            did: did.slice(0, MAX_STEPS), ...(did.length > MAX_STEPS && { more: did.length - MAX_STEPS }),
            // The newest step goes with it: past the ones listed, it is not the last of them.
            ...(running && !questions.size && spans.includes(running) && { running: true as const, now: did.at(-1)! }),
          })
        }
        spans = []
      }
      for (const item of running ? [...items, running] : items) {
        if (item === 'cut') flush()
        else if (mine(item.turn)) {
          if (shown && item.since > shown && spans.length && spans.at(-1)!.since <= shown) flush()
          spans.push(item)
        }
      }
      flush()
      return out
    },
  }
}
