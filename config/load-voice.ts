// Reads [voice]: speech-to-text provider settings for dictation and web voice input.
import { join } from 'path'
import { ENV_NAME_RE, isReservedTokenVar, tokenVarRefusal } from '../shared/spawn-env.js'
import { DEEPGRAM_MAX_KEYTERMS, DEFAULT_LOCAL_TRANSCRIBE_URL, VOICE_PROVIDERS, deepgramSupportsKeyterms, type LoadEnv, type VoiceConfig } from './types.js'
import type { Readers, Table } from './readers.js'

const VOICE_KEYS = ['provider', 'url', 'model', 'api_key_env', 'hints'] as const
export const MAX_VOICE_HINTS = 50, MAX_VOICE_HINT_CHARS = 60

export function readVoice(doc: Table, { error, warn, unknownKeys, table, str, strList, oneOf }: Readers, env: LoadEnv, envOwner: Map<string, string>): VoiceConfig | undefined {
  const t = table(doc.voice, 'voice')
  if (!t) return undefined
  unknownKeys(t, VOICE_KEYS, 'voice')
  const provider = oneOf(t, 'provider', 'voice', VOICE_PROVIDERS)
  if (t.provider === undefined) error('voice.provider', `is required: one of ${VOICE_PROVIDERS.map(p => `"${p}"`).join(', ')}`)
  const urlRaw = str(t, 'url', 'voice')?.trim()
  const parsed = urlRaw === undefined ? undefined : URL.parse(urlRaw)
  const url = parsed && (parsed.protocol === 'http:' || parsed.protocol === 'https:') ? urlRaw : undefined
  if (urlRaw !== undefined && !url) error('voice.url', `"${urlRaw}" must be an http:// or https:// URL`)
  const model = str(t, 'model', 'voice')?.trim()
  const keyRaw = str(t, 'api_key_env', 'voice')
  let apiKeyEnv: string | undefined
  if (keyRaw !== undefined) {
    if (!ENV_NAME_RE.test(keyRaw)) error('voice.api_key_env', `"${keyRaw}" must name an environment variable, like VOICE_OPENAI_API_KEY`)
    else if (isReservedTokenVar(keyRaw)) error('voice.api_key_env', `"${keyRaw}" is a built-in daemon token variable and cannot be used for voice transcription`)
    else {
      const refusal = tokenVarRefusal(keyRaw)
      const owned = envOwner.get(keyRaw)
      if (refusal) error('voice.api_key_env', `"${keyRaw}" ${refusal}, so it cannot hold a token; use a dedicated variable like VOICE_OPENAI_API_KEY`)
      else if (owned) error('voice.api_key_env', `"${keyRaw}" is already the token variable of ${owned}: each token needs its own variable`)
      else {
        apiKeyEnv = keyRaw
        envOwner.set(keyRaw, 'voice.api_key_env')
        if (!env.envFileHas(keyRaw)) warn('voice.api_key_env', `${join(env.stateDir, '.env')} does not set ${keyRaw}, so voice transcription stays off until it does`)
      }
    }
  }
  const hintsRaw = strList(t, 'hints', 'voice')
  if (hintsRaw && hintsRaw.length > MAX_VOICE_HINTS) error('voice.hints', `allows at most ${MAX_VOICE_HINTS} items`)
  const hints = (hintsRaw ?? []).flatMap((h, i) => {
    const s = h.trim()
    if (s && [...s].length <= MAX_VOICE_HINT_CHARS) return [s]
    error(`voice.hints[${i}]`, `must be a non-empty string of at most ${MAX_VOICE_HINT_CHARS} characters`)
    return []
  })
  if (!provider) return undefined
  if (provider === 'local' && model) warn('voice.model', 'is ignored by provider "local"')
  if (hints.length && (provider === 'local' || provider === 'elevenlabs' || (provider === 'deepgram' && !deepgramSupportsKeyterms(model)))) {
    warn('voice.hints', `is ignored by provider "${provider}"${provider === 'deepgram' ? ` with model "${model}"` : ''}`)
  } else if (provider === 'deepgram' && hints.length > DEEPGRAM_MAX_KEYTERMS) {
    warn('voice.hints', `deepgram sends at most ${DEEPGRAM_MAX_KEYTERMS} keyterms; extra hints are ignored`)
  }
  const opt = { ...(model && { model }), ...(hints.length && { hints }) }
  if (provider === 'local') return { provider, url: url ?? DEFAULT_LOCAL_TRANSCRIBE_URL, ...(apiKeyEnv && { apiKeyEnv }), ...opt }
  if (apiKeyEnv) return { provider, apiKeyEnv, ...(url && { url }), ...opt }
  if (provider === 'openai' && url) return { provider, url, ...opt }
  // Skip "is required" when api_key_env (or openai's url) was provided and already failed validation above.
  if (t.api_key_env === undefined && !(provider === 'openai' && t.url !== undefined)) error('voice.api_key_env', `is required for provider "${provider}"${provider === 'openai' ? ' unless voice.url is set' : ''}`)
  return undefined
}
