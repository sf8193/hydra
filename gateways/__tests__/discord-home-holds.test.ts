// Board rendering for holds: zero holds renders identically to today; one and several holds (including an ended thread)
// draw cleanly on both normal and small Discord boards.
import { describe, test, expect } from 'bun:test'
import { discordHomePages } from '../discord-home.js'
import type { HomeBoard } from '../../shared/home-board.js'
import { DEFAULT_LINE, NEEDS_LAYOUT } from '../../shared/home-layout.js'

const NOW = Date.UTC(2026, 11, 25, 19, 0, 0)

function baseBoard(over: Partial<HomeBoard> = {}): HomeBoard {
  return {
    title: 'Active Sessions',
    scoped: false,
    sessions: [],
    more: 0,
    longIdle: [],
    recent: [],
    layout: NEEDS_LAYOUT.modules,
    line: { on_you: DEFAULT_LINE, on_me: DEFAULT_LINE, on_others: DEFAULT_LINE, tree: DEFAULT_LINE },
    nested: false,
    at: NOW,
    onYou: {
      needs: [{
        key: 'CASE-1', name: 'Setup task', phase: ['fixing'], text: 'Merge PR #42',
        moveUrl: 'https://example.com/pr/42', url: 'https://example.com/case/1',
        chip: { name: 'alpha', emoji: '🛠', url: 'https://discord.com/channels/100/201' },
        emoji: '🛠', since: NOW - 60_000,
      }],
      more: 0, pastDay: 0,
    },
    onMe: {
      items: [{
        key: 'CASE-3', name: 'Cert rotation', phase: ['fixing'], text: 'Patch deploy script',
        url: 'https://example.com/case/3',
        chip: { name: 'beta', emoji: '🔐', url: 'https://discord.com/channels/100/202' },
        emoji: '🔐', since: NOW - 120_000,
      }],
      more: 0, pastDay: 0,
    },
    onOthers: null,
    ...over,
  }
}

describe('Discord Home board holds rendering', () => {
  test('zero holds renders identically whether holds is absent or empty', () => {
    for (const size of [undefined, 'small'] as const) {
      const a = discordHomePages(baseBoard({ ...(size ? { size } : {}) }))
      const b = discordHomePages(baseBoard({ ...(size ? { size } : {}), holds: [] }))
      expect(b).toEqual(a)
      expect(JSON.stringify(a)).not.toContain('🛑')
    }
  })

  test('normal and small boards draw one hold, two holds on one case, and an ended-thread hold in the Holds block', () => {
    const withHolds: Partial<HomeBoard> = {
      onYou: {
        needs: [{
          key: 'CASE-1', name: 'Setup task', phase: ['fixing'], text: 'Merge PR #42',
          moveUrl: 'https://example.com/pr/42', url: 'https://example.com/case/1',
          chip: { name: 'alpha', emoji: '🛠', url: 'https://discord.com/channels/100/201' },
          emoji: '🛠', since: NOW - 60_000,
          holds: [{ id: 'h-111111', dont: "don't run the setup task", until: 'the PR is merged and deployed', by: 'you', key: 'CASE-1', setAt: NOW - 30_000 }],
        }],
        more: 0, pastDay: 0,
      },
      onMe: {
        items: [{
          key: 'CASE-3', name: 'Cert rotation', phase: ['fixing'], text: 'Patch deploy script',
          url: 'https://example.com/case/3',
          chip: { name: 'beta', emoji: '🔐', url: 'https://discord.com/channels/100/202' },
          emoji: '🔐', since: NOW - 120_000,
          holds: [
            { id: 'h-222222', dont: "don't deploy the new certs", until: 'the bank grants the role', by: { external: 'bank' }, key: 'CASE-3', setAt: NOW - 90_000 },
            { id: 'h-333333', dont: "don't delete the old certs", until: 'a signed test call succeeds', by: 'me', key: 'CASE-3', setAt: NOW - 80_000 },
          ],
        }],
        more: 0, pastDay: 0,
      },
      holds: [{
        id: 'h-444444',
        dont: "don't open the alert email's unblock link",
        until: 'the old login is off',
        by: { external: 'vendor' },
        key: 'CASE-9',
        setAt: NOW - 300_000,
        session: { name: 'gamma', url: 'https://discord.com/channels/100/209', ended: true },
      }],
    }

    for (const size of [undefined, 'small'] as const) {
      const rendered = discordHomePages(baseBoard({ ...(size ? { size } : {}), ...withHolds }))
      const text = rendered.flatMap(p => p.map(e => `${e.title ?? ''}\n${e.description ?? ''}`)).join('\n')
      expect(text).toContain("🛑 don't run the setup task · until the PR is merged and deployed (you)")
      expect(text).toContain("🛑 don't deploy the new certs · until the bank grants the role (bank)")
      expect(text).toContain("🛑 don't delete the old certs · until a signed test call succeeds (beta)")
      expect(text).toContain('🛑 Holds · 1')
      expect(text).toContain('CASE-9')
      expect(text).toContain("don't open the alert email's unblock link · until the old login is off (vendor)")
      expect(text).toContain('[gamma](<https://discord.com/channels/100/209>) (ended)')
    }
    // Thread guest test: by: "me" uses `owner` (lead), not the item's builder chip (alpha), and `who:` shows matching standalone holds
    const leadBoard = baseBoard({
      onYou: {
        needs: [{
          key: 'CASE-5', name: 'Lead hold', text: 'Wait on worker', since: NOW - 1000,
          chip: { emoji: '🛠', name: 'alpha', url: 'https://discord.com/channels/100/201' },
          holds: [{ id: 'h-lead', key: 'CASE-5', dont: "don't merge yet", until: 'lead approves', by: 'me', owner: 'lead', setAt: NOW - 1000 }],
        }],
        more: 0, pastDay: 0,
      },
      holds: [{ id: 'h-you', dont: "don't deploy", until: 'PR lands', by: 'you', setAt: NOW - 1000, session: { name: 'gamma', url: 'https://discord.com/channels/100/209', ended: true } }],
    })
    const leadText = discordHomePages(leadBoard).flatMap(p => p.map(e => `${e.title ?? ''}\n${e.description ?? ''}`)).join('\n')
    expect(leadText).toContain("🛑 don't merge yet · until lead approves (lead)")
    const whoYouText = discordHomePages({ ...leadBoard, who: { kind: 'you', query: 'you' } }).flatMap(p => p.map(e => `${e.title ?? ''}\n${e.description ?? ''}`)).join('\n')
    expect(whoYouText).toContain('## 🛑 Holds · 1')
    expect(whoYouText).toContain("🛑 don't deploy · until PR lands (you)")
  })

  test('blocker 3: 20 items with 12 max-length holds on one case shows all 20 items, draws holds once per board, shortens each, and caps at 3 + linked "and N more holds" on both sizes', () => {
    const threadUrl = 'https://discord.com/channels/100/202'
    const twelveLongHolds = Array.from({ length: 12 }, (_, i) => ({
      id: `h-long${String(i).padStart(2, '0')}`,
      key: 'CERT-42',
      dont: `don't execute rotation step ${i + 1} ${'before verifying every downstream certificate consumer '.repeat(3)}`.slice(0, 200),
      until: `condition ${i + 1} ${'the external bank security team confirms the new role and audit log '.repeat(3)}`.slice(0, 200),
      by: i % 3 === 0 ? 'you' as const : i % 3 === 1 ? 'me' as const : { external: 'the bank' },
      owner: 'cedar',
      threadUrl,
      setAt: NOW - (12 - i) * 60_000,
    }))

    // 20 items: first two belong to CERT-42 (both carry CERT-42's 12 holds), remaining 18 are distinct asks
    const needs = Array.from({ length: 20 }, (_, i) => ({
      key: i < 2 ? `CERT-42·${i + 1}` : `OPS-${100 + i}`,
      name: i < 2 ? 'Cert rotation' : `Task ${i + 1}`,
      phase: ['fixing' as const],
      text: `Approve step ${i + 1}`,
      moveUrl: `https://example.com/item/${i + 1}`,
      chip: { name: 'cedar', emoji: '🦉', url: threadUrl },
      emoji: '🦉',
      since: NOW - (20 - i) * 60_000,
      ...(i < 2 ? { holds: twelveLongHolds } : {}),
    }))

    for (const size of [undefined, 'small'] as const) {
      const pages = discordHomePages(baseBoard({
        ...(size ? { size } : {}),
        onYou: { needs, more: 0, pastDay: 0 },
        onMe: null,
        onOthers: null,
      }))
      const text = pages.flatMap(p => p.map(e => `${e.title ?? ''}\n${e.description ?? ''}`)).join('\n')
      // All 20 items must show
      for (let i = 1; i <= 20; i++) {
        expect(text).toContain(`Approve step ${i}`)
      }
      // Holds for CERT-42 drawn ONCE per board, at most 3 shown, then linked "and 9 more holds"
      const holdEmojiCount = (text.match(/🛑/g) ?? []).length
      expect(holdEmojiCount).toBeLessThanOrEqual(4) // 3 holds + 1 "and 9 more holds" line
      expect(text).toContain(`[and 9 more holds](<${threadUrl}>)`)
      // Individual hold text is shortened on the board (not full 200-char dont)
      expect(text).not.toContain(twelveLongHolds[0].dont)
    }

    // Even when a tight page budget (maxPages = 1) cannot fit both asks and holds, asks win and are never dropped for holds
    const tightNeeds = Array.from({ length: 30 }, (_, i) => ({
      key: `ASK-${i + 1}`, name: `Case ${i + 1}`, text: `Approve ask #${i + 1} with enough detail to fill a page cleanly`,
      moveUrl: `https://example.com/ask/${i + 1}`,
      chip: { name: 'cedar', emoji: '🦉', url: threadUrl },
      emoji: '🦉', since: NOW - (30 - i) * 60_000,
      holds: Array.from({ length: 3 }, (_, j) => ({
        id: `h-t-${i}-${j}`, key: `ASK-${i + 1}`,
        dont: `don't execute action ${j + 1} on case ${i + 1} before confirmation`,
        until: `the operator confirms step ${j + 1} is safe`,
        by: 'you' as const, owner: 'cedar', threadUrl, setAt: NOW - j * 1000,
      })),
    }))
    const tightText = discordHomePages(baseBoard({ onYou: { needs: tightNeeds, more: 0, pastDay: 0 }, onMe: null, onOthers: null }), 1)
      .flatMap(p => p.map(e => e.description ?? '')).join('\n')
    for (let i = 1; i <= 30; i++) expect(tightText).toContain(`Approve ask #${i} `)
    expect(tightText).toContain('90 holds not shown')
  })
})
