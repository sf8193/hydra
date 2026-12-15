/** Boards the Home tab was built from before the board model; slack-home.golden.json is what the Slack renderer made of each. */
const thread = (i: number) => `https://acme.slack.com/archives/D1/p178650300000${100 + i}?thread_ts=1786502966.648539&cid=D1`
const pr = (n: number) => `https://github.com/o/r/pull/${n}`

export const NOW = 1_786_503_000_000

const row = (i: number, over: Record<string, unknown> = {}) => ({
  name: `s${i}name`, sessionId: `s${i}`, emoji: '🦬', desc: `consolidate home links ${i}`, age: '5m',
  status: (['your_turn', 'working', 'idle', 'disconnected', 'login_required', 'plan_mode'] as const)[i % 6],
  actionable: i % 2 === 0, url: thread(i), oauthUrl: null, watches: [], contextLinks: [], artifacts: [],
  sessionType: 'thread_owner', now: 120_000, ...over,
})
const recent = (i: number, over: Record<string, unknown> = {}) => ({ name: `old${i}`, desc: `a finished review & <more>`, duration: '41m', model: 'opus-5-5', url: thread(50 + i), ...over })

export const CASES: { name: string; sessions: ReturnType<typeof row>[]; recent: ReturnType<typeof recent>[]; opts?: { title?: string } }[] = [
  { name: 'empty', sessions: [], recent: [] },
  { name: 'one plain row', sessions: [row(0)], recent: [] },
  { name: 'every status, parents, no url, unescaped text', sessions: [
    row(0, { parent: { name: 'lead', url: thread(9) } }),
    row(1, { parent: { name: 'gone', url: '' }, desc: 'fix <b> & *bold* ~strike~ `code`' }),
    row(2, { url: '' }),
    row(3), row(4, { oauthUrl: 'https://claude.com/oauth' }), row(5),
  ], recent: [recent(0), recent(1, { url: '', model: '' }), recent(2, { name: 'a*b<c>' })] },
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
  { name: 'more than the tab holds', sessions: Array.from({ length: 27 }, (_, i) => row(i)), recent: Array.from({ length: 5 }, (_, i) => recent(i)) },
  { name: 'a scoped board', sessions: [row(0), row(1, { parent: { name: 's0name', url: thread(0) } })], recent: [recent(0)], opts: { title: "s0name's board" } },
]
