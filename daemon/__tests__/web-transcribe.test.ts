// Web voice transcription route (POST /api/transcribe) and BoardResponse.voice flag.
import { afterEach, expect, spyOn, test } from 'bun:test'
import { liveDeps, startWebServer } from '../../app/web-server.js'
import { WebGateway } from '../../gateways/web.js'
import { _setHydraConfigForTesting, currentHydraConfig } from '../../infra/hydra-config.js'
import { registerVoiceConfig, transcribeAudio, transcribeMaxBytes, type TranscribeResult } from '../../infra/transcription.js'
import { MAX_ATTACHMENT_BYTES } from '../../shared/constants.js'
import type { BoardResponse, PageEvent } from '../../shared/web-api.js'

const NAME = 'mac.tail1.ts.net', LOGIN = 'sam@example.com', PHONE = '100.64.0.7', OTHER = 'https://home.tail1.ts.net'
const remoteHeaders = { host: NAME, 'tailscale-user-login': LOGIN, 'x-forwarded-for': PHONE }
const stops: (() => void)[] = []
afterEach(() => {
  for (const stop of stops.splice(0)) stop()
  registerVoiceConfig(() => undefined)
  _setHydraConfigForTesting(undefined)
})

function serve(opts: {
  takes?: () => boolean
  running?: () => { name: string; thread: string }[]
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
      running: opts.running ?? (() => []),
      transcribe: opts.transcribe ?? (async () => ({ ok: true, text: 'hello' })),
    },
    opts.remote ? { port: 0, login: () => LOGIN, devices: () => [PHONE], machine: async () => NAME, pages: () => [OTHER], hydras: {} } : undefined,
  )
  stops.push(server.stop)
  return {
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

// Guards: audio bytes, MIME, hint dedupe/priority/code-point limits, or active session hints corrupted before reaching STT.
test('forwards audio bytes, normalized MIME, and deduped caller prefixHints separately from local session hints', async () => {
  const calls: Array<{ bytes: number[]; filename: string; mime: string | null | undefined; prefixHints?: readonly string[]; hints?: readonly string[] }> = []
  const { base } = serve({
    running: () => [{ name: 'otter', thread: 't1' }, { name: 'cedar', thread: 't2' }],
    transcribe: async (bytes, filename, contentType, opts) => {
      calls.push({ bytes: [...bytes], filename, mime: contentType, prefixHints: opts?.prefixHints, hints: opts?.hints })
      return { ok: true, text: 'ship it' }
    },
  })
  const payload = new Uint8Array([1, 2, 3, 4])
  const sixtyEmoji = '😀'.repeat(60)
  const tooLong = '😀'.repeat(61)
  // Duplicate case variants must collapse before slicing to MAX_VOICE_HINTS (50).
  const extra = ['  birch ', 'BIRCH', '', sixtyEmoji, tooLong, ...Array.from({ length: 55 }, (_, i) => `h${i}`)].join(',')
  const res = await fetch(`${base}/api/transcribe?type=audio/mp4&hints=${encodeURIComponent(extra)}`, {
    method: 'POST',
    headers: { 'content-type': 'application/octet-stream' },
    body: payload,
  })
  expect([res.status, await res.json()]).toEqual([200, { text: 'ship it' }])
  expect(calls[0]!.bytes).toEqual([1, 2, 3, 4])
  expect(calls[0]!.filename).toBe('voice')
  expect(calls[0]!.mime).toBe('audio/mp4')
  expect(calls[0]!.prefixHints!.slice(0, 4)).toEqual(['birch', sixtyEmoji, 'h0', 'h1'])
  expect(calls[0]!.prefixHints!.includes(tooLong)).toBe(false)
  expect(calls[0]!.prefixHints).toHaveLength(50)
  expect(calls[0]!.prefixHints!.at(-1)).toBe('h47')
  expect(calls[0]!.hints).toEqual(['otter', 'cedar'])

  // MIME parameters stripped and empty query hints omit prefixHints.
  await fetch(`${base}/api/transcribe?type=${encodeURIComponent('Audio/WebM; codecs=opus')}`, { method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: payload })
  expect([calls[1]!.mime, calls[1]!.prefixHints]).toEqual(['audio/webm', undefined])

  // Real adapter preserves order: prefixHints > [voice].hints > local session hints.
  const prevKey = process.env.VOICE_TEST_KEY
  process.env.VOICE_TEST_KEY = 'k'
  registerVoiceConfig(() => ({ provider: 'deepgram', apiKeyEnv: 'VOICE_TEST_KEY', hints: ['homeCfg'] }))
  let seenUrl = ''
  const fetchSpy = spyOn(globalThis, 'fetch').mockImplementation((async (url: string | URL | Request) => {
    seenUrl = String(url)
    return Response.json({ results: { channels: [{ alternatives: [{ transcript: 'ok' }] }] } })
  }) as typeof fetch)
  try {
    expect(await transcribeAudio(payload, 'voice', 'audio/mp4', { prefixHints: ['workTerm', 'homeCfg'], hints: ['localSess', 'workTerm'] })).toEqual({ ok: true, text: 'ok' })
    expect(new URL(seenUrl).searchParams.getAll('keyterm')).toEqual(['workTerm', 'homeCfg', 'localSess'])
  } finally {
    fetchSpy.mockRestore()
    if (prevKey === undefined) delete process.env.VOICE_TEST_KEY
    else process.env.VOICE_TEST_KEY = prevKey
  }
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

// Guards: empty/non-audio payloads hitting STT; audio > 1 MB rejected by MAX_BODY_BYTES; oversized or chunked audio buffered before HYDRA_TRANSCRIBE_MAX_BYTES check.
test('validates MIME, empty body, and HYDRA_TRANSCRIBE_MAX_BYTES boundaries while exempting audio from the 1 MB JSON cap', async () => {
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

  const prev = process.env.HYDRA_TRANSCRIBE_MAX_BYTES
  const arrayBufferSpy = spyOn(Request.prototype, 'arrayBuffer')
  try {
    for (const raw of [String(MAX_ATTACHMENT_BYTES * 2), '0', '-5', '0.5', 'abc']) {
      process.env.HYDRA_TRANSCRIBE_MAX_BYTES = raw
      expect(transcribeMaxBytes()).toBe(MAX_ATTACHMENT_BYTES)
    }
    process.env.HYDRA_TRANSCRIBE_MAX_BYTES = '10'
    expect((await post('?type=audio/webm', new Uint8Array(10))).status).toBe(200)
    const before = called, reads = arrayBufferSpy.mock.calls.length
    expect((await post('?type=audio/webm', new Uint8Array(11))).status).toBe(413)
    const chunked = new ReadableStream({ start(c) { c.enqueue(new Uint8Array(11)); c.close() } })
    expect((await post('?type=audio/webm', chunked)).status).toBe(411)
    expect(called).toBe(before)
    expect(arrayBufferSpy.mock.calls.length).toBe(reads)
  } finally {
    arrayBufferSpy.mockRestore()
    if (prev === undefined) delete process.env.HYDRA_TRANSCRIBE_MAX_BYTES
    else process.env.HYDRA_TRANSCRIBE_MAX_BYTES = prev
  }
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

// Guards: liveDeps.board() drifting from voiceConfigured() (including missing cloud key) or config reloads failing to push both directions.
test('liveDeps.board() and config-reload SSE pushes reflect voiceConfigured()', async () => {
  const prevKey = process.env.VOICE_BOARD_KEY
  delete process.env.VOICE_BOARD_KEY
  let cfg: { provider: 'local'; url: string } | { provider: 'openai'; apiKeyEnv: string } | undefined
  registerVoiceConfig(() => cfg)
  const { base } = serve()
  try {
    expect('voice' in (await (await fetch(`${base}/api/board`)).json() as BoardResponse)).toBe(false)
    cfg = { provider: 'openai', apiKeyEnv: 'VOICE_BOARD_KEY' }
    expect('voice' in (await (await fetch(`${base}/api/board`)).json() as BoardResponse)).toBe(false)

    const { events, close } = await readEvents(base)
    cfg = { provider: 'local', url: 'http://127.0.0.1:8123/transcribe' }
    _setHydraConfigForTesting(currentHydraConfig())
    await until(() => events.length === 1)
    expect((events[0] as Extract<PageEvent, { type: 'board' }>).data?.voice).toBe(true)

    cfg = undefined
    _setHydraConfigForTesting(currentHydraConfig())
    await until(() => events.length === 2)
    expect('voice' in ((events[1] as Extract<PageEvent, { type: 'board' }>).data ?? {})).toBe(false)
    await close()
  } finally {
    if (prevKey === undefined) delete process.env.VOICE_BOARD_KEY
    else process.env.VOICE_BOARD_KEY = prevKey
  }
})
