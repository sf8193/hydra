// The daemon's live hydra.toml: loaded at boot, re-read on change. Consumers read currentHydraConfig() each time
// (late-bound, so an edit applies without a restart) or subscribe with onHydraConfigLoad().
// A failed load keeps the last good config, and the alert the caller passes hears it.

import { join } from 'path'
import { CLAUDE_CONFIG, STATE_DIR, PLATFORM } from './config.js'
import { RESERVED_SESSION_NAMES } from '../shared/session-catalog.js'
import { EMPTY_CONFIG, formatIssues } from '../config/load.js'
import { systemEnv } from './load-env.js'
import { scrubTokenVarsNamedIn, tokenEnvNames } from '../config/token-vars.js'
import { registerSpawnVars, type SpawnVarRefusal } from '../shared/spawn-env.js'
import { registerPreviewConfig } from '../shared/link-previews.js'
import { registerLinkIcons } from '../shared/link-icons.js'
import { registerVoiceConfig } from './transcription.js'
import { DEFAULT_SESSION_NOTES, type SessionNotes } from '../shared/rolling-notes.js'
import { watchHydraConfig, type HydraConfigWatch } from './hydra-config-watch.js'
import type { HydraConfig, LoadEnv, LoadResult, Standard } from '../config/types.js'

export const HYDRA_CONFIG_FILE = 'hydra.toml'
export const hydraConfigPath = () => join(STATE_DIR, HYDRA_CONFIG_FILE)

/** A name the loader would have rejected and the scrub will not take: said once per read, never with a value. */
function reportRefused(refused: SpawnVarRefusal[]): void {
  for (const r of refused) process.stderr.write(`daemon: hydra.toml names ${r.name} as a token variable, but it ${r.reason}, so it is not kept from sessions\n`)
}

let watch: HydraConfigWatch | undefined
let override: HydraConfig | undefined
/** The config that last loaded. Set before subscribers hear it, so one reading currentHydraConfig() during the first
 * load (inside startHydraConfig, before the watch is returned) sees that config, not the empty one. */
let live: HydraConfig | undefined
const listeners = new Set<(config: HydraConfig) => void>()

type Send = (text: string) => Promise<boolean>
let send: Send | undefined
/** The latest alert not yet delivered. At boot the gateway isn't connected, so the first try can fail; a newer alert
 * replaces it, and a good load clears it, so a stale "didn't load" is never sent. */
let undelivered: string | undefined
let inFlight: Promise<void> | undefined
/** Whether hydra.toml governs: a live config names an operator, or the file has content that hasn't loaded yet. */
let inUse = false
/** Whether the latest read loaded; false while a failed load keeps the last good config. */
let lastLoadOk = true

/** One send at a time: a retry that lands while the boot send is still out waits for it instead of sending again. */
function deliver(): Promise<void> {
  if (inFlight) return inFlight
  const text = undelivered
  if (!text || !send) return Promise.resolve()
  const run = send(text).catch(() => false).then(ok => { if (ok && undelivered === text) undelivered = undefined })
  inFlight = run.finally(() => {
    inFlight = undefined
    // A newer alert that arrived during this send goes next.
    if (undelivered && undelivered !== text) void deliver()
  })
  return inFlight
}

/**
 * Whether hydra.toml governs: it names an operator, or it failed to load at boot (declaredInToml then declares nothing,
 * rather than falling back to specialists.json). An emptied or deleted file doesn't.
 */
export function hydraConfigInUse(): boolean {
  return override ? override.operator !== undefined : inUse
}

/** Sends the alert that couldn't be delivered, if any. The daemon calls it once the gateway is up. */
export function retryHydraConfigAlert(): Promise<void> {
  return deliver()
}

/**
 * Starts the watch once; later calls return the first result. `alert` sends each failed load to the operator and
 * says whether it was delivered (passed in, since access.ts reads this module). Every alert and warning is logged too.
 */
export function startHydraConfig(opts: { alert?: Send; env?: LoadEnv; intervalMs?: number } = {}): LoadResult {
  if (watch) return watch.initial
  send = opts.alert
  inUse = false
  loadEnvInUse = opts.env ?? systemEnv(RESERVED_SESSION_NAMES, STATE_DIR, PLATFORM, CLAUDE_CONFIG)
  watch = watchHydraConfig({
    path: hydraConfigPath(),
    env: loadEnvInUse,
    intervalMs: opts.intervalMs,
    // The variables the file names as tokens are kept from sessions even when the file does not load.
    onText: text => reportRefused(scrubTokenVarsNamedIn(text)),
    onAlert: text => { process.stderr.write(`daemon: ${text}\n`); undelivered = text; lastLoadOk = false; void deliver() },
    onLoad: (config, warnings) => {
      undelivered = undefined
      lastLoadOk = true
      const before = live
      live = config
      // Before any consumer hears the config: the token variables it names (apps', gateway's, servers') are kept from every session (a backstop to onText).
      reportRefused(registerSpawnVars(tokenEnvNames(config)).refused)
      inUse = config.operator !== undefined
      const op = config.operator ? config.people[config.operator] : undefined
      if (op && !op.addresses.some(a => a.startsWith(`${PLATFORM}:`))) {
        // Loud: on this platform nobody is in charge now. The alert falls back to the default channel (no operator id here).
        const text = `hydra.toml: the operator ${op.id} has no ${PLATFORM}: address, so on ${PLATFORM} nobody passes admin checks or reaches main by DM. Add one under [people.${op.id}].`
        process.stderr.write(`daemon: ${text}\n`)
        undelivered = text
        void deliver()
      }
      const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`
      process.stderr.write(`daemon: hydra.toml loaded: ${config.operator ? `operator ${config.operator}` : 'no operator'}, ${count(Object.keys(config.people).length, 'person', 'people')}, ${count(Object.keys(config.specialists).length, 'specialist', 'specialists')}, ${count(Object.keys(config.schedules).length, 'schedule', 'schedules')}\n`)
      // What each specialist's session runs under, so the operator reads it in the log without opening the file.
      for (const s of Object.values(config.specialists)) process.stderr.write(`daemon: hydra.toml: specialist ${s.id} restricted = ${s.restricted}${s.restricted ? ` (tools ${s.tools.join(',') || 'none'}; mcp_servers ${s.mcpServerNames.join(',') || 'none'})` : ''}\n`)
      // A model edit starts no session over: a running one keeps its model and each moves at its next handoff or revive.
      for (const c of specialistModelChanges(before, config)) process.stderr.write(`daemon: hydra.toml: specialist ${c.id} model ${c.from ?? '(none)'} -> ${c.to ?? '(none)'}: its running sessions keep theirs; each moves at its next handoff or revive\n`)
      if (warnings.length) process.stderr.write(`daemon: hydra.toml loaded with warnings:\n${formatIssues(warnings)}\n`)
      notify(config)
    },
  })
  if (!watch.initial.ok) { inUse = true; lastLoadOk = false }
  return watch.initial
}

/** The specialists in both configs whose `model` differs (a new or removed specialist is not a change of model). */
export function specialistModelChanges(before: HydraConfig | undefined, after: HydraConfig): Array<{ id: string; from?: string; to?: string }> {
  return Object.values(after.specialists)
    .filter(s => before?.specialists[s.id] !== undefined && before.specialists[s.id].model !== s.model)
    .map(s => ({ id: s.id, from: before!.specialists[s.id].model, to: s.model }))
}

/** The probes the daemon loads hydra.toml with: what a restricted launch checks the workdir with again. */
export function hydraLoadEnv(): LoadEnv {
  return loadEnvInUse ?? systemEnv(RESERVED_SESSION_NAMES, STATE_DIR, PLATFORM, CLAUDE_CONFIG)
}
let loadEnvInUse: LoadEnv | undefined

/** Test seam: the probes `hydraLoadEnv()` answers with, as `startHydraConfig({ env })` would set them. `undefined`: the machine's own. */
export function _setLoadEnvForTesting(env: LoadEnv | undefined): void { loadEnvInUse = env }

export function stopHydraConfig(): void {
  loadEnvInUse = undefined
  inUse = false
  live = undefined
  inFlight = undefined
  undelivered = undefined
  send = undefined
  watch?.stop()
  watch = undefined
}

function notify(config: HydraConfig): void {
  for (const fn of listeners) {
    try { fn(config) } catch (e) { process.stderr.write(`daemon: a hydra.toml listener failed: ${(e as Error).message}\n`) }
  }
}

/** Whether the latest read of hydra.toml loaded. While false, current() is the last good config, not the file. */
export function hydraConfigLoadedOk(): boolean {
  return override !== undefined || lastLoadOk
}

/** Reads hydra.toml now instead of at the next interval (`schedules sync`). Listeners hear it only if it changed. */
export function reloadHydraConfig(): void {
  watch?.reload()
}

/** `[decisions] enabled`: whether the decision cards are on. Read at each use, so an edit applies at once; off when absent. */
export const decisionsEnabled = (): boolean => currentHydraConfig().decisions?.enabled === true

/** `[experiments] legibility_gate`: whether the mod's outgoing-message legibility gate is on. Read at each use; off when absent. */
export const legibilityGateEnabled = (): boolean => currentHydraConfig().experiments?.legibilityGate === true

/** `[standards.<name>]`, in file order: the files a session is shown before the tools they apply to (infra/standards.ts). Read at each use; none when absent. */
export const currentStandards = (): readonly Standard[] => currentHydraConfig().standards ?? []

/** `[threads] latest_status`: whether a turn's unposted closing words are shown (shared/closing-turn.ts). Read at each use; off when absent. */
export const latestStatusEnabled = (): boolean => currentHydraConfig().latestStatus === true

/** `[threads] session_notes`: what a thread shows of the sends between sessions. Read at each use, so an edit applies at once. */
export const sessionNotesMode = (): SessionNotes => currentHydraConfig().sessionNotes ?? DEFAULT_SESSION_NOTES

/** The last config that loaded; the empty config before the first. */
export function currentHydraConfig(): HydraConfig {
  return override ?? live ?? EMPTY_CONFIG
}
// The gateways read `[places]` `link_previews` through this on every send (shared/link-previews.ts).
export function bindPreviewConfig(): void {
  registerPreviewConfig(currentHydraConfig)
}
// The board and the feeds draw a link's icon from `[home] link_icons` through this, read at each draw (shared/link-icons.ts).
export function bindLinkIcons(): void {
  registerLinkIcons(() => currentHydraConfig().linkIcons)
}
// Transcription reads `[voice]` through this on each call (infra/transcription.ts).
export function bindVoiceConfig(): void {
  registerVoiceConfig(() => currentHydraConfig().voice)
}

/** Tests: stand in for the file. Set, it is current and subscribers hear it; undefined goes back to the file's. */
export function _setHydraConfigForTesting(config: HydraConfig | undefined): void {
  override = config
  if (config) notify(config)
}

/** Called with each newly loaded config (not the one already live). Returns an unsubscribe. */
export function onHydraConfigLoad(fn: (config: HydraConfig) => void): () => void {
  listeners.add(fn)
  return () => { listeners.delete(fn) }
}
