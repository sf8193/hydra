import type { HostName } from '../../shared/host-protocol.js'

/** What a host's last snapshot said: it answered (with the RAM it counts free, when it can say) or it did not. */
export type HostReading = { reachable: true; freeRamMB?: number } | { reachable: false }

const latest = new Map<HostName, HostReading>()

/** The last reading of a host; undefined before its first. */
export const readingOf = (name: HostName): HostReading | undefined => latest.get(name)

/** Keeps `reading` and says whether the host just came back: it was not known to be answering (down, or not read yet) and now is. */
export function record(name: HostName, reading: HostReading): { returned: boolean } {
  const before = latest.get(name)
  latest.set(name, reading)
  return { returned: reading.reachable && !before?.reachable }
}

/** Test seam: forget every reading. */
export const _resetReadingsForTesting = (): void => latest.clear()
