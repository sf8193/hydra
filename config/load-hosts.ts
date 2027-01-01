import { HOST_NAME_RE, LOCAL_HOST, isValidSshTarget, type HostName } from '../shared/host-protocol.js'
import { defaultHostTokenEnv, ENV_NAME_RE, HOST_TOKEN_PREFIX, isReservedTokenVar, tokenVarRefusal } from '../shared/spawn-env.js'
import { join2, type Table, type Readers } from './readers.js'
import type { HostConfig, HostServerConfig, McpServer } from './types.js'

// Reads [host_server] and [hosts.<name>]: the daemon's WSS hub and the other machines that connect to it.
// `local`, the machine the daemon runs on, is always there and is never declared.
const HOST_SERVER_KEYS = ['port', 'hostname']
const HOST_KEYS = ['token_env', 'max_sessions', 'spawn_cwd', 'ssh', 'expected_hostname', 'expected_state_dir']
const DEFAULT_HOST_SERVER_HOSTNAME = '127.0.0.1'
const MAX_PORT = 65_535

/** Reads `[host_server]`: `port` (1..65535, required) and optional `hostname` (no whitespace, default `'127.0.0.1'`). */
export function readHostServer(doc: Table, r: Readers): HostServerConfig | undefined {
  const { error, unknownKeys, table, str } = r
  const t = table(doc.host_server, 'host_server')
  if (!t) return undefined
  unknownKeys(t, HOST_SERVER_KEYS, 'host_server')
  const rawPort = t.port
  const portOk = typeof rawPort === 'number' && Number.isSafeInteger(rawPort) && rawPort >= 1 && rawPort <= MAX_PORT
  if (!portOk) error(join2('host_server', 'port'), `must be a whole number from 1 to ${MAX_PORT}`)
  const rawHostname = str(t, 'hostname', 'host_server')
  const hostname = rawHostname ?? DEFAULT_HOST_SERVER_HOSTNAME
  const hostnameOk = rawHostname === undefined || /^\S+$/.test(rawHostname)
  if (!hostnameOk) error(join2('host_server', 'hostname'), `"${rawHostname}" must not contain whitespace`)
  if (!portOk || !hostnameOk) return undefined
  return { port: rawPort, hostname }
}

/** Checks why `tokenEnv` cannot be used by `[hosts.<name>]`, checking syntax, non-host reserved vars, and `envOwner` collisions. */
function hostTokenRefusal(tokenEnv: string, envOwner: ReadonlyMap<string, string>, mcpOwners: ReadonlyMap<string, string>): string | undefined {
  if (!ENV_NAME_RE.test(tokenEnv)) return `"${tokenEnv}" is not a valid environment variable name`
  if (!tokenEnv.startsWith(HOST_TOKEN_PREFIX) && isReservedTokenVar(tokenEnv)) {
    return `"${tokenEnv}" is a built-in daemon token variable and cannot be used for a remote host`
  }
  const needed = tokenVarRefusal(tokenEnv)
  if (needed) return `"${tokenEnv}" ${needed}`
  const owned = envOwner.get(tokenEnv) ?? mcpOwners.get(tokenEnv)
  if (owned) return `"${tokenEnv}" is already the token variable of ${owned}: each token needs its own variable`
  return undefined
}

/** The one place a `HostName` is made from text (with `LOCAL_HOST`): a name this reads is one hydra.toml declares. */
export function readHosts(
  doc: Table,
  r: Readers,
  envOwner: Map<string, string>,
  mcpServers: Readonly<Record<string, McpServer>>,
): Record<HostName, HostConfig> {
  const { error, unknownKeys, table, str, positiveInt } = r
  const mcpOwners = new Map<string, string>()
  for (const [id, server] of Object.entries(mcpServers)) {
    for (const v of server.tokenEnv) if (!mcpOwners.has(v)) mcpOwners.set(v, `mcp_servers.${id}.token_env`)
  }
  const out = Object.create(null) as Record<HostName, HostConfig>
  for (const [raw, value] of Object.entries(table(doc.hosts, 'hosts') ?? {})) {
    const path = `hosts.${raw}`
    if (raw === LOCAL_HOST) { error(path, '"local" is the machine the daemon runs on: it always exists, so it is not declared'); continue }
    if (!HOST_NAME_RE.test(raw)) { error(path, `"${raw}" is not a valid host name: lowercase letters, digits and "-", starting with a letter or digit, at most 24 characters`); continue }
    const t = table(value, path)
    if (!t) continue
    unknownKeys(t, HOST_KEYS, path)

    const tokenEnv = str(t, 'token_env', path) ?? defaultHostTokenEnv(raw)
    const tokenEnvBad = hostTokenRefusal(tokenEnv, envOwner, mcpOwners)
    if (tokenEnvBad) error(join2(path, 'token_env'), tokenEnvBad)
    else envOwner.set(tokenEnv, join2(path, 'token_env'))

    const maxSessions = positiveInt(t, 'max_sessions', path)
    const spawnCwd = str(t, 'spawn_cwd', path)

    const sshTarget = str(t, 'ssh', path)
    const sshOk = sshTarget === undefined || isValidSshTarget(sshTarget)
    if (sshTarget !== undefined && !sshOk) error(join2(path, 'ssh'), `"${sshTarget}" must be a host, or user@host, with no spaces or control characters and no leading "-"`)

    const expectedHostname = str(t, 'expected_hostname', path)
    const expectedStateDir = str(t, 'expected_state_dir', path)

    if (!tokenEnvBad && sshOk) {
      const name = raw as HostName
      out[name] = {
        name,
        tokenEnv,
        ...(maxSessions !== undefined && { maxSessions }),
        ...(spawnCwd !== undefined && { spawnCwd }),
        ...(sshTarget !== undefined && { ssh: sshTarget }),
        ...(expectedHostname !== undefined && { expectedHostname }),
        ...(expectedStateDir !== undefined && { expectedStateDir }),
      }
    }
  }
  return out
}
