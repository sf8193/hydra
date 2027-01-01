// Persistent TOFU identity pinning for remote hosts (`<STATE_DIR>/host-identities.json`, mode 0600, atomic write).
// Fails closed on mismatch, corrupt file, or write failure — never silently overwrites.

import { chmodSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'fs'
import { randomBytes } from 'crypto'
import { dirname } from 'path'
import type { HostIdentity } from '../../shared/host-wire.js'

export type PinnedIdentity = { hostname: string; stateDir: string }
export type ExpectedIdentity = { expectedHostname?: string; expectedStateDir?: string }
export type PinResult = { ok: true } | { ok: false; reason: string }

const isPinnedEntry = (v: unknown): v is PinnedIdentity =>
  typeof v === 'object' && v !== null && !Array.isArray(v)
  && typeof (v as Record<string, unknown>).hostname === 'string'
  && typeof (v as Record<string, unknown>).stateDir === 'string'

function readIdentityMap(filePath: string): { ok: true; map: Record<string, PinnedIdentity> } | { ok: false; reason: string } {
  let raw: string
  try {
    raw = readFileSync(filePath, 'utf8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { ok: true, map: Object.create(null) as Record<string, PinnedIdentity> }
    return { ok: false, reason: `cannot read ${filePath}: ${err instanceof Error ? err.message : String(err)}` }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return { ok: false, reason: `corrupt ${filePath}: invalid JSON` }
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { ok: false, reason: `corrupt ${filePath}: expected JSON object` }
  }
  const map = Object.create(null) as Record<string, PinnedIdentity>
  for (const [k, v] of Object.entries(parsed)) {
    if (!isPinnedEntry(v)) return { ok: false, reason: `corrupt ${filePath}: invalid entry for "${k}"` }
    map[k] = { hostname: v.hostname, stateDir: v.stateDir }
  }
  return { ok: true, map }
}

function writeIdentityMapAtomic(filePath: string, map: Record<string, PinnedIdentity>): PinResult {
  const dir = dirname(filePath)
  const tmp = `${filePath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    writeFileSync(tmp, JSON.stringify(map, null, 2) + '\n', { mode: 0o600 })
    chmodSync(tmp, 0o600)
    renameSync(tmp, filePath)
    return { ok: true }
  } catch (err) {
    try { unlinkSync(tmp) } catch {}
    return { ok: false, reason: `cannot write ${filePath}: ${err instanceof Error ? err.message : String(err)}` }
  }
}

/** Reads a host's previously pinned identity, or undefined when absent or unreadable (callers fail closed on connect via `checkAndPinHostIdentity`). */
export function readPinnedIdentity(filePath: string, hostName: string): PinnedIdentity | undefined {
  const loaded = readIdentityMap(filePath)
  if (!loaded.ok) return undefined
  return Object.hasOwn(loaded.map, hostName) ? loaded.map[hostName] : undefined
}

/**
 * Verifies `identity` against config expectations and/or `<stateDir>/host-identities.json`.
 * Pins `{ hostname, stateDir }` on first connect when not fully pinned in config.
 */
export function checkAndPinHostIdentity(
  filePath: string,
  hostName: string,
  identity: HostIdentity,
  expected: ExpectedIdentity = {},
): PinResult {
  if (expected.expectedHostname !== undefined && identity.hostname !== expected.expectedHostname) {
    return { ok: false, reason: `hostname "${identity.hostname}" does not match expected_hostname "${expected.expectedHostname}"` }
  }
  if (expected.expectedStateDir !== undefined && identity.stateDir !== expected.expectedStateDir) {
    return { ok: false, reason: `stateDir "${identity.stateDir}" does not match expected_state_dir "${expected.expectedStateDir}"` }
  }
  if (expected.expectedHostname !== undefined && expected.expectedStateDir !== undefined) {
    return { ok: true }
  }
  const loaded = readIdentityMap(filePath)
  if (!loaded.ok) return loaded
  const existing = Object.hasOwn(loaded.map, hostName) ? loaded.map[hostName] : undefined
  if (existing) {
    if (existing.hostname !== identity.hostname || existing.stateDir !== identity.stateDir) {
      return {
        ok: false,
        reason: `identity mismatch: got ${identity.hostname}:${identity.stateDir}, pinned ${existing.hostname}:${existing.stateDir}`,
      }
    }
    return { ok: true }
  }
  loaded.map[hostName] = { hostname: identity.hostname, stateDir: identity.stateDir }
  return writeIdentityMapAtomic(filePath, loaded.map)
}
