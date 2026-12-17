/** Boards the Home tab is built from; slack-home.golden.json is what the Slack renderer makes of each. */
const thread = (i: number) => `https://acme.slack.com/archives/D1/p178650300000${100 + i}?thread_ts=1786502966.648539&cid=D1`
const pr = (n: number) => `https://github.com/o/r/pull/${n}`

export const NOW = 1_786_503_000_000

const MIN = 60_000
const HOUR = 60 * MIN

const row = (i: number, over: Record<string, unknown> = {}) => ({
  name: `s${i}name`, sessionId: `s${i}`, emoji: '🦬', desc: `consolidate home links ${i}`, lastActive: 120_000 - 5 * MIN - i * MIN,
  status: (['needs_you', 'working', 'idle', 'disconnected', 'login_required', 'plan_mode'] as const)[i % 6],
  actionable: i % 2 === 0, url: thread(i), oauthUrl: null, watches: [], contextLinks: [], artifacts: [],
  sessionType: 'thread_owner', openLines: true, now: 120_000, ...over,
})
const recent = (i: number, over: Record<string, unknown> = {}) => ({ name: `old${i}`, desc: `a finished review & <more>`, duration: '41m', url: thread(50 + i), ...over })

export const CASES: { name: string; sessions: ReturnType<typeof row>[]; recent: ReturnType<typeof recent>[]; opts?: { title?: string; first?: string } }[] = [
  { name: 'empty', sessions: [], recent: [] },
  { name: 'one plain row', sessions: [row(0)], recent: [] },
  { name: 'every status, parents, no url, unescaped text', sessions: [
    row(0, { parent: { name: 'lead', url: thread(9) } }),
    row(1, { parent: { name: 'gone', url: '' }, desc: 'fix <b> & *bold* ~strike~ `code`' }),
    row(2, { url: '' }),
    row(3), row(4, { oauthUrl: 'https://claude.com/oauth' }), row(5),
  ], recent: [recent(0), recent(1, { url: '' }), recent(2, { name: 'a*b<c>' })] },
  { name: 'links: watches, artifacts, context links, deduped and capped', sessions: [
    row(0, {
      watches: [
        { prUrl: pr(12), prNumber: 12, title: 'Fix the board', lastCheckStatus: 'success' },
        { prUrl: pr(13), prNumber: 13, lastCheckStatus: 'unknown' },
      ],
      artifacts: [pr(12), 'https://claude.ai/public/artifacts/abc', 'https://arti.internal.angellist.com/s/plan', pr(14)],
      contextLinks: ['slack:channel:C0ABC123:general', 'https://linear.app/x/issue/BANK-1'],
    }),
    row(1, { contextLinks: ['https://acme.slack.com/archives/C1/p1', 'https://example.com/doc'], artifacts: ['https://example.com/x'] }),
  ], recent: [] },
  { name: 'progress: clipped, escaped, PRs linked, CI line, age', sessions: [
    row(0, {
      progress: { inFlight: `fixing <b> *now* in #12 and o/r#13 ${'y'.repeat(150)}`, next: 'merge r#14 after #99', needsYou: ['a name', 'a & b'], at: 0 },
      watches: [{ prUrl: pr(12), prNumber: 12, lastCheckStatus: 'failure' }, { prUrl: pr(13), prNumber: 13, lastCheckStatus: 'pending' }],
      artifacts: [pr(14)], contextLinks: ['https://example.com/doc'],
    }),
    row(1, { progress: { inFlight: 'only this', next: '', needsYou: [], at: 119_000 } }),
  ], recent: [recent(0)] },
  { name: 'progress past one context element', sessions: [
    row(0, {
      progress: { inFlight: '&#1 '.repeat(35), next: '&#1 '.repeat(35), needsYou: Array(5).fill('&#1 '.repeat(35)), at: 0 }, now: 0,
      watches: Array.from({ length: 20 }, (_, i) => ({ prUrl: pr(i + 1), prNumber: i + 1, lastCheckStatus: 'success' })),
    }),
  ], recent: [] },
  { name: 'progress with an overview: on you, on me, on others, links, still the fields beneath; the scoped board draws it in full', sessions: [
    row(0, {
      progress: {
        inFlight: 'sweeping the open cases', next: 'check #12 after the deploy', needsYou: ['approve the refund', 'BANK-1 needs a signature'], at: 1_786_502_000_000,
        overview: { at: 1_786_502_000_000, lead: 'BANK-1 first <urgent> & *now*', items: [
          { key: 'BANK-1', url: 'https://linear.app/x/issue/BANK-1?a=1&b=2', move: 'approve the refund', holder: 'you', since: 1_786_400_000_000 },
          { key: 'BANK-2', url: 'https://linear.app/x/issue/BANK-2', move: 'reconcile the ledger', holder: 'me', since: 1_786_450_000_000, links: [thread(7), pr(12)] },
          { key: 'BANK-3', move: 'waiting for the bank | no link', holder: { external: 'Acme <bank>' }, seen: 1_786_450_000_000 },
        ] },
      },
      watches: [{ prUrl: pr(12), prNumber: 12, lastCheckStatus: 'success' }],
    }),
  ], recent: [], opts: { title: "s0name's board", first: 's0' } },
  { name: 'an overview item that has waited: nothing under a day, then a plain "⚠ 2d"; links last, on the item\'s line; the scoped board has no header line for its own session', sessions: [
    row(0, {
      progress: {
        inFlight: 'x', next: 'y', needsYou: [], at: 1_786_502_000_000,
        overview: { at: 1_786_502_000_000, items: [
          { key: 'BANK-1', url: 'https://linear.app/x/issue/BANK-1', move: 'merge the fix', holder: 'you', since: 120_000 - 23 * HOUR - 59 * MIN, seen: 0, links: [pr(12), thread(7)] },
          { key: 'BANK-2', url: 'https://linear.app/x/issue/BANK-2', move: 'merge the other fix', holder: 'you', since: 120_000 - 24 * HOUR, seen: 0, links: [pr(13)] },
          { key: 'BANK-3', move: 'cancel the wire', holder: 'you', since: 120_000 - 3 * 24 * HOUR - 5 * HOUR, seen: 0 },
        ] },
      }, now: 120_000,
    }),
    row(1, { parent: { name: 's0name', url: thread(0) } }),
  ], recent: [], opts: { title: "s0name's board", first: 's0' } },
  { name: 'the same overview in a list of sessions: the headline and On you only', sessions: [
    row(0, {
      progress: {
        inFlight: 'sweeping', next: 'n', needsYou: [], at: 1_786_502_000_000,
        overview: { at: 1_786_502_000_000, lead: 'ignored here', items: [
          { key: 'BANK-1', move: 'approve the refund', holder: 'you', since: 1_786_450_000_000, links: [thread(7)] },
          { key: 'BANK-2', move: 'reconcile the ledger', holder: 'me', seen: 1_786_450_000_000 },
        ] },
      },
    }),
    row(1, { progress: { inFlight: 'a', next: 'b', needsYou: ['pick one'], at: 1_786_501_000_000 } }),
  ], recent: [] },
  { name: 'an overview past one context element: items cut from the last groups, counted', sessions: [
    row(0, {
      progress: {
        inFlight: 'x', next: 'y', needsYou: [], at: 1_786_502_000_000,
        overview: { at: 1_786_502_000_000, items: Array.from({ length: 24 }, (_, i) => ({ key: `C-${i}`, url: `https://linear.app/x/issue/C-${i}`, move: `case ${i} ${'word '.repeat(30).trim()}`, holder: i % 3 === 0 ? 'you' as const : i % 3 === 1 ? 'me' as const : { external: 'ops' }, since: 1_786_400_000_000 + i, links: [thread(i)] })) },
      }, now: 0,
    }),
  ], recent: [], opts: { first: 's0' } },
  { name: 'more than the tab holds', sessions: Array.from({ length: 27 }, (_, i) => row(i)), recent: Array.from({ length: 5 }, (_, i) => recent(i)) },
  { name: 'a scoped board', sessions: [row(0), row(1, { parent: { name: 's0name', url: thread(0) } })], recent: [recent(0)], opts: { title: "s0name's board" } },
  { name: 'ordered: what wants the operator, then working, then idle, each by last activity', sessions: [
    row(0, { status: 'idle', lastActive: 0 }),
    row(1, { status: 'working', lastActive: -2 * HOUR }),
    row(2, { status: 'needs_you', lastActive: -3 * HOUR }),
    row(3, { status: 'working', lastActive: 60_000 }),
    row(4, { status: 'disconnected', lastActive: -HOUR }),
    row(5, { status: 'idle', lastActive: -20 * HOUR }),
  ], recent: [] },
  { name: 'idle over a day: named on one line, not given rows', sessions: [
    row(0, { status: 'working' }),
    row(1, { status: 'idle', lastActive: -23 * HOUR }),
    ...Array.from({ length: 12 }, (_, i) => row(2 + i, { status: 'idle', lastActive: -(25 + i * 24) * HOUR, ...(i === 3 ? { url: '' } : {}) })),
    row(14, { status: 'needs_you', lastActive: -9 * 24 * HOUR }),
    row(15, { status: 'disconnected', lastActive: -9 * 24 * HOUR }),
  ], recent: [] },
  { name: 'link labels: a Linear issue by key and title words, a Slack thread by its channel, one link per issue or thread', sessions: [
    row(0, { status: 'idle', contextLinks: [
      'https://linear.app/acme/issue/BANK-12/fix-the-board-so-that-each-session-shows-where-it-stands',
      'https://linear.app/acme/issue/BANK-12/fix-the-board#comment-1',
      'https://linear.app/acme/issue/eng-7',
      'https://linear.app/acme/project/roadmap',
      'https://acme.slack.com/archives/C0NAMED/p1786503000000100',
      'https://acme.slack.com/archives/C0NAMED/p1786503000000200?thread_ts=1786503000.000100&cid=C0NAMED',
    ] }),
  ], recent: [] },
  { name: 'recent: cut at a word, no unknown duration', sessions: [], recent: [
    recent(0, { desc: 'investigate the daemon pulling stale state after a restart and fix it' }),
    recent(1, { duration: undefined }),
  ] },
]
