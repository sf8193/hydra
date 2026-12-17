/**
 * The Home board as data: what app/dashboard.ts knows about each session, in plain text, for a gateway to draw. Slack draws it as
 * Block Kit (gateways/slack-home.ts), Discord as embeds (gateways/discord-home.ts); each escapes the text for its own markup.
 */

/**
 * What a session's status button says: connected or not, working, stuck on a dialog (one per blocking kind), waiting on the operator
 * (its Progress names a need they have not answered), or idle at its prompt with nothing asked.
 */
export type HomeStatus =
  | 'disconnected' | 'working' | 'blocked'
  | 'login_required' | 'usage_limit' | 'plan_mode' | 'resume_prompt' | 'unknown_dialog'
  | 'needs_you' | 'idle'

/** How long a session sits idle, nothing asked, before the board stops giving it a row and names it in one line instead. */
export const LONG_IDLE_MS = 24 * 60 * 60 * 1000
/** That line's title. */
export const LONG_IDLE_TITLE = 'Idle over a day'

export type HomeBoard = {
  /** What the board is of: every session, or one session's tree ("lead's board"). */
  title: string
  sessions: BoardSession[]
  /** Live sessions past the rows read: counted, not read. */
  more: number
  /** Sessions idle past LONG_IDLE_MS with nothing asked: named, without a row. */
  longIdle: { name: string; url: string }[]
  recent: BoardRecent[]
  /** When it was built, ms. */
  at: number
}

export type BoardSession = {
  sessionId: string
  name: string
  emoji: string
  url: string
  parent?: { name: string; url: string }
  description: string
  /** Since its last activity, as hydra sees it: a chat message the router gives it in its thread, a call it makes to hydra's tools (a reply, a send) or, for Codex, its streamed output. A delivery by `hydra deliver`, the Slack connector or a PR watch does not count, nor work in its own shell or files. "2h ago". */
  age: string
  /** The status the button shows, whether pressing it acts, and where it links when it does not. */
  status: { state: HomeStatus; actionable: boolean; url: string }
  progress?: BoardProgress
  /** Shown when there is no progress. */
  links: BoardLink[]
}

/**
 * What a session says about its work as a headline over labelled groups of lines ("On you", "On me"), each line optionally linked
 * (`url`) and naming the thread of the worker behind it (`thread`). Parsed by app/progress.ts, stored on the session's progress.
 */
export type ProgressOverview = { headline: string; groups: { label: string; items: { text: string; url?: string; thread?: string }[] }[] }

/**
 * `overview` cut so `fits` it: items come off the end of the last groups (a group left empty goes with its label), and `hidden` counts
 * them for the "+N more" the gateway draws. `fits` is the gateway's own measure of the overview as it would draw it with that count.
 * The headline is never cut here: when even it does not fit, the groups are all hidden and the gateway clips.
 */
export function cutOverview(overview: ProgressOverview, fits: (o: ProgressOverview, hidden: number) => boolean): { overview: ProgressOverview; hidden: number } {
  const groups = overview.groups.map(g => ({ ...g, items: [...g.items] }))
  let hidden = 0
  for (;;) {
    const o = { headline: overview.headline, groups: groups.filter(g => g.items.length) }
    if (fits(o, hidden)) return { overview: o, hidden }
    const last = groups.findLast(g => g.items.length)
    if (!last) return { overview: o, hidden }
    last.items.pop()
    hidden++
  }
}

export type BoardProgress = {
  fields: { label: ProgressLabel; text: string }[]
  /** The PRs the fields may name, the session's own (its watches and deliverables): what `prMentions` links. */
  prs: string[]
  /** Each watched PR's CI. */
  ci: { url: string; number: number; check: string }[]
  age: string
  overview?: ProgressOverview
}

export type ProgressLabel = 'In flight' | 'Next' | 'Needs you'
export const PROGRESS_ICON: Record<ProgressLabel, string> = { 'In flight': '▶️', Next: '⏭️', 'Needs you': '🙋' }

/** A watched PR (with its CI), a deliverable the session made, a link it was sent, or a Slack channel it was sent. */
export type BoardLink =
  | { kind: 'watch'; url: string; label: string; check: string }
  | { kind: 'artifact' | 'context'; url: string; label: string }
  | { kind: 'channel'; channelId: string; name: string }

/** A finished session: how long its last run lasted, when that is known. */
export type BoardRecent = { name: string; description: string; duration?: string; url: string }

/** A CI state as one mark, or nothing for a state with none. */
export function ciMark(check: string): string {
  switch (check) {
    case 'success': return '✓'
    case 'failure': return '✗'
    case 'pending': return '⏳'
    default: return ''
  }
}

const PR_URL = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)/

/**
 * `text` in runs, each PR it names (`owner/repo#12`, `repo#12`, `PR #12`, `#12`) carrying the URL it resolves to among `knownUrls`
 * (the session's own PRs). A name that resolves to none of them, or to more than one, stays text: never guessed.
 */
export function prMentions(text: string, knownUrls: readonly string[]): { text: string; url?: string }[] {
  // One entry per PR: a PR both watched and a deliverable is still one match.
  const known = [...new Map(knownUrls.flatMap(u => { const m = PR_URL.exec(u); return m ? [[m[0], { owner: m[1], repo: m[2], n: m[3], url: m[0] }] as const] : [] })).values()]
  const out: { text: string; url?: string }[] = []
  let at = 0
  for (const m of text.matchAll(/(?:\b([\w.-]+)\/)?(?:\b([\w.-]+))?#(\d+)\b/g)) {
    const [whole, owner, repo, n] = m
    const hits = known.filter(k => k.n === n && (!repo || k.repo === repo) && (!owner || k.owner === owner))
    if (hits.length !== 1) continue
    if (m.index > at) out.push({ text: text.slice(at, m.index) })
    out.push({ text: whole, url: hits[0]!.url })
    at = m.index + whole.length
  }
  if (at < text.length) out.push({ text: text.slice(at) })
  return out
}
