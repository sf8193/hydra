// A stand-in for hydra's web server with invented data, for the browser test and to drive the page by hand: bun scripts/web-fake.ts
// POST /_fake/<what> makes things happen: fail (refuse the next send), lose (take it, lose the answer), reply?thread=, reread?thread=,
// drop (the event stream, for a while), evil?thread=.

import type { ChatMessage } from '../shared/chat-entry.js'
import type { BoardGroup } from '../shared/session-group.js'
import { isAttentionAsk, isSaidAsk, saidAskId, saidItemId, saidLinePrefix, troubleAskId, type BoardSession, type HomeBoard, type HomeStatus } from '../shared/home-board.js'
import type { Act } from '../shared/acts.js'
import { quietAfter } from '../shared/quiet.js'
import type { ProjectedAsk } from '../shared/project-board.js'
import { answerTo, type FixRequest, type PageEvent, type PostRequest, type PushRequest, type Quiet, type QuietRequest, type SpawnRequest, type KeysRequest, type Activity } from '../shared/web-api.js'
import type { FleetResponse, Turn } from '../shared/web-fleet.js'
import type { SettingsResponse } from '../shared/web-settings.js'
import { DEFAULT_ICON, type BuiltInIcon } from '../shared/web-look.js'
import { buildPage, choiceFile, framePolicy, iconFile, manifestOf, withHydras, WORKER } from '../web/build.js'
import { citedIn, type CitedFileResponse } from '../shared/cited.js'
import { previewAt, previewHeaders } from '../shared/web-files.js'
import { mermaidRoute } from '../app/web-mermaid.js'
import { readerWrite } from '../app/web-reader.js'
import { pageChatBefore, sliceChat } from '../app/web-chat.js'
import { apply, differs, type Reader } from '../shared/web-reader.js'

/** What makes one of several: the others its page shows, the pages it answers, that it lets no device in, the key it signs alerts with, or whether voice dictation is enabled. */
type Among = { hydras?: Record<string, string>; pages?: () => string[]; refuses?: boolean; alertKey?: string; voice?: boolean }

const CITED_FIXTURES: Readonly<Record<string, Omit<CitedFileResponse, 'line'>>> = {
  'web/chat.tsx': { name: 'hydra/web/chat.tsx', text: 'const one = 1\n<b>two</b>\n', cursor: 'cursor://file/x/web/chat.tsx:2' },
  'design.md': {
    name: 'docs/design.md',
    text: ['## Design Plan', '', 'Ship **Preview** wins cleanly.', '', ...Array.from({ length: 56 }, (_, i) => `Line ${i + 5} detail.`)].join('\n') + '\n',
    cursor: 'cursor://file/x/docs/design.md',
  },
  'flow.svg': {
    name: 'diagrams/flow.svg',
    text: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 240 120" width="240" height="120" onload="parent.postMessage(\'svg-xss\',\'*\')"><script>parent.postMessage("svg-xss","*")</script><foreignObject width="1" height="1"><img src="x" onerror="parent.postMessage(\'svg-xss\',\'*\')"/></foreignObject><rect x="8" y="8" width="224" height="104" rx="12" fill="#e8eef7" stroke="#2c5282" stroke-width="2"/><text x="120" y="64" text-anchor="middle" font-family="system-ui" font-size="16" fill="#1a365d">Hydra Flow</text></svg>',
  },
  'relaunch.md': { name: 'docs/relaunch.md', text: '## Relaunch\n\n```mermaid\nflowchart LR\n  A[Edit]-->B[Merge]\n```\n' },
  'relaunch.mmd': { name: 'diagrams/relaunch.mmd', text: 'flowchart LR\n  A[Edit]-->B{Checks pass?}\n  B-->|yes| C[Merge]\n  B-->|no| A\n' },
}

/** Routes served by the fake server and the DOM selector proving each screen has loaded. */
export const UI_SCREENS = [
  { name: 'home', hash: '#/home', ready: `!!document.querySelector('.item')` },
  { name: 'chat', hash: '#/s/web-otter', ready: `document.querySelectorAll('.msgs .m').length > 10` },
  { name: 'turn', hash: '#/turn', ready: `!!document.querySelector('.turn .rest')` },
  { name: 'fleet', hash: '#/fleet', ready: `document.querySelectorAll('.lim').length > 0` },
  { name: 'decisions', hash: '#/decisions', ready: `document.querySelectorAll('.call').length > 0` },
  { name: 'settings', hash: '#/settings', ready: `!!document.querySelector('.settings .name-row')` },
] as const

/** A fresh fake hydra on `port` (0: any free one). */
export async function startFake(port: number, { hydras = {}, pages = () => [], refuses, alertKey, voice }: Among = {}) {
  const session = (name: string, emoji: string, description: string, state: HomeStatus, extra: Partial<BoardSession> = {}): BoardSession => ({
    sessionId: name, name, emoji, description, url: '', age: '4m ago', status: { state, actionable: false, url: '' }, links: [], holds: false, activeAt: 0, ...extra,
  })
  const need = (move: string) => ({ holds: true, progress: { prs: [], ci: [], inFlight: 'Its checks passed', self: { key: 'x', move, holder: 'you' as const, seen: 0 } } })
  const relaunch = 'https://github.com/o/r/pull/212'
  // Nested as the server sends it: a child is in its parent's `children`.
  const sessions = [
    session('lead', '🦁', 'Ship the relaunch fixes', 'working', { children: [
      session('otter', '🦦', 'Fix the flaky relaunch test', 'needs_you', { ...need('Merge PR 212?'), links: [{ kind: 'watch', url: relaunch, label: 'Fix the relaunch test', title: 'Fix the relaunch test', check: 'success' }], children: [session('maple', '🍁', 'Write the upgrade notes', 'idle')] }),
      session('sparrow', '🐦', 'Audit the login flow', 'login_required', { status: { state: 'login_required', actionable: true, url: '' } }),
    ] }),
    session('pixel', '🟪', 'Group the board by holder', 'working', { progress: { prs: [], ci: [], inFlight: 'Writing the tests for the grouped view', inFlightSeen: Date.now() - 12 * 60_000, self: { key: 'x', move: 'Ask for a review', holder: 'me', seen: 0 } } }),
  ]
  /** POST /_fake/groups sorts the board into groups (`?off` undoes it); `?demo` swaps in sessions made for screenshots. */
  let groups: BoardGroup[] | undefined, demo = false
  const group = () => {
    groups = [{ id: 'trading', label: 'Trading' }, { id: 'hydra', label: 'Hydra' }]
    const sorted: Record<string, string> = { lead: 'trading', desk: 'trading', quant: 'trading', pixel: 'hydra', sage: 'hydra' }
    for (const s of sessions) s.group = sorted[s.name]
  }
  const demoSessions = () => [
    session('desk', '📊', 'Plan the week\'s rebalancing', 'working', { children: [session('ops', '🧰', 'Check the nightly data load', 'needs_you', need('Run the backfill for Tuesday?'))] }),
    session('quant', '📐', 'Compare two sizing rules', 'idle'),
    session('sage', '🌿', 'Ship the groups feature', 'working', { children: [session('wolf', '🐺', 'Review the sidebar change', 'working')] }),
    session('pixel', '🟪', 'Polish the phone layout', 'needs_you', need('Keep the headers in small capitals?')),
    session('notes', '📝', 'Draft the release notes', 'idle'),
  ]
  const MERGE_ASK = saidAskId('otter', 'Merge PR 212?')
  const flat = (list: BoardSession[]): BoardSession[] => list.flatMap(s => [s, ...flat(s.children ?? [])])
  const board = (): HomeBoard => ({
    title: 'Sessions', scoped: false, sessions, more: demo ? 0 : 3, longIdle: demo ? [] : [{ name: 'fern', url: '' }], recent: [], ...(groups && { groups }),
    onYou: { needs: [...asked, ...(demo ? [] : [{ session: { sessionId: 'birch', name: 'birch', url: '' }, text: 'birch crashed while you were away', state: true as const, since: 0 }])], more: 0, pastDay: 0 }, layout: [], line: {} as HomeBoard['line'],
    onMe: null, onOthers: null, nested: false, at: 0,
  })
  const threads = new Map([...flat(sessions).map(s => [s.sessionId, `web-${s.name}`] as const), ['birch', 'web-birch']])
  let n = 0
  const message = (from: ChatMessage['from'], text: string): ChatMessage => ({ id: String(++n), at: new Date(Date.UTC(2026, 0, 1) + n * 1000).toISOString(), from, text, files: [] })
  const chats = new Map<string, ChatMessage[]>([['web-otter', [
    message({ who: 'other', name: 'lead' }, 'The relaunch test fails every few runs. Find out why.'),
    message({ who: 'session' }, 'The test read the **real clock**. It now passes `50/50` runs.\n\n| Run | Result |\n|---|---|\n| before | 4 fail |\n| after | 0 fail |\n\n- review found nothing\n- [PR 212](https://example.com/pr/212)'),
    message({ who: 'operator' }, 'Nice. Is it safe to merge?'),
    { ...message({ who: 'session' }, 'Yes, merge it.'), cut: 'line-4' },
    ...Array.from({ length: 14 }, (_, i) => message({ who: 'session' }, `Progress note ${i + 1}: checked another path, nothing new.`)),
  ]]])

  const streams = new Set<ReadableStreamDefaultController<string>>()
  const emit = (event: PageEvent) => { for (const s of streams) s.enqueue(`data: ${JSON.stringify(event)}\n\n`) }
  const say = (thread: string, m: ChatMessage, key?: string) => { chats.set(thread, [...chats.get(thread) ?? [], m]); emit({ type: 'message', thread, message: m, ...(key && { key }) }) }
  const sent = new Map<string, string>()
  /** Every request a shown page made of this hydra: those name themselves with `stray`. */
  const strays: string[] = []
  /** What the files made by hand hold, by message. */
  const made = new Map<string, string>()
  const uploads = new Map<string, { name: string; data: Blob }>()
  const started = new Map<string, string>()
  /** Every message that arrived, by chat. */
  const posts: { thread: string; text: string }[] = []
  /** What the settings screen asked for as the name and icon. */
  const looks: unknown[] = []
  /** Answers settings as a hydra that predates the name and icon does: with no `look`. */
  let unlooked = false
  /** The icon in use, as the settings screen last set it. A hydra from before the built-in icons names none. */
  let icon: { iconVersion: string; builtIn?: BuiltInIcon | null } = { iconVersion: '', builtIn: DEFAULT_ICON }
  /** The message of every fork asked for. */
  const forks: string[] = []
  /** Every subscription taken for alerts. */
  const subscribed: PushRequest[] = []
  let broken = false
  /** While set, everything asked is left unanswered, as by a computer asleep; the streams already open stay so. */
  let asleep: Promise<void> | undefined, wake = () => {}
  /** What the page last said of where it is: on this hydra's screen, or behind another's. */
  let front: boolean | undefined
  let failNext = false, loseNext = false, tooLong = false, downUntil = 0, boardDelayMs = 0, panelDelayMs = 0
  /** The key of every send that arrived, in order. */
  const keys: string[] = []
  /** Questions added by hand: POST /_fake/ask?id=&text=&since=. `key`: an overview's item, `builder`: who it names. `said`: what its session says as it asks, with `files`. `card`: with a card to answer it, and its `context` and first `label`. */
  const asked: { session: { sessionId: string; name: string; url: string }; text: string; since: number; state?: true; key?: string; chip?: { name: string }; decision?: string; askId?: string; act?: Act; moveUrl?: string; direct?: { url: string; label: string } }[] = []
  /** Every screen and summary asked for, by path. */
  const reads: string[] = []
  /** What the running session shows and uses, by thread; `hold` leaves the next screen ask unanswered until /_fake/let. */
  const screens = new Map<string, { text: string; memory: number }>()
  let held: (() => void) | undefined, holdNext = false, busy = false
  const running = (thread: string) => screens.get(thread) ?? { text: `\x1b[1;32m$\x1b[0m bun run test\n\x1b[2m${thread}\x1b[0m <img src=x onerror=alert(1)>`, memory: 42 }
  /** Every keys request taken, in order, and the most that were out at once. */
  const typedKeys: ({ thread: string } & KeysRequest)[] = []
  let typing = 0, mostTyping = 0, unsure = false
  let turnOver = false
  let reader: Reader = { seen: {}, drafts: {} }, deaf = false, mute = false, stalled = false
  const sessionOf = new Map<string, string>()
  /** Chats with a review's critic in them: whether a prompt holds it, and whether the chat's own screen cannot be read. */
  const guests = new Map<string, { held: boolean; unread: boolean; alone?: boolean }>()
  /** While set, a chat's read waits for it. */
  let gate: PromiseWithResolvers<void> | undefined
  const work = new Map<string, Activity[]>()
  /** Active `wait_for` timers by thread: POST /_fake/wait?thread=&in=&why= (no `in` clears). */
  const waits = new Map<string, { at: number; why: string }>()
  /** Every restart asked for. */
  const fixed: string[] = []
  /** What each message sent was written to: its session, and the questions over it. */
  const writtenTo: Pick<PostRequest, 'session' | 'asks' | 'about' | 'after'>[] = []
  const html = withHydras(await buildPage(), hydras)
  /** POST /_fake/card?thread= opens a decision card; `acts` is every tap that arrived. */
  const cards: Record<string, { id: string; question: string; context?: string; options: { choice: string; label: string; pick?: true }[] }[]> = {}
  const acts: string[] = []
  /** What POST /api/quiet put off or muted. */
  let quiet: Quiet = { snoozedUntil: {}, mutedThreads: {} }
  /** The reply that asked each question, by ask. */
  const askedIn: Record<string, string> = {}
  let mergeAsked = false, githubDown = false, pushed = false
  let asks = 0
  let voiceOn = !!voice, transcribeText = 'hello from voice', transcribeErr: { status: number; error: string } | undefined
  let transcribeGate: PromiseWithResolvers<void> | undefined
  const transcriptions: { type: string; behind: boolean; hints: string | null; bytes: number }[] = []

  const HOUR = 3_600_000
  const fleet = (): FleetResponse => {
    const to = Date.now(), from = to - 5 * HOUR
    const lane = (name: string, ...parts: [Turn | null, number][]) => {
      let at = from
      const segments = parts.flatMap(([state, hours]) => { const s = at; at += hours * HOUR; return state ? [{ state, from: s, to: at }] : [] })
      return { name, sessionId: name, emoji: '🦦', thread: `web-${name}`, segments, waitedMs: segments.reduce((n, s) => n + (s.state === 'you' ? s.to - s.from : 0), 0) }
    }
    return {
      from, to,
      lanes: [lane('otter', ['working', 2], ['you', 1.5], ['working', 0.5], ['you', 1]), lane('lead', ['working', 1], ['others', 3], ['working', 1]), lane('pixel', [null, 3], ['working', 0.01], [null, 0.5], ['you', 0.01], [null, 0.5], ['working', 0.98])],
      prs: [{ number: 212, repo: 'r', title: 'Fix the relaunch test', url: relaunch, check: 'success', by: [{ name: 'otter', emoji: '🦦', thread: 'web-otter' }, { name: 'lead', emoji: '🦁', thread: 'web-lead' }] }, { number: 214, repo: 'r', url: 'https://github.com/o/r/pull/214', check: 'pending', by: [] }],
      limits: [{ label: 'Claude, 5-hour', left: 58, resets: new Date(to + 2 * HOUR).toISOString(), at: to }, { label: 'Claude, weekly', left: 19, resets: 'Oct 2, 6am', at: to }, { label: 'Antigravity subscription, weekly', left: 0, resets: new Date(to + 90 * HOUR).toISOString(), at: to }, { label: 'Antigravity subscription, 5-hour', left: 0, at: to, unused: 'sessions here use the API key' }],
      coming: [{ name: 'morning', at: to + 14 * HOUR }, { name: 'ledger-review', at: to + 90 * HOUR }],
    }
  }
  const stepsIn = (thread: string) => {
    const said = (texts: string[]) => texts.map((text, i) => ({ text, at: Date.now() - (texts.length - i) * HOUR / 2, ...(i === texts.length - 1 && { now: true }) }))
    if (thread === 'web-otter') return { steps: said([...Array.from({ length: 9 }, (_, i) => `Look at failed run ${i + 1}`), 'Find why the test fails', 'Give the test a fake clock', 'Run it 50 times', 'Its checks passed']), next: { text: 'Merge PR 212?', holder: 'you' } }
    if (thread === 'web-pixel') return { steps: said(['Group the rows', 'Writing the tests for the grouped view']), next: { text: 'Read the tests', holder: { external: 'moss' } } }
    return { steps: [] }
  }

  const answer = async (req: Request, server: Bun.Server<undefined>): Promise<Response> => {
      server.timeout(req, 0)
      const url = new URL(req.url), route = `${req.method} ${url.pathname}`, thread = url.searchParams.get('thread') ?? 'web-otter'
      if (url.searchParams.has('stray')) strays.push(`${route} ${url.searchParams.get('stray')}`)
      if (route === 'GET /') return new Response(html, { headers: { 'content-type': 'text/html', 'content-security-policy': framePolicy(url.origin, hydras) } })
      // A file its session sends, with the request's body in it.
      if (route === 'POST /_fake/file') { const name = url.searchParams.get('name')!, m = { ...message({ who: 'session' }, url.searchParams.get('text') ?? 'Here it is.'), files: [name] }; made.set(m.id, await req.text()); say(thread, m); return Response.json({}) }
      const shown = req.method === 'GET' ? previewAt(url.pathname) : undefined
      if (shown) { const headers = previewHeaders(req, chats.get(shown[0])?.find(m => m.id === shown[1])?.files[shown[2]] ?? '', pages()); return headers ? new Response(made.get(shown[1]), { headers }) : new Response('no such page', { status: 404 }) }
      // The operator's answer is in: the session asks nothing and works on.
      if (route === 'POST /_fake/answered') {
        const s = flat(sessions).find(s => s.sessionId === url.searchParams.get('id'))!
        Object.assign(s, { holds: false, status: { ...s.status, state: 'working' }, progress: undefined })
        for (let i = asked.length; i--;) if (asked[i]!.session.sessionId === s.sessionId) asked.splice(i, 1)
        delete cards[`web-${s.sessionId}`]
        if (s.sessionId === 'otter') mergeAsked = false
        emit({ type: 'board' })
        return Response.json({})
      }
      if (route === 'POST /_fake/maindown') {
        threads.set('main', 'web-main')
        asked.push({ session: { sessionId: 'main', name: 'main', url: '' }, text: "main isn't running. Messages wait until it's back.", state: true, since: 1 })
        emit({ type: 'board' })
        return Response.json({})
      }
      if (route === 'GET /api/here') return Response.json({})
      if (route === 'POST /_fake/forget') { reader = { seen: {}, drafts: {} }; return Response.json({}) }
      if (route === 'POST /_fake/away') { const now = Date.now(); reader = { ...reader, away: { seen: now, from: now - 2 * HOUR, to: now } }; emit({ type: 'reader' }); return Response.json({}) }
      // Hydra out of reach of what the device at `localhost` has to say, as with no signal.
      if (route === 'POST /_fake/deaf') { deaf = !deaf; return Response.json({}) }
      if (deaf && url.hostname === 'localhost' && url.pathname === '/api/reader') return new Response('', { status: 503 })
      // The desk hears nothing of what happens, as with its stream stalled.
      if (route === 'POST /_fake/deaf-desk') { stalled = !stalled; return Response.json({}) }
      // Hydra takes a page's writes and the answer is lost on the way back.
      if (route === 'POST /_fake/mute') { mute = !mute; return Response.json({}) }
      if (route === 'GET /api/reader') return Response.json({ ...reader, now: Date.now() })
      if (route === 'POST /api/reader') {
        const write = readerWrite(await req.json(), id => id.startsWith('web-')), was = reader
        if (!write) return Response.json({ error: 'not a write of the reader' }, { status: 400 })
        reader = apply(was, write, Date.now())
        if (differs(was, reader) && !stalled) emit({ type: 'reader' })
        if (mute && write.kind === 'draft' && write.by !== 'elsewhere') return new Response('', { status: 503 })
        return Response.json({ ...reader, now: Date.now() })
      }
      if (route === 'GET /api/push' && alertKey) return Response.json({ key: alertKey })
      if (route === 'POST /api/push' && alertKey) { subscribed.push(await req.json() as PushRequest); return Response.json({}) }
      // A picture, a document, and a picture deleted since.
      if (route === 'POST /_fake/files') { say(thread, { ...message({ who: 'session' }, 'The chart, and the numbers behind it.'), files: ['chart.png', 'numbers.csv', 'gone.png'] }); return Response.json({}) }
      const picture = req.method === 'GET' ? choiceFile(url.pathname) ?? iconFile(url.pathname, icon.builtIn ?? undefined) : undefined
      if (picture) return new Response(Bun.file(picture))
      if (route === 'GET /manifest.webmanifest') return new Response(manifestOf({ name: 'hydra', builtIn: DEFAULT_ICON, ...icon }), { headers: { 'content-type': 'application/manifest+json' } })
      if (route === 'GET /sw.js') return new Response(Bun.file(WORKER), { headers: { 'content-type': 'text/javascript' } })
      if (route === 'POST /_fake/slowpanel') { panelDelayMs = Number(url.searchParams.get('ms')); return Response.json({}) }
      if (route === 'POST /_fake/slowboard') { boardDelayMs = 1500; return Response.json({}) }
      if (route === 'POST /_fake/share') { threads.set(url.searchParams.get('id')!, url.searchParams.get('to')!); emit({ type: 'board' }); return Response.json({}) }
      if (route === 'POST /_fake/ask') {
        const id = url.searchParams.get('id')!, text = url.searchParams.get('text')!, words = url.searchParams.get('said'), decision = url.searchParams.has('card') ? `c${++asks}` : undefined
        const m = words ? message({ who: 'session' }, words) : undefined
        // `files`: names its message carries, comma between; the request's body is what the ones that are no picture hold.
        if (m) { m.files = url.searchParams.get('files')?.split(',') ?? []; made.set(m.id, await req.text()); say(`web-${id}`, m); askedIn[decision ?? saidAskId(id, text)] = m.id }
        if (decision) (cards[`web-${id}`] ??= []).push({ id: decision, question: text, context: url.searchParams.get('context') ?? undefined, options: [{ choice: 'a', label: url.searchParams.get('label') ?? 'Today', pick: true }, { choice: 'b', label: 'Monday' }] })
        const [verb, via] = url.searchParams.get('act')?.split('/') ?? [], moveUrl = url.searchParams.get('move'), direct = url.searchParams.get('direct'), page = url.searchParams.get('page'), key = url.searchParams.get('key'), builder = url.searchParams.get('builder')
        asked.push({ session: { sessionId: id, name: id, url: '' }, text, askId: decision ?? (key ? saidItemId(id, key) : saidAskId(id, text)), ...(verb && { act: { verb, via } as Act }), ...(moveUrl && { moveUrl }), ...(direct && { direct: { url: direct, label: 'PR' } }), ...(page && { url: page }), ...(key && { key }), ...(builder && { chip: { name: builder } }), since: Number(url.searchParams.get('since') ?? (m ? Date.parse(m.at) : 10)), ...(decision && { decision }) })
        emit({ type: 'board' })
        return Response.json({})
      }
      // A status left after a reply, and an answer that was never sent.
      if (route === 'POST /_fake/words') {
        // The status last: anything a session says after it replaces it.
        say('web-otter', { ...message({ who: 'session' }, 'Never sent: the answer itself.'), unsent: true })
        say('web-otter', { ...message({ who: 'session' }, 'Left a status after the reply.'), latest: true })
        return Response.json({})
      }
      // A stretch under way in pixel's chat, where Interrupt shows.
      if (route === 'POST /_fake/running') {
        work.set('web-pixel', [{ id: 'r1', from: new Date(Date.now() - 180_000).toISOString(), to: new Date().toISOString(), ms: 180_000, did: ['Read 6 files'], more: 3, running: true, now: 'Ran the relaunch test 50 times' }])
        chats.set('web-pixel', [message({ who: 'operator' }, 'Can you check the board tests too?')])
        emit({ type: 'reread', thread: 'web-pixel' })
        return Response.json({})
      }
      // A message with everything the chat draws.
      if (route === 'POST /_fake/rich') {
        say(thread, message({ who: 'session' }, [
          '## The relaunch test is fixed', '', 'It read the real clock. `pixel` saw the same in the board tests, and #212 carries the fix.', '',
          '### What changed', '', '- The test takes a fake clock', '  - no more `sleep(2)`', '  - the timeout is named', '- Nothing in the daemon moved', '',
          '```ts', 'const clock = fakeClock(0)', 'await relaunch({ clock })', 'expect(clock.now()).toBe(5_000)', '```', '',
          '| Run | Passed | Failed | Took |', '|---|---|---|---|', '| before | 46 | 4 | 212 s |', '| after | 50 | 0 | 61 s |', '',
          '> A spec that passes by luck is worse than no spec.', '', 'Say the word and I merge https://github.com/o/r/pull/212.',
        ].join('\n')))
        return Response.json({})
      }
      if (route === 'POST /_fake/idle') {
        sessions.push(session('quince', '🍐', 'Rest', 'idle'))
        threads.set('quince', 'web-quince')
        emit({ type: 'board' })
        return Response.json({})
      }
      // A guest in pixel's chat, listed before pixel; and a running session idle too long to have a row.
      if (route === 'POST /_fake/guest') {
        sessions.unshift(session('wasp', '🐝', 'Visit', 'working'))
        threads.set('wasp', 'web-pixel')
        threads.set('quiet', 'web-quiet')
        // And a guest of the row-less one, with a question and no row of its own.
        threads.set('moth', 'web-quiet')
        asked.push({ session: { sessionId: 'moth', name: 'moth', url: '' }, text: 'May I?', since: 10 })
        emit({ type: 'board' })
        return Response.json({})
      }
      // A full 80-column screen, taller than the panel, with its prompt at the bottom.
      if (route === 'POST /_fake/tall') { screens.set(thread, { text: [...Array.from({ length: 60 }, (_, i) => `line ${i}`), '─'.repeat(80), '> the prompt' + '\n'.repeat(5)].join('\n'), memory: 42 }); return Response.json({}) }
      if (route === 'POST /_fake/plain') { screens.delete(thread); sessionOf.delete(thread); return Response.json({}) }
      // A hand off: a new session in the same chat.
      if (route === 'POST /_fake/handoff') { screens.set(thread, { text: 'a fresh session', memory: 3 }); sessionOf.set(thread, `fresh-${thread}`); emit({ type: 'board' }); return Response.json({}) }
      // A critic joins the chat, held at a prompt with `held`, the chat's own screen failing with `unread`, the critic the only terminal listed with `alone`; with `gone` it leaves.
      if (route === 'POST /_fake/critic') { if (url.searchParams.has('gone')) guests.delete(thread); else guests.set(thread, { held: url.searchParams.has('held'), unread: url.searchParams.has('unread'), alone: url.searchParams.has('alone') }); return Response.json({}) }
      // The terminal can't be read for now: slow, or its machine down.
      if (route === 'POST /_fake/busy') { busy = !busy; return Response.json({}) }
      if (route === 'POST /_fake/hold') { holdNext = true; return Response.json({}) }
      if (route === 'POST /_fake/let') { held?.(); held = undefined; return Response.json({}) }
      // The first session renamed, and the board pushed with the event, as hydra does.
      if (route === 'POST /_fake/pushboard') { sessions[0]!.description = url.searchParams.get('text')!; emit({ type: 'board', data: boardNow() }); return Response.json({}) }
      if (route === 'POST /_fake/voice') {
        voiceOn = !url.searchParams.has('off')
        if (url.searchParams.has('text')) transcribeText = url.searchParams.get('text')!
        transcribeErr = url.searchParams.has('error') ? { status: Number(url.searchParams.get('status') ?? 502), error: url.searchParams.get('error')! } : undefined
        emit({ type: 'board' })
        return Response.json({})
      }
      if (route === 'POST /_fake/hold-transcribe') { transcribeGate ??= Promise.withResolvers(); return Response.json({}) }
      if (route === 'POST /_fake/release-transcribe') { transcribeGate?.resolve(); transcribeGate = undefined; return Response.json({}) }
      if (route === 'POST /api/mermaid') return mermaidRoute(req)
      if (route === 'POST /api/transcribe') {
        const bytes = (await req.arrayBuffer()).byteLength
        transcriptions.push({ type: url.searchParams.get('type') ?? '', behind: url.searchParams.has('behind'), hints: url.searchParams.get('hints'), bytes })
        if (transcribeGate) await transcribeGate.promise
        return transcribeErr ? Response.json({ error: transcribeErr.error }, { status: transcribeErr.status }) : Response.json({ text: transcribeText })
      }
      if (route === 'POST /_fake/groups') {
        if (url.searchParams.has('off')) { groups = undefined; for (const s of sessions) delete s.group; const at = sessions.findIndex(s => s.name === 'notes'); if (at >= 0) sessions.splice(at, 1) }
        else {
          demo = url.searchParams.has('demo')
          if (demo) sessions.splice(0, sessions.length, ...demoSessions())
          else if (!sessions.some(s => s.name === 'notes')) sessions.push(session('notes', '📝', 'Draft the release notes', 'idle'))
          for (const s of flat(sessions)) threads.set(s.sessionId, `web-${s.name}`)
          group()
        }
        emit({ type: 'board' })
        return Response.json({})
      }
      const moved = /^\/api\/chats\/web-([^/]+)\/group$/.exec(url.pathname)
      if (moved) {
        const to = (await req.json() as { group: string | null }).group
        const s = sessions.find(s => s.name === moved[1])!
        if (to === null) delete s.group; else s.group = to
        emit({ type: 'board' })
        return Response.json({})
      }
      // A board of one session.
      if (route === 'POST /_fake/one') { sessions.splice(0, sessions.length, session('otter', '🦦', 'Fix the flaky relaunch test', 'working')); emit({ type: 'board' }); return Response.json({}) }
      if (route === 'POST /_fake/board') { emit({ type: 'board' }); return Response.json({}) }
      if (route === 'POST /api/quiet') {
        const change = await req.json() as QuietRequest
        if (change.kind !== 'done') quiet = quietAfter(quiet, change, Date.now())
        else {
          // The answers of dismissAsks (app/web-quiet.ts), from what the fake holds.
          const asks = new Map(asksNow().map(a => [a.askId, a])), ids = new Set(change.targets.map(t => t.askId))
          const no = (error: string) => Response.json({ error }, { status: 409 }), changed = 'It changed since you looked', notDone = 'This item cannot be cleared with Done'
          const asksInWords = (s: BoardSession) => [...asks.values()].some(a => a.sessionId === s.sessionId && (a.kind === 'said' || a.kind === 'item'))
          for (const { askId, rev } of change.targets) {
            const ask = asks.get(askId)
            if (isAttentionAsk(askId)) {
              const s = flat(sessions).find(s => troubleAskId(s.sessionId, 'attention') === askId)
              if (s && (s.holds || s.status.state === 'needs_you') && (ask?.rev !== rev || asksInWords(s))) return no(changed)
            } else if (!ask && isSaidAsk(askId)) {
              const lines = saidLinePrefix(askId)
              if (lines && [...asks.keys()].some(id => id.startsWith(lines))) return no(changed)
            } else if (!ask?.canDone) return no(notDone)
            else if (ask.rev !== rev) return no(changed)
          }
          const cleared = new Set([...ids].map(id => asks.get(id)?.sessionId))
          for (let i = asked.length; i--;) if (ids.has(asked[i]!.askId!)) asked.splice(i, 1)
          for (const s of flat(sessions)) {
            const self = s.progress?.self, turn = self?.holder === 'you' && ids.has(saidAskId(s.sessionId, self.move))
            if (turn) s.progress = { ...s.progress!, self: { ...self, holder: 'me' } }
            // With nothing left that it asks, a card or a merge too, hydra's call ends with it.
            const asksStill = !!cards[threads.get(s.sessionId) ?? '']?.length || asksNow().some(a => a.sessionId === s.sessionId && a.kind !== 'trouble')
            if (!ids.has(troubleAskId(s.sessionId, 'attention')) && (asksStill || !cleared.has(s.sessionId))) continue
            s.holds = false
            if (s.status.state === 'needs_you') s.status = { ...s.status, state: 'idle' }
          }
          quiet = quietAfter(quiet, { kind: 'snooze', askIds: [...ids], until: 0 }, Date.now())
        }
        emit({ type: 'board' })
        return Response.json({})
      }
      // `POST /_fake/reword?key=&text=` says an item in other words.
      if (route === 'POST /_fake/reword') { const it = asked.find(a => a.key === url.searchParams.get('key'))!, card = Object.values(cards).flat().find(c => c.id === it.decision); it.text = url.searchParams.get('text')!; if (card) card.question = it.text; if (!url.searchParams.has('untold')) emit({ type: 'board' }); return Response.json({}) }
      if (route === 'POST /_fake/card') {
        cards[thread] = [{ id: `c${++asks}`, question: 'Merge today or wait until Monday?', options: [{ choice: 'a', label: 'Merge today', pick: true }, { choice: 'b', label: 'Wait until Monday' }] }]
        emit({ type: 'board' })
        return Response.json({})
      }
      // `POST /_fake/github-down` turns GitHub's answering off, or back on.
      if (route === 'POST /_fake/github-down') { githubDown = !githubDown; return Response.json({}) }
      // `POST /_fake/push` puts commits on that PR after it was asked about.
      if (route === 'POST /_fake/push') { pushed = true; return Response.json({}) }
      // `POST /_fake/merge` puts a PR to merge on otter.
      if (route === 'POST /_fake/merge') { mergeAsked = true; emit({ type: 'board' }); return Response.json({}) }
      if (/^\/api\/chats\/web-otter\/merge$/.test(url.pathname)) return Response.json({ merges: [githubDown ? { askId: MERGE_ASK, url: relaunch, error: 'GitHub answered 502' } : { ...(pushed && { asked: 'b'.repeat(40) }), at: Date.now() - 4 * 60_000, askId: MERGE_ASK, url: relaunch, repo: 'o/r', number: 212, title: 'Fix the relaunch test', sha: 'a'.repeat(40), base: 'sf/first-part', mainBranch: 'main', state: 'OPEN', draft: false, conflict: false, failed: false, open: 2, additions: 41, deletions: 12, files: 3, about: '## Why\nThe test waited on a **real** clock. It now waits on `fakeClock`.\n\n- No change to what the app does\n- [The CI run](https://example.com/run) that failed\n\n![shot](https://example.com/x.png) <img src=x>', checks: [{ name: 'unit tests', state: 'passed' }, { name: 'typecheck', state: 'passed' }, { name: 'browser', state: 'running' }] }] })
      const tapped = /^\/api\/chats\/([^/]+)\/act$/.exec(url.pathname)
      if (tapped) {
        const { key, act } = await req.json() as { key: string; act: { choice: string; id?: string } }
        acts.push(`${key} ${act.choice}`)
        if (failNext) { failNext = false; return Response.json({ error: 'the session is still ending' }, { status: 409 }) }
        // Taken, and the answer lost on the way back.
        if (loseNext) { loseNext = false; return new Response('gateway timeout', { status: 504 }) }
        const left = cards[tapped[1]!]?.filter(c => c.id !== act.id)
        if (left?.length) cards[tapped[1]!] = left; else delete cards[tapped[1]!]
        for (let i = asked.length; i--;) if (act.id && asked[i]!.decision === act.id) asked.splice(i, 1)
        emit({ type: 'board' })
        return Response.json({})
      }
      if (route === 'POST /_fake/fail') { failNext = true; return Response.json({}) }
      if (route === 'POST /_fake/lose') { loseNext = true; return Response.json({}) }
      if (route === 'POST /_fake/toolong') { tooLong = true; return Response.json({}) }
      // A session's messages that name known fixtures open in Preview; `gone.ts` stays plain words.
      if (url.pathname.endsWith('/cited')) return Response.json({ open: Object.fromEntries((chats.get(url.pathname.split('/')[3]!) ?? []).flatMap(m => { const found = citedIn(m.text).filter(c => c.path in CITED_FIXTURES).map(c => c.span); return found.length ? [[m.id, found]] : [] })) })
      if (url.pathname.includes('/cited/')) {
        const [, , , thr, , mid, idx] = url.pathname.split('/')
        const msg = (chats.get(thr!) ?? []).find(m => m.id === decodeURIComponent(mid!))
        const cite = msg && citedIn(msg.text)[Number(idx)]
        const fix = cite && CITED_FIXTURES[cite.path]
        return fix ? Response.json({ ...fix, ...(cite.line !== undefined && { line: cite.line }) }) : Response.json({ error: 'that message names no such file' }, { status: 409 })
      }
      if (route === 'POST /_fake/reply') { say(thread, message({ who: 'session' }, url.searchParams.get('text') ?? 'A reply that arrives while you read.')); return Response.json({}) }
      if (route === 'POST /_fake/evil') { say(thread, message({ who: 'session' }, '<img src=x onerror="document.title=\'pwned\'"> <script>document.title="pwned"</script> [click me](javascript:document.title="pwned") ![remote](https://example.com/x.png)')); return Response.json({}) }
      if (route === 'POST /_fake/reread') { chats.get(thread)!.push(message({ who: 'session' }, 'Only the log had this.')); emit({ type: 'reread', thread }); return Response.json({}) }
      if (route === 'POST /_fake/wait') {
        const inMs = url.searchParams.get('in')
        if (inMs === null) waits.delete(thread)
        else waits.set(thread, { at: Date.now() + Number(inMs), why: url.searchParams.get('why') ?? '' })
        emit({ type: 'reread', thread })
        return Response.json({})
      }
      // Said on the stream and in no log, then word that the chat has more, unless `alone`.
      if (route === 'POST /_fake/unkept') { emit({ type: 'message', thread, message: message({ who: 'session' }, 'No log has this.') }); if (!url.searchParams.has('alone')) emit({ type: 'reread', thread }); return Response.json({}) }
      if (route === 'POST /_fake/drop') {
        downUntil = Date.now() + 1500
        for (const s of streams) s.close()
        streams.clear()
        say(thread, message({ who: 'session' }, 'Sent while you were disconnected.'))
        return Response.json({})
      }
      if (Date.now() < downUntil) return new Response('down', { status: 503 })
      if (route === 'GET /api/board' && boardDelayMs) { const wait = boardDelayMs; boardDelayMs = 0; await Bun.sleep(wait) }
      if (route === 'GET /api/board' && broken) return Response.json({ of: 'another version' })
      if (route === 'GET /api/board') return Response.json(boardNow())
      const fix = /^\/api\/sessions\/([^/]+)\/fix$/.exec(url.pathname)
      if (fix) {
        const { shown } = await req.json() as FixRequest
        fixed.push(`${fix[1]} ${shown}`)
        // As hydra does, answers only once the session has started.
        await Bun.sleep(600)
        if (failNext) { failNext = false; return Response.json({ error: 'it moved on before the restart' }, { status: 409 }) }
        const main = asked.findIndex(a => a.session.sessionId === 'main')
        if (fix[1] === 'main' && main >= 0) { asked.splice(main, 1); emit({ type: 'board' }) }
        return Response.json({})
      }
      if (route === 'GET /api/settings') return Response.json({ computers: [{ name: 'Mac mini', address: 'https://mini.tail1234.ts.net' }], restartNeeded: true, ...(unlooked ? {} : { look: { name: 'hydra', ...icon } }), here: 'https://studio.tail1234.ts.net', devices: ['100.101.102.103'], login: 'sam@example.com', model: { now: 'sonnet', choices: [{ engine: 'Claude', models: ['opus', 'sonnet', 'haiku'] }, { engine: 'Codex', models: ['sol'] }, { engine: 'omp', models: ['omp-sonnet'] }, { engine: 'Antigravity', models: ['neon'] }] }, version: '1a2b3c4d', since: 1_767_225_600_000, watched: true } satisfies SettingsResponse)
      if (route === 'POST /api/settings/look') {
        const asked = await req.json() as { icon?: string | { builtIn: BuiltInIcon } | null }
        looks.push(asked)
        if (asked.icon !== undefined) icon = typeof asked.icon === 'string' ? { iconVersion: '1', builtIn: null } : { iconVersion: (asked.icon?.builtIn ?? DEFAULT_ICON) === DEFAULT_ICON ? '' : '1', builtIn: asked.icon?.builtIn ?? DEFAULT_ICON }
        return Response.json({})
      }
      if (route.startsWith('POST /api/settings/')) return route.endsWith('restart') ? Response.json({ error: 'a review is running' }, { status: 409 }) : Response.json({})
      if (route === 'GET /api/fleet') return Response.json(fleet())
      if (route === 'GET /api/since') return Response.json({ changes: demo ? [] : [{ kind: 'session', name: 'otter', thread: 'web-otter', text: 'Needs you: Merge PR 212?', at: Date.now() - 8 * 60_000 }, { kind: 'pr', name: '#1452', text: 'merged: Web: page long chats with tail loads', at: Date.now() - 5 * 60_000, url: 'https://github.com/o/r/pull/1452' }, { kind: 'session', name: 'pixel', thread: 'web-pixel', text: 'Checks passed, ready for review', at: Date.now() - 2 * 60_000 }], more: 0 })
      if (route === 'GET /api/decisions') return Response.json({
        calls: [
          { id: '1', thread: 'web-pixel', session: 'pixel', emoji: '🟪', question: 'Group the board by turn or by age?', answer: 'By turn', at: new Date(Date.now() - HOUR / 3).toISOString(), hit: true },
          { id: '2', thread: 'web-otter', session: 'otter', emoji: '🦦', question: 'Slow the test down, or give it a fake clock?', answer: 'Fake clock. A slow test only hides it, and the next busy machine fails it again.', at: new Date(Date.now() - 2 * HOUR).toISOString() },
          { id: '3', thread: 'web-cedar', session: 'cedar', emoji: '🌲', question: 'Merge the docs with a broken link?', answer: 'No, fix it first', at: new Date(Date.now() - 30 * HOUR).toISOString(), hit: false },
        ],
        rules: [{ text: 'Fix the cause of a flaky test. Never slow it down.', file: 'CLAUDE.md', uses: 3 }],
      })
      if (route === 'GET /api/ended') {
        const sessions = [{ name: 'cedar', emoji: '🌲', description: 'Refresh the setup docs', thread: 'web-cedar', endedAt: '2026-01-01T00:00:00.000Z' }]
        const q = url.searchParams.get('q')!.toLowerCase()
        // A slow search, and a failed one.
        if (q.startsWith('setup d') || q === 'slow') await Bun.sleep(700)
        if (q === 'broken') return Response.json({ error: 'the history could not be read' }, { status: 500 })
        return Response.json({ sessions: sessions.filter(s => `${s.name} ${s.description}`.toLowerCase().includes(q)) })
      }
      if (route === 'GET /api/events') {
        let stream: ReadableStreamDefaultController<string>
        return new Response(new ReadableStream<string>({ start(c) { stream = c; streams.add(c); c.enqueue(': connected\n\n') }, cancel() { streams.delete(stream) } }), { headers: { 'content-type': 'text/event-stream' } })
      }
      if (route === 'POST /api/sessions') {
        const { topic, key, files = [] } = await req.json() as SpawnRequest
        keys.push(key)
        const before = started.get(key)
        if (before) return Response.json({ threadId: before })
        if (topic.includes('fail')) return Response.json({ error: 'no session could be started (invented failure)' }, { status: 422 })
        const s = session(`finch${sessions.length}`, '🐤', topic, 'working')
        sessions.push(s)
        threads.set(s.sessionId, `web-${s.name}`)
        started.set(key, `web-${s.name}`)
        if (files.length) say(`web-${s.name}`, { ...message({ who: 'operator' }, topic), files: files.map(id => uploads.get(id)!.name) })
        emit({ type: 'board' })
        if (loseNext) { loseNext = false; return new Response('gateway timeout', { status: 504 }) }
        return Response.json({ threadId: `web-${s.name}` })
      }
      const keysAt = /^\/api\/chats\/([^/]+)\/keys$/.exec(url.pathname)
      if (keysAt) {
        const body = await req.json() as KeysRequest
        mostTyping = Math.max(mostTyping, ++typing)
        await Bun.sleep(150)
        typing--
        if (failNext) { failNext = false; return Response.json({ error: 'the session is paused, so nothing was typed' }, { status: 409 }) }
        if (unsure) { unsure = false; return Response.json({ error: 'no answer from the terminal: the keys may or may not have gone in' }, { status: 409 }) }
        typedKeys.push({ thread: keysAt[1]!, ...body })
        return Response.json({})
      }
      if (route === 'POST /_fake/turnover') { turnOver = !turnOver; return Response.json({}) }
      if (route === 'POST /_fake/unsure') { unsure = true; return Response.json({}) }
      if (/^\/api\/chats\/[^/]+\/interrupt$/.test(url.pathname)) return Response.json({})
      const panel = /^\/api\/chats\/([^/]+)\/(panel|screen)$/.exec(url.pathname)
      if (panel) {
        const [, thread, what] = panel as unknown as [string, string, string]
        reads.push(url.pathname)
        if (what === 'screen' && holdNext) { holdNext = false; await new Promise<void>(done => { held = done }) }
        if (thread === 'web-cedar') return Response.json({ error: 'no running session' }, { status: 404 })
        if (busy) return Response.json({ error: 'the other machine is down' }, { status: 503 })
        if (what === 'panel') await Bun.sleep(panelDelayMs)
        if (what === 'screen') {
          const owner = sessionOf.get(thread) ?? `s-${thread}`, critic = guests.get(thread), picked = url.searchParams.get('session')
          const terminals = critic && [
            { id: owner, name: thread.slice(4), emoji: '🦦', role: 'owner' },
            { id: `g-${thread}`, name: 'quartz', emoji: '🐺', role: 'guest', ...(critic.held && { blocked: true }) },
          ]
          if (picked === null && critic?.unread) return Response.json({ error: 'the terminal could not be read: tmux is busy', terminals: critic.alone ? terminals!.slice(1) : terminals }, { status: 503 })
          if (picked === null || picked === owner) return Response.json({ text: running(thread).text, session: owner, terminals })
          if (!critic || picked !== `g-${thread}`) return Response.json({ error: 'no running session' }, { status: 404 })
          return Response.json({ text: '\x1b[1mBash command\x1b[0m\n\n  bun run test\n\nDo you want to proceed?\n❯ 1. Yes\n  2. No, and tell the critic what to do (esc)', session: picked, terminals })
        }
        return Response.json({ startedAt: Date.now() - 3 * 3_600_000, ...(thread === 'web-otter' && { model: 'sonnet' }), memory: running(thread).memory, ...stepsIn(thread), links: thread === 'web-otter'
          ? [{ title: 'Fix the relaunch test', url: relaunch, repo: 'r', state: 'checks passed' }, { title: 'Notes', url: 'javascript:alert(1)' }]
          : [], ...(thread === 'web-pixel' && {
          tickets: [{ key: 'ENG-7', title: 'Stop the relaunch test from flaking on slow machines', url: 'https://linear.app/acme/issue/ENG-7/x', status: 'In Progress', at: Date.now() - 20 * 60_000 }],
          threads: [{ place: 'slack:#help', url: 'https://acme.slack.com/archives/C1/p1700000000000100', people: ['Ada', 'Grace'], who: 'Grace', text: 'Can it wait until the release is out? We would rather not change the clock this week.', at: Date.now() - 5 * 60_000 }],
        }) })
      }
      // A stretch of work after the first message; each call adds a step, and `running` keeps it going.
      if (route === 'POST /_fake/hold-chat') { gate = Promise.withResolvers(); return Response.json({}) }
      if (route === 'POST /_fake/release-chat') { gate?.resolve(); gate = undefined; return Response.json({}) }
      if (route === 'POST /_fake/work') {
        const was = work.get(thread)?.[0]?.did ?? []
        const at = chats.get(thread)?.[0]?.at ?? new Date().toISOString()
        const running = url.searchParams.has('running')
        work.set(thread, [{ id: url.searchParams.get('as') ?? 'w1', from: at, to: running ? new Date().toISOString() : at, ms: 95 * 60_000, did: [...was, `Read ${was.length + 1} <b>files</b>`], more: 3, ...(running && { running }) }])
        emit({ type: 'reread', thread })
        return Response.json({})
      }
      const upload = /^\/api\/chats\/[^/]+\/files$/.test(url.pathname)
      if (upload) { const id = `up${++n}`; await Bun.sleep(200); uploads.set(id, { name: url.searchParams.get('name')!, data: await req.blob() }); return Response.json({ id }) }
      const file = /^\/api\/chats\/([^/]+)\/files\/([^/]+)\/(\d+)$/.exec(url.pathname)
      if (file) {
        const path = chats.get(file[1]!)?.find(m => m.id === file[2])?.files[Number(file[3])] ?? ''
        const data = path === 'gone.png' ? undefined : (path.endsWith('.png') ? undefined : made.get(file[2]!)) ?? [...uploads.values()].find(u => u.name === path)?.data ?? Bun.file(iconFile('/icon.png')!)
        return data ? new Response(data) : new Response('no such file', { status: 404 })
      }
      if (req.method === 'POST' && url.pathname.endsWith('/fork')) { forks.push((await req.json() as { message: string }).message); await Bun.sleep(400); return Response.json({ threadId: 'web-pixel' }) }
      const chat = /^\/api\/chats\/([^/]+)(\/messages)?$/.exec(url.pathname)
      if (chat && !chat[2]) reads.push(url.pathname)
      if (chat && !chat[2]) await gate?.promise
      if (chat && !chat[2]) {
        const wait = waits.get(chat[1]!)
        const full = { activity: work.get(chat[1]!) ?? [], ...(chat[1] === 'web-pixel' && !turnOver && { working: 'pixel' }), ...(wait && { wait }), messages: chats.get(chat[1]!) ?? [], ...(chat[1] === 'web-cedar' && { ended: true as const }), notices: chat[1] === 'web-otter' ? [{ id: 'n1', at: '2026-01-01T00:00:00.500Z', text: '**otter** was handed off to a fresh session' }] : [] }
        const before = url.searchParams.get('before')
        if (before !== null) {
          const page = pageChatBefore(full, before, url.searchParams.get('limit'))
          return page ? Response.json(page) : Response.json({ error: 'message not found' }, { status: 410 })
        }
        const out = sliceChat(full, url.searchParams)
        return out ? Response.json(out) : new Response(null, { status: 304 })
      }
      if (chat) {
        const { key, text: typed, files = [], session, asks, about, after } = await req.json() as PostRequest
        writtenTo.push({ session, asks, about, ...(after && { after }) })
        keys.push(key)
        const text = about ? answerTo(about, typed) : typed
        posts.push({ thread: chat[1]!, text })
        await Bun.sleep(300)
        if (tooLong) { tooLong = false; return new Response(null, { status: 413 }) }
        if (failNext) { failNext = false; return Response.json({ error: 'the session could not be reached' }, { status: 409 }) }
        let id = sent.get(key)
        if (!id) { const m = { ...message({ who: 'operator' }, text), files: files.map(f => uploads.get(f)!.name) }; id = m.id; sent.set(key, id); say(chat[1]!, m, key) }
        // Taken, and the answer lost on the way back.
        if (loseNext) { loseNext = false; return new Response('gateway timeout', { status: 504 }) }
        return Response.json({ id })
      }
      return new Response('no such path', { status: 404 })
  }
  /** What the board's lines ask, as the server's own list has it: an item on the operator, or hydra's call for a session that says nothing. */
  const asksNow = (): ProjectedAsk[] => {
    const at = (sessionId: string, askId: string, text: string, askedAt: number) => ({ askId, rev: Bun.hash.crc32(text), text, askedAt, threadId: threads.get(sessionId)!, sessionId, canDone: true, canSnooze: true, ...(askedIn[askId] && { contextMsgId: askedIn[askId] }) })
    return [
      ...flat(sessions).flatMap((s): ProjectedAsk[] => {
        const self = s.progress?.self
        if (self?.holder !== 'you') return s.holds || s.status.state === 'needs_you' ? [{ ...at(s.sessionId, troubleAskId(s.sessionId, 'attention'), 'Needs you', 0), kind: 'trouble', troubleKind: 'attention', canSnooze: false }] : []
        return [{ ...at(s.sessionId, saidAskId(s.sessionId, self.move), self.move, 0), kind: 'said' }]
      }),
      ...asked.filter(a => !a.state).map((a): ProjectedAsk => ({ ...at(a.session.sessionId, a.askId!, a.text, a.since), ...(a.decision ? { kind: 'choice' } : { kind: 'said' }), canDone: !a.decision && !a.chip })),
    ].filter(a => !mergeAsked || a.askId !== MERGE_ASK).concat(mergeAsked ? [{ ...at('otter', MERGE_ASK, 'Merge PR 212?', 0), kind: 'item', key: 'PR 212', normKey: 'pr 212', ask: 'merge', prUrl: relaunch, pushedSince: pushed, canDone: false }] : [])
  }
  /** What GET /api/board answers. */
  const boardNow = () => ({ ...(voiceOn && { voice: true as const }), asks: asksNow(), board: board(), cards, quiet, threads: Object.fromEntries(threads), mainThread: 'web-main', starting: [], crashed: [...(demo ? [] : ['birch']), ...(asked.some(a => a.session.sessionId === 'main') ? ['main'] : [])], own: [...threads.keys()].filter(id => id !== 'maple' && id !== 'wasp' && id !== 'moth') })
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port,
    // As the real door does (app/web-door.ts), but by origin alone.
    async fetch(req, server) {
      const page = pages().find(p => p === req.headers.get('origin'))
      if (asleep) await asleep
      if (/\/api\/(here|events)/.test(req.url)) front = !req.url.endsWith('?behind')
      const res = refuses && !req.url.includes('/_fake/') ? Response.json({ error: 'this device is not on the list', off: true }, { status: 403 })
        : page && req.method === 'OPTIONS' ? new Response(null, { status: 204, headers: { 'access-control-allow-headers': 'content-type' } }) : await answer(req, server)
      if (page) res.headers.set('access-control-allow-origin', page)
      return res
    },
  })
  return { later: () => quiet.snoozedUntil, cards: () => cards, transcriptions, strays, looks, unlooked: (on = true) => { unlooked = on }, wears: (now: typeof icon) => { icon = now }, forks, acts, posts, writtenTo, subscribed, broken: (on = true) => { broken = on }, front: () => front, screenHeld: () => held !== undefined, sleep: () => { asleep = new Promise(done => { wake = () => { asleep = undefined; done() } }) }, wake: () => wake(), url: `http://127.0.0.1:${server.port}`, keys, fixed, reads, typedKeys, mostTyping: () => mostTyping, listeners: () => streams.size, stop: () => { transcribeGate?.resolve(); transcribeGate = undefined; server.stop(true) } }
}

if (import.meta.main) console.log(`fake hydra on ${(await startFake(Number(process.env.FAKE_PORT ?? 7641))).url}`)
