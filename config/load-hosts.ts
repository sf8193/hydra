import { HOST_NAME_RE, LOCAL_HOST, type HostName } from '../shared/host-protocol.js'
import { join2, type Table, type Readers } from './readers.js'
import type { HostConfig } from './types.js'

// Reads [hosts.<name>]: the other machines that run sessions. `local`, the machine the daemon runs on, is always there and is never declared.
const HOST_KEYS = ['ssh', 'max_sessions', 'command']
/** The far-side program, run by the remote shell: a path or a name, nothing the shell would read as syntax or an option. */
const COMMAND_RE = /^[A-Za-z0-9_.\/][A-Za-z0-9_.\/-]*$/

/** The one place a `HostName` is made from text (with `LOCAL_HOST`): a name this reads is one hydra.toml declares. */
export function readHosts(doc: Table, r: Readers): Record<HostName, HostConfig> {
  const { error, unknownKeys, table, str, positiveInt } = r
  const out = Object.create(null) as Record<HostName, HostConfig>
  for (const [raw, value] of Object.entries(table(doc.hosts, 'hosts') ?? {})) {
    const path = `hosts.${raw}`
    if (raw === LOCAL_HOST) { error(path, '"local" is the machine the daemon runs on: it always exists, so it is not declared'); continue }
    if (!HOST_NAME_RE.test(raw)) { error(path, `"${raw}" is not a valid host name: lowercase letters, digits and "-", starting with a letter or digit, at most 24 characters`); continue }
    const t = table(value, path)
    if (!t) continue
    unknownKeys(t, HOST_KEYS, path)
    const target = str(t, 'ssh', path)
    if (t.ssh === undefined) error(join2(path, 'ssh'), 'is required: what ssh connects to, like "mini2" or "user@mini2.local"')
    // A target that starts with "-" would be read by ssh as an option.
    const sshOk = target !== undefined && !target.startsWith('-') && !/\s/.test(target)
    if (target !== undefined && !sshOk) error(join2(path, 'ssh'), `"${target}" must be a host, or user@host, with no spaces and no leading "-"`)
    const maxSessions = positiveInt(t, 'max_sessions', path)
    const command = str(t, 'command', path)
    const commandOk = command === undefined || COMMAND_RE.test(command)
    if (!commandOk) error(join2(path, 'command'), `"${command}" must be a program name or path (letters, digits, ".", "/", "_", "-"; no spaces, no leading "-"), like /usr/local/bin/hydra`)
    if (sshOk && commandOk) {
      const name = raw as HostName
      out[name] = { name, ssh: target, ...(maxSessions !== undefined && { maxSessions }), ...(command !== undefined && { command }) }
    }
  }
  return out
}
