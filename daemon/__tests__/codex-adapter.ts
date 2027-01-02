import { CodexEngineAdapter, type codexConfigInstaller } from '../../engines/codex-engine-adapter.js'
import { registry, threadRegistry } from '../../sessions/registry.js'
import { codexPiggyback, type CodexPiggyback } from '../../sessions/codex-piggyback.js'
import { claudeEngine } from '../../sessions/engine-instances.js'

const noopInstaller: typeof codexConfigInstaller = { install: () => {} }

/** A CodexEngineAdapter over the live registry and piggyback buffer, as engine-instances builds it. */
export const codexAdapter = (
  _unused?: unknown,
  installer?: typeof codexConfigInstaller,
  piggyback?: CodexPiggyback,
): CodexEngineAdapter =>
  new CodexEngineAdapter(claudeEngine, piggyback ?? codexPiggyback, registry, installer ?? noopInstaller, { historyOf: sid => threadRegistry.historyEntry(sid) })
