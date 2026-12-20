// The next note between sessions starts a new rolling message after the operator writes in the thread, and after no one else.
import { afterAll, afterEach, beforeAll, beforeEach, expect, spyOn, test } from 'bun:test'
import { gateway } from '../../infra/config.js'
import { registry, threadRegistry } from '../../sessions/registry.js'
import { _setHydraConfigForTesting } from '../../infra/hydra-config.js'
import { noteDeps, noteOperatorPost, postNote, _resetRollingNotes, _rollingSettled } from '../../app/rolling-notes.js'
import type { Note } from '../../infra/quiet-send.js'
import type { HydraConfig } from '../../config/types.js'

let onMessage: (msg: any) => Promise<void>
const spies: Array<{ mockRestore(): void }> = []
const sends: string[] = []
const real = { ...noteDeps }

const config = (): HydraConfig => ({
  operator: 'op', connectors: {}, gateways: {}, slackApps: {}, specialists: {}, schedules: {}, rules: [],
  gateSettings: { discord: { off: false, ackReaction: '🔔' } },
  places: {},
  channels: { 'discord:ch': { threadReply: true, access: { mention: false, allow: 'anyone' } } },
  people: { op: { id: 'op', addresses: ['discord:op'], roles: [], name: 'op' } },
})

beforeAll(async () => {
  spies.push(spyOn(gateway, 'onMessage').mockImplementation(((cb: any) => { onMessage = cb }) as any))
  spies.push(spyOn(gateway, 'send').mockImplementation((async () => ({ id: 'x' })) as any))
  spies.push(spyOn(gateway, 'typing').mockImplementation((async () => {}) as any))
  spies.push(spyOn(gateway, 'react').mockImplementation((async () => {}) as any))
  spies.push(spyOn(gateway, 'startThreadOnMessage').mockImplementation((async () => { throw new Error('stop here') }) as any))
  spies.push(spyOn(registry, 'getByThread').mockImplementation((() => 'sess') as any))
  ;(await import('../../app/router.js')).bindRouter()
})
afterAll(() => { for (const s of spies) s.mockRestore() })
beforeEach(() => {
  sends.length = 0; _resetRollingNotes(); _setHydraConfigForTesting(config())
  noteDeps.send = async (_t, text) => { sends.push(text); return `m${sends.length}` }
  noteDeps.edit = async () => {}
  noteDeps.gapMs = 0
})
afterEach(() => { Object.assign(noteDeps, real); _resetRollingNotes(); _setHydraConfigForTesting(undefined); threadRegistry.threads.clear() })

const say = (authorId: string, thread = 'T1', channelId = thread) => onMessage({
  id: 'm1', channelId, authorId, authorUsername: authorId, content: 'hello there', isBot: false, attachments: [], createdAt: new Date(),
  isDM: false, isThread: true, parentChannelId: 'ch', effectiveThreadId: thread, referenceMessageId: null, hasExistingThread: false, existingThreadId: null,
}).catch(() => {})
const fold = (): Note => ({ where: 'fold', line: 'x', entry: { peer: { key: 'vale', name: 'vale', emoji: '⚡' }, dir: 'received', type: 'result', headline: 'done', at: 1 } })

// The gateway tells the notes the moment it hears the operator (app/rolling-notes.ts `bindRollingNotes`); the router does not tell them again.
// Were it to, a note that landed while the router awaited (Slack's user lookup) would start the new stretch and the router's call would close that one too.
test('the router does not end a stretch the gateway already ended: a note that landed meanwhile is the new stretch\'s, edited', async () => {
  await postNote('T1', fold()); await _rollingSettled()
  noteOperatorPost('T1')   // the gateway heard the operator
  await postNote('T1', fold()); await _rollingSettled()   // a note lands before the router has the message: the new stretch
  await say('op')
  await postNote('T1', fold()); await _rollingSettled()
  expect(sends).toHaveLength(2)
})

test('another person writing in the thread leaves the rolling message as it was', async () => {
  await postNote('T1', fold()); await _rollingSettled()
  await say('someone-else')
  await postNote('T1', fold()); await _rollingSettled()
  expect(sends).toHaveLength(1)
})
