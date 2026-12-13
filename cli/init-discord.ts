// The Discord half of `hydra init`: the invite link, token check and DM pairing.

import type { FetchLike } from './init-http.js'
import { fetchSignal } from './init-http.js'

// View Channels (10), Send Messages (11), Send Messages in Threads (38),
// Read Message History (16), Attach Files (15), Add Reactions (6) — docs/discord.md step 3.
const DISCORD_PERMISSIONS = '274878008384'
const DISCORD_GATEWAY_URL = 'wss://gateway.discord.gg/?v=10&encoding=json'
// DIRECT_MESSAGES (1 << 12) | MESSAGE_CONTENT (1 << 15)
const DISCORD_PAIR_INTENTS = (1 << 12) | (1 << 15)
const PAIR_TIMEOUT_MS = 120_000

export function discordInviteUrl(applicationId: string): string {
  return `https://discord.com/oauth2/authorize?client_id=${encodeURIComponent(applicationId)}&scope=bot&permissions=${DISCORD_PERMISSIONS}`
}

export type DiscordVerifyResult =
  | { ok: true; applicationId: string; botUsername: string }
  | { ok: false; error: string }

/** Verify a Discord bot token live and learn its Application ID + bot username for the invite URL. */
export async function verifyDiscordToken(botToken: string, fetchFn: FetchLike = fetch, signal?: AbortSignal): Promise<DiscordVerifyResult> {
  let resp: Response
  try {
    resp = await fetchFn('https://discord.com/api/v10/oauth2/applications/@me', {
      headers: { Authorization: `Bot ${botToken}` },
      signal: fetchSignal(signal),
    })
  } catch (err) {
    return { ok: false, error: `could not reach Discord API: ${err instanceof Error ? err.message : String(err)}` }
  }
  if (!resp.ok) {
    return { ok: false, error: resp.status === 401 ? 'Discord rejected the bot token (401 Unauthorized)' : `Discord API returned HTTP ${resp.status}` }
  }
  let data: { id?: string; name?: string; bot?: { username?: string } }
  try { data = await resp.json() as typeof data } catch {
    return { ok: false, error: 'Discord API returned invalid JSON' }
  }
  if (!data.id) return { ok: false, error: 'Discord API response did not include an application ID' }
  return { ok: true, applicationId: data.id, botUsername: data.bot?.username || data.name || 'your bot' }
}

/** Minimal WebSocket surface needed for one-shot DM pairing (real WebSocket or a test fake). */
export interface PairingSocket {
  send(data: string): void
  close(): void
  addEventListener(type: 'message', listener: (ev: { data: unknown }) => void): void
  addEventListener(type: 'close', listener: (ev: { code?: number; reason?: string }) => void): void
  addEventListener(type: 'error', listener: (ev: unknown) => void): void
}

export type SocketFactory = (url: string) => PairingSocket

export type PairResult =
  | { ok: true; userId: string; username?: string }
  | { ok: false; error: string }

function rawMessageText(data: unknown): string | null {
  if (typeof data === 'string') return data
  if (data instanceof ArrayBuffer) return new TextDecoder().decode(data)
  if (ArrayBuffer.isView(data)) return new TextDecoder().decode(data)
  return null
}

/** Wait for a Discord DM containing `code`; returns the sender's Discord user ID (or detects 4014 disabled Message Content Intent). */
export function pairDiscordOperator(
  botToken: string,
  code: string,
  opts: { timeoutMs?: number; createSocket?: SocketFactory; signal?: AbortSignal } = {},
): Promise<PairResult> {
  if (opts.signal?.aborted) return Promise.resolve({ ok: false, error: 'input closed before setup finished' })
  const timeoutMs = opts.timeoutMs ?? PAIR_TIMEOUT_MS
  const createSocket = opts.createSocket ?? ((url: string) => new WebSocket(url) as unknown as PairingSocket)
  return new Promise(resolvePair => {
    let settled = false
    let heartbeat: ReturnType<typeof setInterval> | null = null
    let lastSeq: number | null = null
    let ws: PairingSocket
    const onAbort = () => finish({ ok: false, error: 'input closed before setup finished' })
    const finish = (result: PairResult) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (heartbeat) clearInterval(heartbeat)
      opts.signal?.removeEventListener('abort', onAbort)
      try { ws?.close() } catch {}
      resolvePair(result)
    }
    const timer = setTimeout(() => finish({ ok: false, error: `timed out waiting for DM code "${code}"` }), timeoutMs)
    opts.signal?.addEventListener('abort', onAbort, { once: true })
    try { ws = createSocket(DISCORD_GATEWAY_URL) } catch (err) {
      finish({ ok: false, error: `could not open Discord gateway: ${err instanceof Error ? err.message : String(err)}` })
      return
    }
    ws.addEventListener('message', ev => {
      const raw = rawMessageText(ev.data)
      if (!raw) return
      let pkt: {
        op?: number
        t?: string
        s?: number | null
        d?: {
          heartbeat_interval?: number
          guild_id?: unknown
          content?: unknown
          author?: { id?: unknown; username?: string; bot?: unknown }
        }
      }
      try { pkt = JSON.parse(raw) } catch { return }
      if (typeof pkt.s === 'number') lastSeq = pkt.s
      if (pkt.op === 10 && pkt.d?.heartbeat_interval) {
        const interval = Number(pkt.d.heartbeat_interval)
        if (interval > 0) {
          heartbeat = setInterval(() => { try { ws.send(JSON.stringify({ op: 1, d: lastSeq })) } catch {} }, interval)
        }
        ws.send(JSON.stringify({
          op: 2,
          d: {
            token: botToken,
            intents: DISCORD_PAIR_INTENTS,
            properties: { os: process.platform, browser: 'hydra-init', device: 'hydra-init' },
          },
        }))
        return
      }
      if (pkt.op === 0 && pkt.t === 'MESSAGE_CREATE') {
        const m = pkt.d
        if (!m || m.guild_id || m.author?.bot) return
        if (typeof m.content === 'string' && m.content.trim() === code && typeof m.author?.id === 'string') {
          finish({ ok: true, userId: m.author.id, username: m.author.username })
        }
      }
    })
    ws.addEventListener('close', ev => {
      if (ev.code === 4014) {
        finish({ ok: false, error: 'Message Content Intent is disabled — enable it in Discord Developer Portal → Bot → Privileged Gateway Intents, then retry' })
      } else {
        finish({ ok: false, error: `Discord gateway closed (${ev.code ?? 'unknown'}${ev.reason ? `: ${ev.reason}` : ''})` })
      }
    })
    ws.addEventListener('error', () => {
      finish({ ok: false, error: 'Discord gateway connection failed' })
    })
  })
}
