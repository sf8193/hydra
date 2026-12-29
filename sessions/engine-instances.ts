import { CodexEngine } from '../engines/codex-engine.js'
import { transport } from './bridge-transport.js'
import { ClaudeEngine } from '../engines/claude-engine.js'
import { CodexEngineAdapter, codexLaunchProcess } from '../engines/codex-engine-adapter.js'
import { registry } from './registry.js'
import { codexPiggyback } from './codex-piggyback.js'
import { OmpEngine } from '../engines/omp-engine.js'
import { AgyEngine } from '../engines/agy-engine.js'
import type { EngineAdapter, ProviderId } from '../engines/engine-adapter.js'

export const codexEngine = new CodexEngine()

// Exported by itself: main is always Claude and talks to it through ClaudeSubject, not the provider-neutral interface.
export const claudeEngine = new ClaudeEngine(transport)

export const engines: Record<ProviderId, EngineAdapter> = {
  claude: claudeEngine,
  codex: new CodexEngineAdapter(codexEngine, codexLaunchProcess, codexPiggyback, registry),
  omp: new OmpEngine(claudeEngine),
  agy: new AgyEngine(claudeEngine),
}

/** The quotas the engines read for themselves, as last read. Claude's comes by report (app/usage-alerts.ts). */
export const engineLimits = () => Object.values(engines).flatMap(e => e.limits?.() ?? [])

/** Runs `fn` with each engine's one shared read (EngineAdapter.withOneRead): for a pass over every session that only reports. */
export function withOneReadPerEngine<T>(fn: () => T): T {
  return Object.values(engines).reduce<() => T>((run, e) => e.withOneRead ? () => e.withOneRead!(run) : run, fn)()
}

export function resolveEngine(provider: ProviderId | undefined): EngineAdapter {
  return engines[provider ?? 'claude']
}
