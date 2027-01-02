import { describe, test, expect } from 'bun:test'
import {
  extractArtifactLinks,
  sanitizeArtifacts,
  mergeArtifacts,
  artifactLink,
  contextLink,
  boardLinks,
  type WatchLine,
} from '../../infra/artifacts.js'
import { classicLinkLine as slackLinkLine } from '../../gateways/slack-home-classic.js'

// The board's links as the Slack Home tab shows them.
const slackArtifactLine = (url: string) => slackLinkLine(artifactLink(url))
const slackContextLine = (url: string) => slackLinkLine(contextLink(url))
const slackLinkLines = (input: Parameters<typeof boardLinks>[0]) => boardLinks(input).map(slackLinkLine)

// ---------------------------------------------------------------------------
// extractArtifactLinks
// ---------------------------------------------------------------------------

describe('extractArtifactLinks', () => {
  test('extracts a GitHub PR URL', () => {
    expect(extractArtifactLinks('opened https://github.com/AngelList/treasury/pull/8210'))
      .toEqual(['https://github.com/AngelList/treasury/pull/8210'])
  })

  test('extracts a PR URL from Slack mrkdwn <url|label> (stops at pipe)', () => {
    expect(extractArtifactLinks('see <https://github.com/o/r/pull/5|my PR> now'))
      .toEqual(['https://github.com/o/r/pull/5'])
  })

  test('extracts an Arti design-doc URL, normalizing away the version', () => {
    expect(extractArtifactLinks('doc: https://arti.internal.angellist.com/s/mmf-architecture/124'))
      .toEqual(['https://arti.internal.angellist.com/s/mmf-architecture'])
  })

  test('extracts a Claude artifact URL', () => {
    expect(extractArtifactLinks('published https://claude.ai/public/artifacts/abc-123'))
      .toEqual(['https://claude.ai/public/artifacts/abc-123'])
  })

  test('normalizes scheme, strips anchors/query/markdown, dedupes variants', () => {
    // http→https, #anchor and trailing markdown * removed → all collapse to one canonical PR URL
    expect(extractArtifactLinks(
      'http://github.com/o/r/pull/5 and https://github.com/o/r/pull/5#discussion_r99 and **https://github.com/o/r/pull/5**',
    )).toEqual(['https://github.com/o/r/pull/5'])
  })

  test('rejects malformed artifact URLs (empty id, HTML-entity placeholder)', () => {
    expect(extractArtifactLinks('https://claude.ai/public/artifacts/')).toEqual([])
    expect(extractArtifactLinks('https://claude.ai/public/artifacts/&lt;id&gt;')).toEqual([])
  })

  test('ignores a plain repo URL with no /pull/ segment', () => {
    expect(extractArtifactLinks('https://github.com/AngelList/treasury')).toEqual([])
  })

  test('ignores non-artifact claude.ai URLs (only /public/artifacts counts)', () => {
    expect(extractArtifactLinks('https://claude.ai/chat/xyz')).toEqual([])
  })

  test('ignores GitHub issues/commit URLs (not deliverable artifacts)', () => {
    expect(extractArtifactLinks('https://github.com/o/r/issues/5')).toEqual([])
    expect(extractArtifactLinks('https://github.com/o/r/commit/deadbeef')).toEqual([])
  })

  test('ignores gists and Google Docs (dropped — never used)', () => {
    expect(extractArtifactLinks('https://gist.github.com/kevin/abc123')).toEqual([])
    expect(extractArtifactLinks('https://docs.google.com/document/d/XYZ/edit')).toEqual([])
  })

  test('ignores context-link domains (linear/slack/notion)', () => {
    const text = 'https://linear.app/x/issue/BANK-1 https://acme.slack.com/archives/C1/p123 https://notion.so/page'
    expect(extractArtifactLinks(text)).toEqual([])
  })

  test('dedupes a repeated URL', () => {
    const text = 'https://github.com/o/r/pull/9 and again https://github.com/o/r/pull/9'
    expect(extractArtifactLinks(text)).toEqual(['https://github.com/o/r/pull/9'])
  })

  test('strips trailing punctuation', () => {
    expect(extractArtifactLinks('shipped it: https://github.com/o/r/pull/9.'))
      .toEqual(['https://github.com/o/r/pull/9'])
  })

  test('does not capture wrapping quotes/brackets (JSON, backticks, parens)', () => {
    // Regression: a URL echoed inside `["...”]` must not swallow the trailing "]
    expect(extractArtifactLinks('comet.artifacts: ["https://github.com/o/r/pull/9"]'))
      .toEqual(['https://github.com/o/r/pull/9'])
    expect(extractArtifactLinks('see `https://github.com/o/r/pull/9`'))
      .toEqual(['https://github.com/o/r/pull/9'])
    expect(extractArtifactLinks("(https://github.com/o/r/pull/9)"))
      .toEqual(['https://github.com/o/r/pull/9'])
    expect(extractArtifactLinks("'https://github.com/o/r/pull/9'"))
      .toEqual(['https://github.com/o/r/pull/9'])
  })

  test('extracts multiple distinct artifacts (grouped by type)', () => {
    const text = 'PR https://github.com/o/r/pull/1 and doc https://arti.internal.angellist.com/s/design/1'
    expect(extractArtifactLinks(text)).toEqual([
      'https://github.com/o/r/pull/1',
      'https://arti.internal.angellist.com/s/design',
    ])
  })

  test('returns empty for text with no links', () => {
    expect(extractArtifactLinks('no links here')).toEqual([])
  })
})

// ---------------------------------------------------------------------------
// sanitizeArtifacts — self-heals data captured before the extractor was tightened
// ---------------------------------------------------------------------------

describe('sanitizeArtifacts', () => {
  test('re-canonicalizes and drops malformed legacy entries', () => {
    const polluted = [
      'https://github.com/sf8193/hydra/pull/129',
      'https://github.com/sf8193/hydra/pull/129"]',   // trailing "] junk
      'https://github.com/sf8193/hydra/pull/129*',     // trailing markdown *
      'http://claude.ai/public/artifacts/',            // empty id → dropped
      'http://claude.ai/public/artifacts/&lt;id',      // HTML-entity placeholder → dropped
      'http://arti.internal.angellist.com/s/mmf-architecture/12', // http + version → normalized
      'https://arti.internal.angellist.com/s/mmf-architecture/124',
    ]
    expect(sanitizeArtifacts(polluted)).toEqual([
      'https://github.com/sf8193/hydra/pull/129',
      'https://arti.internal.angellist.com/s/mmf-architecture',
    ])
  })

  test('leaves already-clean entries untouched', () => {
    const clean = ['https://github.com/o/r/pull/1', 'https://claude.ai/public/artifacts/abc']
    expect(sanitizeArtifacts(clean)).toEqual(clean)
  })

  test('live-capture composition heals legacy junk (sanitize existing, then merge new)', () => {
    // Mirrors the bridge-dispatch capture path: sanitize the persisted list, merge the freshly-found URL.
    const persisted = ['https://github.com/o/r/pull/1"]', 'https://github.com/o/r/pull/1*']
    const found = extractArtifactLinks('now also https://claude.ai/public/artifacts/xyz')
    const { next } = mergeArtifacts(sanitizeArtifacts(persisted), found)
    expect(next).toEqual([
      'https://github.com/o/r/pull/1',
      'https://claude.ai/public/artifacts/xyz',
    ])
  })
})

// ---------------------------------------------------------------------------
// mergeArtifacts
// ---------------------------------------------------------------------------

describe('mergeArtifacts', () => {
  test('adds a new url and reports changed', () => {
    const r = mergeArtifacts(['a'], ['b'])
    expect(r.changed).toBe(true)
    expect(r.next).toEqual(['a', 'b'])
  })

  test('reports unchanged when all found urls are already present', () => {
    const existing = ['a', 'b']
    const r = mergeArtifacts(existing, ['a', 'b'])
    expect(r.changed).toBe(false)
    expect(r.next).toBe(existing) // returns the same reference, untouched
  })

  test('treats undefined existing as empty', () => {
    const r = mergeArtifacts(undefined, ['a'])
    expect(r.changed).toBe(true)
    expect(r.next).toEqual(['a'])
  })

  test('reports unchanged for empty found', () => {
    const r = mergeArtifacts(['a'], [])
    expect(r.changed).toBe(false)
    expect(r.next).toEqual(['a'])
  })

  test('dedupes within found and against existing', () => {
    const r = mergeArtifacts(['a'], ['b', 'b', 'a', 'c'])
    expect(r.changed).toBe(true)
    expect(r.next).toEqual(['a', 'b', 'c'])
  })

  test('caps to newest max, dropping oldest (11th unique drops the first)', () => {
    const existing = Array.from({ length: 10 }, (_, i) => `u${i}`) // u0..u9
    const r = mergeArtifacts(existing, ['u10'], 10)
    expect(r.changed).toBe(true)
    expect(r.next).toHaveLength(10)
    expect(r.next[0]).toBe('u1')      // u0 dropped
    expect(r.next[9]).toBe('u10')     // newest kept
  })

  test('at the cap boundary with no new urls, list is left unchanged', () => {
    const existing = Array.from({ length: 10 }, (_, i) => `u${i}`)
    const r = mergeArtifacts(existing, ['u5'], 10) // u5 already present
    expect(r.changed).toBe(false)
    expect(r.next).toBe(existing)
  })
})

// ---------------------------------------------------------------------------
// artifactLink, as the Slack Home tab draws it
// ---------------------------------------------------------------------------

describe('slackArtifactLine', () => {
  test('renders a PR as repo#num', () => {
    expect(slackArtifactLine('https://github.com/AngelList/treasury/pull/8210'))
      .toBe('• 📎 <https://github.com/AngelList/treasury/pull/8210|treasury#8210>')
  })

  test('labels an Arti doc with its slug', () => {
    expect(slackArtifactLine('https://arti.internal.angellist.com/s/mmf-architecture'))
      .toBe('• 📎 <https://arti.internal.angellist.com/s/mmf-architecture|Arti: mmf-architecture>')
  })

  test('labels a Claude artifact', () => {
    expect(slackArtifactLine('https://claude.ai/public/artifacts/abc-123'))
      .toBe('• 📎 <https://claude.ai/public/artifacts/abc-123|Claude artifact>')
  })

  test('falls back to hostname for unknown artifact URLs', () => {
    expect(slackArtifactLine('https://example.com/x')).toBe('• 📎 <https://example.com/x|example.com>')
  })
})

// ---------------------------------------------------------------------------
// contextLink, as the Slack Home tab draws it
// ---------------------------------------------------------------------------

describe('slackContextLine', () => {
  test('renders a slack channel mention', () => {
    expect(slackContextLine('slack:channel:C0ABC123:general')).toBe('• 🔗 <#C0ABC123|general>')
  })

  test('labels known domains', () => {
    expect(slackContextLine('https://linear.app/x/project/roadmap')).toBe('• 🔗 <https://linear.app/x/project/roadmap|Linear>')
    expect(slackContextLine('https://acme.slack.com/archives/C1/p1')).toBe('• 🔗 <https://acme.slack.com/archives/C1/p1|Slack thread>')
    expect(slackContextLine('https://app.datadoghq.com/x')).toContain('|Datadog>')
  })

  // Guards: every Linear link labelled "Linear", every Slack thread "Slack thread", so a row's links could not be told apart.
  test('a Linear issue by its key and its title words; a Slack thread by its channel when the name is known', () => {
    expect(slackContextLine('https://linear.app/x/issue/BANK-1')).toBe('• 🔗 <https://linear.app/x/issue/BANK-1|BANK-1>')
    expect(slackContextLine('https://linear.app/x/issue/bank-12/fix-the-home-board-links')).toBe('• 🔗 <https://linear.app/x/issue/bank-12/fix-the-home-board-links|BANK-12 fix the home board links>')
    expect(slackContextLine('https://linear.app/x/issue/BANK-12/a-title-far-longer-than-a-board-row-has-room-for-in-one-link')).toBe('• 🔗 <https://linear.app/x/issue/BANK-12/a-title-far-longer-than-a-board-row-has-room-for-in-one-link|BANK-12 a title far longer than a board row has room…>')
    cacheSlackChannel('C0OPS', 'ops')
    expect(slackContextLine('https://acme.slack.com/archives/C0OPS/p1786503000000100')).toBe('• 🔗 <https://acme.slack.com/archives/C0OPS/p1786503000000100|Slack thread in #ops>')
  })

  test('a channel link without a message is not a thread, even in a known channel', () => {
    cacheSlackChannel('C0FOOD', 'food')
    expect(slackContextLine('https://acme.slack.com/archives/C0FOOD')).toBe('• 🔗 <https://acme.slack.com/archives/C0FOOD|Slack thread>')
  })

  test('a link that is no archive link (a lowercase channel id) is labelled by its host, as parseArchiveUrl reads links everywhere', () => {
    expect(slackContextLine('https://acme.slack.com/archives/c0food')).toBe('• 🔗 <https://acme.slack.com/archives/c0food|acme.slack.com>')
  })
})

// ---------------------------------------------------------------------------
// boardLinks, as the Slack Home tab draws them
// ---------------------------------------------------------------------------

const watch = (over: Partial<WatchLine> = {}): WatchLine => ({
  prUrl: 'https://github.com/o/r/pull/1',
  title: 'my PR',
  prNumber: 1,
  lastCheckStatus: 'success',
  ...over,
})

describe('slackLinkLines', () => {
  test('renders watches first with a check emoji', () => {
    const lines = slackLinkLines({ watches: [watch()], artifacts: [], contextLinks: [] })
    expect(lines).toEqual(['• <https://github.com/o/r/pull/1|my PR> ✓'])
  })

  test('appends artifacts after watches, context links last', () => {
    const lines = slackLinkLines({
      watches: [watch()],
      artifacts: ['https://arti.internal.angellist.com/s/design'],
      contextLinks: ['https://linear.app/x/issue/BANK-1'],
    })
    expect(lines).toEqual([
      '• <https://github.com/o/r/pull/1|my PR> ✓',
      '• 📎 <https://arti.internal.angellist.com/s/design|Arti: design>',
      '• 🔗 <https://linear.app/x/issue/BANK-1|BANK-1>',
    ])
  })

  // Guards: the same issue or thread listed twice because it was linked twice, from a comment anchor or a reply inside the thread.
  test('one link per Linear issue and per Slack thread, the first kept', () => {
    const lines = slackLinkLines({
      watches: [], artifacts: [],
      contextLinks: [
        'https://linear.app/x/issue/BANK-1/fix-it', 'https://linear.app/x/issue/BANK-1/fix-it#comment-9', 'https://linear.app/x/issue/bank-1',
        'https://acme.slack.com/archives/C1/p1786503000000100', 'https://acme.slack.com/archives/C1/p1786503000000200?thread_ts=1786503000.000100&cid=C1',
        'https://acme.slack.com/archives/C1/p1786503000000300',
      ],
    })
    expect(lines).toEqual([
      '• 🔗 <https://linear.app/x/issue/BANK-1/fix-it|BANK-1 fix it>',
      '• 🔗 <https://acme.slack.com/archives/C1/p1786503000000100|Slack thread>',
      '• 🔗 <https://acme.slack.com/archives/C1/p1786503000000300|Slack thread>',
    ])
  })

  // Guards: two workspaces' issues that share a key folded into one link, the second never shown.
  test('the same issue key in two Linear workspaces is two issues', () => {
    const lines = slackLinkLines({ watches: [], artifacts: [], contextLinks: ['https://linear.app/x/issue/BANK-1', 'https://linear.app/y/issue/BANK-1', 'https://linear.app/X/issue/bank-1'] })
    expect(lines).toEqual(['• 🔗 <https://linear.app/x/issue/BANK-1|BANK-1>', '• 🔗 <https://linear.app/y/issue/BANK-1|BANK-1>'])
  })

  test('dedupes a PR that is both watched and captured as an artifact (watch wins)', () => {
    const url = 'https://github.com/o/r/pull/1'
    const lines = slackLinkLines({ watches: [watch({ prUrl: url })], artifacts: [url], contextLinks: [] })
    expect(lines).toEqual([`• <${url}|my PR> ✓`])
  })

  test('dedupes watched PR vs artifact by PR identity even when URL forms differ', () => {
    // Watch stores the canonical URL; artifact captured a variant (trailing slash / extra path / legacy "] junk).
    const lines = slackLinkLines({
      watches: [watch({ prUrl: 'https://github.com/o/r/pull/1' })],
      artifacts: [
        'https://github.com/o/r/pull/1/files',
        'https://github.com/o/r/pull/1"]', // the exact malformed legacy entry that caused the visible duplicate
      ],
      contextLinks: [],
    })
    expect(lines).toEqual(['• <https://github.com/o/r/pull/1|my PR> ✓'])
  })

  test('dedupes an artifact URL that also appears in context links', () => {
    const url = 'https://claude.ai/public/artifacts/abc-123'
    const lines = slackLinkLines({ watches: [], artifacts: [url], contextLinks: [url] })
    expect(lines).toEqual([slackArtifactLine(url)])
  })

  test('preserves existing behavior: a watched PR URL in context links is skipped', () => {
    const url = 'https://github.com/o/r/pull/1'
    const lines = slackLinkLines({ watches: [watch({ prUrl: url })], artifacts: [], contextLinks: [url] })
    expect(lines).toEqual([`• <${url}|my PR> ✓`])
  })

  // Guards: a PR in a repo with capitals listed twice, as its watch and as its deliverable.
  test('a PR is one link however its address is cased', () => {
    const url = 'https://github.com/Org/MyRepo/pull/1'
    expect(boardLinks({ watches: [watch({ prUrl: url.toLowerCase() })], artifacts: [url], contextLinks: [] })).toHaveLength(1)
  })

  test('caps total lines at max (default 5), dropping lowest-priority first', () => {
    const lines = slackLinkLines({
      watches: [watch({ prUrl: 'https://github.com/o/r/pull/1' }), watch({ prUrl: 'https://github.com/o/r/pull/2', prNumber: 2 })],
      artifacts: ['https://arti.internal.angellist.com/s/a/1', 'https://claude.ai/public/artifacts/b'],
      contextLinks: ['https://linear.app/1', 'https://notion.so/2', 'https://sentry.io/3'],
    })
    expect(lines).toHaveLength(5)
    // 2 watches + 2 artifacts + 1 context link = 5; remaining context links dropped
    expect(lines.filter(l => l.includes('📎'))).toHaveLength(2)
    expect(lines.filter(l => l.includes('🔗'))).toHaveLength(1)
  })

  // Guards: a session with more PRs than fit showing its oldest, or a title hydra knows not reaching the page.
  test('keeps the newest artifacts when they pass max, with the titles it knows', () => {
    const artifacts = [1, 2, 3].map(n => `https://github.com/o/newest/pull/${n}`)
    cachePrTitle(artifacts[2]!, 'The third')
    expect(boardLinks({ watches: [], artifacts, contextLinks: [], max: 2 })).toEqual([
      { kind: 'artifact', url: artifacts[2]!, label: 'The third', title: 'The third' }, { kind: 'artifact', url: artifacts[1]!, label: 'newest#2' },
    ])
  })

  test('respects a custom max', () => {
    const lines = slackLinkLines({
      watches: [watch()],
      artifacts: ['https://arti.internal.angellist.com/s/a/1'],
      contextLinks: [],
      max: 1,
    })
    expect(lines).toHaveLength(1)
  })

  test('returns empty when all sources are empty', () => {
    expect(slackLinkLines({ watches: [], artifacts: [], contextLinks: [] })).toEqual([])
  })
})

// ---------------------------------------------------------------------------
// Cache eviction — uses small cap via test helpers to avoid filling 2K entries
// ---------------------------------------------------------------------------

// Re-export test seams: cachePrTitle et al. call boundedSet with CACHE_MAX as
// the default max. For eviction tests we pass tiny maps directly via the
// module's exported functions — but since the actual cap is 2000 and we can't
// override it from outside, we use small dedicated maps here by creating a
// local bounded helper. We verify the eviction contract by checking observable
// side-effects (title lookup miss → fallback render).

import { cachePrTitle, cacheSlackChannel, cacheSlackThread } from '../../infra/artifacts.js'

describe('cache eviction', () => {
  test('cachePrTitle evicts oldest entries when cap is reached', () => {
    // We can't override the cap from outside, so fill just past 2000 entries.
    // This is slow (~8ms) but proves the cap is enforced end-to-end.
    const firstUrl = 'https://github.com/o/r/pull/777777'
    cachePrTitle(firstUrl, 'first')
    // Fill 2000 more distinct URLs (cap is 2000, so firstUrl gets evicted)
    for (let i = 0; i < 2000; i++) {
      cachePrTitle(`https://github.com/o/r/pull/evict${i}`, `t${i}`)
    }
    // firstUrl was evicted — render falls back to repo#N format (no title lookup)
    const rendered = slackArtifactLine(firstUrl)
    expect(rendered).toBe('• 📎 <https://github.com/o/r/pull/777777|r#777777>')
    expect(rendered).not.toContain('first')
  })

  test('cacheSlackChannel evicts oldest entries when cap is reached', () => {
    // Fill cache past cap. The channel ID 'CEVICT0000' is added first,
    // then 2000 more distinct IDs push it out.
    const firstId = 'CEVICT0000'
    cacheSlackChannel(firstId, 'evicted-channel')
    for (let i = 0; i < 2000; i++) {
      cacheSlackChannel(`CFILL${String(i).padStart(5, '0')}`, `ch${i}`)
    }
    // Render a Slack thread URL that references firstId — since the channel name
    // was evicted, it renders without the cached name.
    const threadUrl = `https://ws.slack.com/archives/${firstId}/p12345`
    const rendered = slackContextLine(threadUrl)
    // Should fall back to generic "Slack thread" (no cached name)
    expect(rendered).toBe(`• 🔗 <${threadUrl}|Slack thread>`)
    expect(rendered).not.toContain('evicted-channel')
  })

  test('cacheSlackThread evicts oldest entries when cap is reached', () => {
    const firstUrl = 'https://ws.slack.com/archives/C000/p9999999999'
    cacheSlackThread(firstUrl, 'evicted summary')
    for (let i = 0; i < 2000; i++) {
      cacheSlackThread(`https://ws.slack.com/archives/C000/p${String(i).padStart(10, '0')}`, `s${i}`)
    }
    // firstUrl was evicted — render falls back (no summary in cache)
    const rendered = slackContextLine(firstUrl)
    expect(rendered).not.toContain('evicted summary')
  })
})
