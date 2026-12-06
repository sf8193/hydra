import { describe, test, expect, beforeEach, afterEach } from 'bun:test'
import { writeFileSync, mkdtempSync, symlinkSync, linkSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { KEPT_EXTENSIONS } from '../../infra/confined-inbox.js'
import { AUDIO_EXTENSIONS, isAudioFile, mergeTranscripts, platformTranscriptText, transcriptionEnabled, transcribeDownload, transcribeDownloads } from '../../infra/transcription.js'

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
