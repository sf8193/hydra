import { mkdtempSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { atomicWriteFileSync } from '../../../infra/atomic-write.js'
import { configTokenPath, SlackConfigToken } from '../config-token.js'
import { AutoEnable, autoEnableIn } from '../auto-enable-events.js'
import { mkdirSync } from 'fs'
import { dirname } from 'path'

export const MANIFEST = {
  display_information: { name: 'Acme helper', description: 'ünïcode "quoted" \\ kept' },
  oauth_config: { scopes: { bot: ['chat:write', 'im:history'] } },
  settings: { event_subscriptions: { bot_events: ['message.im', 'app_mention'] }, interactivity: { is_enabled: true }, socket_mode_enabled: true, org_deploy_enabled: false },
}

/** Slack's settings API, with no Slack: a refresh token works once, and a call can be told to fail. */
export function fakeSlack(o: { manifest?: unknown } = {}) {
  const f = {
    /** Every call, in order, as `method` and its fields. */
    calls: [] as { method: string; fields: Record<string, string>; bearer: string | undefined }[],
    manifest: (o.manifest ?? MANIFEST) as unknown,
    refresh: 'xoxe-1-FIRST',
    renewals: 0,
    /** Per method: what to answer instead. 'hang' is a lost connection after Slack did its part. */
    fail: {} as Record<string, string | undefined>,
    during: undefined as ((method: string) => void | Promise<void>) | undefined,
    of: (method: string) => f.calls.filter(c => c.method === method),
    fetch: async (url: string, init: RequestInit): Promise<Response> => {
      const method = url.replace('https://slack.com/api/', '')
      const fields = Object.fromEntries(init.body as URLSearchParams) as Record<string, string>
      f.calls.push({ method, fields, bearer: (init.headers as Record<string, string> | undefined)?.Authorization })
      const fail = f.fail[method]
      if (fail === '429') return new Response('slow down', { status: 429 })
      if (fail && fail !== 'hang') { await f.during?.(method); return Response.json({ ok: false, error: fail }) }
      let answer: object = { ok: true, app_id: fields.app_id, permissions_updated: false }
      if (method === 'tooling.tokens.rotate') {
        if (fields.refresh_token !== f.refresh) return Response.json({ ok: false, error: 'invalid_refresh_token' })
        f.refresh = `xoxe-1-NEXT${++f.renewals}`
        answer = { ok: true, token: `xoxe.xoxp-1-ACCESS${f.renewals}`, refresh_token: f.refresh }
      }
      if (method === 'apps.manifest.export') answer = { ok: true, manifest: f.manifest }
      await f.during?.(method)
      if (fail === 'hang') throw new Error(`socket closed for ${fields.refresh_token ?? ''} ${(init.headers as Record<string, string> | undefined)?.Authorization ?? ''}`)
      return Response.json(answer)
    },
  }
  return f
}

/** A hydra with no token: it never asks Slack and writes nothing. */
export const noToken = (): AutoEnable => autoEnableIn('/no/such/state', () => { throw new Error('nothing is written') }, () => {}, () => { throw new Error('Slack is not asked') })

export type Rig = ReturnType<typeof rig>
/** hydra's side in a state folder of its own. `restart()` is the daemon starting again on the same folder. */
export function rig(o: { token?: string | null; manifest?: unknown; now?: () => number } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'slack-auto-enable-events-'))
  const slack = fakeSlack(o)
  const logs: string[] = []
  let at = 1_798_000_000_000
  const now = o.now ?? (() => at)
  /** Files whose write fails, as if the daemon died there. */
  const dies = new Set<string>()
  const write = (file: string, text: string, mode: number) => { if (dies.has(file)) throw new Error('killed'); mkdirSync(dirname(file), { recursive: true }); atomicWriteFileSync(file, text, mode) }
  const files = { token: configTokenPath(dir), record: join(dir, 'slack-auto-enable-events.json'), manifest: (id: string) => join(dir, 'slack-manifests', `${id}.json`) }
  const token = () => new SlackConfigToken({ file: () => files.token, write, fetch: slack.fetch, now, log: l => logs.push(l) })
  const make = () => new AutoEnable({ token: token(), fetch: slack.fetch, now, log: l => logs.push(l), file: () => files.record, manifestFile: files.manifest, write: (file, text) => write(file, text, 0o600) })
  if (o.token !== null) write(files.token, JSON.stringify({ refreshToken: o.token ?? 'xoxe-1-FIRST', renewedAt: 0 }), 0o600)
  const r = { dir, slack, logs, files, dies, write, token, now, tick: (ms: number) => { at += ms }, on: make(), restart: () => { r.on = make(); return r.on } }
  return r
}
