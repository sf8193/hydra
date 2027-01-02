// Pure hold primitives: parsing, bounds, identity/update matching, start-context notice, board attachment and progress-log lines.
import { describe, test, expect } from 'bun:test'
import {
  boardHoldsForItem,
  dedupeHolds,
  formatActiveHoldsList,
  formatHoldsMeta,
  formatHoldsNotice,
  hasHoldIntent,
  holdIdentityKey,
  holdsText,
  MAX_HOLDS_PER_THREAD,
  parseAddHolds,
  parseLiftHolds,
  readHoldCall,
  sanitizeStoredHolds,
  type BoardHold,
  type Hold,
} from '../holds.js'
import { formatProgressTable, holdChange, matchesProgress, parseProgressEntry, progressEntryLine } from '../progress-log.js'
import { buildSessionInstructions } from '../session-instructions.js'

const NOW = Date.UTC(2026, 11, 25, 19, 0, 0)

describe('parseAddHolds & parseLiftHolds', () => {
  test('accepts all four real shapes (operator, vendor, two holds on one case, session itself)', () => {
    const r = parseAddHolds([
      { dont: "don't run the setup task", until: 'the PR is merged and deployed', by: 'you', key: 'CASE-1' },
      { dont: "don't open the alert email's unblock link", until: 'the old login is off', by: { external: 'vendor' }, key: 'CASE-2' },
      { dont: "don't deploy the new certs", until: 'the bank grants the role', by: { external: 'bank' }, key: 'CASE-3' },
      { dont: "don't delete the old certs", until: 'a signed test call succeeds', by: 'me', key: 'CASE-3' },
      { dont: "don't do the real catch-up", until: 'the dry run counts are read', by: 'me' },
    ])
    expect('adds' in r && r.adds).toHaveLength(5)
    if ('adds' in r) {
      expect(r.adds[0]).toEqual({ dont: "don't run the setup task", until: 'the PR is merged and deployed', by: 'you', key: 'CASE-1' })
      expect(r.adds[4]).toEqual({ dont: "don't do the real catch-up", until: 'the dry run counts are read', by: 'me' })
    }
  })

  test('refuses non-array, empty dont/until, bad by, or missing lift id/reason', () => {
    expect('why' in parseAddHolds('bad')).toBe(true)
    expect('why' in parseAddHolds([{ dont: '', until: 'done', by: 'you' }])).toBe(true)
    expect('why' in parseAddHolds([{ dont: 'wait', until: '', by: 'you' }])).toBe(true)
    expect('why' in parseAddHolds([{ dont: 'wait', until: 'done', by: 'someone' }])).toBe(true)
    expect('why' in parseLiftHolds('bad')).toBe(true)
    expect('why' in parseLiftHolds([{ id: 'h-123456', reason: '' }])).toBe(true)
    expect('why' in parseLiftHolds([{ id: '', reason: 'done' }])).toBe(true)
    const ok = parseLiftHolds([{ id: 'h-123456', reason: 'PR merged and deployed' }])
    expect(ok).toEqual({ lifts: [{ id: 'h-123456', reason: 'PR merged and deployed' }] })
  })

  test('strips newlines and refuses dont/until/reason over 200 chars or key/external over 40 chars with length', () => {
    const ok = parseAddHolds([{ dont: 'line1\nline2', until: 'u1\ru2', by: 'you', key: 'CASE-1' }])
    expect(ok).toEqual({ adds: [{ dont: 'line1 line2', until: 'u1 u2', by: 'you', key: 'CASE-1' }] })

    const longDont = parseAddHolds([{ dont: 'x'.repeat(205), until: 'done', by: 'you' }])
    expect('why' in longDont && longDont.why).toContain('205')
    expect('why' in longDont && longDont.why).toContain('200')

    const longUntil = parseAddHolds([{ dont: 'wait', until: 'y'.repeat(212), by: 'you' }])
    expect('why' in longUntil && longUntil.why).toContain('212')
    expect('why' in longUntil && longUntil.why).toContain('200')

    const longKey = parseAddHolds([{ dont: 'wait', until: 'done', by: 'you', key: 'k'.repeat(45) }])
    expect('why' in longKey && longKey.why).toContain('45')
    expect('why' in longKey && longKey.why).toContain('40')

    const longExt = parseAddHolds([{ dont: 'wait', until: 'done', by: { external: 'z'.repeat(43) } }])
    expect('why' in longExt && longExt.why).toContain('43')
    expect('why' in longExt && longExt.why).toContain('40')

    const longReason = parseLiftHolds([{ id: 'h-123456', reason: 'r'.repeat(209) }])
    expect('why' in longReason && longReason.why).toContain('209')
    expect('why' in longReason && longReason.why).toContain('200')
  })

  test('hasHoldIntent detects add_holds and lift_holds on raw progress', () => {
    expect(hasHoldIntent({ add_holds: [{}] })).toEqual({ add: true, lift: false })
    expect(hasHoldIntent({ lift_holds: [{}] })).toEqual({ add: false, lift: true })
    expect(hasHoldIntent({ add_holds: [], lift_holds: [] })).toEqual({ add: false, lift: false })
    expect(hasHoldIntent(null)).toEqual({ add: false, lift: false })
  })
})

describe('readHoldCall', () => {
  const set = { dont: "don't deploy", until: 'tests pass', by: 'you' }
  const refusal = (raw: unknown) => { const r = readHoldCall(raw); return 'refused' in r ? r.refused : undefined }

  test('reads each of the three calls', () => {
    for (const nothing of [{}, undefined, null, 'x', { dont: null, lift: undefined }]) expect(readHoldCall(nothing)).toEqual({ kind: 'list' })
    expect(readHoldCall({ lift: ' h-1 ', reason: 'merged\nand deployed' })).toEqual({ kind: 'lift', id: 'h-1', reason: 'merged and deployed' })
    expect(readHoldCall({ ...set, key: 'CASE-1' })).toEqual({ kind: 'set', dont: "don't deploy", until: 'tests pass', by: 'you', key: 'CASE-1' })
    expect(readHoldCall({ ...set, key: '  ' })).toEqual({ kind: 'set', dont: "don't deploy", until: 'tests pass', by: 'you' })
  })

  test('by takes you, me or a bare name', () => {
    const by = (v: unknown) => { const r = readHoldCall({ ...set, by: v }); return 'kind' in r && r.kind === 'set' ? r.by : undefined }
    expect([by('you'), by(' me '), by('the\nbank')]).toEqual(['you', 'me', { external: 'the bank' }])
    for (const bad of [undefined, '', ' ', 7, {}, { external: 'bank' }, 'n'.repeat(41)]) expect(by(bad)).toBeUndefined()
  })

  // Guards: copying `lifted by: the operator` back from a list stored a stranger called "the operator".
  test('by reads you and me in any case, and as the list prints them', () => {
    const by = (v: string) => { const r = readHoldCall({ ...set, by: v }); return 'kind' in r && r.kind === 'set' ? r.by : undefined }
    expect(['You', 'YOU', 'the operator', 'The Operator'].map(by)).toEqual(['you', 'you', 'you', 'you'])
    expect(['Me', "this thread's session", "This thread's session"].map(by)).toEqual(['me', 'me', 'me'])
    expect(by('Bank')).toEqual({ external: 'Bank' })
    expect(refusal({ dont: 'x', until: 'y' })).toBe('by must be "you", "me", or a name')
  })

  test('refuses a set mixed with a lift, whichever field is the odd one', () => {
    for (const extra of [{ dont: 'x' }, { until: 'x' }, { by: 'me' }, { key: 'x' }]) expect(refusal({ lift: 'h-1', reason: 'done', ...extra })).toContain('lift goes alone')
    expect(refusal({ ...set, lift: 'h-1' })).toContain('lift goes alone')
    expect(refusal({ ...set, reason: 'why' })).toContain('lift goes alone')
  })

  test('refuses a missing, empty or overlong field by its name, and takes one at the limit', () => {
    expect(refusal({ until: 'x', by: 'me' })).toStartWith('dont')
    expect(refusal({ ...set, until: '' })).toStartWith('until')
    expect(refusal({ key: 'CASE-1' })).toStartWith('dont')
    expect(refusal({ lift: 'h-1' })).toStartWith('reason')
    expect(refusal({ reason: 'done' })).toStartWith('lift')
    expect(refusal({ ...set, key: 5 })).toStartWith('key')
    expect(refusal({ ...set, by: ' ' })).toStartWith('by must')
    expect(refusal({ ...set, by: 'n'.repeat(41) })).toStartWith('by is 41')
    expect(refusal({ ...set, dont: 'x'.repeat(201) })).toContain('201')
    expect(refusal({ ...set, until: 'x'.repeat(201) })).toContain('201')
    expect(refusal({ ...set, key: 'x'.repeat(41) })).toContain('41')
    expect(refusal({ lift: 'x'.repeat(41), reason: 'r' })).toContain('41')
    expect(refusal({ lift: 'h-1', reason: 'x'.repeat(201) })).toContain('201')
    expect(refusal({ dont: 'x'.repeat(200), until: 'x'.repeat(200), by: 'n'.repeat(40), key: 'x'.repeat(40) })).toBeUndefined()
  })
})

describe('identity, notices and board attachment', () => {
  const h1: Hold = { id: 'h-111111', dont: "don't deploy the new certs", until: 'the bank grants the role', by: { external: 'bank' }, key: 'CASE-3', setAt: NOW, setBy: 'lead' }
  const h2: Hold = { id: 'h-222222', dont: "don't do the real catch-up", until: 'the dry run counts are read', by: 'me', setAt: NOW + 1000, setBy: 'alpha' }

  test('holdIdentityKey normalizes key case and dont whitespace/case', () => {
    expect(holdIdentityKey({ key: 'CASE-3', dont: "Don't  deploy   the new certs" })).toBe(holdIdentityKey(h1))
    expect(holdIdentityKey({ dont: "don't deploy the new certs" })).not.toBe(holdIdentityKey(h1))
  })

  test('holdsText lists each hold in full, or says there is none', () => {
    expect(holdsText([])).toBe('No active holds on this thread.')
    expect(holdsText([h1, h2])).toBe(`Active holds on this thread:\n- h-111111 [CASE-3]: ${h1.dont} — until ${h1.until} (lifted by: bank)\n- h-222222: ${h2.dont} — until ${h2.until} (lifted by: this thread's session)`)
  })

  test('formatHoldsNotice lists id/dont/until/by when active', () => {
    const out = formatHoldsNotice([h1, h2])
    expect(out).toContain('h-111111')
    expect(out).toContain('CASE-3')
    expect(out).toContain("don't deploy the new certs")
    expect(out).toContain('the bank grants the role')
    expect(out).toContain('bank')
    expect(out).toContain('h-222222')
    expect(formatHoldsNotice([h1])).toContain('hold({ lift: id, reason })')
    // Item 4: successor prompt says "the operator" and "this thread's session", never ambiguous "you" or "me"
    const hOp: Hold = { id: 'h-333333', dont: "don't run setup", until: 'PR merges', by: 'you', setAt: NOW, setBy: 'alpha' }
    const promptNotice = formatHoldsNotice([hOp, h2, h1])
    expect(promptNotice).toContain('lifted by: the operator')
    expect(promptNotice).toContain("lifted by: this thread's session")
    expect(promptNotice).toContain('lifted by: bank')
    expect(promptNotice).not.toContain('lifted by: you')
    expect(promptNotice).not.toContain('lifted by: me')
    const meta = formatHoldsMeta([hOp, h2])
    expect(meta).not.toMatch(/[\r\n]/)
    expect(meta).toContain('hold({ lift: id, reason })')
    expect(meta).toContain('lifted by: the operator')
    expect(meta).toContain("lifted by: this thread's session")
    expect(sanitizeStoredHolds('not-an-array').dropped).toHaveLength(1)
    const san = sanitizeStoredHolds([
      { ...h1, key: null },
      null,
      { id: 'h-bad9', dont: 'keep this text in log', until: 'y', by: 'bogus', setAt: NOW, setBy: 'a' },
    ])
    expect(san.holds).toEqual([{ id: h1.id, dont: h1.dont, until: h1.until, by: h1.by, setAt: h1.setAt, setBy: h1.setBy }])
    expect(san.dropped).toHaveLength(2)
    expect(san.dropped.join('; ')).toContain('h-bad9')
    expect(san.dropped.join('; ')).toContain('keep this text in log')
    const instructions = buildSessionInstructions({ tools: new Set(['reply', 'set_progress']), engine: 'claude' })
    expect(instructions).toContain('active_holds')
    expect(instructions).toMatch(/not the operator's words/i)
    expect(formatActiveHoldsList([h1, h2])).toContain('h-111111')
    expect(MAX_HOLDS_PER_THREAD).toBe(12)
  })

  test('boardHoldsForItem matches keyed holds on case prefix and merges unkeyed builder holds, deduped oldest first', () => {
    const own: BoardHold[] = [h1, { ...h1, id: 'h-other', key: 'CASE-9', dont: 'other' }]
    const builder: BoardHold[] = [h2, h1]
    const matched = boardHoldsForItem(own, builder, 'CASE-3·2')
    expect(matched.map(h => h.id)).toEqual(['h-111111', 'h-222222'])
    expect(dedupeHolds([h2, h1, h1]).map(h => h.id)).toEqual(['h-111111', 'h-222222'])
  })
})

describe('progress-log hold entries', () => {
  test('serializes, parses, filters by --key and --holder, and formats set/lift lines', () => {
    const setLine = progressEntryLine(
      { session: 'lead', sessionId: 'sid-1', threadId: 'tid-1' },
      holdChange('CASE-3', false, { action: 'set', id: 'h-111111', dont: "don't deploy the new certs", until: 'the bank grants the role', by: { external: 'bank' }, key: 'CASE-3' }),
      NOW,
    )
    const liftLine = progressEntryLine(
      { session: 'lead', sessionId: 'sid-1', threadId: 'tid-1' },
      holdChange('CASE-3', false, { action: 'lift', id: 'h-111111', dont: "don't deploy the new certs", until: 'the bank grants the role', by: { external: 'bank' }, key: 'CASE-3', reason: 'bank granted role', of_session: 'alpha', of_thread: 'tid-2' }),
      NOW + 60_000,
    )
    const setEntry = parseProgressEntry(setLine)!
    const liftEntry = parseProgressEntry(liftLine)!
    expect(matchesProgress(setEntry, { key: 'CASE-3' })).toBe(true)
    expect(matchesProgress(setEntry, { holder: 'bank' })).toBe(true)
    expect(matchesProgress(setEntry, { holder: 'you' })).toBe(false)
    expect(matchesProgress(liftEntry, { key: 'CASE-3', holder: 'bank' })).toBe(true)

    const table = formatProgressTable([setEntry, liftEntry])
    expect(table[0]).toContain('hold set [h-111111]')
    expect(table[0]).toContain("don't deploy the new certs")
    expect(table[1]).toContain('hold lifted [h-111111]')
    expect(table[1]).toContain('reason: bank granted role')
    expect(table[1]).toContain('[of alpha]')
  })
})
