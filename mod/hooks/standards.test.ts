import { expect, test } from 'claude-code/testing'
import { describeReach, mayApply, namesTool } from './standards.ts'

const REPLY = 'mcp__plugin_discord_discord__reply', DRAFT = 'mcp__runlayer-plugin__slack_send_message_draft__a1b2', MAIL = 'mcp__claude_ai_Mail__create_draft'
const page = (...names: string[]) => names.map(n => `[${n} page] text`).join('\n\n')
const long = (head: string): string => head + '\n- Config reloads live without restarting running sessions.'.repeat(5)
const URL = 'See https://example.com/report when you can.'

/** A daemon that serves standards as infra/standards.ts does: each once per Claude session id, the unseen ones together. */
function wire(on: any, opts: { standards?: Record<string, string[]>; gate?: boolean; fails?: 'error' | 'throws'; describe?: (covered: string[]) => string } = {}) {
  const s = { standards: opts.standards ?? { tone: ['reply', 'slack_send_message_draft', 'create_draft'] }, asked: [] as any[], reports: [] as any[], logs: [] as string[], ran: 0, id: 'c1' }
  const shown = new Set<string>()
  const tool = (name: string, description = '') => ({ name: `mcp__plugin_discord_discord__${name}`, description, mcp: true })
  const describe = opts.describe ?? ((covered: string[]) => describeReach(covered, 'Returns the standards.'))
  on('tool.list', () => {
    const covered = Object.values(s.standards).flat()
    return { value: [...(covered.length ? [tool('take_standards', describe(covered))] : []), ...(opts.gate ? [tool('report_legibility_gate')] : [])] }
  })
  on('session.id', () => ({ value: s.id }))
  on('session.end', () => ({ sessionId: s.id }))
  on('tool.call', () => { s.ran++; return { result: 'ok', text: 'ok' } })
  on('ui.log', (_$: any, e: any) => { s.logs.push(JSON.stringify(e)); return { value: undefined } })
  on('mcp.call', (_$: any, e: any) => {
    const text = (t: string, isError = false) => ({ value: { content: [{ type: 'text', text: t }], isError } })
    if (e.tool === 'report_legibility_gate') { s.reports.push(e.args); return text('recorded') }
    if (e.tool !== 'take_standards') return text('')
    if (opts.fails === 'throws') throw new Error('bridge gone')
    if (opts.fails === 'error') return text('take_standards failed: EACCES', true)
    s.asked.push(e.args)
    const { claude_session_id: id, tool_name: called } = e.args
    const unseen = Object.keys(s.standards).filter(n => s.standards[n]!.some(entry => namesTool(entry, called)) && !shown.has(`${n} ${id}`))
    unseen.forEach(n => shown.add(`${n} ${id}`))
    return text(page(...unseen))
  })
  return s
}
const call = async ($: any, tool: string, args: Record<string, unknown> = {}): Promise<string | undefined> => (await $.tool.call({ tool, ...args })).deny
const draft = ($: any, message: string, more: Record<string, unknown> = {}) => call($, DRAFT, { channel_id: 'C1', message, ...more })

test('an entry names a tool by its whole name, or its end after a __, a connector\'s hash left out', () => {
  for (const [entry, tool] of [['reply', REPLY], ['reply', 'reply'], ['Bash', 'Bash'], [REPLY, REPLY], ['slack_send_message_draft', DRAFT], [DRAFT, DRAFT], ['create_draft', MAIL], ['create_draft', 'mcp__runlayer-plugin__create_draft__33156c00200fedfa']]) {
    expect([entry, tool, namesTool(entry!, tool!)]).toEqual([entry, tool, true])
  }
  for (const [entry, tool] of [['reply', 'mcp__arti__arti_reply_to_comment__707f'], ['reply', 'mcp__reply__search'], ['reply', 'mcp__reply__feed'], ['draft', MAIL], ['slack_send_message', DRAFT], ['Bash', 'BashOutput']]) {
    expect([entry, tool, namesTool(entry!, tool!)]).toEqual([entry, tool, false])
  }
})

test('the tools are read from the description; a list cut short may name any', () => {
  const said = describeReach(['reply', 'create_draft'], 'Returns the standards.')
  expect([REPLY, MAIL, 'Bash'].map(t => mayApply(said, t))).toEqual([true, true, false])
  const cut = describeReach(Array.from({ length: 40 }, (_, i) => `some_tool_${i}`), 'Returns the standards.').slice(0, 300)
  expect(mayApply(cut, 'Bash')).toBe(true)
})

test('the first call to a tool a standard applies to is stopped, of hydra or any connector, and the next passes', async ($, on) => {
  const s = wire(on)
  for (const [i, tool] of [REPLY, DRAFT, MAIL].entries()) {
    s.id = `s${i}`
    expect(await call($, tool, { chat_id: '1', text: 'hi' })).toBe(page('tone'))
    expect(await call($, tool, { chat_id: '2', text: 'other words' })).toBeUndefined()
  }
  expect(s.ran).toBe(3)
  // Nothing of the call is told but the tool's name.
  expect(s.asked[0]).toEqual({ claude_session_id: 's0', tool_name: REPLY })
})

test('a call no standard applies to makes no daemon call', async ($, on) => {
  const s = wire(on)
  for (const tool of ['Read', 'mcp__arti__arti_reply_to_comment__707f', 'mcp__plugin_discord_discord__react']) expect(await call($, tool, { file_path: '/x', chat_id: '1' })).toBeUndefined()
  expect(s.asked).toEqual([])
  expect(s.ran).toBe(3)
})

test('two standards on one tool make one stop; on different tools, one each', async ($, on) => {
  const s = wire(on, { standards: { tone: ['reply'], facts: ['reply', 'create_draft'], mail: ['create_draft'] } })
  expect(await call($, REPLY)).toBe(page('tone', 'facts'))
  expect(await call($, REPLY)).toBeUndefined()
  expect(await call($, MAIL)).toBe(page('mail'))
  expect(await call($, MAIL)).toBeUndefined()
  expect(s.ran).toBe(2)
})

test('a config edit reaches the running session at its next call', async ($, on) => {
  const s = wire(on, { standards: {} })
  expect(await call($, MAIL)).toBeUndefined()
  s.standards = { tone: ['reply'] }
  expect(await call($, MAIL)).toBeUndefined()
  expect(s.asked).toEqual([])
  s.standards = { tone: ['reply', 'create_draft'] }
  expect(await call($, MAIL)).toBe(page('tone'))
})

test('a list cut short still stops a call a standard applies to, and only that', async ($, on) => {
  wire(on, { describe: covered => describeReach([...Array.from({ length: 40 }, (_, i) => `some_tool_${i}`), ...covered], '').slice(0, 300) })
  expect(await call($, 'Read', { file_path: '/x' })).toBeUndefined()
  expect(await call($, MAIL)).toBe(page('tone'))
})

test('a failure lets the call through and logs none of it', async ($, on) => {
  const s = wire(on, { fails: 'error' })
  expect(await draft($, 'secret words')).toBeUndefined()
  expect(s.ran).toBe(1)
  expect(s.logs.join('')).toContain('standards not shown')
  expect(s.logs.join('')).not.toContain('secret words')
})

test('a bridge that throws lets the call through', async ($, on) => {
  const s = wire(on, { fails: 'throws' })
  expect(await draft($, 'hi')).toBeUndefined()
  expect(s.ran).toBe(1)
})

test('a standard and the gate: one stop carries both, and the next call passes', async ($, on) => {
  const s = wire(on, { gate: true })
  const stop = await draft($, long(URL))
  expect(stop!.startsWith(page('tone'))).toBe(true)
  expect(stop).toContain('mask bare URL')
  expect(await draft($, long(URL))).toBeUndefined()
  expect(s.ran).toBe(1)
  // The gate's own record of a stop and its resend stays whole.
  expect(s.reports.map(r => r.passed)).toEqual([false, true])
})

// Guards: a second call made before the session read the first one's stop using up the first one's pass.
test('a standard and the gate: a call to another channel is checked as usual, and the stopped call\'s resend still passes', async ($, on) => {
  const s = wire(on, { gate: true })
  expect(await draft($, long('Could you check the report?'))).toBe(page('tone'))
  expect(await draft($, long(`${URL} Elsewhere.`), { channel_id: 'C2' })).toContain('mask bare URL')
  expect(await draft($, long(URL))).toBeUndefined()
  // The pass is spent: other words to the same channel are checked.
  expect(await draft($, long(`${URL} Third.`))).toContain('mask bare URL')
  expect(s.ran).toBe(1)
})

test('two calls to a tool the gate does not check: only the first is stopped, and its resend passes', async ($, on) => {
  const s = wire(on, { gate: true })
  expect(await call($, MAIL, { to: 'a', body: URL })).toBe(page('tone'))
  expect(await call($, MAIL, { to: 'b', body: URL })).toBeUndefined()
  expect(await call($, MAIL, { to: 'a', body: `${URL} Again.` })).toBeUndefined()
  expect(s.ran).toBe(2)
  expect(s.reports).toEqual([])
})

// Guards: a pass the session never used hiding the next day's standard.
test('a standard and the gate: an unused pass lets a call past the gate only, not past a standard', async ($, on) => {
  const s = wire(on, { gate: true })
  expect(await draft($, 'hi')).toBe(page('tone'))
  s.id = 'new-day'
  const stop = await draft($, long(URL))
  expect(stop).toContain('[tone page]')
  expect(stop).toContain('mask bare URL')
  expect(await draft($, long(URL))).toBeUndefined()
})

test('a standard and the gate: a /clear drops an unused pass', async ($, on) => {
  const s = wire(on, { gate: true })
  expect(await draft($, 'hi')).toBe(page('tone'))
  await $.session.end({ reason: 'clear' } as any)
  s.standards = {}
  expect(await draft($, long(URL))).toContain('mask bare URL')
})

test('a standard and the gate: a rewrite the gate would stop passes, and neither call is reported', async ($, on) => {
  const s = wire(on, { gate: true })
  expect(await draft($, long('Could you check the report?'))).toBe(page('tone'))
  expect(await draft($, long(URL))).toBeUndefined()
  expect(s.reports).toEqual([])
})

// Guards: one call stopped twice, when the tool fails and the session sends the same text again.
test('a standard and the gate: a resend the tool refuses is not stopped when it is sent again', async ($, on) => {
  wire(on, { gate: true })
  expect(await draft($, 'hi')).toBe(page('tone'))
  for (let i = 0; i < 3; i++) expect(await draft($, long(URL))).toBeUndefined()
})

// Guards: the resend of a call the gate stopped just before midnight being stopped again for the new day's standard.
test('a standard and the gate: the resend of a call the gate stopped is not stopped for a standard', async ($, on) => {
  const s = wire(on, { gate: true })
  await draft($, 'first')
  await draft($, 'first')
  expect(await draft($, long(URL))).toContain('mask bare URL')
  s.id = 'new-day'
  expect(await draft($, long(URL))).toBeUndefined()
  expect(await draft($, 'next')).toBe(page('tone'))
})

test('a pass left from before a /clear does not hide the standard from the new session', async ($, on) => {
  const s = wire(on)
  expect(await draft($, 'hi')).toBe(page('tone'))
  await $.session.end({ reason: 'clear' } as any)
  s.id = 'c2'
  expect(await draft($, 'hi')).toBe(page('tone'))
})

test('a subagent\'s call passes, and leaves the showing and the pass to the session', async ($, on) => {
  const s = wire(on, { gate: true })
  expect(await draft($, 'hi', { agentId: 'a1' })).toBeUndefined()
  expect(s.asked).toEqual([])
  expect(await draft($, 'hi')).toBe(page('tone'))
  expect(await draft($, 'mine', { agentId: 'a1' })).toBeUndefined()
  expect(await draft($, long(URL))).toBeUndefined()
})

test('the model cannot take the standards itself', async ($, on) => {
  const s = wire(on)
  expect(await call($, 'mcp__plugin_discord_discord__take_standards', { claude_session_id: 'c1', tool_name: REPLY })).toContain('hydra shows the standards itself')
  expect(s.ran).toBe(0)
})
