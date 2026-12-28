import { expect, test } from 'claude-code/testing'

const DRAFT = 'mcp__runlayer-plugin__slack_send_message_draft__a1b2'
const PAGE = '[plain-words page] The draft was not made yet.\n\n- Put the question first.'
const long = (head: string): string => head + '\n- Config reloads live without restarting running sessions.'.repeat(5)
const URL = 'See https://example.com/report when you can.'

/** A daemon that shows the page once per Claude session id, as infra/writing-rules.ts does. */
function wire(on: any, opts: { rules?: boolean; gate?: boolean; fails?: 'error' | 'throws' } = {}) {
  const s = { asked: [] as string[], reports: [] as any[], logs: [] as string[], ran: 0, id: 'c1' }
  const shown = new Set<string>()
  const tool = (name: string) => ({ name: `mcp__plugin_discord_discord__${name}`, description: '', mcp: true })
  on('tool.list', () => ({ value: [...(opts.rules === false ? [] : [tool('take_writing_rules')]), ...(opts.gate ? [tool('report_legibility_gate')] : [])] }))
  on('session.id', () => ({ value: s.id }))
  on('session.end', () => ({ sessionId: s.id }))
  on('tool.call', () => { s.ran++; return { result: 'ok', text: 'ok' } })
  on('ui.log', (_$: any, e: any) => { s.logs.push(JSON.stringify(e)); return { value: undefined } })
  on('mcp.call', (_$: any, e: any) => {
    const text = (t: string, isError = false) => ({ value: { content: [{ type: 'text', text: t }], isError } })
    if (e.tool === 'report_legibility_gate') { s.reports.push(e.args); return text('recorded') }
    if (e.tool !== 'take_writing_rules') return text('')
    if (opts.fails === 'throws') throw new Error('bridge gone')
    if (opts.fails === 'error') return text('take_writing_rules failed: ENOENT', true)
    const id = e.args.claude_session_id
    s.asked.push(id)
    if (shown.has(id)) return text('')
    shown.add(id)
    return text(PAGE)
  })
  return s
}
const draft = ($: any, message: string, more: Record<string, unknown> = {}) => $.tool.call({ tool: DRAFT, channel_id: 'C1', message, ...more })

test('writing rules: the first draft is stopped with the page, at any length, and the resend passes', async ($, on) => {
  const s = wire(on)
  expect((await draft($, 'ok')).deny).toBe(PAGE)
  expect(s.ran).toBe(0)
  expect((await draft($, 'ok')).deny).toBeUndefined()
  expect((await draft($, 'another', { channel_id: 'C2' })).deny).toBeUndefined()
  expect(s.ran).toBe(2)
})

test('writing rules: every name the Slack draft tool goes by is stopped, and no other tool is', async ($, on) => {
  const s = wire(on)
  for (const tool of ['mcp__runlayer-plugin__slack_send_message__c0f0', 'mcp__slack__slack_schedule_message', 'mcp__plugin_discord_discord__reply', 'Read']) {
    expect((await $.tool.call({ tool, channel_id: 'C1', chat_id: '1', message: 'hi', text: 'hi', file_path: '/x' } as any)).deny).toBeUndefined()
  }
  expect(s.asked).toEqual([])
  for (const [i, tool] of ['mcp__slack__slack_send_message_draft', 'mcp__claude_ai_Acme_-_Slack__slack_send_message_draft', DRAFT].entries()) {
    s.id = `s${i}`
    expect((await $.tool.call({ tool, channel_id: `D${i}`, message: 'hi' } as any)).deny).toBe(PAGE)
  }
})

test('writing rules: off, no page is asked for', async ($, on) => {
  const s = wire(on, { rules: false })
  expect((await draft($, 'hi')).deny).toBeUndefined()
  expect(s.asked).toEqual([])
})

test('writing rules: a failure lets the draft through and logs none of it', async ($, on) => {
  const s = wire(on, { fails: 'error' })
  expect((await draft($, 'secret words')).deny).toBeUndefined()
  expect(s.ran).toBe(1)
  expect(s.logs.join('')).toContain('writing rules not shown')
  expect(s.logs.join('')).not.toContain('secret words')
})

test('writing rules: a bridge that throws lets the draft through', async ($, on) => {
  const s = wire(on, { fails: 'throws' })
  expect((await draft($, 'hi')).deny).toBeUndefined()
  expect(s.ran).toBe(1)
})

test('writing rules with the legibility gate: one stop carries both, and the resend passes', async ($, on) => {
  const s = wire(on, { gate: true })
  const stop = await draft($, long(URL))
  expect(stop.deny).toContain('mask bare URL')
  expect(stop.deny).toContain(PAGE)
  expect((await draft($, long(URL))).deny).toBeUndefined()
  expect(s.ran).toBe(1)
})

test('writing rules with the legibility gate: a rewrite the gate would stop still passes, once, and neither call is logged', async ($, on) => {
  const s = wire(on, { gate: true })
  expect((await draft($, long('Could you check the report?'))).deny).toBe(PAGE)
  expect((await draft($, long(URL))).deny).toBeUndefined()
  expect(s.reports).toEqual([])
  expect((await draft($, long(`${URL} Again.`))).deny).toContain('mask bare URL')
})

// Guards: one draft stopped twice, when Slack refuses the resend and the session sends the same text again.
test('writing rules with the legibility gate: a resend Slack refuses is not stopped when it is sent again', async ($, on) => {
  wire(on, { gate: true })
  expect((await draft($, 'hi')).deny).toBe(PAGE)
  for (let i = 0; i < 3; i++) expect((await draft($, long(URL))).deny).toBeUndefined()
})

test('writing rules: a pass left from before a /clear does not hide the page from the new session', async ($, on) => {
  const s = wire(on)
  expect((await draft($, 'hi')).deny).toBe(PAGE)
  await $.session.end({ reason: 'clear' } as any)
  s.id = 'c2'
  expect((await draft($, 'hi')).deny).toBe(PAGE)
})

// Guards: the resend of a draft the gate stopped just before midnight being stopped again for the new day's page.
test('writing rules: the resend of a draft the gate stopped is not stopped for the page', async ($, on) => {
  const s = wire(on, { gate: true })
  await draft($, 'first')
  await draft($, 'first')
  expect((await draft($, long(URL))).deny).toContain('mask bare URL')
  s.id = 'new-day'
  expect((await draft($, long(URL))).deny).toBeUndefined()
  expect((await draft($, 'next')).deny).toBe(PAGE)
})

test('writing rules: a subagent\'s draft passes and leaves the showing to the session', async ($, on) => {
  const s = wire(on)
  expect((await draft($, 'hi', { agentId: 'a1' })).deny).toBeUndefined()
  expect(s.asked).toEqual([])
  expect((await draft($, 'hi')).deny).toBe(PAGE)
})

// Guards: a subagent's draft to the same channel using up the pass, so the session's resend is stopped a second time.
test('writing rules: a subagent\'s draft between the stop and the resend leaves the pass to the session', async ($, on) => {
  wire(on, { gate: true })
  expect((await draft($, 'hi')).deny).toBe(PAGE)
  expect((await draft($, 'mine', { agentId: 'a1' })).deny).toBeUndefined()
  expect((await draft($, long(URL))).deny).toBeUndefined()
})

test('writing rules: the model cannot take the page itself', async ($, on) => {
  const s = wire(on)
  expect((await $.tool.call({ tool: 'mcp__plugin_discord_discord__take_writing_rules', claude_session_id: 'c1' } as any)).deny).toContain('hydra shows the writing rules itself')
  expect(s.ran).toBe(0)
})
