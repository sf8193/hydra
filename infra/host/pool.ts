import type { HostName } from '../../shared/host-protocol.js'
import { LocalHost } from './local-host.js'

const local = new LocalHost()
const byName: Record<HostName, LocalHost> = { local }

const LOCAL: HostName = 'local'
const nameOf = (session: { host?: HostName }): HostName => session.host ?? LOCAL

/** Which host runs a session: the one its record names. `local` is the machine the daemon runs on, for what is about that machine and no session. */
export const hosts = {
  of: (session: { host?: HostName }): LocalHost => byName[nameOf(session)],
  /** The name a session's record gives its host. */
  nameOf,
  /** The name of the machine the daemon runs on. */
  localName: LOCAL,
  local,
}
