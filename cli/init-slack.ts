// The Slack half of `hydra init`: the gateway app's manifest, creating and installing it, and checking its tokens.

import { fetchSignal, type FetchLike } from './init-http.js'

/** How long init waits for the browser install to come back before asking for the bot token by hand. */
export const INSTALL_WAIT_MS = 180_000

const SLACK_GATEWAY_SCOPES = [
  'app_mentions:read', 'assistant:write', 'channels:history', 'channels:join', 'channels:manage', 'channels:read', 'chat:write',
  'files:read', 'files:write', 'groups:history', 'groups:read', 'groups:write',
  'im:history', 'im:read', 'im:write', 'mpim:history',
  'reactions:read', 'reactions:write', 'users:read',
] as const

const SLACK_GATEWAY_EVENTS = [
  'app_home_opened', 'app_mention', 'message.channels', 'message.groups', 'message.im', 'reaction_added',
] as const

/** Slack gateway app manifest (YAML) (App Home, Agent titles, Socket Mode, interactivity). */
export function slackGatewayManifest(botName: string): string {
  const name = botName.trim() || 'Hydra'
  const q = (s: string) => JSON.stringify(s)
  const list = (indent: string, items: readonly string[]) => items.map(i => `${indent}- ${i}`)
  return [
    'display_information:',
    `  name: ${q(name)}`,
    '  description: "Personal assistant"',
    '  background_color: "#2c2c2c"',
    'features:',
    '  app_home:',
    '    home_tab_enabled: true',
    '    messages_tab_enabled: true',
    '    messages_tab_read_only_enabled: false',
    '  bot_user:',
    `    display_name: ${q(name)}`,
    '    always_online: true',
    '  agent_view:',
    '    agent_description: "Personal assistant"',
    'oauth_config:',
    '  scopes:',
    '    bot:',
    ...list('      ', SLACK_GATEWAY_SCOPES),
    'settings:',
    '  event_subscriptions:',
    '    bot_events:',
    ...list('      ', SLACK_GATEWAY_EVENTS),
    '  interactivity:',
    '    is_enabled: true',
    '  org_deploy_enabled: false',
    '  socket_mode_enabled: true',
    '  token_rotation_enabled: false',
    '',
  ].join('\n')
}

/** Pre-filled Slack App creation link: opens Slack's "Create from manifest" flow with the YAML already populated. */
export function slackManifestUrl(manifestYaml: string): string {
  return `https://api.slack.com/apps?new_app=1&manifest_yaml=${encodeURIComponent(manifestYaml)}`
}

/** Any Slack app manifest YAML as the JSON `apps.manifest.create` takes, optionally adding an OAuth redirect URL. */
export function slackManifestJson(manifestYaml: string, redirectUrl?: string): string {
  const manifest = Bun.YAML.parse(manifestYaml) as { oauth_config: Record<string, unknown> }
  if (redirectUrl) manifest.oauth_config.redirect_urls = [redirectUrl]
  return JSON.stringify(manifest)
}

/** The same manifest as `slackGatewayManifest`, as the JSON `apps.manifest.create` takes. */
export function slackGatewayManifestJson(botName: string, redirectUrl?: string): string {
  return slackManifestJson(slackGatewayManifest(botName), redirectUrl)
}

/** Replace any known secret (or Slack token prefix) in text printed to the user or logged. */
export function redactSlackSecrets(text: string, secrets: readonly string[] = []): string {
  let out = text
  for (const s of secrets) if (s) out = out.replaceAll(s, '[redacted]')
  return out.replace(/\b(?:xox[a-z](?:\.[a-z0-9]+)?|xapp)-[A-Za-z0-9._-]+/g, '[redacted]')
}

export type CreateSlackAppResult =
  | { ok: true; appId: string; appToken: string; appUrl: string; clientId: string; clientSecret: string; installUrl: string }
  | { ok: false; error: string; appId?: string }

/** Where an app's settings live. */
export const slackAppUrl = (appId: string): string => `https://api.slack.com/apps/${appId}`

/**
 * Create a Slack app from a manifest YAML and an app configuration token (api.slack.com/apps → "Your App Configuration Tokens"; it lives 12 hours).
 * Slack returns the xapp- token with the app. The bot token needs a browser install, so the caller sends the user to `installUrl`.
 */
export async function createSlackAppFromManifest(configToken: string, manifestYaml: string, redirectUrl: string, fetchFn: FetchLike = fetch, signal?: AbortSignal): Promise<CreateSlackAppResult> {
  let resp: Response
  try {
    resp = await fetchFn('https://slack.com/api/apps.manifest.create', {
      method: 'POST',
      headers: { Authorization: `Bearer ${configToken}`, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ manifest: slackManifestJson(manifestYaml, redirectUrl), generate_app_token: 'true' }),
      signal: fetchSignal(signal),
    })
  } catch (err) {
    return { ok: false, error: `could not reach Slack API (apps.manifest.create): ${redactSlackSecrets(err instanceof Error ? err.message : String(err), [configToken])}` }
  }
  if (!resp.ok) return { ok: false, error: `Slack apps.manifest.create returned HTTP ${resp.status}` }
  let data: { ok?: boolean; error?: string; app_id?: string; app_token?: string; oauth_authorize_url?: string; credentials?: { client_id?: string; client_secret?: string } }
  try { data = await resp.json() as typeof data } catch { return { ok: false, error: 'Slack apps.manifest.create returned invalid JSON' } }
  if (!data.ok) return { ok: false, error: `Slack refused to create the app (${redactSlackSecrets(data.error || 'unknown error', [configToken])})` }
  const { client_id: clientId, client_secret: clientSecret } = data.credentials ?? {}
  if (!data.app_id || !data.app_token?.startsWith('xapp-') || !clientId || !clientSecret || !data.oauth_authorize_url) {
    return { ok: false, error: 'Slack created the app but did not return its tokens and OAuth credentials', appId: data.app_id }
  }
  const installUrl = new URL(data.oauth_authorize_url)
  installUrl.searchParams.set('redirect_uri', redirectUrl)
  return { ok: true, appId: data.app_id, appToken: data.app_token, appUrl: slackAppUrl(data.app_id), clientId, clientSecret, installUrl: installUrl.toString() }
}

/**
 * Create the gateway app from an app configuration token (api.slack.com/apps → "Your App Configuration Tokens"; it lives 12 hours).
 * Slack returns the xapp- token with the app. The bot token needs a browser install, so the caller sends the user to `appUrl`.
 */
export function createSlackGatewayApp(configToken: string, botName: string, redirectUrl: string, fetchFn: FetchLike = fetch, signal?: AbortSignal): Promise<CreateSlackAppResult> {
  return createSlackAppFromManifest(configToken, slackGatewayManifest(botName), redirectUrl, fetchFn, signal)
}

/** Swap the code Slack sent to the redirect for the app's bot token (xoxb-). */
export async function exchangeSlackCode(created: { clientId: string; clientSecret: string }, code: string, redirectUrl: string, fetchFn: FetchLike = fetch, signal?: AbortSignal): Promise<{ ok: true; botToken: string } | { ok: false; error: string }> {
  try {
    const resp = await fetchFn('https://slack.com/api/oauth.v2.access', {
      method: 'POST',
      body: new URLSearchParams({ client_id: created.clientId, client_secret: created.clientSecret, code, redirect_uri: redirectUrl }),
      signal: fetchSignal(signal),
    })
    if (!resp.ok) return { ok: false, error: `Slack oauth.v2.access returned HTTP ${resp.status}` }
    const data = await resp.json() as { ok?: boolean; error?: string; access_token?: string }
    if (data.ok && data.access_token?.startsWith('xoxb-')) return { ok: true, botToken: data.access_token }
    return { ok: false, error: `Slack did not issue the bot token (${data.error || 'no xoxb- token'})` }
  } catch (err) {
    return { ok: false, error: `could not reach Slack API (oauth.v2.access): ${err instanceof Error ? err.message : String(err)}` }
  }
}

/** The Slack user who owns a configuration token is the person running init, so Slack can tell us who the operator is. */
export async function configTokenOwner(configToken: string, fetchFn: FetchLike = fetch, signal?: AbortSignal): Promise<string | undefined> {
  try {
    const resp = await fetchFn('https://slack.com/api/auth.test', { method: 'POST', headers: { Authorization: `Bearer ${configToken}` }, signal: fetchSignal(signal) })
    const data = await resp.json() as { ok?: boolean; user_id?: string }
    return data.ok && data.user_id ? data.user_id : undefined
  } catch {
    return undefined
  }
}

export type SlackVerifyResult =
  | { ok: true; botName: string; teamName: string }
  | { ok: false; error: string }

export type SlackSocketResult =
  | { ok: true; wsUrl: string }
  | { ok: false; error: string }

/** Request a fresh Socket Mode WebSocket URL from Slack (`apps.connections.open`). */
export async function openSlackSocket(appToken: string, fetchFn: FetchLike = fetch, signal?: AbortSignal): Promise<SlackSocketResult> {
  let connResp: Response
  try {
    connResp = await fetchFn('https://slack.com/api/apps.connections.open', {
      method: 'POST',
      headers: { Authorization: `Bearer ${appToken}` },
      signal: fetchSignal(signal),
    })
  } catch (err) {
    return { ok: false, error: `could not reach Slack API (apps.connections.open): ${err instanceof Error ? err.message : String(err)}` }
  }
  if (!connResp.ok) return { ok: false, error: `Slack apps.connections.open returned HTTP ${connResp.status}` }
  let connData: { ok?: boolean; error?: string; url?: string }
  try { connData = await connResp.json() as typeof connData } catch {
    return { ok: false, error: 'Slack apps.connections.open returned invalid JSON' }
  }
  if (!connData.ok || !connData.url) {
    return { ok: false, error: `Slack app-level token rejected (${connData.error || 'missing socket URL'}) — check Socket Mode and connections:write scope` }
  }
  return { ok: true, wsUrl: connData.url }
}

/** Verify both Slack tokens live: xoxb- via auth.test, xapp- via apps.connections.open. */
export async function verifySlackTokens(botToken: string, appToken: string, fetchFn: FetchLike = fetch, signal?: AbortSignal): Promise<SlackVerifyResult> {
  if (!botToken.startsWith('xoxb-')) return { ok: false, error: 'bot token must start with xoxb-' }
  if (!appToken.startsWith('xapp-')) return { ok: false, error: 'app-level token must start with xapp-' }

  let authResp: Response
  try {
    authResp = await fetchFn('https://slack.com/api/auth.test', {
      method: 'POST',
      headers: { Authorization: `Bearer ${botToken}` },
      signal: fetchSignal(signal),
    })
  } catch (err) {
    return { ok: false, error: `could not reach Slack API (auth.test): ${err instanceof Error ? err.message : String(err)}` }
  }
  if (!authResp.ok) return { ok: false, error: `Slack auth.test returned HTTP ${authResp.status}` }
  let authData: { ok?: boolean; error?: string; user?: string; team?: string }
  try { authData = await authResp.json() as typeof authData } catch {
    return { ok: false, error: 'Slack auth.test returned invalid JSON' }
  }
  if (!authData.ok) return { ok: false, error: `Slack bot token rejected (${authData.error || 'unknown error'})` }

  const conn = await openSlackSocket(appToken, fetchFn, signal)
  if (!conn.ok) return conn

  return { ok: true, botName: authData.user || 'your bot', teamName: authData.team || 'your workspace' }
}

export type OAuthListener = { redirectUrl: string; state: string; waitForCode: (ms: number, signal?: AbortSignal) => Promise<string | null>; close: () => void }

/** A one-shot local web server for Slack's install redirect. Only a request carrying its own `state` is answered; `code` is null when the user cancelled. */
export function startOAuthListener(): OAuthListener {
  let deliver: (code: string | null) => void = () => {}
  const code = new Promise<string | null>(resolveCode => { deliver = resolveCode })
  const state = crypto.randomUUID()
  const server = Bun.serve({
    hostname: 'localhost',
    port: 0,
    fetch(req) {
      const url = new URL(req.url)
      if (url.pathname !== '/callback' || url.searchParams.get('state') !== state) return new Response('Not found', { status: 404 })
      const sent = url.searchParams.get('code')
      deliver(sent)
      return new Response(sent ? 'Hydra: Slack app installed. You can close this tab.' : 'Hydra: the install was cancelled. You can close this tab.')
    },
  })
  return {
    redirectUrl: `http://localhost:${server.port}/callback`,
    state,
    waitForCode: (ms, signal) => new Promise(resolveWait => {
      if (signal?.aborted) return resolveWait(null)
      const timer = setTimeout(() => resolveWait(null), ms)
      signal?.addEventListener('abort', () => { clearTimeout(timer); resolveWait(null) }, { once: true })
      void code.then(c => { clearTimeout(timer); resolveWait(c) })
    }),
    close: () => { void server.stop(true) },
  }
}
