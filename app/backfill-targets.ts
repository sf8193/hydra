import { registry } from '../sessions/registry.js'
import { currentHydraConfig } from '../infra/hydra-config.js'
import { PLATFORM } from '../infra/config.js'

/**
 * The conversations the gateway fetches again after a gap it could not resume: every session's thread and every channel
 * hydra.toml admits on this platform. (DMs and the like are known to the gateway by their last seen message.)
 */
export function backfillTargets(): string[] {
  const prefix = `${PLATFORM}:`
  const admitted = Object.keys(currentHydraConfig().channels ?? {}).filter(k => k.startsWith(prefix)).map(k => k.slice(prefix.length))
  return [...new Set([...registry.threadToSession.keys(), ...admitted])]
}
