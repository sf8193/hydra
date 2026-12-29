// Web voice transcription route (POST /api/transcribe) and BoardResponse.voice flag.
import { afterEach, expect, test } from 'bun:test'
import { liveDeps, startWebServer } from '../../app/web-server.js'
import { WebGateway } from '../../gateways/web.js'
import { _setHydraConfigForTesting, currentHydraConfig } from '../../infra/hydra-config.js'
import type { TranscribeResult } from '../../infra/transcription.js'
import type { BoardResponse, PageEvent } from '../../shared/web-api.js'

const NAME = 'mac.tail1.ts.net', LOGIN = 'sam@example.com', PHONE = '100.64.0.7', OTHER = 'https://home.tail1.ts.net'
const remoteHeaders = { host: NAME, 'tailscale-user-login': LOGIN, 'x-forwarded-for': PHONE }
const stops: (() => void)[] = []
afterEach(() => {
  for (const stop of stops.splice(0)) stop()
  _setHydraConfigForTesting(undefined)
})

function serve(opts: {
  voice?: () => boolean
  takes?: () => boolean
  running?: () => { name: string; thread: string }[]
  board?: () => Promise<BoardResponse>
  transcribe?: typeof liveDeps.transcribe
  remote?: boolean
} = {}) {
  const web = Object.assign(new WebGateway('/unused'), { operators: () => ['sam'] })
  const server = startWebServer(
    web.page,
    0,
    '<meta name="hydra-page" content="abc123">',
    {
      ...liveDeps,
      takes: opts.takes ?? (() => true),
      voice: opts.voice ?? (() => true),
      running: opts.running ?? (() => []),
      board: opts.board ?? (async () => ({ board: { sessions: [], recent: [], longIdle: [], more: 0 }, threads: {}, mainThread: '', own: [], crashed: [], starting: [] }) as unknown as BoardResponse),
      transcribe: opts.transcribe ?? (async () => ({ ok: true, text: 'hello' })),
    },
    opts.remote ? { port: 0, login: () => LOGIN, devices: () => [PHONE], machine: async () => NAME, pages: () => [OTHER], hydras: {} } : undefined,
  )
  stops.push(server.stop)
  return {
    stop: server.stop,
    base: `http://127.0.0.1:${server.port}`,
    remoteBase: server.remotePort ? `http://127.0.0.1:${server.remotePort}` : undefined,
  }
}

async function readEvents(base: string) {
  const reader = (await fetch(`${base}/api/events`)).body!.pipeThrough(new TextDecoderStream()).getReader()
  const events: PageEvent[] = []
  let rest = ''
  void (async () => {
    for (let got = await reader.read(); !got.done; got = await reader.read()) {
      const parts = (rest + got.value).split('\n\n')
      rest = parts.pop()!
      for (const part of parts) if (part.startsWith('data: ')) events.push(JSON.parse(part.slice('data: '.length)) as PageEvent)
    }
  })().catch(() => {})
  return { events, close: () => reader.cancel() }
}

const until = async (ready: () => boolean) => { for (let i = 0; i < 300 && !ready(); i++) await Bun.sleep(10) }

// Guards: audio bytes, MIME, filename extension, or active/remote session hints dropped before reaching the STT adapter.
test('forwards audio bytes, normalized MIME, mapped filename, and session + query hints', async () => {
  const calls: Array<{ bytes: number[]; filename: string; mime: string | null | undefined; hints?: readonly string[] }> = []
  const { base } = serve({
    running: () => [{ name: 'otter', thread: 't1' }, { name: 'cedar', thread: 't2' }],
    transcribe: async (bytes, filename, contentType, opts) => {
      calls.push({ bytes: [...bytes], filename, mime: contentType, hints: opts?.hints })
      return { ok: true, text: 'ship it' }
    },
  })
  const payload = new Uint8Array([1, 2, 3, 4])
  const tooLong = 'x'.repeat(65)
  const extra = ['  birch ', '', tooLong, ...Array.from({ length: 55 }, (_, i) => `h${i}`)].join(',')
  const res = await fetch(`${base}/api/transcribe?type=audio/mp4&hints=${encodeURIComponent(extra)}`, {
    method: 'POST',
    headers: { 'content-type': 'application/octet-stream' },
    body: payload,
  })
  expect([res.status, await res.json()]).toEqual([200, { text: 'ship it' }])
  expect(calls[0]!.bytes).toEqual([1, 2, 3, 4])
  expect(calls[0]!.filename).toBe('voice.m4a')
  expect(calls[0]!.mime).toBe('audio/mp4')
  expect(calls[0]!.hints!.slice(0, 4)).toEqual(['otter', 'cedar', 'birch', 'h0'])
  expect(calls[0]!.hints!.includes(tooLong)).toBe(false)
  expect(calls[0]!.hints).toHaveLength(52) // 2 running + 50 capped query hints

  // MIME parameters stripped; unknown audio subtype falls back to voice.audio.
  await fetch(`${base}/api/transcribe?type=${encodeURIComponent('Audio/WebM; codecs=opus')}`, { method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: payload })
  await fetch(`${base}/api/transcribe?type=audio/x-custom`, { method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: payload })
  expect(calls.slice(1).map(c => [c.filename, c.mime])).toEqual([['voice.webm', 'audio/webm'], ['voice.audio', 'audio/x-custom']])
})

// Guards: CSRF hole via form-forgeable content types or untrusted Origins; breaking cross-origin Work->Home fallback.
test('enforces application/octet-stream CSRF rule and allows listed remote origin preflight + POST', async () => {
  const { base, remoteBase } = serve({ remote: true })
  const audio = new Uint8Array([9, 8])
  for (const ct of ['multipart/form-data; boundary=x', 'application/json', 'text/plain']) {
    const res = await fetch(`${base}/api/transcribe?type=audio/mp4`, { method: 'POST', headers: { 'content-type': ct }, body: audio })
    expect(res.status).toBe(403)
  }
  const evil = await fetch(`${base}/api/transcribe?type=audio/mp4`, { method: 'POST', headers: { 'content-type': 'application/octet-stream', origin: 'https://evil.example' }, body: audio })
  expect(evil.status).toBe(403)

  const preflight = await fetch(`${remoteBase}/api/transcribe?type=audio/mp4`, { method: 'OPTIONS', headers: { ...remoteHeaders, origin: OTHER } })
  expect([preflight.status, preflight.headers.get('access-control-allow-origin')]).toEqual([204, OTHER])
  const cross = await fetch(`${remoteBase}/api/transcribe?type=audio/mp4`, { method: 'POST', headers: { ...remoteHeaders, origin: OTHER, 'content-type': 'application/octet-stream' }, body: audio })
  expect([cross.status, cross.headers.get('access-control-allow-origin'), await cross.json()]).toEqual([200, OTHER, { text: 'hello' }])
})

// Guards: empty or non-audio payloads hitting STT; audio > 1 MB rejected by MAX_BODY_BYTES.
test('validates MIME and empty body, and exempts audio clips from the 1 MB JSON body cap', async () => {
  let called = 0
  const { base } = serve({ transcribe: async bytes => { called++; return { ok: true, text: `${bytes.byteLength}` } } })
  const post = (query: string, body: BodyInit) => fetch(`${base}/api/transcribe${query}`, { method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body })
  for (const bad of ['', '?type=', '?type=video/mp4', '?type=text/plain', '?type=audio/', '?type=application/ogg']) {
    expect((await post(bad, new Uint8Array([1]))).status).toBe(400)
  }
  expect((await post('?type=audio/mp4', new Uint8Array(0))).status).toBe(400)
  expect(called).toBe(0)

  const big = new Uint8Array(1.2 * 1024 * 1024)
  const ok = await post('?type=audio/webm', big)
  expect([ok.status, await ok.json()]).toEqual([200, { text: String(big.byteLength) }])
})

// Guards: STT failure kinds losing their distinct HTTP statuses.
test.each<[TranscribeResult, number]>([
  [{ ok: false, kind: 'unconfigured', error: 'no voice' }, 503],
  [{ ok: false, kind: 'too_large', error: 'too big' }, 413],
  [{ ok: false, kind: 'upstream', error: 'bad gateway' }, 502],
])('maps %p to HTTP %i', async (result, status) => {
  const { base } = serve({ transcribe: async () => result })
  const res = await fetch(`${base}/api/transcribe?type=audio/mp4`, { method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: new Uint8Array([1]) })
  expect([res.status, await res.json()]).toEqual([status, { error: (result as Extract<TranscribeResult, { ok: false }>).error }])
})

// Guards: POST /api/transcribe bypassing [gateways.web] off refusal.
test('refuses POST /api/transcribe with 409 when the web gateway is off', async () => {
  let called = 0
  const { base } = serve({ takes: () => false, transcribe: async () => { called++; return { ok: true, text: 'x' } } })
  const res = await fetch(`${base}/api/transcribe?type=audio/mp4`, { method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: new Uint8Array([1]) })
  expect(res.status).toBe(409)
  expect(called).toBe(0)
})

// Guards: BoardResponse.voice drifting from deps.voice(), config reloads failing to push the updated board, or stopped servers leaking listeners.
test('GET /api/board and config-reload SSE pushes reflect deps.voice() and unsubscribe on stop', async () => {
  let hasVoice = false, reads = 0
  const { base, stop } = serve({
    voice: () => hasVoice,
    board: async () => { reads++; return { board: { sessions: [], recent: [], longIdle: [], more: 0 }, threads: {}, mainThread: '', own: [], crashed: [], starting: [], ...(hasVoice ? {} : { voice: true as const }) } as unknown as BoardResponse },
  })
  const off = await (await fetch(`${base}/api/board`)).json() as BoardResponse
  expect('voice' in off).toBe(false)
  hasVoice = true
  const on = await (await fetch(`${base}/api/board`)).json() as BoardResponse
  expect(on.voice).toBe(true)

  const { events, close } = await readEvents(base)
  hasVoice = false
  _setHydraConfigForTesting(currentHydraConfig())
  await until(() => events.length === 1)
  expect(events[0]).toMatchObject({ type: 'board' })
  expect('voice' in ((events[0] as Extract<PageEvent, { type: 'board' }>).data ?? {})).toBe(false)
  await close()

  const readsBeforeStop = reads
  stop()
  _setHydraConfigForTesting(currentHydraConfig())
  await Bun.sleep(50)
  expect(reads).toBe(readsBeforeStop)
})
