// The models a person can start on, for the web app's Settings and Home, and what Home's box asks for.

import { engineProgramRefusal } from '../engines/engine-program.js'
import { resolveAnyEngineAlias, spawnDefault, spawnModel } from '../shared/constants.js'
import { ENGINE_PROFILES, type EngineName } from '../shared/engines/index.js'
import type { ModelChoices } from '../shared/web-settings.js'
import { parseModelSpawn, SPAWN_RE, spawnWithoutTask } from './command-patterns.js'

const engines = Object.keys(ENGINE_PROFILES) as EngineName[]

/** By engine; one whose program isn't installed here is left out. */
export const modelChoices = (): ModelChoices => engines
  .filter(e => !engineProgramRefusal(e))
  // agy's own label is its command; a person knows it as Antigravity.
  .map(e => ({ engine: e === 'agy' ? 'Antigravity' : ENGINE_PROFILES[e].label, models: Object.keys(ENGINE_PROFILES[e].aliases) }))

export const isModel = (model: unknown): model is string => modelChoices().some(g => (g.models as unknown[]).includes(model))

/** What a start that names no model runs, by the name the choices give it; as configured where they give it none. */
export function defaultModelName(): string {
  const { engine, model } = spawnDefault()
  return Object.keys(ENGINE_PROFILES[engine].aliases).find(alias => resolveAnyEngineAlias(alias)!.model === model) ?? spawnModel()
}

/** How a start from Home departs from the text alone. `typed`: a `spawn` form, so no template. `named`: the text named the model. */
export type Picked = { model?: string; engine?: EngineName; typed?: true; named?: true }

/**
 * What a start from Home's box asks for. A typed `spawn <model>: task` is read as chat reads it, and wins over `model`, the
 * picker's. A string says why nothing starts.
 */
export function startRequest(text: string, model: unknown): { topic: string; picked?: Picked } | string {
  if (model !== undefined && !isModel(model)) return 'send one of the models listed'
  const named = parseModelSpawn(text)
  if (named) return { topic: named.topic, picked: { model: named.model, engine: named.engine, typed: true, named: true } }
  const alias = spawnWithoutTask(text)
  if (alias) return `spawn ${alias}: needs a task after it`
  const plain = SPAWN_RE.exec(text)?.[1]?.trim()
  const picked: Picked = { ...(model !== undefined && resolveAnyEngineAlias(model)), ...(plain && { typed: true }) }
  return { topic: plain || text, ...((model !== undefined || plain) && { picked }) }
}
