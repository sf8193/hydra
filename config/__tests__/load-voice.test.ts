import { describe, expect, test } from 'bun:test'
import { loadHydraConfig } from '../load.js'
import { scanTokenEnvNames, tokenEnvNames } from '../token-vars.js'
import { summarizeChange } from '../change-summary.js'
import { testLoadEnv } from './load-env.js'

const BASE = `operator = "op"
[people.op]
addresses = ["slack:U0OP"]
[slack.apps.default]
bot_token_env = "A_BOT_TOKEN"
`
const env = (has = true) => ({ ...testLoadEnv(), envFileHas: () => has })
const load = (text: string, has = true) => loadHydraConfig(text, env(has))
const errorsOf = (voice: string, extra = '') => {
  const r = load(BASE + extra + voice)
  if (r.ok) throw new Error('expected load to fail')
  return r.errors.map(e => `${e.path}: ${e.message}`)
}

describe('[voice] config', () => {
  test('loads valid configs for all four providers and allows operator-free files', () => {
    const localDefault = load('[voice]\nprovider = "local"\n')
    expect(localDefault.ok && localDefault.config.voice).toEqual({ provider: 'local', url: 'http://127.0.0.1:8123/transcribe' })

    const localFull = load('[voice]\nprovider = "local"\nurl = "http://127.0.0.1:9000/stt"\napi_key_env = "VOICE_LOCAL_KEY"\nmodel = "whisper"\nhints = ["  Hydra ", "Tailscale"]\n')
    expect(localFull.ok && localFull.config.voice).toEqual({ provider: 'local', url: 'http://127.0.0.1:9000/stt', apiKeyEnv: 'VOICE_LOCAL_KEY', model: 'whisper', hints: ['Hydra', 'Tailscale'] })
    expect(localFull.warnings.map(w => w.path).sort()).toEqual(['voice.hints', 'voice.model'])

    const openai = load('[voice]\nprovider = "openai"\napi_key_env = "VOICE_OPENAI_KEY"\n')
    expect(openai.ok && openai.config.voice).toEqual({ provider: 'openai', apiKeyEnv: 'VOICE_OPENAI_KEY' })

    const openaiLocal = load('[voice]\nprovider = "openai"\nurl = "http://127.0.0.1:8124/v1/audio/transcriptions"\n')
    expect(openaiLocal.ok && openaiLocal.config.voice).toEqual({ provider: 'openai', url: 'http://127.0.0.1:8124/v1/audio/transcriptions' })

    const deepgram = load('[voice]\nprovider = "deepgram"\napi_key_env = "VOICE_DG_KEY"\nmodel = "nova-3"\n')
    expect(deepgram.ok && deepgram.config.voice).toEqual({ provider: 'deepgram', apiKeyEnv: 'VOICE_DG_KEY', model: 'nova-3' })

    const eleven = load('[voice]\nprovider = "elevenlabs"\napi_key_env = "VOICE_11_KEY"\n')
    expect(eleven.ok && eleven.config.voice).toEqual({ provider: 'elevenlabs', apiKeyEnv: 'VOICE_11_KEY' })
  })

  test('rejects unknown keys, missing/bad provider, and non-http(s) urls', () => {
    expect(errorsOf('[voice]\nprovider = "local"\nextra = 1\n')).toEqual(['voice.extra: unknown key "extra"'])
    expect(errorsOf('[voice]\n')).toEqual(['voice.provider: is required: one of "local", "openai", "deepgram", "elevenlabs"'])
    expect(errorsOf('[voice]\nprovider = "google"\n')[0]).toContain('voice.provider: must be one of')
    expect(errorsOf('[voice]\nprovider = "local"\nurl = "ftp://x/a"\n')).toEqual(['voice.url: "ftp://x/a" must be an http:// or https:// URL'])
    expect(errorsOf('[voice]\nprovider = "openai"\nurl = "not-a-url"\n')).toEqual(['voice.url: "not-a-url" must be an http:// or https:// URL'])
  })

  test('validates api_key_env requirements, shape, tokenVarRefusal, envOwner collision, and missing .env warning', () => {
    expect(errorsOf('[voice]\nprovider = "openai"\n')).toEqual(['voice.api_key_env: is required for provider "openai" unless voice.url is set'])
    expect(errorsOf('[voice]\nprovider = "deepgram"\n')).toEqual(['voice.api_key_env: is required for provider "deepgram"'])
    expect(errorsOf('[voice]\nprovider = "elevenlabs"\n')).toEqual(['voice.api_key_env: is required for provider "elevenlabs"'])
    expect(errorsOf('[voice]\nprovider = "openai"\napi_key_env = "bad-name"\n')[0]).toContain('must name an environment variable')
    expect(errorsOf('[voice]\nprovider = "openai"\napi_key_env = "PATH"\n')[0]).toContain('is a variable sessions need')
    expect(errorsOf('[voice]\nprovider = "openai"\napi_key_env = "HYDRA_FOO"\n')[0]).toContain('is a variable sessions need')
    expect(errorsOf('[voice]\nprovider = "openai"\napi_key_env = "A_BOT_TOKEN"\n')[0]).toContain('already the token variable of slack.apps.default.bot_token_env')
    expect(errorsOf('[voice]\nprovider = "openai"\napi_key_env = "DISCORD_BOT_TOKEN"\n')[0]).toContain('built-in daemon token variable')
    expect(errorsOf('[voice]\nprovider = "openai"\napi_key_env = "HYDRA_SLACK_USER_TOKEN"\n')[0]).toContain('built-in daemon token variable')
    expect(errorsOf('[voice]\nprovider = "openai"\napi_key_env = "HYDRA_FALLBACK_OAUTH_TOKEN"\n')[0]).toContain('built-in daemon token variable')
    expect(errorsOf('[voice]\nprovider = "openai"\napi_key_env = "VOICE_KEY"\n', '[mcp_servers.s]\ncommand = "/bin/sh"\ntoken_env = ["VOICE_KEY"]\n')[0]).toContain('token variable of voice.api_key_env')

    const missing = load('[voice]\nprovider = "openai"\napi_key_env = "VOICE_MISSING_KEY"\n', false)
    expect(missing.ok).toBe(true)
    expect(missing.warnings.some(w => w.path === 'voice.api_key_env' && w.message.includes('VOICE_MISSING_KEY'))).toBe(true)
    const dgNova3 = load('[voice]\nprovider = "deepgram"\napi_key_env = "VOICE_DG"\nhints = ["Hydra"]\n')
    expect(dgNova3.ok && dgNova3.warnings.filter(w => w.path === 'voice.hints')).toEqual([])
    const dgNova2 = load('[voice]\nprovider = "deepgram"\napi_key_env = "VOICE_DG"\nmodel = "nova-2"\nhints = ["Hydra"]\n')
    expect(dgNova2.ok && dgNova2.warnings.some(w => w.path === 'voice.hints')).toBe(true)
    const elHints = load('[voice]\nprovider = "elevenlabs"\napi_key_env = "VOICE_EL"\nhints = ["Hydra"]\n')
    expect(elHints.ok && elHints.warnings.some(w => w.path === 'voice.hints')).toBe(true)
    const dgMany = load(`[voice]\nprovider = "deepgram"\napi_key_env = "VOICE_DG"\nhints = [${Array.from({ length: 26 }, (_, i) => `"h${i}"`).join(', ')}]\n`)
    expect(dgMany.ok && dgMany.warnings.some(w => w.path === 'voice.hints' && w.message.includes('25'))).toBe(true)
  })

  test('bounds hints count and item length and rejects blank entries', () => {
    expect(errorsOf('[voice]\nprovider = "local"\nhints = ["  "]\n')).toEqual(['voice.hints[0]: must be a non-empty string of at most 60 characters'])
    expect(errorsOf(`[voice]\nprovider = "local"\nhints = ["${'a'.repeat(61)}"]\n`)[0]).toContain('at most 60 characters')
    const many = Array.from({ length: 51 }, (_, i) => `"h${i}"`).join(', ')
    expect(errorsOf(`[voice]\nprovider = "local"\nhints = [${many}]\n`)[0]).toContain('at most 50 items')
  })

  test('tokenEnvNames and scanTokenEnvNames include voice.api_key_env in valid and malformed TOML', () => {
    expect(tokenEnvNames({ slackApps: {}, gateways: {}, voice: { provider: 'openai', apiKeyEnv: 'VOICE_OPENAI_KEY' } })).toEqual(['VOICE_OPENAI_KEY'])
    expect(tokenEnvNames({ slackApps: {}, gateways: {}, voice: { provider: 'local', url: 'http://127.0.0.1:8123/transcribe' } })).toEqual([])
    expect(scanTokenEnvNames('[voice]\nprovider = "deepgram"\napi_key_env = "VOICE_DG_KEY"\n')).toEqual(['VOICE_DG_KEY'])
    expect(scanTokenEnvNames('[voice] # broken file\nprovider = = =\napi_key_env = "VOICE_BROKEN_KEY"\n[other]\napi_key_env = "IGNORED"\n')).toEqual(['VOICE_BROKEN_KEY'])
    expect(scanTokenEnvNames("[voice]\r\nprovider = = =\r\napi_key_env = 'VOICE_SINGLE_KEY'\r\n")).toEqual(['VOICE_SINGLE_KEY'])
  })

  test('change-summary classifies voice changes as loud', () => {
    const before = load(BASE)
    const after = load(BASE + '[voice]\nprovider = "openai"\napi_key_env = "VOICE_OPENAI_KEY"\n')
    if (!before.ok || !after.ok) throw new Error('expected valid configs')
    const summary = summarizeChange(before, after, { stateDir: '/state', size: () => undefined, lines: () => undefined })
    expect(summary.loud.some(l => l.includes('voice.provider'))).toBe(true)
    expect(summary.plain.some(l => l.includes('voice'))).toBe(false)
  })
})
