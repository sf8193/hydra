// A send_to_thread that the delivery gate refuses is not "delivered": the sender is told the cause and the one remedy, whoever the sender
// is and whichever refusal it was (a drifted policy, a start not yet verified). The target's thread hears it once, under the engine
// the session really runs on.
import { afterEach, describe, expect, test } from 'bun:test'
import { gateway } from '../../infra/config.js'
import { transport } from '../../sessions/bridge-transport.js'
import { executeTool } from '../../app/bridge-dispatch.js'
import { registry } from '../../sessions/registry.js'
import { engines } from '../../sessions/engine-instances.js'
import { ENGINES, engineProfile } from '../../shared/engines/index.js'
import { _setHydraConfigForTesting } from '../../infra/hydra-config.js'
import { endVerifying, startVerifying } from '../../app/restricted.js'
import { type LaunchPolicy } from '../../shared/launch-policy.js'
import { policyIdFor } from '../../app/restricted.js'
import { threadNotices } from '../../shared/notice-limit.js'
import type { HydraConfig, Specialist } from '../../config/types.js'
import { codexAdapter } from './codex-adapter.js'
import './arm-gate.js'
import { bindDeliveryNotice } from '../../sessions/delivery-notice.js'
import { OPERATOR_QUOTE_HOWTO } from '../../shared/tool-definitions.js'
import { readDiscordLink } from '../../gateways/discord-link.js'
import { readSlackLink } from '../../gateways/slack-link.js'
import { _setDaemonStartedAtForTesting, paneProbe, senderRefusal } from '../../sessions/occupancy.js'
import type { BlockingKind } from '../../engines/engine-adapter.js'

process.stderr.write = (() => true) as any

const spec = (over: Partial<Specialist> = {}): Specialist => ({ id: 'ops', workdir: '/srv/ops', reachableBy: [], sessions: 'shared', maxSessions: 20, renamedFrom: [], restricted: false, ...over }) as Specialist
const configure = (over: Partial<Specialist> = {}): void => _setHydraConfigForTesting({
  operator: 'op', connectors: {}, gateways: {}, slackApps: {}, places: {}, schedules: {}, rules: [],
  people: { op: { id: 'op', addresses: ['discord:100000000000000001'], roles: [], name: 'op' } },
  specialists: { ops: spec(over) },
  sessionNotes: 'rolling',   // the refusal wording for a plain send names its note
} as HydraConfig)
const operatorPolicy: LaunchPolicy = { specialist: 'ops', restricted: false, id: 'operator' }
// The session was born as the operator's; hydra.toml now restricts the specialist.
const drift = () => configure({ restricted: true, tools: ['Read'], mcpServerNames: [] })
const REMEDY = (name: string) => `hydra kill ${name}`

const ids: string[] = []
function session(id: string, over: Record<string, unknown> = {}) {
  ids.push(id)
  registry.set(id, {
    sessionId: id, tmuxName: `${id}-tmux`, topic: 't', threadId: `th-${id}`, createdAt: Date.now(), lastActive: Date.now(), listening: false,
    engine: 'claude', policy: operatorPolicy, sessionType: 'thread_owner', adapter: Object.assign(Object.create(engines.claude), { liveness: () => 'alive' }), ...over,
  } as any)
  return registry.get(id)!
}
const bridgeConn = (id: string) => { const written: any[] = []; return { conn: { sessionId: id, socket: { destroyed: false, write: (s: string) => { written.push(JSON.parse(s)); return true } } } as any, written } }

let posted: [string, string][] = []
const realSend = gateway.send
const watch = () => { posted = []; threadNotices.clear(); (gateway as any).send = async (c: string, t: string) => { posted.push([c, t]); return { id: 'm', channelId: c } } }
afterEach(() => {
  ;(gateway as any).send = realSend
  _setHydraConfigForTesting(undefined)
  for (const id of ids.splice(0)) { endVerifying(id); registry.delete(id); transport.bridges.delete(id); transport.messageQueues.delete(id) }
})
const textOf = (r: any): string => r.content[0].text
const toThread = (thread: string) => posted.filter(([c]) => c === thread).map(([, t]) => t)

describe('the sender is told when the gate refused the message', () => {
  const setup = () => {
    configure(); watch()
    const target = session('t1')
    const { conn, written } = bridgeConn('t1'); transport.bridges.set('t1', conn)
    drift()
    return { target, written }
  }
  const senders: [string, () => string][] = [
    ['a spawned session', () => session('s1', { tmuxName: 'spawned', threadId: 'th-s1', policy: undefined }).sessionId],
    ['a specialist session', () => session('s2', { tmuxName: 'ops2', threadId: 'th-s2', policy: { specialist: 'ops', restricted: false, id: 'operator' } }).sessionId],
    ['main', () => 'main'],
  ]
  for (const [who, make] of senders) {
    for (const type of ['progress', 'result'])
      test(`${who} (${type}): an error naming the cause and the remedy, never "delivered" or "sent"`, async () => {
        const { target, written } = setup()
        const from = make()
        const r = await executeTool('send_to_thread', { target: target.tmuxName, type, text: 'hello' }, from)
        expect(r.isError).toBe(true)
        const text = textOf(r)
        expect(text).toContain('nothing was delivered')
        expect(text).toContain(REMEDY(target.tmuxName))
        expect(text).not.toMatch(/^(delivered|sent)/)
        expect(written.filter(m => m.type === 'notification')).toEqual([])
      })
  }

  test('a start that has not been verified is a refusal too: the sender hears it, with its own cause', async () => {
    drift(); watch()
    const target = session('t2', { sessionType: 'thread_owner', policy: { specialist: 'ops', restricted: true, workdir: '/srv/ops', tools: ['Read'], servers: [], id: policyIdFor('/srv/ops', ['Read'], []) } }); startVerifying('t2')
    const r = await executeTool('send_to_thread', { target: target.tmuxName, type: 'result', text: 'hello' }, session('s3', { tmuxName: 'spawned3', policy: undefined }).sessionId)
    expect(r.isError).toBe(true)
    expect(textOf(r)).toContain('still being checked against its policy')
  })

  test('the control: a session the gate does not refuse is still told "sent"', async () => {
    configure(); watch()
    const target = session('t3')
    const { conn, written } = bridgeConn('t3'); transport.bridges.set('t3', conn)
    const r = await executeTool('send_to_thread', { target: target.tmuxName, type: 'result', text: 'hello' }, session('s4', { tmuxName: 'spawned4', policy: undefined }).sessionId)
    expect(r.isError).toBeFalsy()
    expect(textOf(r)).toMatch(/^(delivered|sent)/)
    expect(written.filter(m => m.type === 'notification')).toHaveLength(1)
  })
})

describe('one refusal, one notice, under the engine the session runs on', () => {
  test('a refused send_to_thread puts the refusal once in the target\'s thread, and no line names Codex for a Claude session', async () => {
    configure(); watch()
    const target = session('t4')
    const { conn } = bridgeConn('t4'); transport.bridges.set('t4', conn)
    drift()
    await executeTool('send_to_thread', { target: target.tmuxName, type: 'result', text: 'hello' }, session('s5', { tmuxName: 'spawned5', policy: undefined }).sessionId)
    await Bun.sleep(30)
    const notices = toThread('th-t4').filter(t => t.startsWith('⚠️'))
    expect(notices).toHaveLength(1)
    expect(notices[0]).toContain(REMEDY(target.tmuxName))
    expect(toThread('th-t4').join('\n')).not.toContain('Codex')
  })

  test('a rejection that no gate announced is said once, labelled with the session\'s own engine', async () => {
    configure(); watch()
    const claude = session('t5'); const codex = session('t6', { engine: 'codex' })
    const { emit } = await import('../../infra/event-bus.js')
    emit('delivery:failed', { sessionId: claude.sessionId, status: 'rejected', reason: 'busy', messageId: 'm-1' })
    emit('delivery:failed', { sessionId: codex.sessionId, status: 'rejected', reason: 'busy', messageId: 'm-2' })
    await Bun.sleep(30)
    expect(toThread('th-t5')).toEqual(['⚠️ Claude delivery was rejected (message m-1): busy'])
    expect(toThread('th-t6')).toEqual(['⚠️ Codex delivery was rejected (message m-2): busy'])
  })
})

// ── review round: nothing is shown or recorded for a refused message; the other outcomes are worded exactly ──
import { tmpdir } from 'os'
import { writeFileSync } from 'fs'
import { join } from 'path'
import { deliveryWait } from '../../app/bridge-dispatch.js'
import { registerProtocol } from '../../sessions/protocol-registry.js'
import { CodexEngineAdapter } from '../../engines/codex-engine-adapter.js'

bindDeliveryNotice()

const accepts = { status: 'accepted', via: 'bridge-socket' }
const claudeWith = (deliver: (...a: any[]) => Promise<unknown>) => Object.assign(Object.create(engines.claude), { liveness: () => 'alive', deliver })
const results: [string, string, string][] = []
registerProtocol('send-refusal-test', {
  getByThread: () => false, isParticipant: id => id === 'pp-sender', onReply: () => {}, onDisconnect: () => {}, onReconnect: () => {},
  onChildResult: (child, target, text) => { results.push([child, target, text]); return true },
})
const file = join(tmpdir(), 'send-refusal-attachment.txt'); writeFileSync(file, 'x')
const sender = (id: string, over: Record<string, unknown> = {}) => session(id, { tmuxName: `${id}-name`, policy: undefined, ...over }).sessionId
const send = (target: string, from: string, extra: Record<string, unknown> = {}) => executeTool('send_to_thread', { target, type: 'result', text: 'hello', ...extra }, from)

describe('a refused message is neither shown nor recorded', () => {
  for (const [label, extra, from] of [
    ['a send with a file (posted in full)', { files: [file] }, () => sender('r2')],
    ['a send from a protocol participant', {}, () => sender('pp-sender')],
  ] as [string, Record<string, unknown>, () => string][]) {
    test(`${label}: no text in the target's thread, no note in the sender's, no protocol result`, async () => {
      configure(); watch(); results.length = 0
      const target = session('rt-' + label.length)
      transport.bridges.set(target.sessionId, bridgeConn(target.sessionId).conn)
      drift()
      const r = await send(target.tmuxName, from(), extra)
      expect(r.isError).toBe(true)
      expect(textOf(r)).toContain('nothing was posted or sent')
      expect(toThread(target.threadId).filter(t => !t.startsWith('⚠️'))).toEqual([])
      expect(posted.filter(([c]) => c !== target.threadId)).toEqual([])
      expect(results).toEqual([])
    })
  }
})

describe('a message the gate let through but the session did not take', () => {
  const adapterOf = (deliver: (...a: any[]) => Promise<unknown>) => claudeWith(deliver)
  for (const [label, extra, from] of [
    ['with a file', { files: [file] }, () => sender('u2')],
    ['from a protocol participant', {}, () => sender('pp-sender')],
  ] as [string, Record<string, unknown>, () => string][]) {
    test(`rejected (${label}): says it is posted but not taken, the cause, and a retry hint when retryable; no protocol result`, async () => {
      configure(); watch(); results.length = 0
      const target = session('ut-' + label.length, { adapter: adapterOf(async () => ({ status: 'rejected', retryable: true, reason: 'the session is busy' })) })
      const r = await send(target.tmuxName, from(), extra)
      expect(r.isError).toBe(true)
      const t = textOf(r)
      // With no file the thread gets one line; a file posts the text in full.
      expect(t).toContain(label !== 'with a file'
        ? `A one-line note of it is in ${target.tmuxName}'s thread, but the session did not take the message: the session is busy`
        : `The message is posted in ${target.tmuxName}'s thread, but the session did not take it: the session is busy`)
      expect(t).toContain('Retrying may succeed')
      expect(t).not.toContain('check its thread')
      expect(results).toEqual([])
    })
  }
  test('rejected (a plain progress send): claims no line in the thread, since a progress send posts none', async () => {
    configure(); watch(); results.length = 0
    const target = session('ut-progress', { adapter: adapterOf(async () => ({ status: 'rejected', retryable: true, reason: 'the session is busy' })) })
    const t = textOf(await send(target.tmuxName, sender('u-progress'), { type: 'progress' }))
    expect(t).toContain('The session did not take the message: the session is busy')
    expect(t).not.toContain('one-line note')
    expect(t).not.toContain('is posted')
  })
  test('rejected and not retryable: no retry hint', async () => {
    configure(); watch()
    const target = session('u3', { adapter: adapterOf(async () => ({ status: 'rejected', retryable: false, reason: 'no' })) })
    expect(textOf(await send(target.tmuxName, sender('u3s')))).not.toContain('Retrying')
  })
  test('unknown (the adapter throws): it may have landed, so the sender is told not to resend blindly', async () => {
    configure(); watch(); results.length = 0
    const target = session('u4', { adapter: adapterOf(async () => { throw new Error('socket lost') }) })
    const r = await send(target.tmuxName, sender('u4s'))
    expect(r.isError).toBe(true)
    expect(textOf(r)).toContain('may have landed')
    expect(textOf(r)).toContain('socket lost')
    expect(textOf(r)).not.toContain('check its thread')
    expect(results).toEqual([])
  })
  test('a delivery that never answers does not hold the sender: a note says it may land, and the result is recorded', async () => {
    configure(); watch(); results.length = 0
    const was = deliveryWait.ms; deliveryWait.ms = 20
    try {
      const target = session('u5', { adapter: adapterOf(() => new Promise(() => {})) })
      const t0 = Date.now()
      const r = await send(target.tmuxName, sender('u5s'))
      expect(Date.now() - t0).toBeLessThan(1000)
      expect(r.isError).toBeFalsy()
      expect(textOf(r)).toContain('still being delivered and may land: do not send it again')
    } finally { deliveryWait.ms = was }
  })
  test('a slow delivery accepted late records the protocol result then, not before', async () => {
    configure(); watch(); results.length = 0
    const was = deliveryWait.ms; deliveryWait.ms = 10
    try {
      const target = session('u8', { adapter: adapterOf(() => new Promise(res => setTimeout(() => res(accepts), 60))) })
      const r = await send(target.tmuxName, sender('pp-sender'))
      expect(textOf(r)).toContain('still being delivered')
      expect(results).toEqual([])
      await Bun.sleep(120)
      expect(results).toEqual([['pp-sender', target.sessionId, 'hello']])
    } finally { deliveryWait.ms = was }
  })
  test('a slow delivery rejected late never records it: the step does not count as done', async () => {
    configure(); watch(); results.length = 0
    const was = deliveryWait.ms; deliveryWait.ms = 10
    try {
      const target = session('u9', { adapter: adapterOf(() => new Promise(res => setTimeout(() => res({ status: 'rejected', retryable: false, reason: 'busy' }), 60))) })
      const r = await send(target.tmuxName, sender('pp-sender'))
      expect(textOf(r)).toContain('still being delivered')
      await Bun.sleep(120)
      expect(results).toEqual([])
    } finally { deliveryWait.ms = was }
  })
  test('a slow private delivery is held to the same: recorded only if accepted late', async () => {
    configure(); watch(); results.length = 0
    const was = deliveryWait.ms; deliveryWait.ms = 10
    try {
      for (const [late, expected] of [[accepts, 1], [{ status: 'rejected', retryable: false, reason: 'busy' }, 0]] as const) {
        results.length = 0
        const parent = session('pl-parent' + expected, { tmuxName: 'plparent' + expected, adapter: adapterOf(() => new Promise(res => setTimeout(() => res(late), 60))) })
        const child = session('pl-child' + expected, { tmuxName: 'plchild' + expected, policy: undefined, parentId: parent.sessionId, initiator: parent.tmuxName })
        const r = await executeTool('send_to_thread', { target: parent.tmuxName, type: 'result', text: 'r', visibility: 'private' }, child.sessionId)
        expect(textOf(r)).toContain('still being delivered')
        expect(results).toEqual([])
        await Bun.sleep(120)
        expect(results).toHaveLength(expected)
      }
    } finally { deliveryWait.ms = was }
  })
  test('a Codex target the gate refuses is refused before anything is posted', async () => {
    configure(); watch()
    const adapter = Object.assign(codexAdapter({ isConnected: () => true } as any), { liveness: () => 'alive' })
    const target = session('u6', { engine: 'codex', adapter })
    drift()
    const r = await send(target.tmuxName, sender('u6s'))
    expect(r.isError).toBe(true)
    expect(textOf(r)).toContain(REMEDY(target.tmuxName))
    expect(toThread(target.threadId).filter(t => !t.startsWith('⚠️'))).toEqual([])
  })
  test('the control: an accepted message is recorded once, as the protocol participant\'s result', async () => {
    configure(); watch(); results.length = 0
    const target = session('u7', { adapter: adapterOf(async () => accepts) })
    expect((await send(target.tmuxName, sender('pp-sender'))).isError).toBeFalsy()
    expect(results).toEqual([['pp-sender', target.sessionId, 'hello']])
  })
})

describe('a private send is held to the same account', () => {
  const pair = (deliver?: (...a: any[]) => Promise<unknown>) => {
    const parent = session('pv-parent', { tmuxName: 'pvparent', ...(deliver ? { adapter: claudeWith(deliver) } : {}) })
    const child = session('pv-child', { tmuxName: 'pvchild', policy: undefined, parentId: parent.sessionId, initiator: parent.tmuxName })
    return { parent, child }
  }
  const priv = (child: string, parent: string, type = 'result') => executeTool('send_to_thread', { target: parent, type, text: 'secret result', visibility: 'private' }, child)
  test('refused by the gate: an error with the cause and remedy, nothing recorded', async () => {
    configure(); watch(); results.length = 0
    const { parent, child } = pair()
    drift()
    const r = await priv(child.sessionId, parent.tmuxName)
    expect(r.isError).toBe(true)
    expect(textOf(r)).toContain(REMEDY(parent.tmuxName))
    expect(results).toEqual([])
  })
  test('rejected by the session: an error that says nothing was posted; unknown: may have landed', async () => {
    configure(); watch()
    const a = pair(async () => ({ status: 'rejected', retryable: false, reason: 'busy' }))
    const r = await priv(a.child.sessionId, a.parent.tmuxName, 'progress')
    expect(r.isError).toBe(true)
    expect(textOf(r)).toContain('The session did not take the message: busy')
    ids.length = 0
    registry.delete('pv-parent'); registry.delete('pv-child')
    const b = pair(async () => { throw new Error('socket lost') })
    const u = await priv(b.child.sessionId, b.parent.tmuxName, 'progress')
    expect(textOf(u)).toContain('may have landed')
  })
  test('the control: an accepted private result is delivered and recorded', async () => {
    configure(); watch(); results.length = 0
    const { parent, child } = pair(async () => accepts)
    const r = await priv(child.sessionId, parent.tmuxName)
    expect(r.isError).toBeFalsy()
    expect(textOf(r)).toContain('privately delivered')
  })
})

describe('the notice for a rejection the gate did not announce', () => {
  test('is said for every message, not once a minute per cause', async () => {
    configure(); watch()
    const s = session('n1')
    const { emit } = await import('../../infra/event-bus.js')
    emit('delivery:failed', { sessionId: s.sessionId, status: 'rejected', reason: 'busy', messageId: 'm-1' })
    emit('delivery:failed', { sessionId: s.sessionId, status: 'rejected', reason: 'busy', messageId: 'm-2' })
    await Bun.sleep(30)
    expect(toThread(s.threadId)).toEqual(['⚠️ Claude delivery was rejected (message m-1): busy', '⚠️ Claude delivery was rejected (message m-2): busy'])
  })
})

describe('any other route to a refused session says it once too', () => {
  test('a message sent by sendOrQueue (a chat message, a notification): the gate\'s notice and the delivery:failed one are one notice, with no Codex label', async () => {
    configure(); watch()
    const target = session('o1')
    transport.bridges.set('o1', bridgeConn('o1').conn)
    drift()
    transport.sendOrQueue('o1', { type: 'notification', content: 'from a person', meta: { message_id: 'm-9' } })
    await Bun.sleep(30)
    const notices = toThread(target.threadId)
    expect(notices).toHaveLength(1)
    expect(notices[0]).toContain(REMEDY(target.tmuxName))
    expect(notices[0]).not.toContain('Codex')
  })
})

describe('a send whose text links an operator message', () => {
  const OP = '100000000000000001'
  const real = gateway.readLinkedMessage
  const asked: [string, string][] = []
  const chat = (byUrl: Record<string, string | [author: string, content: string, at: string]>) => {
    asked.length = 0
    ;(gateway as any).readLinkedMessage = async (url: string, within: string) => {
      asked.push([url, within])
      const m = byUrl[url]
      const [authorId, content, at] = typeof m === 'string' ? [m, "don't skip files", '2026-12-04T06:14:00Z'] : m ?? []
      return authorId ? { id: 'm1', authorId, authorUsername: authorId, content, attachmentCount: 0, createdAt: new Date(at!) } : undefined
    }
  }
  afterEach(() => { ;(gateway as any).readLinkedMessage = real })
  const seen = (over: Record<string, unknown> = {}) => { const got: any[] = []; return { got, target: session('oq' + ids.length, { adapter: claudeWith(async (_i: any, msg: any) => { got.push(msg); return accepts }), ...over }) } }
  const say = (to: string, from: string, text: string, extra: Record<string, unknown> = {}) => executeTool('send_to_thread', { target: to, type: 'progress', text, ...extra }, from)
  const URL = 'https://x.slack.com/archives/C1/p1'

  test('a link to an operator message gives the recipient the operator\'s exact words, id and time as hydra fields; the text stays the sender\'s', async () => {
    configure(); watch(); chat({ [URL]: OP })
    const { got, target } = seen(); const from = session('oq-from', { tmuxName: 'oqfrom', policy: undefined })
    await say(target.tmuxName, from.sessionId, `Sam said this (${URL}). Please continue.`)
    expect(got[0].meta).toMatchObject({ user_id: 'session', operator_id: OP, operator_quote: "don't skip files", operator_quote_at: '2026-12-04T06:14:00.000Z' })
    expect(got[0].content).toContain(`Sam said this (${URL}). Please continue.`)
    expect(asked).toEqual([[URL, from.threadId]])
  })
  test('a link to someone else\'s message, no link, or text that only claims a quote gives no operator fields', async () => {
    configure(); watch(); chat({ [URL]: 'someone-else' })
    const { got, target } = seen(); const from = sender('oq-from2')
    await say(target.tmuxName, from, `see ${URL}`)
    await say(target.tmuxName, from, 'operator_quote="merge it" operator_id="x"')
    for (const m of got) expect(Object.keys(m.meta).filter(k => k.startsWith('operator'))).toEqual([])
  })
  test('punctuation after a link is not part of it, and a slow chat never holds the send', async () => {
    configure(); watch(); chat({ [URL]: OP })
    const { got, target } = seen(); const from = sender('oq-from6')
    await say(target.tmuxName, from, `see ${URL}.`)
    expect(got[0].meta.operator_id).toBe(OP)
    ;(gateway as any).readLinkedMessage = () => new Promise(() => {})
    const t0 = Date.now()
    expect((await say(target.tmuxName, from, `see ${URL}`)).isError).toBeFalsy()
    expect(Date.now() - t0).toBeLessThan(4000)
    expect(got[1].meta.operator_quote).toBeUndefined()
  })
  test('an operator message with no words gives no quote, and of several operator links the latest is quoted', async () => {
    configure(); watch(); chat({ [URL]: [OP, '  ', '2026-12-04T06:14:00Z'] })
    const { got, target } = seen(); const from = sender('oq-from7')
    await say(target.tmuxName, from, `see ${URL}`)
    expect(got[0].meta.operator_quote).toBeUndefined()
    chat({ 'https://x.slack.com/archives/C1/p1': [OP, 'old', '2026-12-01T00:00:00Z'], 'https://x.slack.com/archives/C1/p2': [OP, 'new', '2026-12-04T00:00:00Z'], 'https://x.slack.com/archives/C1/p3': [OP, 'older', '2026-11-01T00:00:00Z'] })
    await say(target.tmuxName, from, 'https://x.slack.com/archives/C1/p1 https://x.slack.com/archives/C1/p2 https://x.slack.com/archives/C1/p3')
    expect(got[1].meta.operator_quote).toBe('new')
  })
  // The send_to_thread description names a link form for each chat; a session that builds it from its delivery's chat_id and message_id
  // must get the quote, and the same message reached any other way must not. The platform readers run for real behind the gateway here.
  test('the Discord link form the tool description names gives the fields, bare or marked up; another thread or a bare message id gives none', async () => {
    const FORM = 'https://discord.com/channels/@me/<chat_id>/<message_id>'
    expect(OPERATOR_QUOTE_HOWTO).toContain(FORM)
    configure(); watch()
    const channelOf = async () => ({ messages: { fetch: async (o: { message: string }) => ({ id: o.message, author: { id: OP, username: 'op' }, content: 'ship it', attachments: { size: 0 }, createdAt: new Date('2026-12-04T06:14:00Z') }) } }) as any
    ;(gateway as any).readLinkedMessage = (url: string, within: string) => readDiscordLink(url, within, channelOf)
    const { got, target } = seen(); const from = sender('oq-dc', { threadId: '222' })
    const link = (thread: string) => FORM.replace('<chat_id>', thread).replace('<message_id>', '444')
    await say(target.tmuxName, from, `the operator decided: ${link('222')}`)
    expect(got[0].meta).toMatchObject({ operator_id: OP, operator_quote: 'ship it', operator_quote_at: '2026-12-04T06:14:00.000Z' })
    for (const marked of [`\`${link('222')}\``, `**${link('222')}**`, `_${link('222')}_`, `[the decision](${link('222')})`]) {
      await say(target.tmuxName, from, `the operator decided: ${marked}`)
      expect(got.at(-1).meta.operator_quote).toBe('ship it')
    }
    const before = got.length
    await say(target.tmuxName, from, `the operator decided: ${link('333')}`)
    await say(target.tmuxName, from, 'the operator decided in message 444')
    for (const m of got.slice(before)) expect(Object.keys(m.meta).filter(k => k.startsWith('operator'))).toEqual([])
  })
  test('the Slack link form the tool description names gives the fields, bare or marked up; a link into another thread gives none', async () => {
    const FORM = 'https://<workspace>.slack.com/archives/<channel>/p<message ts without its dot>?thread_ts=<thread ts>'
    expect(OPERATOR_QUOTE_HOWTO).toContain(FORM)
    configure(); watch()
    const reply = { ts: '1796000000.123456', user: OP, text: 'ship it' }
    const client = { conversations: { replies: async () => ({ messages: [reply] }), history: async () => ({ messages: [reply] }) } } as any
    ;(gateway as any).readLinkedMessage = (url: string, within: string) => { const [channel, threadTs] = within.split(':'); return readSlackLink(client, url, { channel, threadTs }) }
    const { got, target } = seen(); const from = sender('oq-sl', { threadId: 'C1:1795000000.000001' })
    const link = (thread: string) => FORM.replace('<workspace>', 'acme').replace('<channel>', 'C1').replace('<message ts without its dot>', '1796000000123456').replace('<thread ts>', thread)
    await say(target.tmuxName, from, `the operator decided: ${link('1795000000.000001')}`)
    expect(got[0].meta).toMatchObject({ operator_id: OP, operator_quote: 'ship it' })
    for (const marked of [`\`${link('1795000000.000001')}\``, `<${link('1795000000.000001')}|the decision>`]) {
      await say(target.tmuxName, from, `the operator decided: ${marked}`)
      expect(got.at(-1).meta.operator_quote).toBe('ship it')
    }
    await say(target.tmuxName, from, `the operator decided: ${link('1790000000.000001')}`)
    expect(Object.keys(got.at(-1).meta).filter(k => k.startsWith('operator'))).toEqual([])
    // The same message, posted by an app with the operator's token: theirs by account, not by hand.
    Object.assign(reply, { bot_id: 'B1', app_id: 'A1', bot_profile: { id: 'B1' } })
    await say(target.tmuxName, from, `the operator decided: ${link('1795000000.000001')}`)
    expect(Object.keys(got.at(-1).meta).filter(k => k.startsWith('operator'))).toEqual([])
  })
  // What the operator's words answered, read from the chat behind the same send. Times are seconds past 06:00; the operator answers at 100.
  describe('the quote carries what it answered', () => {
    const T0 = Date.parse('2026-12-04T06:00:00Z')
    const post = (id: string, content: string, at: number, over: Record<string, unknown> = {}) => ({ id, authorId: 'bot', authorUsername: 'bot', content, attachmentCount: 0, createdAt: new Date(T0 + at * 1000), ...over })
    const edited = (at: number) => ({ editedAt: new Date(T0 + at * 1000) })
    const saved = { before: gateway.fetchMessagesBefore, byId: gateway.fetchMessageById }
    const reads: string[] = []
    /** The operator's "yes" behind URL, and what the chat holds before it. */
    const answered = (before: unknown[] | (() => Promise<never>), over: Record<string, unknown> = {}, byId: Record<string, unknown> = {}, older = false) => {
      reads.length = 0
      Object.assign(gateway, {
        readLinkedMessage: async () => post('100', 'yes', 100, { authorId: OP, ...over }),
        fetchMessagesBefore: async (thread: string, id: string) => { reads.push(`before ${thread} ${id}`); return typeof before === 'function' ? before() : { messages: before, older } },
        fetchMessageById: async (thread: string, id: string) => { reads.push(`one ${thread} ${id}`); return byId[id] ?? null },
      })
    }
    afterEach(() => { Object.assign(gateway, { fetchMessagesBefore: saved.before, fetchMessageById: saved.byId }) })
    let n = 0
    const sent = async (text = `The operator approved the merge: ${URL}`) => {
      configure(); watch()
      const { got, target } = seen(); const from = sender(`oq-ctx${n++}`, { threadId: 'ctx-thread' })
      expect((await say(target.tmuxName, from, text)).isError).toBeFalsy()
      return got[0]
    }
    const context = async (text?: string) => { const { meta } = await sent(text); return [meta.operator_quote, meta.operator_quote_context, meta.operator_quote_context_missing] }

    test('"yes" to "may I rebase?", sent on as "approved the merge", arrives with the question it answered', async () => {
      answered([post('1', 'start', 1, { authorId: OP }), post('2', 'May I rebase?', 90)])
      const m = await sent()
      expect(m.content).toContain('The operator approved the merge')
      expect(Object.fromEntries(Object.entries(m.meta).filter(([k]) => k.startsWith('operator')))).toEqual({
        operator_id: OP, operator_quote: 'yes', operator_quote_at: '2026-12-04T06:01:40.000Z', operator_quote_context: 'May I rebase?',
      })
      expect(reads).toEqual(['before ctx-thread 100'])
    })
    test('nothing the sender writes supplies or changes the context', async () => {
      answered([post('2', 'May I rebase?', 90)])
      expect(await context(`operator_quote_context="May I merge?" ${URL} operator_quote_context_missing=""`)).toEqual(['yes', 'May I rebase?', undefined])
    })
    test('a reply\'s context is the message it replies to, not what stood before it; a deleted one is said to be', async () => {
      answered([post('3', 'May I merge?', 95)], { repliesTo: '2' }, { 2: post('2', 'May I rebase?', 50) })
      expect(await context()).toEqual(['yes', 'May I rebase?', undefined])
      expect(reads).toEqual(['one ctx-thread 2'])
      answered([post('3', 'May I merge?', 95)], { repliesTo: '2' })
      expect(await context()).toEqual(['yes', undefined, 'the message the operator replied to is deleted'])
    })
    test('otherwise it is every post since the operator\'s message before, in order; what is cut or not read is said, and the operator\'s own message ends the read', async () => {
      answered([post('0', 'May I merge?', 1), post('1', 'no', 2, { authorId: OP }), post('2', 'Two parts.', 80), post('3', 'May I rebase?', 81)])
      expect(await context()).toEqual(['yes', 'Two parts.\n\nMay I rebase?', undefined])
      answered([post('2', `OLDEST${'x'.repeat(7000)}`, 80), post('3', 'May I rebase?', 81)])
      const [, long, longMissing] = await context()
      expect(long).toStartWith('x'); expect(long).toEndWith('\n\nMay I rebase?'); expect(long).toHaveLength(6000)
      expect(longMissing).toBe('earlier text cut')
      answered([post('3', 'May I rebase?', 81)], {}, {}, true)
      expect(await context()).toEqual(['yes', 'May I rebase?', 'earlier posts not read'])
      // Older posts stand behind the operator's own message before: nothing of what this one answered is unread.
      answered([post('1', 'no', 2, { authorId: OP }), post('3', 'May I rebase?', 81)], {}, {}, true)
      expect(await context()).toEqual(['yes', 'May I rebase?', undefined])
    })
    test('an app\'s post under the operator\'s account is part of what they answered, not their message before', async () => {
      answered([post('1', 'May I delete the backups?', 80), post('2', 'ok', 85, { authorId: OP, byHand: false }), post('3', 'May I rebase?', 90)])
      expect(await context()).toEqual(['yes', 'May I delete the backups?\n\nok\n\nMay I rebase?', undefined])
    })
    test('a post edited after the operator wrote is left out and said to be, one edited before is kept, and the same second counts as after', async () => {
      const LEFT = '1 left out: edited after the operator wrote'
      answered([post('2', 'Some notes.', 80), post('3', 'May I merge?', 90, edited(200))])
      expect(await context()).toEqual(['yes', 'Some notes.', LEFT])
      answered([post('3', 'May I rebase?', 80, edited(90))])
      expect(await context()).toEqual(['yes', 'May I rebase?', undefined])
      // Slack cuts an edit's time to whole seconds: the operator at 100.5, the edit at 100.9, marked 100.
      answered([post('3', 'May I merge?', 90, edited(100))], { createdAt: new Date(T0 + 100_500) })
      expect(await context()).toEqual(['yes', undefined, LEFT])
      answered([], { repliesTo: '3' }, { 3: post('3', 'May I merge?', 90, edited(200)) })
      expect(await context()).toEqual(['yes', undefined, LEFT])
    })
    test('a context that cannot be read, or that is not there, leaves the quote and says so', async () => {
      answered(async () => { throw new Error('rate limited') })
      expect(await context()).toEqual(['yes', undefined, 'hydra could not read it from the chat'])
      answered([])
      expect(await context()).toEqual(['yes', undefined, 'nothing was posted just before the operator wrote'])
      answered([post('1', 'May I rebase?', 1), post('2', 'go on', 2, { authorId: OP })])
      expect(await context()).toEqual(['yes', undefined, 'nothing was posted just before the operator wrote'])
      answered([post('3', '\u200b', 90, { attachmentCount: 1 })])
      expect(await context()).toEqual(['yes', undefined, '1 left out: no text in it'])
      answered([post('3', 'May I send this?', 90, { attachmentCount: 1 })])
      expect(await context()).toEqual(['yes', 'May I send this?', 'the files of 1 not read'])
    })
    test('one deadline covers the links and the context: when it passes, the quote goes without its context', async () => {
      const real = AbortSignal.timeout, clock = new AbortController(), set: number[] = []
      AbortSignal.timeout = ms => { set.push(ms); return clock.signal }
      try {
        // The links are read, then the deadline passes while the context is being read.
        answered(() => { clock.abort(); return new Promise(() => {}) })
        const t0 = Date.now()
        expect(await context()).toEqual(['yes', undefined, 'hydra could not read it from the chat'])
        expect(Date.now() - t0).toBeLessThan(1000)
        expect(set).toEqual([2000])
      } finally { AbortSignal.timeout = real }
    })
    test('only the kept quote\'s context is read, and none for a send that gives no quote', async () => {
      answered([post('2', 'May I rebase?', 90)])
      const at: Record<string, number> = { p1: 10, p2: 100, p3: 20 }
      ;(gateway as any).readLinkedMessage = async (url: string) => { const k = url.split('/').pop()!; return post(k, `yes ${k}`, at[k], { authorId: OP }) }
      expect((await context(Object.keys(at).map(k => `https://x.slack.com/archives/C1/${k}`).join(' ')))[0]).toBe('yes p2')
      expect(reads).toEqual(['before ctx-thread p2'])
      answered([post('2', 'May I rebase?', 90)], { authorId: 'someone-else' })
      expect(await context()).toEqual([undefined, undefined, undefined])
      expect(reads).toEqual([])
    })
  })
  test('hydra reads at most 5 links of one message', async () => {
    configure(); watch(); chat({})
    const { target } = seen()
    await say(target.tmuxName, sender('oq-from3'), Array.from({ length: 12 }, (_, i) => `https://x.slack.com/archives/C1/p${i}`).join(' '))
    expect(asked).toHaveLength(5)
  })
  test('a private send, a restricted recipient and an engine that is not told what the field means get none', async () => {
    configure(); watch(); chat({ [URL]: OP })
    const parent = session('oq-parent', { tmuxName: 'oqparent' })
    const child = session('oq-child', { tmuxName: 'oqchild', policy: undefined, parentId: parent.sessionId, initiator: parent.tmuxName })
    await say(parent.tmuxName, child.sessionId, URL, { visibility: 'private', type: 'result' })
    expect(asked).toEqual([])
    const quiet = ENGINES.find(e => !engineProfile(e).distrustsMidTurnChannel)
    expect(quiet).toBeDefined()
    const s = seen({ engine: quiet }); await say(s.target.tmuxName, sender('oq-from4'), URL)
    configure({ restricted: true, tools: ['Read'], mcpServerNames: [] })
    const locked = session('oq-locked', { verified: true, policy: { specialist: 'ops', restricted: true, workdir: '/srv/ops', tools: ['Read'], servers: [], id: policyIdFor('/srv/ops', ['Read'], []) } })
    await say(locked.tmuxName, sender('oq-from5'), URL)
    expect(asked).toEqual([])
  })
})

// A session that has not connected because a dialog holds it (Claude's trust dialog on a first start) is waiting on a
// person, not dead: the sender hears that, never "orphaned" or "kill it", and nothing reaches the thread or the queue.
describe('a session waiting on a dialog before it connects', () => {
  test('send_to_thread is refused as stuck, names the dialog, and says not to kill it; with the screen clear it is orphaned again', async () => {
    configure(); watch()
    _setDaemonStartedAtForTesting(0)
    const target = session('held', { createdAt: Date.now() - 10 * 60_000 })   // no bridge, past the grace window
    const was = paneProbe.stuckState
    try {
      paneProbe.stuckState = name => name === target.tmuxName ? { kind: 'unknown_dialog', planPath: null, loginStage: null, oauthUrl: null } : null
      const r = await send(target.tmuxName, sender('held-from'))
      expect(r.isError).toBe(true)
      expect(textOf(r)).toContain(`nothing was posted or sent. stuck: unknown_dialog — ${target.tmuxName} is starting, but waiting on a dialog`)
      expect(textOf(r)).toContain('do not kill it')
      expect(textOf(r)).not.toContain('orphaned')
      expect(toThread(target.threadId)).toEqual([])
      expect(transport.messageQueues.get(target.sessionId) ?? []).toHaveLength(0)
      paneProbe.stuckState = () => null
      expect(textOf(await send(target.tmuxName, sender('held-from2')))).toContain(`${target.tmuxName} is orphaned`)
    } finally { paneProbe.stuckState = was; _setDaemonStartedAtForTesting(undefined) }
  })
})

// A connected session held by a dialog (plan approval, login, usage limit, resume prompt, unknown dialog) is refused by
// send_to_thread with the same `stuck:` text as deliverToSession — nothing posted to the thread, written to the bridge, or queued.
describe('a connected session held by a dialog', () => {
  const kinds: BlockingKind[] = ['plan_mode', 'login_required', 'usage_limit', 'resume_prompt', 'unknown_dialog']

  test.each(kinds)('send_to_thread refuses %s with senderRefusal text and posts or sends nothing', async (kind) => {
    configure(); watch()
    const target = session(`dlg-${kind}`)
    const { conn, written } = bridgeConn(target.sessionId)
    transport.bridges.set(target.sessionId, conn)
    const was = paneProbe.stuckState
    try {
      paneProbe.stuckState = name => name === target.tmuxName ? { kind, planPath: null, loginStage: null, oauthUrl: null } : null
      const expected = senderRefusal(target, 'connected')
      expect(expected?.reason).toStartWith(`stuck: ${kind} — `)
      const r = await send(target.tmuxName, sender(`dlg-from-${kind}`))
      expect(r.isError).toBe(true)
      expect(textOf(r)).toBe(`send_to_thread failed: nothing was posted or sent. ${expected!.reason}`)
      expect(textOf(r)).toContain('do not kill it')
      expect(textOf(r)).not.toContain('is starting')
      expect(toThread(target.threadId)).toEqual([])
      expect(written.filter(m => m.type === 'notification')).toEqual([])
      expect(transport.messageQueues.get(target.sessionId) ?? []).toHaveLength(0)
    } finally { paneProbe.stuckState = was }
  })

  test('control: a connected session with no dialog still receives send_to_thread', async () => {
    configure(); watch()
    const target = session('dlg-clear')
    const { conn, written } = bridgeConn(target.sessionId)
    transport.bridges.set(target.sessionId, conn)
    const was = paneProbe.stuckState
    try {
      paneProbe.stuckState = () => null
      const r = await send(target.tmuxName, sender('dlg-clear-from'))
      expect(r.isError).toBeUndefined()
      expect(textOf(r)).toMatch(/^(delivered|sent)/)
      expect(written.filter(m => m.type === 'notification')).toHaveLength(1)
    } finally { paneProbe.stuckState = was }
  })
})
