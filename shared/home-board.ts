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
  /** A board of one session's tree, not of every session: its title carries no count. */
  scoped: boolean
  sessions: BoardSession[]
  /** Live sessions past the rows read: counted, not read. */
  more: number
  /** Sessions idle past LONG_IDLE_MS with nothing asked: named, without a row. */
  longIdle: { name: string; url: string }[]
  recent: BoardRecent[]
  /** Everything on the board waiting on the operator, oldest first; null when the board's own row draws it all (onYouOf). */
  onYou: BoardOnYou | null
  /** When it was built, ms. */
  at: number
}

/** One thing waiting on the operator: a `needs_you` line or an overview item held by "you", with the session it is in (absent on that session's own board, where every line is its). */
export type BoardNeed = { session?: { name: string; url: string }; text: string; /** The item's key, when it is one. */ key?: string; url?: string; /** When it began waiting, ms. */ since: number; /** How long it has waited, when that is long (waitMark). */ wait?: string }
export type BoardOnYou = { needs: BoardNeed[]; /** Past the lines kept: counted, not listed. */ more: number; /** Waiting longer than OLD_NEED_MS on an all-sessions board: counted, not listed; each is still in its session's row. */ older: number }
/** How long a need waits before the all-sessions board folds it into "+N older". */
export const OLD_NEED_MS = 24 * 60 * 60 * 1000
/** Whether a need or item has waited a day or more: the one test of the mark (waitMark) and of the all-sessions board's fold into "+N older". A missing time is not long. */
export const isLongWait = (since: number, now: number): boolean => now - since >= OLD_NEED_MS
/**
 * How long a need or item has waited, drawn only when long: nothing under OLD_NEED_MS, then "⚠ 2d" in whole days. The one age style of
 * the board's needs, so a short wait is quiet and a long one is the only thing that carries a mark. A session row's own last activity
 * is another fact and keeps its own age.
 */
export const waitMark = (since: number, now: number): string | undefined => isLongWait(since, now) ? `⚠ ${Math.floor((now - since) / OLD_NEED_MS)}d` : undefined
/** The most lines the board-wide On you lists. */
export const ON_YOU_LINES = 10
/** Whether a gateway has room to draw the On you with these `needs` listed, `more` counted past them and `older` folded. */
export type OnYouFits = (needs: BoardNeed[], more: number, older: number) => boolean

/**
 * Whether a session's `needs_you` lines are needs of the operator: with no overview they are; with one, only the lines sent after it
 * (a reply that omits the overview keeps the last one, so a newer line is the session's latest word and must not vanish). The one rule
 * of it: the overview says what it holds for the operator, a newer line adds to that, and an older line never does, so a case is drawn once.
 */
export const linesAreNeeds = (p: { at: number; overview?: ProgressOverview }): boolean => !p.overview || p.at > p.overview.at

type OnYouRow = { sessionId: string; name: string; url: string; openLines: boolean; progress?: { needsYou: string[]; at: number; needsSeen?: Record<string, number>; overview?: ProgressOverview } }

/** What one session puts on the operator: its overview's items held by "you", then its `needs_you` lines when they count (linesAreNeeds) and are open. */
function needsOf(r: OnYouRow): Omit<BoardNeed, 'session'>[] {
  const p = r.progress
  if (!p) return []
  const items = (p.overview?.items ?? []).filter(i => i.holder === 'you').map(i => ({ text: i.move, key: i.key, ...(i.url ? { url: i.url } : {}), since: i.since ?? i.seen }))
  const lines = linesAreNeeds(p) && r.openLines ? p.needsYou.map(text => ({ text, since: p.needsSeen?.[text.toLowerCase()] ?? p.at })) : []
  return [...items, ...lines]
}

/**
 * The On you at the top of the board: what `rows` put on the operator (needsOf), one entry per item key (the oldest kept, from any
 * session) or per `needs_you` line (its session and text; equal lines from two sessions are two entries), oldest first. `scope` is set on
 * a board of one session's tree, `own` being that session: its lines do not name it, and when it sends an overview its own row draws
 * every item, so there is no block (null). Elsewhere a need older than OLD_NEED_MS is counted in `older`, not listed. The first
 * ON_YOU_LINES that `fits` the gateway's room are listed, the rest counted in `more`; `shown` and `listed` tell a row which of its
 * own lines and items are there, so it does not repeat them. The gateway draws exactly the lines returned, and cuts none.
 */
export function onYouOf(rows: OnYouRow[], fits: OnYouFits, now: number, scope?: { own?: string }): { onYou: BoardOnYou | null; shown: Set<string>; listed: Set<string> } {
  if (scope?.own && rows.some(r => r.sessionId === scope.own && r.progress?.overview && !needsOf(r).some(n => !n.key))) return { onYou: null, shown: new Set(), listed: new Set() }
  const all = new Map<string, BoardNeed>()
  const wait = (since: number) => { const w = waitMark(since, now); return w ? { wait: w } : {} }
  const add = (k: string, n: BoardNeed) => { const old = all.get(k); if (!old || n.since < old.since) all.set(k, n) }
  const keyOf = (r: OnYouRow, n: Omit<BoardNeed, 'session'>) => n.key ? `k:${n.key.toLowerCase()}` : `t:${r.sessionId}\n${n.text.toLowerCase()}`
  for (const r of rows) for (const n of needsOf(r)) add(keyOf(r, n), { ...n, ...wait(n.since), ...(r.sessionId === scope?.own ? {} : { session: { name: r.name, url: r.url } }) })
  const sorted = [...all.values()].sort((a, b) => a.since - b.since)
  const older = scope ? [] : sorted.filter(n => isLongWait(n.since, now))
  const fresh = sorted.filter(n => !older.includes(n))
  const drawn = fresh.slice(0, ON_YOU_LINES)
  while (drawn.length && !fits(drawn, fresh.length - drawn.length, older.length)) drawn.pop()
  const kept = new Set(drawn)
  const shown = new Set<string>()
  const listed = new Set<string>()
  for (const r of rows) for (const n of needsOf(r)) if (kept.has(all.get(keyOf(r, n))!)) (n.key ? listed : shown).add(`${r.sessionId}\n${n.key ?? n.text}`)
  return { onYou: { needs: drawn, more: fresh.length - drawn.length, older: older.length }, shown, listed }
}

/** The board's own session with an overview: the title names it, so its row opens with the overview and has no header line. */
export const ownOverview = (s: BoardSession): boolean => !!s.own && !!s.progress?.overview
/** The statuses that header-less own row needs no line for: its overview and fields already say them. */
const OWN_QUIET: readonly HomeStatus[] = ['working', 'idle', 'needs_you']
/** Whether a header-less own row says its status (it is blocked, disconnected, at a login, ...): the one thing the dropped header carried that nothing else shows. */
export const ownStatusShown = (s: BoardSession): boolean => ownOverview(s) && !OWN_QUIET.includes(s.status.state)

/** The needs as one run per session, drawn under the session's name once: the board's own lines first (no name, `session` absent, so no named run seems to hold them), then the sessions' runs, the run with the oldest need first, each run's needs oldest first. */
export function runsOf(needs: BoardNeed[]): { session?: { name: string; url: string }; needs: BoardNeed[] }[] {
  const runs = new Map<string, { session?: { name: string; url: string }; needs: BoardNeed[] }>()
  for (const n of [...needs].sort((a, b) => a.since - b.since)) {
    const k = n.session ? `${n.session.name}\n${n.session.url}` : ''
    const run = runs.get(k) ?? (runs.set(k, { ...(n.session ? { session: n.session } : {}), needs: [] }), runs.get(k)!)
    run.needs.push(n)
  }
  return [...runs.values()].sort((a, b) => Number(!!a.session) - Number(!!b.session))
}

export type BoardSession = {
  sessionId: string
  /** The board is of this session (its own thread's). */
  own?: true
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

/** Who an item waits on: the operator, the session itself, or someone else by name. */
export type OverviewHolder = 'you' | 'me' | { external: string }
/** One thing the session is carrying: `key` names it (a case, a ticket), `url` is where it lives, `move` the next step in plain words, `since` (epoch ms) when it began waiting, `links` the threads and pages around it. */
export type OverviewItem = { key: string; url?: string; move: string; holder: OverviewHolder; since?: number; /** When hydra first saw this key with this holder, ms: an item with no `since` is as old as this, however often the session sends it again. */ seen: number; links?: string[] }
/**
 * What a session says about the work it carries: an optional lead line and its items, nothing else. The groups, their order and the
 * counts are not the session's to say; hydra derives them (overviewGroups). Parsed by app/progress.ts, stored on the session's progress.
 */
export type ProgressOverview = { lead?: string; items: OverviewItem[]; /** When the session last sent this overview, ms: kept by a reply that leaves it out. */ at: number }

/** An item as the board draws it: its `wait` is its waitMark, when long. */
export type BoardItem = OverviewItem & { wait?: string }
export type OverviewGroup = { kind: 'you' | 'me' | 'others'; title: string; items: BoardItem[]; /** Shown when there are no items. */ empty?: string; /** Items held back because the board's top On you already lists them: counted, not drawn again. */ above?: number }

const GROUP_TITLES = { you: '🫵 On you', me: '🤖 On me', others: '🤼 On others' } as const

/**
 * The overview's groups, fixed and in this order: On you (always there, saying so when empty), On me, On others (each only when it has
 * items). Items keep the order sent. The headline counts them: "1 on you · 1 on me · 2 on others", a zero left out except on you.
 */
export function overviewGroups(o: ProgressOverview): { headline: string; groups: OverviewGroup[] } {
  const kindOf = (i: OverviewItem): OverviewGroup['kind'] => i.holder === 'you' ? 'you' : i.holder === 'me' ? 'me' : 'others'
  const of = (kind: OverviewGroup['kind']) => o.items.filter(i => kindOf(i) === kind)
  const [you, me, others] = [of('you'), of('me'), of('others')]
  const headline = [`${you.length} on you`, ...(me.length ? [`${me.length} on me`] : []), ...(others.length ? [`${others.length} on others`] : [])].join(' · ')
  const groups: OverviewGroup[] = [
    { kind: 'you', title: GROUP_TITLES.you, items: you, empty: 'nothing on you' },
    ...(me.length ? [{ kind: 'me' as const, title: GROUP_TITLES.me, items: me }] : []),
    ...(others.length ? [{ kind: 'others' as const, title: GROUP_TITLES.others, items: others }] : []),
  ]
  return { headline, groups }
}

/** The items waiting on the operator, by key. */
export const youKeys = (o: ProgressOverview | undefined): string[] => o?.items.filter(i => i.holder === 'you').map(i => i.key) ?? []

/**
 * `groups` cut so `fits` them: items come off the end of the last groups, and `hidden` counts them for the "+N more" a gateway draws.
 * A group left without items goes with its title; one that had none to begin with (On you, "nothing on you") stays, as does one that says
 * how many of its items are listed above.
 */
export function cutGroups(groups: OverviewGroup[], fits: (groups: OverviewGroup[], hidden: number) => boolean): { groups: OverviewGroup[]; hidden: number } {
  const work = groups.map(g => ({ ...g, items: [...g.items] }))
  const wasEmpty = new Set(groups.filter(g => !g.items.length).map(g => g.kind))
  const kept = () => work.filter(g => g.items.length || g.above || wasEmpty.has(g.kind))
  let hidden = 0
  for (;;) {
    if (fits(kept(), hidden)) return { groups: kept(), hidden }
    const last = work.findLast(g => g.items.length)
    if (!last) return { groups: kept(), hidden }
    last.items.pop()
    hidden++
  }
}

/** An overview as the board draws it. `compact` (a row in a list of sessions): the headline and the On you items only. */
export type BoardOverview = { headline: string; lead?: string; groups: OverviewGroup[]; compact: boolean }

/** The overview as a board row shows it, `now` being the board's time: in full on a session's own board, compact elsewhere. */
export function boardOverview(o: ProgressOverview, compact: boolean, now: number, listed: (item: OverviewItem) => boolean = () => false): BoardOverview {
  const { headline, groups: plain } = overviewGroups(o)
  const groups = plain.map(g => ({ ...g, items: g.items.map((i): BoardItem => { const w = waitMark(i.since ?? i.seen, now); return w ? { ...i, wait: w } : i }) }))
  // The top On you lists an item held by you: its row says how many, and keeps only the ones the top could not list.
  const [you, ...rest] = groups
  const above = you!.items.filter(listed).length
  const own: OverviewGroup = { ...you!, items: you!.items.filter(i => !listed(i)), ...(above ? { above, empty: undefined } : {}) }
  if (!compact) return { headline, ...(o.lead ? { lead: o.lead } : {}), groups: [own, ...rest], compact }
  return { headline, groups: you!.items.length ? [{ ...own, items: own.items.map(({ links: _l, ...i }) => i) }] : [], compact }
}

const THREAD_LINK = /^https:\/\/(?:(?:ptb\.|canary\.)?discord(?:app)?\.com\/channels\/|[\w-]+\.slack\.com\/archives\/)/
/** A short name for a link: "PR #10216", "Issue #4", a Linear key, a chat "thread", else its host. */
export function linkLabel(url: string): string {
  if (THREAD_LINK.test(url)) return 'thread'
  const u = new URL(url)
  const path = u.pathname
  const gh = u.hostname === 'github.com' ? /^\/[^/]+\/[^/]+\/(pull|issues)\/(\d+)/.exec(path) : null
  if (gh) return `${gh[1] === 'pull' ? 'PR' : 'Issue'} #${gh[2]}`
  const lin = u.hostname === 'linear.app' ? /\/issue\/([A-Za-z]+-\d+)/.exec(path) : null
  if (lin) return lin[1]!
  return u.hostname.replace(/^www\./, '').slice(0, 30)
}

export type BoardProgress = {
  fields: { label: ProgressLabel; text: string; /** How long a need has waited, when that is long (waitMark): shown after a `Needs you` line. */ wait?: string }[]
  /** The PRs the fields may name, the session's own (its watches and deliverables): what `prMentions` links. */
  prs: string[]
  /** Each watched PR's CI. */
  ci: { url: string; number: number; check: string }[]
  /** How long ago the session last updated its progress, when that is long behind its work (its threshold is PROGRESS_STALE_MS in app/dashboard.ts); else absent and the row says nothing of it. */
  stale?: string
  overview?: BoardOverview
}

export type ProgressLabel = 'In flight' | 'Next' | 'Needs you'

/** A progress's fields as a row's lines: what it is on now and what is next on one line, then one line for each need not listed above. `text` draws a field's words in the platform's markup. */
export function fieldLines(fields: BoardProgress['fields'], text: (s: string) => string): string[] {
  const [now, next] = (['In flight', 'Next'] as const).map(l => fields.find(f => f.label === l)?.text)
  const head = [...(now ? [`Now: ${text(now)}`] : []), ...(next ? [`Next: ${text(next)}`] : [])].join(' · ')
  return [...(head ? [head] : []), ...fields.filter(f => f.label === 'Needs you').map(f => `Needs you: ${text(f.text)}${f.wait ? ` · ${f.wait}` : ''}`)]
}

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
