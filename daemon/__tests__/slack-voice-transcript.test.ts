import { describe, test, expect, beforeEach, afterEach } from 'bun:test'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import type { InboundMessage } from '../../gateways/gateway.js'
import { SlackGateway } from '../../gateways/slack.js'
import { gateway } from '../../infra/config.js'
import { writeInboxFile } from '../../infra/confined-inbox.js'
import { buildNotificationPayload } from '../../app/router.js'

// A voice clip through the Slack gateway: the real SlackGateway.downloadAttachments (Slack's API and the file host faked) feeding the real
// buildNotificationPayload, so what is asserted is the content the session is handed.

const CHANNEL = 'D0BE3RB4Y00'
const TS = '1789405927.425409'

type Tr = { status?: string; preview?: { content?: string; has_more?: boolean } }
const clip = (transcription?: Tr, over: Record<string, unknown> = {}) => ({
  id: 'F0CLIP', name: 'audio_message.m4a', mimetype: 'audio/mp4', size: 4096, url_private_download: 'https://files.slack.com/F0CLIP/download',
  ...(transcription && { transcription }), ...over,
})

const inbound = (content = 'what did I say?'): InboundMessage => ({
  id: TS, channelId: CHANNEL, authorId: 'U056CLXJY8P', authorUsername: 'kevin', content, isDM: true, isThread: false, isBot: false, byHand: true,
  parentChannelId: null, hasExistingThread: false, existingThreadId: null, referenceMessageId: null, effectiveThreadId: null,
  attachments: [{ id: 'F0CLIP', name: 'audio_message.m4a', contentType: 'audio/mp4', size: 4096, url: 'https://files.slack.com/F0CLIP/download' }],
  createdAt: new Date(0),
})

let inbox: string
let realFetch: typeof fetch
let realDownload: typeof gateway.downloadAttachments
let realStarter: typeof gateway.getThreadStarterInfo
let sidecarCalls: number
let sidecar: (() => Response) | null
let prevEnabled: string | undefined

function useSlackFile(file: unknown) {
  const gw = new SlackGateway('xapp-dummy')
  ;(gw as any).app = { client: { token: 'xoxb-dummy', conversations: { history: async () => ({ ok: true, messages: [{ ts: TS, files: [file] }] }) } } }
  gateway.downloadAttachments = ((chatId: string, messageId: string) => gw.downloadAttachments(chatId, messageId, async files => files.map(f => writeInboxFile(inbox, f.name, f.data)))) as typeof gateway.downloadAttachments
}

beforeEach(() => {
  inbox = mkdtempSync(join(tmpdir(), 'hydra-voice-'))
  prevEnabled = process.env.HYDRA_TRANSCRIBE_ENABLED
  process.env.HYDRA_TRANSCRIBE_ENABLED = '1'
  sidecarCalls = 0
  sidecar = null
  realFetch = globalThis.fetch
  realDownload = gateway.downloadAttachments
  realStarter = gateway.getThreadStarterInfo
  gateway.getThreadStarterInfo = (async () => null) as typeof gateway.getThreadStarterInfo
  globalThis.fetch = (async (url: unknown) => {
    if (String(url).startsWith('https://files.slack.com/')) return { arrayBuffer: async () => new TextEncoder().encode('audio-bytes').buffer }
    sidecarCalls++
    if (!sidecar) throw new Error('connection refused')
    return sidecar()
  }) as unknown as typeof fetch
})
afterEach(() => {
  globalThis.fetch = realFetch
  gateway.downloadAttachments = realDownload
  gateway.getThreadStarterInfo = realStarter
  if (prevEnabled === undefined) delete process.env.HYDRA_TRANSCRIBE_ENABLED
  else process.env.HYDRA_TRANSCRIBE_ENABLED = prevEnabled
  rmSync(inbox, { recursive: true, force: true })
})

const sidecarSays = (text: string) => { sidecar = () => new Response(JSON.stringify({ text }), { status: 200 }) }

describe('a voice clip through the Slack gateway', () => {
  test("Slack's own finished transcript becomes the [voice transcript] line, with no sidecar call", async () => {
    useSlackFile(clip({ status: 'complete', preview: { content: 'remind me to buy milk', has_more: false } }))
    const { content, meta } = await buildNotificationPayload(inbound(), CHANNEL)
    expect(content).toBe('what did I say?\n\n[voice transcript] remind me to buy milk')
    expect(meta.voice_transcript_count).toBe('1')
    expect(sidecarCalls).toBe(0)
  })

  for (const status of ['processing', 'none', 'failed', undefined]) {
    test(`Slack status ${status}: straight to the sidecar`, async () => {
      useSlackFile(clip({ status, preview: { content: 'partial', has_more: false } }))
      sidecarSays('sidecar words')
      const { content } = await buildNotificationPayload(inbound(), CHANNEL)
      expect(content).toBe('what did I say?\n\n[voice transcript] sidecar words')
      expect(sidecarCalls).toBe(1)
    })
  }

  test('a truncated Slack preview (has_more) is not used', async () => {
    useSlackFile(clip({ status: 'complete', preview: { content: 'the whole', has_more: true } }))
    sidecarSays('the whole clip')
    const { content } = await buildNotificationPayload(inbound(), CHANNEL)
    expect(content).toContain('[voice transcript] the whole clip')
  })

  test('an empty Slack transcript falls to the sidecar', async () => {
    useSlackFile(clip({ status: 'complete', preview: { content: '', has_more: false } }))
    sidecarSays('sidecar filled in')
    expect((await buildNotificationPayload(inbound(), CHANNEL)).content).toContain('[voice transcript] sidecar filled in')
  })

  test('no Slack transcript and no sidecar: the clip passes through, the typed text untouched', async () => {
    useSlackFile(clip())
    const { content, meta } = await buildNotificationPayload(inbound(), CHANNEL)
    expect(content).toBe('what did I say?')
    expect(meta.voice_transcript_count).toBeUndefined()
    expect(meta.downloaded_files).toBeDefined()
  })
})
