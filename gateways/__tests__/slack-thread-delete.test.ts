// Slack thread root deletion: message_deleted / tombstoned message_changed fire onThreadDelete with `${channel}:${rootTs}`.
import { describe, expect, mock, test } from 'bun:test'
import * as bolt from '@slack/bolt'

type Handler = (args: any) => Promise<void> | void
class FakeApp {
  static last: FakeApp
  receiver: unknown
  messageHandler?: Handler
  client = { auth: { test: async () => ({ ok: true, user_id: 'U1', bot_id: 'B1', team_id: 'T1', url: 'https://t.slack.com/' }) } }
  constructor(opts: { receiver?: unknown; appToken?: string }) {
    this.receiver = opts.receiver ?? new bolt.SocketModeReceiver({ appToken: opts.appToken! })
    FakeApp.last = this
  }
  message(h: Handler) { this.messageHandler = h }
  event() {}
  action() {}
  async start() {}
  async stop() {}
}
mock.module('@slack/bolt', () => ({ ...bolt, App: FakeApp }))
const { SlackGateway } = await import('../slack.js')

async function started() {
  const gw = new SlackGateway('xapp-test')
  const deletedThreads: Array<[string, { speculative?: boolean } | undefined]> = []
  const deletedMessages: Array<[string, string]> = []
  const seen: Array<[string, string]> = []
  gw.onThreadDelete((tid, opts) => deletedThreads.push([tid, opts]))
  gw.onMessageDelete((mid, tid) => deletedMessages.push([mid, tid]))
  gw.onMessageSeen((tid, mid) => seen.push([tid, mid]))
  await gw.start('xoxb-test')
  const msg = (message: object) => FakeApp.last.messageHandler!({ message, client: FakeApp.last.client })
  return { gw, deletedThreads, deletedMessages, seen, msg }
}

describe('SlackGateway onThreadDelete (#1123)', () => {
  // Guards: deleted thread root (with thread_ts === deleted_ts, or absent previous_message.thread_ts) not firing onThreadDelete, missing speculative flag on untyped top-level deletes, or also firing onMessageDelete.
  test('message_deleted for a thread root or top-level message fires onThreadDelete without onMessageDelete (and fires onMessageDelete for DMs without thread_ts)', async () => {
    const { gw, deletedThreads, deletedMessages, seen, msg } = await started()
    try {
      await msg({ type: 'message', subtype: 'message_deleted', channel: 'C0ABC', deleted_ts: '100.1', previous_message: { ts: '100.1', thread_ts: '100.1' } })
      await msg({ type: 'message', subtype: 'message_deleted', channel: 'C0ABC', deleted_ts: '100.2' })
      await msg({ type: 'message', subtype: 'message_deleted', channel: 'C0ABC', deleted_ts: '100.3', previous_message: { ts: '100.3', subtype: 'bot_message', bot_id: 'B9', thread_ts: '100.3' } })
      await msg({ type: 'message', subtype: 'message_deleted', channel: 'D0ABC', deleted_ts: '100.4' })
      expect(deletedThreads).toEqual([
        ['C0ABC:100.1', undefined],
        ['C0ABC:100.2', { speculative: true }],
        ['C0ABC:100.3', undefined],
        ['D0ABC:100.4', { speculative: true }],
      ])
      expect(deletedMessages).toEqual([['100.4', 'D0ABC']])
      expect(seen).toEqual([])
    } finally { await gw.stop() }
  })

  // Guards: tombstoned root with replies missing cleanup, or normal edits / tombstoned replies falsely firing onThreadDelete.
  test('message_changed fires onThreadDelete only for tombstoned thread roots', async () => {
    const { gw, deletedThreads, deletedMessages, seen, msg } = await started()
    try {
      await msg({ type: 'message', subtype: 'message_changed', channel: 'C0ABC', ts: '200.9', message: { subtype: 'tombstone', ts: '200.1', thread_ts: '200.1' } })
      await msg({ type: 'message', subtype: 'message_changed', channel: 'C0ABC', ts: '200.9', message: { subtype: 'tombstone', ts: '200.2', thread_ts: '200.1' } })
      await msg({ type: 'message', subtype: 'message_changed', channel: 'C0ABC', ts: '200.9', message: { ts: '200.1', thread_ts: '200.1', text: 'edited' } })
      expect(deletedThreads).toEqual([['C0ABC:200.1', undefined]])
      expect(deletedMessages).toEqual([])
      expect(seen).toEqual([])
    } finally { await gw.stop() }
  })

  // Guards: deleting a single thread reply falsely destroying the whole thread session, or outbound delete() disagreeing with inbound on thread roots.
  test('replies fire onMessageDelete while outbound delete() of a thread root fires onThreadDelete', async () => {
    const { gw, deletedThreads, deletedMessages, msg } = await started()
    ;(FakeApp.last.client as any).chat = { delete: async () => ({}) }
    try {
      await msg({ type: 'message', subtype: 'message_deleted', channel: 'C0ABC', deleted_ts: '300.2', previous_message: { ts: '300.2', thread_ts: '300.1' } })
      await gw.delete('C0ABC:300.1', '300.1')
      await gw.delete('C0ABC:300.1', '300.3')
      expect(deletedThreads).toEqual([['C0ABC:300.1', undefined]])
      expect(deletedMessages).toEqual([['300.2', 'C0ABC:300.1'], ['300.3', 'C0ABC:300.1']])
    } finally { await gw.stop() }
  })

  // Guards: gating delete handling behind messageHandler registration, or letting a throwing threadDeleteHandler abort the listener.
  test('fires without a messageHandler and isolates errors thrown by threadDeleteHandler', async () => {
    const { gw, deletedMessages, msg } = await started()
    const seen: string[] = []
    const lines: string[] = []
    const write = process.stderr.write.bind(process.stderr)
    process.stderr.write = ((chunk: string | Uint8Array) => { lines.push(String(chunk)); return true }) as typeof process.stderr.write
    gw.onThreadDelete(tid => {
      seen.push(tid)
      throw new Error('boom')
    })
    try {
      await msg({ type: 'message', subtype: 'message_deleted', channel: 'D0ABC', deleted_ts: '400.1' })
      expect(seen).toEqual(['D0ABC:400.1'])
      expect(deletedMessages).toEqual([['400.1', 'D0ABC']])
      expect(lines.join('')).toContain('slack gateway: thread delete handler error: Error: boom')
    } finally {
      process.stderr.write = write
      await gw.stop()
    }
  })
})
