// A message fetched again after a gap goes through the same gate and the same envelope as a live one; it only says it is late.
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { _setHydraConfigForTesting } from '../../infra/hydra-config.js'
import { gateway } from '../../infra/config.js'
import { gate } from '../../sessions/access.js'
import { buildNotificationPayload } from '../../app/router.js'
import { sendRecoveryReport, sendLateNote } from '../../app/recovery-report.js'
import type { InboundMessage } from '../../gateways/gateway.js'
import type { HydraConfig } from '../../config/types.js'

const config = (): HydraConfig => ({
  operator: 'op', connectors: {}, gateways: {}, slackApps: {}, specialists: {}, schedules: {}, rules: [], places: {},
  channels: { 'discord:C1': { access: { mention: false, allow: ['alice'] } } },
  people: {
    op: { id: 'op', addresses: ['discord:100'], roles: [], name: 'op' },
    alice: { id: 'alice', addresses: ['discord:200'], roles: [], name: 'alice' },
  },
})
const inbound = (authorId: string, over: Partial<InboundMessage> = {}): InboundMessage => ({
  id: '5', channelId: 'C1', authorId, authorUsername: 'x', content: 'ship it', isDM: false, isThread: false, isBot: false, byHand: true,
  parentChannelId: null, hasExistingThread: false, existingThreadId: null, referenceMessageId: null, effectiveThreadId: null,
  attachments: [], createdAt: new Date('2026-12-20T05:33:20Z'), ...over,
})

beforeEach(() => _setHydraConfigForTesting(config()))
afterEach(() => _setHydraConfigForTesting(undefined))

describe('the gate reads a late message as it reads a live one', () => {
  test('a sender the channel allows is let through, and one it does not allow is refused, late or not', async () => {
    expect((await gate(inbound('200', { late: true }))).action).toBe('deliver')
    expect((await gate(inbound('999', { late: true }))).action).toBe('drop')
    expect((await gate(inbound('999'))).action).toBe('drop')
  })

  test('a late DM from someone who is not the operator is refused; the operator\'s is let through', async () => {
    expect((await gate(inbound('999', { late: true, isDM: true }))).action).toBe('drop')
    expect((await gate(inbound('100', { late: true, isDM: true }))).action).toBe('deliver')
  })
})

describe('the envelope', () => {
  let starter: typeof gateway.getThreadStarterInfo
  beforeEach(() => { starter = gateway.getThreadStarterInfo; gateway.getThreadStarterInfo = (async () => null) as typeof gateway.getThreadStarterInfo })
  afterEach(() => { gateway.getThreadStarterInfo = starter })

  test('a late message carries when it was sent, beside its own ts and the operator mark', async () => {
    const { meta } = await buildNotificationPayload(inbound('100', { late: true }), 'C1')
    expect(meta.late).toBe('arrived late, sent at 2026-12-20T05:33:20.000Z')
    expect(meta.ts).toBe('2026-12-20T05:33:20.000Z')
    expect(meta.operator).toBe('true')
  })

  test('a live message carries no late mark', async () => {
    const { meta } = await buildNotificationPayload(inbound('100'), 'C1')
    expect('late' in meta).toBe(false)
  })
})

describe('the recovery DM', () => {
  let sent: string[]
  let dm: ReturnType<typeof spyOn>
  beforeEach(() => { sent = []; dm = spyOn(gateway, 'sendDM').mockImplementation((async (_id: string, text: string) => { sent.push(text); return { id: '1', channelId: 'D' } }) as any) })
  afterEach(() => dm.mockRestore())

  test('says how many were replayed and how many were not', () => {
    sendRecoveryReport(30 * 60_000, { replayed: 5, notRun: 0, lost: 0, overCap: 3, tooLong: false })
    expect(sent[0]).toContain('5 messages replayed')
    expect(sent[0]).toContain('3 older not replayed: over the cap')
  })

  test('says nothing of messages when none were fetched, and a single one in the singular', () => {
    sendRecoveryReport(30 * 60_000, { replayed: 0, notRun: 0, lost: 0, overCap: 0, tooLong: false })
    sendRecoveryReport(30 * 60_000, { replayed: 1, notRun: 0, lost: 0, overCap: 0, tooLong: false })
    expect(sent[0]).not.toContain('replayed')
    expect(sent[1]).toContain('1 message replayed')
  })

  test('the late note alone says what was left, and nothing when nothing was fetched', () => {
    sendLateNote({ replayed: 0, notRun: 0, lost: 0, overCap: 0, tooLong: false })
    sendLateNote({ replayed: 2, notRun: 0, lost: 0, overCap: 4, tooLong: false })
    expect(sent).toHaveLength(1)
    expect(sent[0]).toContain('2 messages replayed')
    expect(sent[0]).toContain('4 older not replayed')
  })

  test('commands refused late are said, apart from what was replayed', () => {
    sendLateNote({ replayed: 2, notRun: 3, lost: 0, overCap: 0, tooLong: false })
    expect(sent[0]).toContain('2 messages replayed')
    expect(sent[0]).toContain('3 typed commands not run')
  })

  test('a replay that failed is said apart from the replayed', () => {
    sendLateNote({ replayed: 1, notRun: 0, lost: 2, overCap: 0, tooLong: false })
    expect(sent[0]).toContain('2 messages may not have been delivered')
  })

  test('a gap over 24 hours says nothing was replayed', () => {
    sendLateNote({ replayed: 0, notRun: 0, lost: 0, overCap: 0, tooLong: true })
    expect(sent[0]).toContain('over 24 hours')
  })

  test('a report with no late account (the old call) reads as before', () => {
    sendRecoveryReport(30 * 60_000)
    expect(sent[0]).toContain('back online after 30m outage')
    expect(sent[0]).not.toContain('replayed')
  })
})
