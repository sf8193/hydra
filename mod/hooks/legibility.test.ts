import { expect, test } from 'claude-code/testing'
import {
  LEGIBILITY_RULES,
  audienceOf,
  checkLayer1,
  checkSkipRules,
  countSentences,
  countWords,
  createLegibilityState,
  evaluateLegibility,
  extractGatedText,
  matchGatedTool,
  targetKeyOf,
} from './legibility.ts'

// Helper: pads a clean message past the 200-char short-message threshold using clean short bullets.
const padClean = (head: string): string => {
  const bullets = [
    '- Config reloads live without restarting running sessions.',
    '- Existing test suites continue passing across all tiers.',
    '- JSONL records stay under the state folder.',
    '- Failures always fail open so nothing is lost.',
  ]
  let out = head
  for (const b of bullets) {
    if (out.length >= 210) break
    out += `\n${b}`
  }
  return out
}

// ---------------------------------------------------------------------------
// 1. Matcher & audience resolution
// ---------------------------------------------------------------------------

test('matches Hydra outgoing tools (pinned to Hydra servers) and Slack tools by suffix across plugin and runlayer', () => {
  expect(matchGatedTool('mcp__plugin_discord_discord__reply')).toBe('reply')
  expect(matchGatedTool('mcp__hydra__reply')).toBe('reply')
  expect(matchGatedTool('reply')).toBe('reply')
  expect(matchGatedTool('mcp__plugin_discord_discord__edit_message')).toBe('edit_message')
  expect(matchGatedTool('mcp__plugin_discord_discord__decision')).toBe('decision')
  expect(matchGatedTool('mcp__plugin_discord_discord__send_to_thread')).toBe('send_to_thread')
  expect(matchGatedTool('mcp__claude_ai_Acme_-_Slack__slack_send_message')).toBe('slack_send_message')
  expect(matchGatedTool('mcp__runlayer-plugin__slack_send_message__c0f0')).toBe('slack_send_message')
  expect(matchGatedTool('mcp__runlayer-plugin__slack_send_message_draft__a1b2')).toBe('slack_send_message_draft')
  expect(matchGatedTool('mcp__slack__slack_schedule_message')).toBe('slack_schedule_message')
})

test('does not match non-outgoing tools, unrelated MCP servers, decision follow-ups or progress-only tools', () => {
  for (const name of [
    'Bash',
    'Read',
    'mcp__plugin_discord_discord__set_progress',
    'mcp__plugin_discord_discord__react',
    'mcp__plugin_discord_discord__answer_decision',
    'mcp__plugin_discord_discord__void_decision',
    'mcp__plugin_discord_discord__fetch_messages',
    'mcp__runlayer-plugin__slack_read_thread__c0f0',
    'mcp__other_server__reply',
    'mcp__other_server__decision',
    'custom_reply',
  ]) {
    expect(matchGatedTool(name)).toBeUndefined()
  }
})

test('audienceOf routes operator threads, decisions and public send_to_thread to operator; Slack tools and connector replies to others', () => {
  expect(audienceOf('reply', { chat_id: '1585350920160411759' })).toBe('operator')
  expect(audienceOf('edit_message', { chat_id: '1585350920160411759', message_id: '1' })).toBe('operator')
  expect(audienceOf('decision', { question: 'Ship now?' })).toBe('operator')
  expect(audienceOf('send_to_thread', { target: 'pm', type: 'result' })).toBe('operator')
  expect(audienceOf('slack_send_message', { channel_id: 'C1' })).toBe('others')
  expect(audienceOf('slack_send_message_draft', { channel_id: 'C1' })).toBe('others')
  expect(audienceOf('slack_schedule_message', { channel_id: 'C1' })).toBe('others')
  expect(audienceOf('reply', { chat_id: 'slack:C0ABC:1793732224.093059' })).toBe('others')
  expect(audienceOf('edit_message', { link: 'https://acme.slack.com/archives/C0ABC/p1793732224093059' })).toBe('others')
})

// ---------------------------------------------------------------------------
// 2. Named skip rules (including short messages < 200 chars)
// ---------------------------------------------------------------------------

test('skip rule send_to_thread_progress skips progress sends and gates question/result sends', () => {
  const longOk = padClean('**Need a choice on rollout timing.**')
  expect(checkSkipRules('send_to_thread', { target: 'pm', type: 'progress', text: longOk }))
    .toEqual({ skip: true, rule: 'send_to_thread_progress' })
  expect(checkSkipRules('send_to_thread', { target: 'pm', text: longOk }))
    .toEqual({ skip: true, rule: 'send_to_thread_progress' })
  expect(checkSkipRules('send_to_thread', { target: 'pm', type: 'question', text: longOk }))
    .toEqual({ skip: false, text: longOk, audience: 'operator', targetKey: 'send_to_thread:pm' })
  expect(checkSkipRules('send_to_thread', { target: 'pm', type: 'result', text: longOk }))
    .toEqual({ skip: false, text: longOk, audience: 'operator', targetKey: 'send_to_thread:pm' })
})

test('skip rule send_to_thread_private skips private session-to-session sends', () => {
  expect(checkSkipRules('send_to_thread', { target: 'parent', type: 'result', visibility: 'private', text: padClean('**Internal.**') }))
    .toEqual({ skip: true, rule: 'send_to_thread_private' })
})

test('skip rule progress_only skips a reply carrying progress with empty text', () => {
  expect(checkSkipRules('reply', { chat_id: '1', text: '   ', progress: { in_flight: 'x', next: 'y', needs_you: [], holder: 'me' } }))
    .toEqual({ skip: true, rule: 'progress_only' })
})

test('skip rule empty_text skips empty or whitespace-only text on every tool', () => {
  expect(checkSkipRules('reply', { chat_id: '1', text: '' })).toEqual({ skip: true, rule: 'empty_text' })
  expect(checkSkipRules('edit_message', { chat_id: '1', message_id: '2', text: '\n  \t' })).toEqual({ skip: true, rule: 'empty_text' })
  expect(checkSkipRules('slack_send_message', { channel_id: 'C1', message: '' })).toEqual({ skip: true, rule: 'empty_text' })
  expect(checkSkipRules('decision', { question: '   ', options: ['a', 'b'], pick: 'a' })).toEqual({ skip: true, rule: 'empty_text' })
})

test('skip rule short_message skips messages under 200 characters', () => {
  const short199 = 'a'.repeat(199)
  expect(checkSkipRules('reply', { chat_id: '1', text: short199 })).toEqual({ skip: true, rule: 'short_message' })
  expect(checkSkipRules('slack_send_message', { channel_id: 'C1', message: 'Sure, see https://example.com' }))
    .toEqual({ skip: true, rule: 'short_message' })
  const exact200 = 'a'.repeat(200)
  expect(checkSkipRules('reply', { chat_id: '1', text: exact200 }))
    .toEqual({ skip: false, text: exact200, audience: 'operator', targetKey: 'reply:1' })
})

test('decision text renders question as bold separated from context by a blank line', () => {
  expect(extractGatedText('decision', { question: 'Merge PR #12 now?', options: ['Merge', 'Wait'], pick: 'a' }))
    .toBe('**Merge PR #12 now?**')
  expect(extractGatedText('decision', { question: 'Merge PR #12 now?', context: 'CI is green. Reviewer approved.', options: ['Merge', 'Wait'], pick: 'a' }))
    .toBe('**Merge PR #12 now?**\n\nCI is green. Reviewer approved.')
  expect(checkLayer1(extractGatedText('decision', { question: 'Merge PR #12 now?', context: 'CI is green. Reviewer approved.' }), 'operator')).toEqual([])
})

// ---------------------------------------------------------------------------
// 3. Layer 1 rules: hard vs soft, audience profiles, false-positive regressions
// ---------------------------------------------------------------------------

test('Layer 1 soft rules (operator): first line bold/25w, paragraphs <= 2 sentences, bullets <= 18w', () => {
  expect(checkLayer1('**Tests pass across all 12 files.**', 'operator')).toEqual([])
  expect(checkLayer1('✅ **Deploy complete.**', 'operator')).toEqual([])
  expect(checkLayer1('## Deploy complete', 'operator')).toEqual([])

  const notBold = checkLayer1('Tests pass across all 12 files.', 'operator')
  expect(notBold).toMatchObject([{ rule: 'first_line_bold', severity: 'soft', line: 1 }])

  const words26 = Array.from({ length: 26 }, (_, i) => `word${i + 1}`).join(' ')
  const tooLong = checkLayer1(`**${words26}**`, 'operator')
  expect(tooLong).toMatchObject([{ rule: 'first_line_words', severity: 'soft', line: 1 }])
  expect(tooLong[0]?.detail).toContain('26 words')

  expect(countSentences('Updated config/load.ts and hydra.toml. All 54 tests pass in 0.67s.')).toBe(2)
  expect(countSentences('Use e.g. legibility_gate = true. It defaults to false.')).toBe(2)
  expect(countSentences('First. Second. Third.')).toBe(3)

  const badPara = checkLayer1('**Done.**\n\nFirst sentence. Second sentence. Third sentence.', 'operator')
  expect(badPara).toMatchObject([{ rule: 'paragraph_sentences', severity: 'soft', line: 3 }])

  const words17 = Array.from({ length: 17 }, (_, i) => `w${i + 1}`).join(' ')
  expect(countWords(`${words17} [docs](https://example.com/long/path)`)).toBe(18)
  expect(checkLayer1(`**Done.**\n- ${words17} [docs](https://example.com/long/path)`, 'operator')).toEqual([])

  const words19 = Array.from({ length: 19 }, (_, i) => `w${i + 1}`).join(' ')
  const badBullet = checkLayer1(`**Done.**\n\n- ${words19}`, 'operator')
  expect(badBullet).toMatchObject([{ rule: 'bullet_words', severity: 'soft', line: 3 }])
})

test('Layer 1 filler rule: rejects narration openers and closing sign-offs; allows status "Now live:" and mid-message asks', () => {
  for (const opener of ["I'll check it now.", 'Let me run tests.', 'Now, checking logs.', 'Now checking logs.', "Now I'll run it.", 'Great, done.', 'Perfect — merged.', 'Sure, on it.']) {
    const hits = checkLayer1(`**${opener}**`, 'operator')
    expect(hits.some(v => v.rule === 'no_filler' && v.severity === 'hard'), opener).toBe(true)
  }
  // Status headlines starting with "Now" and unrelated words must pass.
  for (const ok of ['**Now live: legibility gate is enabled.**', '**Now fixed on main.**', '**Nowhere else calls this function.**']) {
    expect(checkLayer1(ok, 'operator'), ok).toEqual([])
  }

  // Closing filler sign-offs fail.
  expect(checkLayer1('**PR is ready for review.**\n\nLet me know if you want changes.', 'operator'))
    .toMatchObject([{ rule: 'no_filler', severity: 'hard', line: 3 }])
  expect(checkLayer1('**PR is ready for review.**\n\nHope this helps!', 'operator'))
    .toMatchObject([{ rule: 'no_filler', severity: 'hard', line: 3 }])

  // Mid-message "Let me know which..." and concrete closing questions pass.
  const midAsk = '**Two options for the rollout.**\n\nLet me know which branch to merge first.\n\n- Option A: merge tonight\n- Option B: wait for morning'
  expect(checkLayer1(midAsk, 'operator')).toEqual([])
  expect(checkLayer1('**Two options ready.**\n\nLet me know which option you want.', 'operator')).toEqual([])
})

test('Layer 1 bare URL rule: allows [text](url), [url](url), titled links, <url>, <url|label>, and code; blocks bare URLs', () => {
  for (const ok of [
    '**Opened [the PR](https://github.com/o/r/pull/12).**\n\n- <https://example.com/spec>',
    '**PR is ready.**\n\nSee <https://github.com/x/y/pull/1> for details.',
    '**Link forms pass.**\n\nSee [https://example.com/a](https://example.com/a) and [docs](https://example.com/b "API docs").',
    '**Checked `https://example.com/api` in code.**',
    '**Shared <https://example.com/doc|the rollout doc> with the team.**',
  ]) {
    expect(checkLayer1(ok, 'operator'), ok).toEqual([])
  }

  expect(checkLayer1('**PR is ready.**\n\nSee https://github.com/o/r/pull/12 for details.', 'operator'))
    .toMatchObject([{ rule: 'bare_url', severity: 'hard', line: 3 }])
})

test('Layer 1 leading-id rule: blocks raw ids; allows UTF-8, SHA-256, GPT-4, 7-digit counts, dates, and all-caps words', () => {
  for (const ok of [
    '**PR #1295 is ready.**\n- Refund flow (NOCF-143): waiting on bank\n- Commit 3c62fa3c fixed the race',
    '**Q4 plan is set.**',
    '**Summary.**\n- UTF-8 encoding is required\n- SHA-256 checksums match\n- GPT-4 fallback was removed',
    '**Migration stats.**\n- 1500000 rows migrated cleanly\n- 20261223 cutover completed',
    '**COMPLETED: rollout finished.**\n- CANCELLED old job\n- CONFIRMED by ops\n- UNBLOCKED deploy\n- CHANGELOG updated',
  ]) {
    expect(checkLayer1(ok, 'operator'), ok).toEqual([])
  }

  for (const badLine of ['#1295 is ready', 'NOCF-143 failed', '3c62fa3c broke boot', 'C08ABC12345 dropped it', '1585350920160411759 timed out']) {
    const hits = checkLayer1(`**Summary.**\n- ${badLine}`, 'operator')
    expect(hits.some(v => v.rule === 'id_before_word' && v.severity === 'hard'), badLine).toBe(true)
  }
})

test('others audience skips bold first line, paragraph caps, and bullet caps, but enforces hard rules (3, 4, 5)', () => {
  const words22 = Array.from({ length: 22 }, (_, i) => `word${i + 1}`).join(' ')
  const colleagueMsg = `Hey team, quick update on the rollout. First sentence. Second sentence. Third sentence.\n- ${words22}`
  expect(checkLayer1(colleagueMsg, 'operator').map(v => v.rule)).toEqual(['first_line_bold', 'paragraph_sentences', 'bullet_words'])
  expect(checkLayer1(colleagueMsg, 'others')).toEqual([])

  // Both <url> and <url|label> pass on Slack.
  expect(checkLayer1('Check <https://example.com/doc> and <https://example.com/spec|the spec> before deploy.', 'others')).toEqual([])

  // Hard rules (3, 4, 5) still fire for others.
  const badOthers = 'Sure, take a look at https://example.com/doc\n- NOCF-143 is waiting on review'
  expect(checkLayer1(badOthers, 'others').map(v => [v.rule, v.severity])).toEqual([
    ['no_filler', 'hard'],
    ['bare_url', 'hard'],
    ['id_before_word', 'hard'],
  ])
})

test('rendered parser skips top-level and 4-space indented code fences, and checks only the first line of quote blocks', () => {
  const withIndentedFence = [
    '**Config updated.**',
    '',
    '- Example command:',
    '    ```sh',
    '    https://example.com/bare-in-indented-code',
    '    #1295 raw id in indented code',
    '    One. Two. Three. Four.',
    '    ```',
  ].join('\n')
  expect(checkLayer1(withIndentedFence, 'operator')).toEqual([])

  const withQuote = [
    '**Operator note below.**',
    '',
    '> Short quote header.',
    '> Second quoted line with https://example.com/bare and way more than eighteen words that should be skipped by the parser.',
    '> #1295 third quoted line skipped too.',
  ].join('\n')
  expect(checkLayer1(withQuote, 'operator')).toEqual([])

  const badFirstQuote = '**Operator note below.**\n\n> See https://example.com/bare in first quoted line.\n> Second line ignored.'
  expect(checkLayer1(badFirstQuote, 'operator')).toMatchObject([{ rule: 'bare_url', severity: 'hard', line: 3 }])
})

// ---------------------------------------------------------------------------
// 4. Hard vs soft, Layer 2 per audience, target-scoped never-block-twice
// ---------------------------------------------------------------------------

test('soft-only operator violations do not block: allow with softNote and log soft_rules_fired separately', () => {
  const state = createLegibilityState()
  const softOnly = padClean('Plain unbolded summary line.')
  const d = evaluateLegibility(state, 'reply', 'operator', 'reply:1', softOnly, 1000)
  expect(d.action).toBe('allow')
  if (d.action === 'allow') {
    expect(d.softNote).toContain('Legibility note (soft, message was sent)')
    expect(d.softNote).toContain('first line must be bold')
  }
  expect(d.logEntry).toMatchObject({
    tool: 'reply',
    audience: 'operator',
    layer: 1,
    passed: true,
    hard_rules_fired: [],
    soft_rules_fired: ['first_line_bold'],
    rules_fired: ['first_line_bold'],
  })
  d.commit()
  expect(state.pendingDenies.size).toBe(0)
  const hardNext = evaluateLegibility(state, 'reply', 'operator', 'reply:1', padClean('Sure, see https://example.com'), 2000)
  expect(hardNext.action).toBe('deny')
})

test('Layer 2 asks four questions for operator and one question for others; resend (changed or not) passes', () => {
  const bullet = '- Clear short fact about the release check.'
  const longClean = ['**Release checks finished.**', ...Array.from({ length: 22 }, () => bullet)].join('\n')
  expect(longClean.length).toBeGreaterThan(800)

  const opState = createLegibilityState()
  const dOp = evaluateLegibility(opState, 'reply', 'operator', 'reply:1', longClean, 1000)
  expect(dOp.action).toBe('deny')
  if (dOp.action === 'deny') {
    expect(dOp.layer).toBe(2)
    for (const q of LEGIBILITY_RULES.audiences.operator.layer2Questions) expect(dOp.denyReason).toContain(q)
  }
  dOp.commit()

  // Identical resend within 10 minutes passes with changed: false.
  const dOp2 = evaluateLegibility(opState, 'reply', 'operator', 'reply:1', longClean, 2000)
  expect(dOp2.action).toBe('allow')
  expect(dOp2.logEntry).toMatchObject({
    tool: 'reply', audience: 'operator', layer: 2, passed: true, changed: false,
    len_before: longClean.length, len_after: longClean.length,
  })

  // Others audience gets the single colleague question, not the 4 operator questions.
  const othersState = createLegibilityState()
  const longColleague = Array.from({ length: 22 }, () => 'The bank reconciliation check passed after the retry window settled.').join(' ')
  const dOthers = evaluateLegibility(othersState, 'slack_send_message', 'others', 'slack_send_message:C1:', longColleague, 1000)
  expect(dOthers.action).toBe('deny')
  if (dOthers.action === 'deny') {
    expect(dOthers.layer).toBe(2)
    expect(dOthers.denyReason).toContain(LEGIBILITY_RULES.audiences.others.layer2Questions[0]!)
    expect(dOthers.denyReason).not.toContain('renders on a phone')
  }
})

test('never block twice is keyed by (tool, target): unrelated sends do not steal the pass, and parallel blocks both pass on resend', () => {
  const state = createLegibilityState()
  const badA = padClean('Sure, checking https://example.com/a now.')
  const okB = padClean('**Status update for another thread.**')

  // A (reply:111) is blocked.
  const dA1 = evaluateLegibility(state, 'reply', 'operator', 'reply:111', badA, 10_000)
  expect(dA1.action).toBe('deny')
  dA1.commit()

  // Unrelated reply B (reply:222) passes cleanly and must NOT consume reply:111's free pass.
  const dB = evaluateLegibility(state, 'reply', 'operator', 'reply:222', okB, 15_000)
  expect(dB.action).toBe('allow')
  expect(dB.logEntry.len_after).toBeUndefined()
  dB.commit()

  // Rewrite A2 (reply:111) still gets reply:111's free pass and logs before/after against A.
  const rewriteA2 = padClean('**Checked [details](https://example.com/a).**')
  const dA2 = evaluateLegibility(state, 'reply', 'operator', 'reply:111', rewriteA2, 20_000)
  expect(dA2.action).toBe('allow')
  expect(dA2.logEntry).toMatchObject({
    tool: 'reply', layer: 1, passed: true, changed: true,
    len_before: badA.length, len_after: rewriteA2.length,
  })
  dA2.commit()

  // Two gated calls in one turn (reply:111 + slack_send_message:C1:) both block, then both resends pass.
  const bad1 = padClean('Sure, see https://example.com/one')
  const bad2 = padClean('Sure, see https://example.com/two')
  const b1 = evaluateLegibility(state, 'reply', 'operator', 'reply:111', bad1, 30_000)
  const b2 = evaluateLegibility(state, 'slack_send_message', 'others', 'slack_send_message:C1:', bad2, 30_001)
  expect(b1.action).toBe('deny')
  expect(b2.action).toBe('deny')
  b1.commit()
  b2.commit()

  const r1 = evaluateLegibility(state, 'reply', 'operator', 'reply:111', padClean('**Fixed [one](https://example.com/one).**'), 40_000)
  const r2 = evaluateLegibility(state, 'slack_send_message', 'others', 'slack_send_message:C1:', padClean('Fixed [two](https://example.com/two).'), 40_001)
  expect(r1.action).toBe('allow')
  expect(r2.action).toBe('allow')
})

test('edit_message over 800 chars does not alternate block/pass/block on subsequent edits to the same message', () => {
  const state = createLegibilityState()
  const key = targetKeyOf('edit_message', { chat_id: '111', message_id: 'msg-1' })
  const makeLong = (n: number) => ['**Live progress board.**', ...Array.from({ length: 22 }, (_, i) => `- Step ${n}.${i}: reconciliation batch checked.`)].join('\n')

  // Edit 1 (>800 chars): Layer 2 blocks once.
  const e1 = evaluateLegibility(state, 'edit_message', 'operator', key, makeLong(1), 10_000)
  expect(e1.action).toBe('deny')
  if (e1.action === 'deny') expect(e1.layer).toBe(2)
  e1.commit()

  // Edit 2 (resend): passes and records Layer 2 cleared for this edit target.
  const e2 = evaluateLegibility(state, 'edit_message', 'operator', key, makeLong(2), 20_000)
  expect(e2.action).toBe('allow')
  e2.commit()

  // Edit 3 (another >800-char update to the same message within 10 min): passes without re-triggering Layer 2.
  const e3 = evaluateLegibility(state, 'edit_message', 'operator', key, makeLong(3), 30_000)
  expect(e3.action).toBe('allow')
  e3.commit()
})

test('deniedHashes respects the 10-minute window while passedHashes keeps passing', () => {
  const state = createLegibilityState()
  const bad = padClean('**Summary.**\nSee https://example.com/bare')
  const d1 = evaluateLegibility(state, 'reply', 'operator', 'reply:111', bad, 10_000)
  expect(d1.action).toBe('deny')
  d1.commit()

  // Within 10 min, exact same text passes even on another target.
  expect(evaluateLegibility(state, 'reply', 'operator', 'reply:222', bad, 20_000).action).toBe('allow')

  // Past 10 min, both pendingDenies and deniedHashes have expired so the bad text is gated again.
  const expired = 10_000 + LEGIBILITY_RULES.passWindowMs + 1
  expect(evaluateLegibility(state, 'reply', 'operator', 'reply:111', bad, expired).action).toBe('deny')

  // A text that actually passed continues to pass after 10 min.
  const ok = padClean('**Clean summary.**')
  const p1 = evaluateLegibility(state, 'reply', 'operator', 'reply:111', ok, 10_000)
  expect(p1.action).toBe('allow')
  p1.commit()
  expect(evaluateLegibility(state, 'reply', 'operator', 'reply:111', ok, expired).action).toBe('allow')
})

// ---------------------------------------------------------------------------
// 5. Full mod hook integration (register.ts via claude plugin test)
// ---------------------------------------------------------------------------

function wireMod(on: any, opts: { enabled?: boolean; reportError?: boolean; throws?: boolean; toolListThrows?: boolean } = {}) {
  const reports: Array<Record<string, unknown>> = []
  const logs: string[] = []
  let ran = 0
  on('tool.list', () => {
    if (opts.toolListThrows) throw new Error('tool.list unavailable')
    return { value: opts.enabled ? [{ name: 'mcp__plugin_discord_discord__report_legibility_gate', description: '', mcp: true }] : [] }
  })
  on('tool.call', () => { ran++; return { result: 'ok', text: 'ok' } })
  on('mcp.call', (_$: any, e: any) => {
    if (e.tool === 'report_legibility_gate') {
      if (opts.throws) throw new Error('bridge disconnected')
      reports.push(e.args)
      return { value: opts.reportError ? { content: [{ type: 'text', text: 'disabled' }], isError: true } : { content: [{ type: 'text', text: 'recorded' }], isError: false } }
    }
    return { value: { content: [], isError: false } }
  })
  on('ui.log', (_$: any, e: any) => { logs.push(String(e.text ?? JSON.stringify(e))); return { value: undefined } })
  on('session.end', () => ({ sessionId: 's' }))
  return { reports, logs, get ran() { return ran } }
}

test('hook is off by default: allows without denying or calling report_legibility_gate', async ($, on) => {
  const s = wireMod(on, { enabled: false })
  const r = await $.tool.call({ tool: 'mcp__plugin_discord_discord__reply', chat_id: '1', text: padClean('Sure, bare https://example.com') })
  expect(r.deny).toBeUndefined()
  expect(s.ran).toBe(1)
  expect(s.reports).toEqual([])
})

test('hook skips short messages under 200 chars without calling report_legibility_gate', async ($, on) => {
  const s = wireMod(on, { enabled: true })
  const r = await $.tool.call({ tool: 'mcp__plugin_discord_discord__reply', chat_id: '1', text: 'Sure, checking https://example.com' })
  expect(r.deny).toBeUndefined()
  expect(s.ran).toBe(1)
  expect(s.reports).toEqual([])
})

test('hook enabled: soft violation allows call and returns soft note in result.context', async ($, on) => {
  const s = wireMod(on, { enabled: true })
  const r = await $.tool.call({ tool: 'mcp__plugin_discord_discord__reply', chat_id: '1', text: padClean('Plain unbolded lead.') })
  expect(r.deny).toBeUndefined()
  expect(s.ran).toBe(1)
  expect(r.context?.join('\n')).toContain('Legibility note (soft, message was sent)')
  expect(r.context?.join('\n')).toContain('first line must be bold')
  expect(s.reports[0]).toMatchObject({
    tool: 'reply', audience: 'operator', layer: 1, passed: true,
    hard_rules_fired: [], soft_rules_fired: ['first_line_bold'],
  })
})

test('hook enabled: hard violation denies, unrelated short/long send does not steal pass, then resend passes', async ($, on) => {
  const s = wireMod(on, { enabled: true })
  const bad = padClean('Sure, checking PR #1295 now.')
  const r1 = await $.tool.call({ tool: 'mcp__plugin_discord_discord__reply', chat_id: '111', text: bad })
  expect(r1.deny).toContain('Legibility gate (Layer 1)')
  expect(s.ran).toBe(0)

  // Unrelated short send to chat 222 is skipped and does not steal chat 111's pass.
  const unrelatedShort = await $.tool.call({ tool: 'mcp__plugin_discord_discord__reply', chat_id: '222', text: 'ok' })
  expect(unrelatedShort.deny).toBeUndefined()
  expect(s.reports).toHaveLength(1)

  // Resend to chat 111 passes and logs before/after.
  const fixed = padClean('**Checking PR #1295.**')
  const r2 = await $.tool.call({ tool: 'mcp__plugin_discord_discord__reply', chat_id: '111', text: fixed })
  expect(r2.deny).toBeUndefined()
  expect(s.reports).toHaveLength(2)
  expect(s.reports[1]).toMatchObject({
    tool: 'reply', audience: 'operator', layer: 1, passed: true, changed: true,
    first_line_before: 'Sure, checking PR #1295 now.',
    first_line_after: '**Checking PR #1295.**',
  })
})

test('hook gates Runlayer Slack sends with others audience (no soft bold check; hard bare URL blocks)', async ($, on) => {
  const s = wireMod(on, { enabled: true })
  const skipped = await $.tool.call({ tool: 'mcp__plugin_discord_discord__send_to_thread', target: 'pm', type: 'progress', text: padClean('Sure, still running.') })
  expect(skipped.deny).toBeUndefined()
  expect(s.reports).toEqual([])

  const okSlack = await $.tool.call({
    tool: 'mcp__runlayer-plugin__slack_send_message__c0f0',
    channel_id: 'C1',
    message: padClean('Hey team, the payout job finished cleanly after the retry window closed. Everything reconciled with the ledger.'),
  })
  expect(okSlack.deny).toBeUndefined()
  expect(okSlack.context).toBeUndefined()
  expect(s.reports[0]).toMatchObject({ tool: 'slack_send_message', audience: 'others', passed: true, hard_rules_fired: [], soft_rules_fired: [] })

  const badSlack = await $.tool.call({
    tool: 'mcp__runlayer-plugin__slack_send_message__c0f0',
    channel_id: 'C1',
    message: padClean('Take a look at https://example.com/report when you have a moment.'),
  })
  expect(badSlack.deny).toContain('mask bare URL')
  expect(s.reports[1]).toMatchObject({ tool: 'slack_send_message', audience: 'others', layer: 1, passed: false, hard_rules_fired: ['bare_url'] })
})

test('hook fails open when daemon rejects report_legibility_gate', async ($, on) => {
  const s = wireMod(on, { enabled: true, reportError: true })
  const r = await $.tool.call({ tool: 'mcp__plugin_discord_discord__reply', chat_id: '1', text: padClean('Sure, bare https://example.com') })
  expect(r.deny).toBeUndefined()
  expect(s.ran).toBe(1)
})

test('hook fails open and logs when daemon call throws', async ($, on) => {
  const s = wireMod(on, { enabled: true, throws: true })
  const r = await $.tool.call({ tool: 'mcp__plugin_discord_discord__reply', chat_id: '1', text: padClean('Sure, bare https://example.com') })
  expect(r.deny).toBeUndefined()
  expect(s.ran).toBe(1)
  expect(s.logs.join('\n')).toContain('legibility-gate error (allowed):')
})

test('hook fails open and logs when tool.list throws', async ($, on) => {
  const s = wireMod(on, { toolListThrows: true })
  const r = await $.tool.call({ tool: 'mcp__plugin_discord_discord__reply', chat_id: '1', text: padClean('Sure, bare https://example.com') })
  expect(r.deny).toBeUndefined()
  expect(s.ran).toBe(1)
  expect(s.logs.join('\n')).toContain('legibility-gate error (allowed):')
})

test('denied reply leaves chat unanswered for reply guard; resent reply answers it', async ($, on) => {
  const sentReplies: string[] = []
  on('prompt.submit', (_$: any, e: any) => ({ text: e.text }))
  on('tool.list', () => ({ value: [{ name: 'mcp__plugin_discord_discord__report_legibility_gate', description: '', mcp: true }] }))
  on('tool.call', () => ({ result: 'ok', text: 'ok' }))
  on('classic.Stop', () => ({}))
  on('mcp.call', (_$: any, e: any) => {
    if (e.tool === 'reply') sentReplies.push(String(e.args.text))
    return { value: { content: [{ type: 'text', text: 'recorded' }], isError: false } }
  })
  await $.prompt.submit({
    text: '<channel source="plugin:discord:discord" chat_id="111" message_id="9" user="op" user_id="1" ts="t">\nhi\n</channel>',
    wait: false,
    origin: { kind: 'channel', server: 'plugin:discord:discord' },
  })
  const d1 = await $.tool.call({ tool: 'mcp__plugin_discord_discord__reply', chat_id: '111', text: padClean('Sure, bare https://example.com') })
  expect(d1.deny).toBeDefined()
  const d2 = await $.tool.call({ tool: 'mcp__plugin_discord_discord__reply', chat_id: '111', text: padClean('**Bold answer.**') })
  expect(d2.deny).toBeUndefined()
  await $.classic.Stop({ stop_hook_active: false, last_assistant_message: 'fallback', background_tasks: [], session_crons: [] })
  expect(sentReplies).toEqual([])
})

test('shortened resend under 200 chars to same target after a hard deny is logged, passes, and clears pending deny', async ($, on) => {
  const s = wireMod(on, { enabled: true })
  const bad = padClean('Sure, checking PR #1295 now.')
  const r1 = await $.tool.call({ tool: 'mcp__plugin_discord_discord__reply', chat_id: '1', text: bad })
  expect(r1.deny).toBeDefined()

  const tight = '**Checking PR #1295.**'
  const r2 = await $.tool.call({ tool: 'mcp__plugin_discord_discord__reply', chat_id: '1', text: tight })
  expect(r2.deny).toBeUndefined()
  expect(s.reports).toHaveLength(2)
  expect(s.reports[1]).toMatchObject({
    passed: true, changed: true, len_after: tight.length, first_line_after: tight,
  })

  // Next unrelated 200+ char bad message to the same target IS gated again (pending deny was cleared).
  const r3 = await $.tool.call({ tool: 'mcp__plugin_discord_discord__reply', chat_id: '1', text: padClean('**Next.**\nSee https://example.com/bare') })
  expect(r3.deny).toBeDefined()
})

test('failed tool call (isError: true) does not receive a "message was sent" soft note', async ($, on) => {
  on('tool.list', () => ({ value: [{ name: 'mcp__plugin_discord_discord__report_legibility_gate', description: '', mcp: true }] }))
  on('tool.call', () => ({ result: 'Error: 500', text: 'Error: 500', isError: true }))
  on('mcp.call', () => ({ value: { content: [{ type: 'text', text: 'recorded' }], isError: false } }))
  const r = await $.tool.call({ tool: 'mcp__plugin_discord_discord__reply', chat_id: '1', text: padClean('Plain unbolded lead.') })
  expect(r.isError).toBe(true)
  expect(r.context).toBeUndefined()
})

test('session.end clears per-session deny state', async ($, on) => {
  const s = wireMod(on, { enabled: true })
  const bad = padClean('Sure, bare https://example.com')
  const r1 = await $.tool.call({ tool: 'mcp__plugin_discord_discord__reply', chat_id: '1', text: bad })
  expect(r1.deny).toBeDefined()
  await $.session.end({ reason: 'clear' } as any)
  const r2 = await $.tool.call({ tool: 'mcp__plugin_discord_discord__reply', chat_id: '1', text: bad })
  expect(r2.deny).toBeDefined()
  expect(s.ran).toBe(0)
})
