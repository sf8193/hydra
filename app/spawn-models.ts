// The models a person can start on, for the web app's Settings and Home, and what Home's box asks for.

import { engineProgramRefusal } from '../engines/engine-program.js'
import { resolveAnyEngineAlias } from '../shared/constants.js'
import { ENGINE_PROFILES, type EngineName } from '../shared/engines/index.js'
import type { ModelChoices } from '../shared/web-settings.js'
import { bareSpawnAlias, parseModelSpawn, SPAWN_RE } from './command-patterns.js'

/** By engine; one whose program isn't installed here is left out. */
export const modelChoices = (): ModelChoices => (Object.keys(ENGINE_PROFILES) as EngineName[])
  .filter(e => !engineProgramRefusal(e))
  .map(e => ({ engine: ENGINE_PROFILES[e].label, models: Object.keys(ENGINE_PROFILES[e].aliases) }))

export const isModel = (model: unknown): model is string => modelChoices().some(g => (g.models as unknown[]).includes(model))

export type Picked = { model?: string; engine?: EngineName }

/**
 * What a start from Home's box asks for. A typed `spawn <model>: task` is read as chat reads it, and wins over `model`, the
 * picker's. A string says why nothing starts.
 */
export function startRequest(text: string, model: unknown): { topic: string; picked?: Picked } | string {
  if (model !== undefined && !isModel(model)) return 'send one of the models listed'
  const named = parseModelSpawn(text)
  if (named) return { topic: named.topic, picked: named }
  const plain = SPAWN_RE.exec(text)?.[1]?.trim()
  const alias = bareSpawnAlias(plain ?? text.replace(/^(?:new session|spawn)\s+/i, ''))
  if (alias && (plain !== undefined || /^(?:new session|spawn)\s/i.test(text))) return `spawn ${alias}: needs a task after it`
  return { topic: plain || text, ...(model !== undefined && { picked: resolveAnyEngineAlias(model) }) }
}
