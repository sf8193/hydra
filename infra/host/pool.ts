import { LocalHost } from './local-host.js'

const local = new LocalHost()

/** Which host runs a session. Every record is on `local` until records carry a host. `local` is the machine the daemon runs on, for what is about that machine and no session. */
export const hosts = {
  of: (_session: { tmuxName: string }): LocalHost => local,
  local,
}
