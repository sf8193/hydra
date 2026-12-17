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
  /** Everything on the board waiting on the operator, oldest first. */
  onYou: BoardOnYou
  /** When it was built, ms. */
  at: number
}

/** One thing waiting on the operator: a `needs_you` line or an overview item held by "you", with the session it is in. */
export type BoardNeed = { session: { name: string; url: string }; text: string; /** The item's key, when it is one. */ key?: string; url?: string; /** When it began waiting, ms. */ since: number }
export type BoardOnYou = { needs: BoardNeed[]; /** Past the lines kept: counted, not listed. */ more: number }
/** The most lines the board-wide On you lists. */
export const ON_YOU_LINES = 10
/** Whether a gateway has room to draw the board-wide On you with these `needs` listed and `more` counted past them. */
export type OnYouFits = (needs: BoardNeed[], more: number) => boolean

/**
 * The board-wide On you: each open `needs_you` line (one the operator has not answered since) and each overview item held by "you"
 * (open for as long as the session still sends it) across `rows`, one entry per key (an item's key: the oldest kept, from any session) or per line (its session and text), oldest first. A `needs_you`
 * line that names an item's key in its own overview is that item; equal lines from two sessions are two entries (each session's need).
 * The first ON_YOU_LINES that `fits` the gateway's room are listed, the rest counted in `more`; `shown` and `listed` tell a row which of its
 * own lines and items are there, so it does not repeat them. The gateway draws exactly the lines returned, and cuts none.
 */
export function onYouOf(rows: { sessionId: string; name: string; url: string; openLines: boolean; progress?: { needsYou: string[]; at: number; needsSeen?: Record<string, number>; overview?: ProgressOverview } }[], fits: OnYouFits): { onYou: BoardOnYou; shown: Set<string>; listed: Set<string> } {
  const all = new Map<string, BoardNeed>()
  const add = (k: string, n: BoardNeed) => { const old = all.get(k); if (!old || n.since < old.since) all.set(k, n) }
  const open = rows.filter(r => r.progress && (r.openLines || youKeys(r.progress.overview).length))
  for (const r of open) {
    const p = r.progress!
    const session = { name: r.name, url: r.url }
    for (const i of p.overview?.items ?? []) if (i.holder === 'you') add(`k:${i.key.toLowerCase()}`, { session, text: i.move, key: i.key, ...(i.url ? { url: i.url } : {}), since: i.since ?? i.seen })
    for (const text of r.openLines ? p.needsYou : []) if (!coveredByOverview(text, p.overview)) add(`t:${r.sessionId}\n${text.toLowerCase()}`, { session, text, since: p.needsSeen?.[text.toLowerCase()] ?? p.at })
  }
  const sorted = [...all.values()].sort((a, b) => a.since - b.since)
  const drawn = sorted.slice(0, ON_YOU_LINES)
  while (drawn.length && !fits(drawn, sorted.length - drawn.length)) drawn.pop()
  const kept = new Set(drawn)
  const shown = new Set<string>()
  for (const r of open) for (const t of r.openLines ? r.progress!.needsYou : []) if (coveredByOverview(t, r.progress!.overview) || kept.has(all.get(`t:${r.sessionId}\n${t.toLowerCase()}`)!)) shown.add(`${r.sessionId}\n${t}`)
  // An item is listed when the entry for its key (the oldest, from any session) is.
  const listed = new Set(open.flatMap(r => (r.progress!.overview?.items ?? []).filter(i => i.holder === 'you' && kept.has(all.get(`k:${i.key.toLowerCase()}`)!)).map(i => `${r.sessionId}\n${i.key}`)))
  return { onYou: { needs: [...kept], more: sorted.length - kept.size }, shown, listed }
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

/** Who an item waits on: the operator, the session itself, or someone else by name. */
export type OverviewHolder = 'you' | 'me' | { external: string }
/** One thing the session is carrying: `key` names it (a case, a ticket), `url` is where it lives, `move` the next step in plain words, `since` (epoch ms) when it began waiting, `links` the threads and pages around it. */
export type OverviewItem = { key: string; url?: string; move: string; holder: OverviewHolder; since?: number; /** When hydra first saw this key with this holder, ms: an item with no `since` is as old as this, however often the session sends it again. */ seen: number; links?: string[] }
/**
 * What a session says about the work it carries: an optional lead line and its items, nothing else. The groups, their order and the
 * counts are not the session's to say; hydra derives them (overviewGroups). Parsed by app/progress.ts, stored on the session's progress.
 */
export type ProgressOverview = { lead?: string; items: OverviewItem[]; /** When the session last sent this overview, ms: kept by a reply that leaves it out. */ at: number }

export type OverviewGroup = { kind: 'you' | 'me' | 'others'; title: string; items: OverviewItem[]; /** Shown when there are no items. */ empty?: string; /** Items held back because the board's top On you already lists them: counted, not drawn again. */ above?: number }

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

/** Whether a `needs_you` line is one the overview already shows under On you: it names an item's key as a whole token (`A-1` is not in `A-10`). */
export const coveredByOverview = (need: string, o: ProgressOverview | undefined): boolean =>
  youKeys(o).some(k => new RegExp(`(?<![\\w-])${k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w-])`, 'i').test(need))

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
export type BoardOverview = { headline: string; lead?: string; groups: OverviewGroup[]; compact: boolean; /** When the session last said it, ms. */ asOf: number }

/** The overview as a board row shows it: in full on a session's own board, compact elsewhere. */
export function boardOverview(o: ProgressOverview, compact: boolean, listed: (item: OverviewItem) => boolean = () => false): BoardOverview {
  const { headline, groups } = overviewGroups(o)
  // The top On you lists an item held by you: its row says how many, and keeps only the ones the top could not list.
  const [you, ...rest] = groups
  const above = you!.items.filter(listed).length
  const own: OverviewGroup = { ...you!, items: you!.items.filter(i => !listed(i)), ...(above ? { above, empty: undefined } : {}) }
  if (!compact) return { headline, ...(o.lead ? { lead: o.lead } : {}), groups: [own, ...rest], compact, asOf: o.at }
  return { headline, groups: you!.items.length ? [{ ...own, items: own.items.map(({ links: _l, ...i }) => i) }] : [], compact, asOf: o.at }
}

const THREAD_LINK = /^https:\/\/(?:(?:ptb\.|canary\.)?discord(?:app)?\.com\/channels\/|[\w-]+\.slack\.com\/archives\/)/
/** A link to a chat thread: Discord draws it as a chip when bare; Slack names it "thread". */
export const isDiscordThread = (url: string): boolean => /^https:\/\/(?:(?:ptb|canary)\.)?discord(?:app)?\.com\/channels\//.test(url)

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
  fields: { label: ProgressLabel; text: string }[]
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
  return [...(head ? [head] : []), ...fields.filter(f => f.label === 'Needs you').map(f => `Needs you: ${text(f.text)}`)]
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
