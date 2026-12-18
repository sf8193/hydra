import { SessionRegistry, registry, threadRegistry } from '../../sessions/registry.js'
import type { RecordStore } from '../../sessions/record-store.js'

export const nothingSaved: RecordStore = { load: async () => undefined, save: () => {}, flush: async () => {}, where: kind => `nowhere/${kind}` }

export async function loadedRegistry(): Promise<SessionRegistry> {
  const reg = new SessionRegistry()
  await reg.load()
  return reg
}

export async function bootSharedRegistries(): Promise<void> {
  await registry.load()
  await threadRegistry.boot(registry)
}
