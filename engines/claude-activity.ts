// What a session did between a chat's messages, in a few words a step, gathered while its log is read for the messages (claude-chat.ts).

import { basename } from 'path'
import { BRIDGE_MCP_SERVER_KEY } from '../infra/plugin-manifest.js'
import type { Activity } from '../shared/web-api.js'

const MAX_STEPS = 40
const MAX_COMMAND = 80
const HYDRA = `mcp__${BRIDGE_MCP_SERVER_KEY.replaceAll(':', '_')}__`
/** Hydra's own tools that are the chat itself or housekeeping: not work. */
const NOT_WORK = new Set(['reply', 'edit_message', 'delete_message', 'react', 'set_description', 'set_progress', 'fetch_messages'])

// What follows one of these names looks like a secret. The name stays, so the line still says what was done.
const SECRET = /((?:TOKEN|KEY|SECRET|PASSWORD)=|--[\w-]*(?:token|password|secret|key)(?:=|\s+)|Authorization:\s*(?:(?:Bearer|Basic|token)\s+)?|Bearer\s+)("[^"]*"|'[^']*'|[^\s"']+)/gi
const hide = (text: string): string => text.replace(SECRET, '$1…')

type Input = Record<string, unknown>
/** Steps with one `key` in a row are one line; `file` is what a read or a change counts. */
export type Step = { key: string; line: string; file?: string; failed?: true }

const word = (value: unknown): string => (typeof value === 'string' ? hide(value) : '')

/** One tool call as a line, from its name and its safest field; null for what is not work. */
export function stepOf(name: string, input: Input): Step | null {
  const said = (line: string): Step => ({ key: line, line })
  const fileStep = (verb: 'Read' | 'Changed'): Step => {
    const file = word(input.file_path) && basename(word(input.file_path))
    return { key: verb, line: `${verb} ${file}`, file }
  }
  if (name === 'ToolSearch') return null
  // Hidden before it is cut, so a cut cannot leave a part of a secret with nothing to know it by.
  if (name === 'Bash') return said(word(input.description) || word(input.command).split('\n')[0]!.slice(0, MAX_COMMAND))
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
type Turn = { named?: string; replied: Set<string> }
type Span = { turn: Turn; since: string; until: string; steps: Map<string, Step> }

/**
 * Follows a log's turns and cuts their work where a message of `chat` appears. `own`: the log is of a session whose own chat this is, so
 * a turn that names no chat is that chat's unless it replies elsewhere; main talks in several, so for it only a reply says whose it is.
 */
export function activityOf(chat: string, own: boolean) {
  const items: (Span | 'cut')[] = []
  let span: Span | undefined
  let turn: Turn | undefined   // absent between turns
  const close = () => { if (span?.steps.size) items.push(span); span = undefined }
  const open = (at: string) => { span = { turn: turn!, since: at, until: at, steps: new Map() } }
  const mine = (t: Turn) => (t.named !== undefined ? t.named === chat : t.replied.has(chat) || (own && t.replied.size === 0))
  return {
    running: (): boolean => turn !== undefined,
    start(at: string, named: string | undefined): void { close(); turn = { named, replied: new Set() }; open(at) },
    end(): void { close(); turn = undefined },
    line(at: string): void { if (span) span.until = at },
    step(id: string, step: Step): void { span?.steps.set(id, step) },
    replied(to: string): void { turn?.replied.add(to) },
    cut(at: string): void { close(); items.push('cut'); if (turn) open(at) },
    /** Where a message that may yet be dropped stands; `split` cuts there once it is known to stay. */
    mark: (): number => items.length,
    split(mark: number): void { items.splice(mark, 0, 'cut') },
    result(): Activity[] {
      const running = turn && span?.steps.size ? span : undefined
      const out: Activity[] = []
      let spans: Span[] = []
      const flush = () => {
        const steps = spans.flatMap(s => [...s.steps])
        if (steps.length) {
          const did = fold(steps.map(([, step]) => step))
          out.push({
            id: steps[0]![0], from: spans[0]!.since, to: spans.at(-1)!.until,
            ms: spans.reduce((sum, s) => sum + Date.parse(s.until) - Date.parse(s.since), 0),
            did: did.slice(0, MAX_STEPS), ...(did.length > MAX_STEPS && { more: did.length - MAX_STEPS }),
            ...(running && spans.includes(running) && { running: true as const }),
          })
        }
        spans = []
      }
      for (const item of running ? [...items, running] : items) {
        if (item === 'cut') flush()
        else if (mine(item.turn)) spans.push(item)
      }
      flush()
      return out
    },
  }
}
