import { describe, test, expect, beforeEach, afterEach } from 'bun:test'
import { writeFileSync, mkdtempSync, symlinkSync, linkSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { KEPT_EXTENSIONS } from '../../infra/confined-inbox.js'
import { AUDIO_EXTENSIONS, isAudioFile, mergeTranscripts, platformTranscriptText, registerVoiceConfig, transcriptionEnabled, transcribeAudio, transcribeDownload, transcribeDownloads, transcribeFile, voiceConfigured } from '../../infra/transcription.js'
import { _resetScrubbedForTesting, registerSpawnVars } from '../../shared/spawn-env.js'

describe('isAudioFile', () => {
  test('detects audio by MIME type', () => {
    expect(isAudioFile({ contentType: 'audio/ogg', name: 'voice-message.ogg' })).toBe(true)
    expect(isAudioFile({ contentType: 'audio/mpeg', name: 'clip' })).toBe(true)
    expect(isAudioFile({ contentType: 'AUDIO/WAV', name: 'x' })).toBe(true)
  })

  test('detects Slack audio shapes', () => {
    // Slack voice clips (mic button) arrive as files with mimetype audio/mp4
    expect(isAudioFile({ contentType: 'audio/mp4', name: 'audio_message.m4a' })).toBe(true)
    // browser-recorded clips carry a codec suffix
    expect(isAudioFile({ contentType: 'audio/webm;codecs=opus', name: 'audio_message.webm' })).toBe(true)
    // uploaded files can come through with a generic mimetype — extension wins
    expect(isAudioFile({ contentType: 'application/octet-stream', name: 'standup.mp3' })).toBe(true)
  })

  test('detects audio by extension when MIME is generic', () => {
    expect(isAudioFile({ contentType: 'application/octet-stream', name: 'note.opus' })).toBe(true)
    expect(isAudioFile({ contentType: null, name: 'recording.m4a' })).toBe(true)
    expect(isAudioFile({ contentType: 'application/ogg', name: 'voice.ogg' })).toBe(true)
    expect(isAudioFile({ contentType: 'unknown', name: 'note.wav' })).toBe(true)
  })

  test('a definitive non-audio MIME is not re-classified by extension', () => {
    // mp4/webm are video containers too — a screen recording is not dictation
    expect(isAudioFile({ contentType: 'video/mp4', name: 'screen-recording.mp4' })).toBe(false)
    expect(isAudioFile({ contentType: 'video/webm', name: 'demo.webm' })).toBe(false)
    expect(isAudioFile({ contentType: 'image/png', name: 'weird-name.mp3.png' })).toBe(false)
  })

  test('rejects non-audio files', () => {
    expect(isAudioFile({ contentType: 'image/png', name: 'screenshot.png' })).toBe(false)
    expect(isAudioFile({ contentType: 'text/plain', name: 'notes.txt' })).toBe(false)
    expect(isAudioFile({ contentType: null, name: 'noext' })).toBe(false)
    expect(isAudioFile({ contentType: null, name: '' })).toBe(false)
  })
})

describe('mergeTranscripts', () => {
  test('transcript becomes the prompt when no typed content', () => {
    const out = mergeTranscripts('', [{ name: 'a.ogg', text: 'hello world' }])
    expect(out).toBe('[voice transcript] hello world')
  })

  test('appends transcript under a label when there is typed content', () => {
    const out = mergeTranscripts('see this', [{ name: 'a.ogg', text: 'and listen' }])
    expect(out).toBe('see this\n\n[voice transcript] and listen')
  })

  test('lists multiple transcripts as bullets', () => {
    const out = mergeTranscripts('', [
      { name: 'a.ogg', text: 'first' },
      { name: 'b.ogg', text: 'second' },
    ])
    expect(out).toBe('[voice transcript]\n- first\n- second')
  })

  test('ignores empty/whitespace transcripts', () => {
    expect(mergeTranscripts('typed', [{ name: 'a.ogg', text: '   ' }])).toBe('typed')
    expect(mergeTranscripts('', [])).toBe('')
  })

  test('trims surrounding whitespace on transcript text', () => {
    const out = mergeTranscripts('', [{ name: 'a.ogg', text: '  spoken  ' }])
    expect(out).toBe('[voice transcript] spoken')
  })
})

// Save/restore env around every test in the env-sensitive suites — a describe
// body runs at collection time, so restore logic there never guards anything.
let prevEnabled: string | undefined
let prevMaxBytes: string | undefined
const saveEnv = () => {
  prevEnabled = process.env.HYDRA_TRANSCRIBE_ENABLED
  prevMaxBytes = process.env.HYDRA_TRANSCRIBE_MAX_BYTES
}
const restoreEnv = () => {
  if (prevEnabled === undefined) delete process.env.HYDRA_TRANSCRIBE_ENABLED
  else process.env.HYDRA_TRANSCRIBE_ENABLED = prevEnabled
  if (prevMaxBytes === undefined) delete process.env.HYDRA_TRANSCRIBE_MAX_BYTES
  else process.env.HYDRA_TRANSCRIBE_MAX_BYTES = prevMaxBytes
}

describe('transcriptionEnabled', () => {
  beforeEach(saveEnv)
  afterEach(restoreEnv)

  test('on by default (unset or blank)', () => {
    delete process.env.HYDRA_TRANSCRIBE_ENABLED
    expect(transcriptionEnabled()).toBe(true)
    process.env.HYDRA_TRANSCRIBE_ENABLED = ''
    expect(transcriptionEnabled()).toBe(true)
    process.env.HYDRA_TRANSCRIBE_ENABLED = '  '
    expect(transcriptionEnabled()).toBe(true)
  })

  test('explicit opt-out values turn it off', () => {
    for (const v of ['0', 'false', 'no', 'off', 'OFF']) {
      process.env.HYDRA_TRANSCRIBE_ENABLED = v
      expect(transcriptionEnabled()).toBe(false)
    }
  })

  test('any other value keeps it on', () => {
    for (const v of ['1', 'true', 'yes', 'on']) {
      process.env.HYDRA_TRANSCRIBE_ENABLED = v
      expect(transcriptionEnabled()).toBe(true)
    }
  })
})

describe('transcribeDownloads', () => {
  // DownloadedFile as gateways/slack.ts downloadAttachments() produces it
  const dir = mkdtempSync(join(tmpdir(), 'hydra-transcribe-test-'))
  const audioPath = join(dir, 'audio_message.m4a')
  const imagePath = join(dir, 'screenshot.png')
  writeFileSync(audioPath, 'fake-audio')
  writeFileSync(imagePath, 'fake-image')
  const voiceClip = { path: audioPath, name: 'audio_message.m4a', contentType: 'audio/mp4', sizeKB: '1' }
  const image = { path: imagePath, name: 'screenshot.png', contentType: 'image/png', sizeKB: '1' }

  const realFetch = globalThis.fetch
  beforeEach(saveEnv)
  afterEach(() => {
    restoreEnv()
    globalThis.fetch = realFetch
  })

  test('posts only audio files to the sidecar and returns transcripts', async () => {
    process.env.HYDRA_TRANSCRIBE_ENABLED = '1'
    const posted: string[] = []
    globalThis.fetch = (async (_url: any, init: any) => {
      const audio = (init.body as FormData).get('audio') as File
      posted.push(audio.name)
      return new Response(JSON.stringify({ text: 'dictated words' }), { status: 200 })
    }) as any
    const out = await transcribeDownloads([voiceClip, image] as any)
    expect(posted).toEqual(['audio_message.m4a'])
    expect(out).toEqual([{ name: 'audio_message.m4a', text: 'dictated words' }])
  })

  test('sidecar failure skips the file instead of throwing', async () => {
    process.env.HYDRA_TRANSCRIBE_ENABLED = '1'
    globalThis.fetch = (async () => { throw new Error('connection refused') }) as any
    expect(await transcribeDownloads([voiceClip] as any)).toEqual([])
  })

  test('files above HYDRA_TRANSCRIBE_MAX_BYTES are skipped before the network', async () => {
    process.env.HYDRA_TRANSCRIBE_ENABLED = '1'
    process.env.HYDRA_TRANSCRIBE_MAX_BYTES = '4' // audio file is 10 bytes
    let calls = 0
    globalThis.fetch = (async () => { calls++; throw new Error('should not be called') }) as any
    expect(await transcribeDownloads([voiceClip] as any)).toEqual([])
    expect(calls).toBe(0)
  })

  test('disabled flag short-circuits without touching the network', async () => {
    process.env.HYDRA_TRANSCRIBE_ENABLED = '0'
    let calls = 0
    globalThis.fetch = (async () => { calls++; throw new Error('should not be called') }) as any
    expect(await transcribeDownloads([voiceClip] as any)).toEqual([])
    expect(calls).toBe(0)
  })
})

describe('transcribeDownloads on a file a specialist can also write', () => {
  const realFetch = globalThis.fetch
  afterEach(() => { globalThis.fetch = realFetch; delete process.env.HYDRA_TRANSCRIBE_ENABLED })

  test('a link put where the daemon saved the audio is not followed: the sidecar is sent nothing', async () => {
    process.env.HYDRA_TRANSCRIBE_ENABLED = '1'
    const dir = mkdtempSync(join(tmpdir(), 'hydra-transcribe-link-'))
    writeFileSync(join(dir, 'secret.txt'), 'not-yours')
    symlinkSync(join(dir, 'secret.txt'), join(dir, 'voice.m4a'))
    let posted = 0
    globalThis.fetch = (async () => { posted++; return new Response(JSON.stringify({ text: 'x' })) }) as any
    const out = await transcribeDownloads([{ path: join(dir, 'voice.m4a'), name: 'voice.m4a', contentType: 'audio/mp4', sizeKB: '1' }])
    expect(posted).toBe(0)
    expect(out).toEqual([])
  })

  test('a file with a second name (a hard link to a file it may not read) is not sent either', async () => {
    process.env.HYDRA_TRANSCRIBE_ENABLED = '1'
    const dir = mkdtempSync(join(tmpdir(), 'hydra-transcribe-hl-'))
    writeFileSync(join(dir, 'secret.m4a'), 'not-yours')
    linkSync(join(dir, 'secret.m4a'), join(dir, 'voice.m4a'))
    let posted = 0
    globalThis.fetch = (async () => { posted++; return new Response(JSON.stringify({ text: 'x' })) }) as any
    expect(await transcribeDownloads([{ path: join(dir, 'voice.m4a'), name: 'voice.m4a', contentType: 'audio/mp4', sizeKB: '1' }])).toEqual([])
    expect(posted).toBe(0)
  })
})

describe('audio extensions in a write-confined specialist\'s inbox', () => {
  test('every extension the sidecar takes is kept by the inbox\'s name rule (a voice note must not arrive as .dat)', () => {
    for (const ext of AUDIO_EXTENSIONS) expect(KEPT_EXTENSIONS.has(ext)).toBe(true)
  })
})

describe('platformTranscriptText: a platform transcript counts only when it is finished and whole', () => {
  const t = (status: string | undefined, content: string | undefined, has_more: boolean | undefined) => ({ status, preview: { content, has_more } })

  test('complete, not cut short, with text: the text, trimmed', () => {
    expect(platformTranscriptText(t('complete', '  hello there ', false))).toBe('hello there')
  })

  test('every other status is none: the caller goes to the sidecar rather than wait', () => {
    for (const status of ['processing', 'none', 'failed', 'unknown', undefined]) expect(platformTranscriptText(t(status, 'hello', false))).toBeUndefined()
  })

  test('a preview that says more follows (or does not say it is whole) is not the transcript', () => {
    expect(platformTranscriptText(t('complete', 'hel', true))).toBeUndefined()
    expect(platformTranscriptText(t('complete', 'hel', undefined))).toBeUndefined()
  })

  test('empty or blank text, no preview, no transcription: none', () => {
    expect(platformTranscriptText(t('complete', '', false))).toBeUndefined()
    expect(platformTranscriptText(t('complete', '   ', false))).toBeUndefined()
    expect(platformTranscriptText(t('complete', undefined, false))).toBeUndefined()
    expect(platformTranscriptText({ status: 'complete' })).toBeUndefined()
    expect(platformTranscriptText(undefined)).toBeUndefined()
    expect(platformTranscriptText(null)).toBeUndefined()
  })
})

describe('transcribeDownload: the platform first, then the sidecar, then none', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hydra-transcribe-step-'))
  const audioPath = join(dir, 'clip.m4a')
  writeFileSync(audioPath, 'fake-audio')
  const clip = { path: audioPath, name: 'clip.m4a', contentType: 'audio/mp4' }
  const realFetch = globalThis.fetch
  beforeEach(saveEnv)
  afterEach(() => { restoreEnv(); globalThis.fetch = realFetch })

  test("the platform's transcript is used and the sidecar is not called", async () => {
    process.env.HYDRA_TRANSCRIBE_ENABLED = '1'
    let calls = 0
    globalThis.fetch = (async () => { calls++; throw new Error('should not be called') }) as any
    expect(await transcribeDownload({ ...clip, platformTranscript: 'from the platform' })).toEqual({ name: 'clip.m4a', text: 'from the platform' })
    expect(calls).toBe(0)
  })

  test('without one, the sidecar is used', async () => {
    process.env.HYDRA_TRANSCRIBE_ENABLED = '1'
    globalThis.fetch = (async () => new Response(JSON.stringify({ text: 'from the sidecar' }), { status: 200 })) as any
    expect(await transcribeDownload(clip)).toEqual({ name: 'clip.m4a', text: 'from the sidecar' })
  })

  test('with neither, none', async () => {
    process.env.HYDRA_TRANSCRIBE_ENABLED = '1'
    globalThis.fetch = (async () => { throw new Error('connection refused') }) as any
    expect(await transcribeDownload(clip)).toBeNull()
  })

  test('transcribeDownloads uses the platform transcript of a file whose bytes are not there at all', async () => {
    process.env.HYDRA_TRANSCRIBE_ENABLED = '1'
    expect(await transcribeDownloads([{ name: clip.name, contentType: clip.contentType, platformTranscript: 'no bytes needed' }])).toEqual([{ name: 'clip.m4a', text: 'no bytes needed' }])
  })

  test('a platform transcript on a file that is not audio is ignored', async () => {
    process.env.HYDRA_TRANSCRIBE_ENABLED = '1'
    expect(await transcribeDownloads([{ ...clip, contentType: 'image/png', name: 'a.png', platformTranscript: 'x' }])).toEqual([])
  })
})

describe('voiceConfigured and transcribeAudio provider adapters', () => {
  const realFetch = globalThis.fetch
  const sample = new Uint8Array([1, 2, 3, 4])
  let prevUrl: string | undefined

  const resetVoice = () => {
    registerVoiceConfig(() => undefined)
    _resetScrubbedForTesting()
  }

  beforeEach(() => {
    saveEnv()
    prevUrl = process.env.HYDRA_TRANSCRIBE_URL
    delete process.env.HYDRA_TRANSCRIBE_URL
    delete process.env.HYDRA_TRANSCRIBE_ENABLED
    resetVoice()
  })

  afterEach(() => {
    restoreEnv()
    if (prevUrl === undefined) delete process.env.HYDRA_TRANSCRIBE_URL
    else process.env.HYDRA_TRANSCRIBE_URL = prevUrl
    resetVoice()
    globalThis.fetch = realFetch
    delete process.env.TEST_VOICE_KEY
  })

  test('voiceConfigured reflects [voice], HYDRA_TRANSCRIBE_URL, and HYDRA_TRANSCRIBE_ENABLED', async () => {
    expect(voiceConfigured()).toBe(false)
    expect(await transcribeAudio(sample, 'a.webm', 'audio/webm')).toMatchObject({ ok: false, kind: 'unconfigured' })

    process.env.HYDRA_TRANSCRIBE_URL = 'http://127.0.0.1:8123/transcribe'
    expect(voiceConfigured()).toBe(true)

    process.env.HYDRA_TRANSCRIBE_ENABLED = '0'
    expect(voiceConfigured()).toBe(false)
    expect(await transcribeAudio(sample, 'a.webm', 'audio/webm')).toMatchObject({ ok: false, kind: 'unconfigured' })

    delete process.env.HYDRA_TRANSCRIBE_URL
    delete process.env.HYDRA_TRANSCRIBE_ENABLED
    registerVoiceConfig(() => ({ provider: 'local', url: 'http://127.0.0.1:9999/t' }))
    expect(voiceConfigured()).toBe(true)

    registerVoiceConfig(() => ({ provider: 'openai', apiKeyEnv: 'TEST_VOICE_KEY' }))
    expect(voiceConfigured()).toBe(false)
    process.env.TEST_VOICE_KEY = 'present'
    expect(voiceConfigured()).toBe(true)

    // Direct transcribeFile honors HYDRA_TRANSCRIBE_ENABLED=0 and missing apiKeyEnv before open/network
    registerVoiceConfig(() => undefined)
    process.env.HYDRA_TRANSCRIBE_ENABLED = '0'
    let calls = 0
    globalThis.fetch = (async () => { calls++; throw new Error('must not call network') }) as unknown as typeof fetch
    const dir = mkdtempSync(join(tmpdir(), 'hydra-transcribe-disabled-'))
    const p = join(dir, 'a.m4a')
    writeFileSync(p, 'data')
    expect(await transcribeFile(p, 'audio/mp4')).toBeNull()
    expect(calls).toBe(0)

    delete process.env.HYDRA_TRANSCRIBE_ENABLED
    delete process.env.TEST_VOICE_KEY
    registerVoiceConfig(() => ({ provider: 'openai', apiKeyEnv: 'TEST_VOICE_KEY' }))
    expect(await transcribeFile(join(dir, 'missing-never-opened.m4a'), 'audio/mp4')).toBeNull()
    expect(calls).toBe(0)
  })

  test('local provider posts multipart audio with optional Bearer token', async () => {
    process.env.TEST_VOICE_KEY = 'local-secret'
    registerVoiceConfig(() => ({ provider: 'local', url: 'http://127.0.0.1:9000/stt', apiKeyEnv: 'TEST_VOICE_KEY' }))
    let seenUrl = '', seenAuth = '', seenName = ''
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      seenUrl = String(url)
      seenAuth = new Headers(init?.headers).get('authorization') ?? ''
      const audio = (init?.body as FormData).get('audio') as File
      seenName = audio.name
      return new Response(JSON.stringify({ text: '  hello local ' }))
    }) as typeof fetch
    const res = await transcribeAudio(sample, 'note.m4a', 'audio/mp4')
    expect(res).toEqual({ ok: true, text: 'hello local' })
    expect({ seenUrl, seenAuth, seenName }).toEqual({ seenUrl: 'http://127.0.0.1:9000/stt', seenAuth: 'Bearer local-secret', seenName: 'note.m4a' })
  })

  test('openai maps MIME to audio extension, dedupes prompt hints <= 400 chars, and reads capturedSpawnVars', async () => {
    process.env.TEST_VOICE_KEY = 'captured-openai-key'
    registerSpawnVars(['TEST_VOICE_KEY'])
    expect(process.env.TEST_VOICE_KEY).toBeUndefined()
    registerVoiceConfig(() => ({ provider: 'openai', apiKeyEnv: 'TEST_VOICE_KEY', hints: ['Hydra', 'tailscale'] }))
    let seenUrl = '', seenAuth = '', seenName = '', seenModel = '', seenPrompt = ''
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      seenUrl = String(url)
      seenAuth = new Headers(init?.headers).get('authorization') ?? ''
      const fd = init?.body as FormData
      seenName = (fd.get('file') as File).name
      seenModel = String(fd.get('model'))
      seenPrompt = String(fd.get('prompt'))
      return new Response(JSON.stringify({ text: 'openai words' }))
    }) as typeof fetch
    const longHints = Array.from({ length: 12 }, (_, i) => `term${i}_${'x'.repeat(40)}`)
    const res = await transcribeAudio(sample, 'recording.bin', 'audio/mp4', { hints: ['hydra', 'Codex', ...longHints] })
    expect(res).toEqual({ ok: true, text: 'openai words' })
    expect(seenUrl).toBe('https://api.openai.com/v1/audio/transcriptions')
    expect(seenAuth).toBe('Bearer captured-openai-key')
    expect(seenName).toBe('recording.m4a')
    expect(seenModel).toBe('gpt-4o-mini-transcribe')
    expect(seenPrompt.startsWith('Hydra, tailscale, Codex')).toBe(true)
    expect(seenPrompt.length).toBeLessThanOrEqual(400)
  })

  test('deepgram uses Token auth, raw audio body, and gates keyterm params to nova-3 models', async () => {
    process.env.TEST_VOICE_KEY = 'dg-key'
    const calls: URL[] = []
    let seenAuth = '', seenCt = '', seenLen = 0
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push(new URL(String(url)))
      seenAuth = new Headers(init?.headers).get('authorization') ?? ''
      seenCt = new Headers(init?.headers).get('content-type') ?? ''
      seenLen = (init?.body as Uint8Array).byteLength
      return new Response(JSON.stringify({ results: { channels: [{ alternatives: [{ transcript: 'dg text' }] }] } }))
    }) as typeof fetch

    const hints = Array.from({ length: 30 }, (_, i) => `kw${i}`)
    registerVoiceConfig(() => ({ provider: 'deepgram', apiKeyEnv: 'TEST_VOICE_KEY', hints }))
    expect(await transcribeAudio(sample, 'voice.webm', 'audio/webm;codecs=opus')).toEqual({ ok: true, text: 'dg text' })
    expect(seenAuth).toBe('Token dg-key')
    expect(seenCt).toBe('audio/webm')
    expect(seenLen).toBe(4)
    expect(calls[0]!.searchParams.get('model')).toBe('nova-3')
    expect(calls[0]!.searchParams.get('smart_format')).toBe('true')
    expect(calls[0]!.searchParams.getAll('keyterm').length).toBe(25)

    registerVoiceConfig(() => ({ provider: 'deepgram', apiKeyEnv: 'TEST_VOICE_KEY', model: 'nova-2', hints }))
    await transcribeAudio(sample, 'voice.webm', 'audio/webm')
    expect(calls[1]!.searchParams.getAll('keyterm')).toEqual([])
  })

  test('elevenlabs uses xi-api-key and scribe_v1 default, and errors never leak secrets or HTML', async () => {
    process.env.TEST_VOICE_KEY = 'el-secret-123'
    registerVoiceConfig(() => ({ provider: 'elevenlabs', apiKeyEnv: 'TEST_VOICE_KEY' }))
    let seenKey = '', seenModel = '', seenName = ''
    globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      seenKey = new Headers(init?.headers).get('xi-api-key') ?? ''
      const fd = init?.body as FormData
      seenModel = String(fd.get('model_id'))
      seenName = (fd.get('file') as File).name
      return new Response(JSON.stringify({ text: 'eleven text' }))
    }) as typeof fetch
    expect(await transcribeAudio(sample, 'clip', 'audio/ogg')).toEqual({ ok: true, text: 'eleven text' })
    expect({ seenKey, seenModel, seenName }).toEqual({ seenKey: 'el-secret-123', seenModel: 'scribe_v1', seenName: 'clip.ogg' })

    globalThis.fetch = (async () => new Response('<html>secret-html</html>', { status: 502 })) as unknown as typeof fetch
    const httpErr = await transcribeAudio(sample, 'clip.ogg', 'audio/ogg')
    expect(httpErr).toEqual({ ok: false, kind: 'upstream', error: 'elevenlabs transcription failed (HTTP 502)' })

    globalThis.fetch = (async () => new Response('sk_live_secret_12345 is invalid', { status: 200 })) as unknown as typeof fetch
    const badJson = await transcribeAudio(sample, 'clip.ogg', 'audio/ogg')
    expect(badJson).toEqual({ ok: false, kind: 'upstream', error: 'elevenlabs transcription failed: invalid JSON response' })

    globalThis.fetch = (async () => new Response(JSON.stringify({ error: 'bad' }), { status: 200 })) as unknown as typeof fetch
    expect(await transcribeAudio(sample, 'clip.ogg', 'audio/ogg')).toEqual({ ok: false, kind: 'upstream', error: 'elevenlabs transcription failed: unexpected response shape' })

    globalThis.fetch = (async () => new Response(JSON.stringify({ text: '' }), { status: 200 })) as unknown as typeof fetch
    expect(await transcribeAudio(sample, 'clip.ogg', 'audio/ogg')).toEqual({ ok: true, text: '' })

    globalThis.fetch = (async () => { throw new Error('boom el-secret-123') }) as unknown as typeof fetch
    const netErr = await transcribeAudio(sample, 'clip.ogg', 'audio/ogg')
    expect(netErr.ok).toBe(false)
    if (!netErr.ok) {
      expect(netErr.error).not.toContain('el-secret-123')
      expect(netErr.error).toContain('[redacted]')
    }

    process.env.TEST_VOICE_KEY = 'el+secret/123='
    globalThis.fetch = (async () => { throw new Error(`bad ${encodeURIComponent('el+secret/123=')}`) }) as unknown as typeof fetch
    const encErr = await transcribeAudio(sample, 'clip.ogg', 'audio/ogg')
    expect(encErr.ok).toBe(false)
    if (!encErr.ok) {
      expect(encErr.error).not.toContain(encodeURIComponent('el+secret/123='))
      expect(encErr.error).toContain('[redacted]')
    }
  })

  test('deepgram URL cap accounts for URLSearchParams encoding', async () => {
    process.env.TEST_VOICE_KEY = 'dg-key'
    const tricky = Array.from({ length: 12 }, (_, i) => `a${i}${'!'.repeat(55)}`)
    let seenUrl = ''
    globalThis.fetch = (async (url: string | URL | Request) => {
      seenUrl = String(url)
      return new Response(JSON.stringify({ results: { channels: [{ alternatives: [{ transcript: 'ok' }] }] } }))
    }) as unknown as typeof fetch
    registerVoiceConfig(() => ({ provider: 'deepgram', apiKeyEnv: 'TEST_VOICE_KEY', hints: [...tricky, 'short'] }))
    expect(await transcribeAudio(sample, 'voice.webm', 'audio/webm')).toEqual({ ok: true, text: 'ok' })
    expect(seenUrl.length).toBeLessThanOrEqual(2000)
    expect(new URL(seenUrl).searchParams.getAll('keyterm')).toContain('short')
  })

  test('dot-only filenames become audio.<ext>', async () => {
    let seenName = ''
    registerVoiceConfig(() => ({ provider: 'local', url: 'http://127.0.0.1:9000/stt' }))
    globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      seenName = ((init?.body as FormData).get('audio') as File).name
      return new Response(JSON.stringify({ text: 'ok' }))
    }) as unknown as typeof fetch
    await transcribeAudio(sample, '..', 'audio/webm')
    expect(seenName).toBe('audio.webm')
  })

  test('transcribeAudio enforces size cap and missing api key', async () => {
    process.env.HYDRA_TRANSCRIBE_MAX_BYTES = '2'
    registerVoiceConfig(() => ({ provider: 'local', url: 'http://127.0.0.1:9000/stt' }))
    expect(await transcribeAudio(sample, 'a.wav', 'audio/wav')).toMatchObject({ ok: false, kind: 'too_large' })

    delete process.env.HYDRA_TRANSCRIBE_MAX_BYTES
    registerVoiceConfig(() => ({ provider: 'openai', apiKeyEnv: 'TEST_VOICE_KEY' }))
    expect(await transcribeAudio(sample, 'a.wav', 'audio/wav')).toMatchObject({ ok: false, kind: 'unconfigured' })
  })
})
