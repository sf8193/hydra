// The settings screen's requests. It changes the name and icon, the computers and the default model, and restarts hydra; who may come in has no request here.

import { join } from 'path'
import { ENV_FILE, PLATFORM, STATE_DIR } from '../infra/config.js'
import { currentHydraConfig, hydraLoadEnv, reloadHydraConfig } from '../infra/hydra-config.js'
import { watchdogLoaded } from '../infra/watchdog-loaded.js'
import { readLook, writeLook, type LookChange, type WebLook } from '../infra/web-look.js'
import { isBuiltInIcon, type BuiltInIcon } from '../shared/web-look.js'
import { changeComputers, writeSpawnModel } from '../infra/web-settings.js'
import type { ComputersRequest, SettingsResponse } from '../shared/web-settings.js'
import { restartInBackground, restartRefusal } from './commands/global.js'
import { defaultModelName, isModel, modelChoices } from './spawn-models.js'

const refuse = (status: number, error: string): Response => Response.json({ error }, { status })
const text = (v: unknown): v is string => typeof v === 'string' && !!v.trim()

/** A computers change from a request's body, holding only what one is made of. */
function computersRequest(body: unknown): ComputersRequest | undefined {
  const { add, remove } = (body ?? {}) as { add?: { name?: unknown; address?: unknown }; remove?: unknown }
  if (text(add?.name) && text(add.address)) return { add: { name: add.name.trim(), address: add.address.trim() } }
  return text(remove) ? { remove } : undefined
}

/** The built-in icon a request's `icon` names. */
function builtInOf(icon: unknown): BuiltInIcon | undefined {
  const { builtIn } = (icon ?? {}) as { builtIn?: unknown }
  return isBuiltInIcon(builtIn) ? builtIn : undefined
}

export const liveSettings = {
  change: (change: ComputersRequest) => { const why = changeComputers(STATE_DIR, hydraLoadEnv(), change); reloadHydraConfig(); return why },
  look: () => readLook(STATE_DIR),
  setLook: (change: LookChange) => writeLook(STATE_DIR, change),
  setModel: (model: string) => { writeSpawnModel(ENV_FILE, model); process.env.HYDRA_MODEL = model },
  refusal: () => restartRefusal(),
  restart: () => restartInBackground(),
}

/** Made at boot, so the version is the one running. `built`: the computers the page was built with; undefined where it shows none. `look`: what the settings screen is told is the name and icon; the server passes the one it serves the page with. */
export function webSettings(built: Readonly<Record<string, string>> | undefined, machine: () => Promise<string | undefined>, deps: typeof liveSettings = liveSettings, look: () => WebLook = deps.look) {
  const since = Math.round(performance.timeOrigin)
  const git = Bun.spawnSync(['git', '-C', join(import.meta.dir, '..'), 'rev-parse', '--short', 'HEAD'])
  const version = git.success ? git.stdout.toString().trim() : undefined

  const read = async (): Promise<SettingsResponse> => {
    const config = currentHydraConfig(), name = await machine(), { name: lookName, iconVersion, builtIn } = look()
    return {
      computers: Object.entries(config.hydras ?? {}).map(([name, address]) => ({ name, address })),
      restartNeeded: !!built && !Bun.deepEquals({ ...config.hydras }, { ...built }),
      ...(name && { here: `https://${name}` }), devices: config.tailscaleDevices ?? [], ...(config.tailscaleLogin && { login: config.tailscaleLogin }),
      look: { name: lookName, iconVersion, builtIn },
      model: { now: defaultModelName(), choices: modelChoices() },
      ...(version && { version }), since, watched: watchdogLoaded(PLATFORM),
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
    if (route === 'POST /api/settings/look') {
      const { name, icon } = (body ?? {}) as { name?: unknown; icon?: unknown }
      const named = name === null || typeof name === 'string', chosen = builtInOf(icon), pictured = icon === null || typeof icon === 'string' || !!chosen
      if ((name !== undefined && !named) || (icon !== undefined && !pictured) || (name === undefined && icon === undefined)) return refuse(400, 'send {"name"?: string | null, "icon"?: base64 PNG | {"builtIn": name} | null}')
      const why = deps.setLook({ ...(name !== undefined && { name: name as string | null }), ...(icon !== undefined && { icon: icon === null ? null : chosen ?? Buffer.from(icon as string, 'base64') }) })
      return why === undefined ? Response.json({}) : refuse(422, why)
    }
    if (route === 'POST /api/settings/model') {
      const model = (body as { model?: unknown } | undefined)?.model
      if (!isModel(model)) return refuse(400, 'send one of the models listed')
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
