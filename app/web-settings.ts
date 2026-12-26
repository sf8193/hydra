// The settings screen's requests. It changes two named settings and restarts hydra; who may come in has no request here.

import { existsSync } from 'fs'
import { join } from 'path'
import { ENV_FILE, PLATFORM, STATE_DIR } from '../infra/config.js'
import { currentHydraConfig, hydraLoadEnv, reloadHydraConfig } from '../infra/hydra-config.js'
import { plistPath } from '../infra/launch-agents.js'
import { changeComputers, writeSpawnModel } from '../infra/web-settings.js'
import { nowMs } from '../shared/clock.js'
import { spawnModel } from '../shared/constants.js'
import { ENGINE_PROFILES } from '../shared/engines/index.js'
import type { ComputersRequest, SettingsResponse } from '../shared/web-settings.js'
import { restartInBackground, restartRefusal } from './commands/global.js'

const MODELS = [ENGINE_PROFILES.claude, ENGINE_PROFILES.codex, ENGINE_PROFILES.agy].flatMap(e => Object.keys(e.aliases))

const refuse = (status: number, error: string): Response => Response.json({ error }, { status })
const text = (v: unknown): v is string => typeof v === 'string' && !!v.trim()

/** A computers change from a request's body, holding only what one is made of. */
function computersRequest(body: unknown): ComputersRequest | undefined {
  const { add, remove } = (body ?? {}) as { add?: { name?: unknown; address?: unknown }; remove?: unknown }
  if (text(add?.name) && text(add.address)) return { add: { name: add.name.trim(), address: add.address.trim() } }
  return text(remove) ? { remove } : undefined
}

export const liveSettings = {
  change: (change: ComputersRequest) => { const why = changeComputers(STATE_DIR, hydraLoadEnv(), change); reloadHydraConfig(); return why },
  setModel: (model: string) => { writeSpawnModel(ENV_FILE, model); process.env.HYDRA_MODEL = model },
  refusal: () => restartRefusal(),
  restart: () => restartInBackground(),
}

/** Made at boot, so the version is the one running. `built`: the computers the page was built with. */
export function webSettings(built: Readonly<Record<string, string>>, machine: () => Promise<string | undefined>, deps: typeof liveSettings = liveSettings) {
  const since = nowMs() - Math.round(process.uptime() * 1000)
  const git = Bun.spawnSync(['git', '-C', join(import.meta.dir, '..'), 'rev-parse', '--short', 'HEAD'])
  const version = git.success ? git.stdout.toString().trim() : undefined

  const read = async (): Promise<SettingsResponse> => {
    const config = currentHydraConfig(), name = await machine()
    return {
      computers: Object.entries(config.hydras ?? {}).map(([name, address]) => ({ name, address })),
      restartNeeded: !Bun.deepEquals({ ...config.hydras }, { ...built }),
      ...(name && { here: `https://${name}` }), devices: config.tailscaleDevices ?? [], ...(config.tailscaleLogin && { login: config.tailscaleLogin }),
      model: { now: spawnModel(), choices: MODELS },
      ...(version && { version }), since, ...(process.platform === 'darwin' && { watched: existsSync(plistPath(PLATFORM)) }),
    }
  }

  /** Undefined: not a settings request. `from`: the other hydra's page that sent it, which may not change this one's computers. */
  return async (route: string, req: Request, from: string | undefined): Promise<Response | undefined> => {
    if (route === 'GET /api/settings') return Response.json(await read())
    if (!route.startsWith('POST /api/settings/')) return undefined
    const body: unknown = await req.json().catch(() => undefined)
    if (route === 'POST /api/settings/computers') {
      if (from) return refuse(403, "change a hydra's computers on its own page")
      const change = computersRequest(body)
      if (!change) return refuse(400, 'send {"add": {"name", "address"}} or {"remove": address}')
      const why = deps.change(change)
      return why === undefined ? Response.json({}) : refuse(409, why)
    }
    if (route === 'POST /api/settings/model') {
      const model = (body as { model?: unknown } | undefined)?.model
      if (typeof model !== 'string' || !MODELS.includes(model)) return refuse(400, 'send one of the models listed')
      deps.setModel(model)
      return Response.json({})
    }
    if (route === 'POST /api/settings/restart') {
      const why = await deps.refusal()
      if (why !== undefined) return refuse(409, why)
      deps.restart()
      return Response.json({})
    }
    return undefined
  }
}
