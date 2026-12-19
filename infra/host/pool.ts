import { LocalHost } from './local-host.js'

const local = new LocalHost()

/** Which host runs a session. Every record is on `local` until records carry a host. */
export const hosts = {
  local,
  of: (_session: { tmuxName: string }): LocalHost => local,
}
