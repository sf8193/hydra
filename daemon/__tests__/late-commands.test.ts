// A typed command fetched again after an outage is not run: the operator is told, once, and sends it again if it still stands.
import { afterAll, beforeAll, beforeEach, expect, spyOn, test } from 'bun:test'
import { gateway } from '../../infra/config.js'
import * as hydraConfig from '../../infra/hydra-config.js'
import { transport } from '../../sessions/bridge-transport.js'
import { handleCommandsIntercept } from '../../app/commands/global.js'
import { listTemplates } from '../../app/templates.js'
import { hydraAnswers, isTypedCommand as isTyped } from '../../app/typed-commands.js'

const isTypedCommand = (text: string, liveThread = false): boolean => isTyped(text, { liveThread })
import { setHydra } from './test-hydra.js'

const OP = '100000000000000001', OPEN = '300000000000000001'
let onMessage: (msg: any) => Promise<void>
const spies: Array<{ mockRestore(): void }> = []
const landed: string[] = []
const sent: string[] = []

beforeAll(async () => {
  spies.push(spyOn(gateway, 'onMessage').mockImplementation(((cb: any) => { onMessage = cb }) as any))
  spies.push(spyOn(gateway, 'send').mockImplementation((async (_c: string, text: string) => { sent.push(text); return { id: 'x' } }) as any))
  spies.push(spyOn(gateway, 'typing').mockImplementation((async () => {}) as any))
  spies.push(spyOn(gateway, 'react').mockImplementation((async () => {}) as any))
  spies.push(spyOn(gateway, 'isMentioned').mockImplementation((async () => true) as any))
  spies.push(setHydra({ operators: [OP], people: {}, channels: { [OPEN]: { requireMention: false } } }))
  spies.push(spyOn(transport, 'deliver').mockImplementation((async (_to: string, m: any) => { if (m.type === 'notification') landed.push(m.content); return { status: 'accepted', via: 'bridge-socket' } }) as any))
  ;(await import('../../app/router.js')).bindRouter()
})
afterAll(() => { for (const s of spies) s.mockRestore() })
beforeEach(() => { landed.length = 0; sent.length = 0 })

const fromOperator = async (content: string, over: Record<string, unknown> = {}) => {
  await onMessage({
    id: `m-${content}`, channelId: OPEN, authorId: OP, authorUsername: 'op', content, isBot: false, isDM: false, isThread: false, parentChannelId: null,
    effectiveThreadId: null, attachments: [], createdAt: new Date('2026-12-20T05:33:20Z'), ...over,
  })
  for (let i = 0; i < 20; i++) await new Promise(r => setImmediate(r))
}

// One example of each command the router runs. A command added to the router and missing here is run late, so this list is the one to extend.
const COMMANDS = [
  'spawn: fix the build', 'spawn sonnet: x', 'spawn-wt: repo topic', 'spawn +mod: topic', 'new session: x', 'kill session: x', 'kill: x',
  'list sessions', 'templates', 'restart', 'restart daemon', 'health', 'protocols', 'history', 'reconnect', 'recover', 'commands', 'help', 'usage',
  'kill', 'kill!', 'kill --cascade', 'kill +d', 'destroy', 'fork', 'fork: a focus', 'forks', 'fork-e', 'review: the diff', 'listen',
  'unlisten', 'pause', 'unpause', 'keys /clear', '! stop', 'respawn', 'resume', 'peek', 'handoff', 'handoff: a note', 'approve', 'reject', 'unwatch https://github.com/o/r/pull/1', 'yes abcde', 'no abcde', 'fix: the login page', 'investigate: the outage', 'review sonnet: the diff', 'approve!', 'Approve.', 'cancel', 'cancel.', 'allow', 'deny', 'login', 'status', 'watch', 'watches',
]
const PROSE = ['fix the login page', 'notatemplate: something', 'status on the PR?', 'restart the build when CI is green', 'help me with this', 'kill the process if it hangs', 'health check results look fine', 'yes please', 'login page is broken', 'hello', 'can you restart the thing later?', 'the health of the project looks fine', 'ship it', 'what is the status of the build?', 'killing time']

test('each typed command is one, and ordinary prose is not', () => {
  expect(COMMANDS.filter(c => !isTypedCommand(c))).toEqual([])
  expect(PROSE.filter(p => isTypedCommand(p))).toEqual([])
})

test('every command the help text lists is one', async () => {
  await handleCommandsIntercept({ id: '1', channelId: OPEN } as any)
  const help = sent.join('\n')
  const listed = [...help.matchAll(/`([^`]+)`/g)].map(m => m[1]!).flatMap(c => c.split(' / ')).map(c => c.replace(/<model>/g, 'sonnet').replace(/<template>/g, 'review').replace(/<pr-url>/g, 'https://github.com/o/r/pull/1').replace(/<[^>]+>/g, 'x').replace(/\[[^\]]+\]/g, '').trim())
  // `x` alone, `+d` and the like are arguments, not commands; every listed phrase that starts a command is checked.
  // Not commands: a template name (any `<name>:`), `keys` and `cancel` which need or answer something, a lens a review takes.
  const notCommands = new Set(['keys', '/ponytail review'])
  const commands = listed.filter(c => /^[a-z!/]/.test(c) && !notCommands.has(c))
  expect(commands.length).toBeGreaterThan(15)
  expect(commands.filter(c => !isTypedCommand(c))).toEqual([])
})

test('a late typed command is not run; the operator is told, in the conversation it was typed in, when it was typed', async () => {
  await fromOperator('restart', { late: true })
  expect(sent).toEqual(['Not run: `restart` was typed at 2026-12-20 05:33 UTC during an outage. Send it again to run it.'])
  expect(landed).toEqual([])
})

test('a late spawn is refused too, and the command is quoted without markdown that would break the notice', async () => {
  await fromOperator('spawn: a `risky` topic', { late: true })
  expect(sent).toHaveLength(1)
  expect(sent[0]).toContain("Not run: `spawn: a 'risky' topic`")
})

test('a late plain message is delivered, marked late', async () => {
  await fromOperator('ship it', { late: true })
  expect(sent.filter(s => s.startsWith('Not run'))).toEqual([])
  expect(landed.filter(c => c.includes('ship it'))).toHaveLength(1)
})

test('prose that starts with a command word is delivered late, not refused', async () => {
  await fromOperator('status on the PR?', { late: true })
  await fromOperator('restart the build when CI is green', { late: true })
  expect(sent.filter(s => s.startsWith('Not run'))).toEqual([])
  expect(landed).toHaveLength(2)
})

test('a late permission answer and a late login word are not run', async () => {
  await fromOperator('yes abcde', { late: true })
  await fromOperator('login', { late: true })
  expect(sent.filter(s => s.startsWith('Not run'))).toHaveLength(2)
})

test('every template, as the files list them, is a command when typed with a topic, alone or with a model', () => {
  const names = listTemplates().map(t => t.name)
  expect(names.length).toBeGreaterThan(0)
  expect(names.filter(n => !isTypedCommand(`${n}: a topic`) || !isTypedCommand(`${n} sonnet: a topic`))).toEqual([])
})

test('a late template command is not run, and is reported as not run to the gateway', async () => {
  let out: unknown
  await onMessage({
    id: 'm-t', channelId: OPEN, authorId: OP, authorUsername: 'op', content: 'fix: the login page', isBot: false, isDM: false, isThread: false, parentChannelId: null,
    effectiveThreadId: null, attachments: [], createdAt: new Date('2026-12-20T05:33:20Z'), late: true,
  }).then(r => { out = r })
  expect(out).toBe('not-run')
  expect(sent.filter(s => s.startsWith('Not run'))).toHaveLength(1)
})

test('`decisions` is a command only while decisions are on; off, it is an ordinary message, as it is live', () => {
  expect(isTypedCommand('decisions')).toBe(false)
  const on = spyOn(hydraConfig, 'decisionsEnabled').mockReturnValue(true)
  try {
    expect(isTypedCommand('decisions')).toBe(true)
    expect(isTypedCommand('/decisions')).toBe(true)
  } finally { on.mockRestore() }
})

test('a template word typed in a thread with a live session is a message to it, not a spawn', () => {
  expect(isTypedCommand('fix: also handle the null case', true)).toBe(false)
  expect(isTypedCommand('fix: also handle the null case', false)).toBe(true)
  expect(isTypedCommand('restart', true)).toBe(true)
})

test('a tagged command is read as the router reads it: tag stripped for the commands it strips it for, not for the rest', async () => {
  Object.defineProperty(gateway, 'botId', { get: () => '999', configurable: true })
  try {
    await fromOperator('<@999> restart', { late: true })
    expect(sent.filter(s => s.startsWith('Not run'))).toHaveLength(1)
    sent.length = 0
    await fromOperator('<@999> fix: the login page', { late: true })
    expect(sent.filter(s => s.startsWith('Not run'))).toEqual([])
  } finally { delete (gateway as any).botId }
})

test('a tagged approve, reject or cancel in a thread is not run late: the prelude reads it with the tag stripped', async () => {
  Object.defineProperty(gateway, 'botId', { get: () => '999', configurable: true })
  try {
    for (const word of ['<@999> approve', '<@!999> Cancel.', '<@999>approve!', '<@999> reject', 'approve!']) {
      sent.length = 0
      await fromOperator(word, { late: true, isThread: true, parentChannelId: OPEN, effectiveThreadId: 'T1', channelId: 'T1' })
      expect(sent.filter(s => s.startsWith('Not run'))).toHaveLength(1)
    }
  } finally { delete (gateway as any).botId }
})

// Guards: text the session gets marked as hydra's own, so the page never says it is being worked on.
test('text that reaches a session is not hydra\'s to answer', () => {
  expect(['!retry', 'approve', 'cancel.', 'yes merge', 'retry it', 'list sessions'].map(t => hydraAnswers(t, { liveThread: true }))).toEqual([false, false, false, false, false, true])
})
