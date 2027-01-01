// `[host_server]` and `[hosts.<name>]`: the only door a remote host name enters through.
// `local` is implicit; remote hosts require `[host_server]` and carry a validated `token_env` (with optional `ssh` for `hydra attach`).
import { describe, expect, test } from 'bun:test'
import { loadHydraConfig } from '../load.js'
import { testLoadEnv } from './load-env.js'
import type { HostName } from '../../shared/host-protocol.js'
import type { HydraConfig } from '../types.js'

const H = (s: string) => s as HostName
const BASE = `operator = "op"\n[people.op]\naddresses = ["slack:U0OP"]\n`
const SERVER = `[host_server]\nport = 8443\n`
const load = (text: string) => loadHydraConfig(`${BASE}${text}`, testLoadEnv())
const errorsOf = (text: string): string[] => {
  const r = load(text)
  if (r.ok) throw new Error('expected the load to fail')
  return r.errors.map(e => `${e.path}: ${e.message}`)
}

describe('[host_server] and [hosts.<name>]', () => {
  test('parses host_server defaults and host entries with default/explicit token_env and optional ssh', () => {
    const r = load(`${SERVER}[hosts.mini-2]\nmax_sessions = 8\nspawn_cwd = "/work"\n[hosts.mini3]\ntoken_env = "MINI3_TOKEN"\nssh = "user@mini3.local"\nexpected_hostname = "mini3.lan"\nexpected_state_dir = "/state/mini3"\n`)
    if (!r.ok) throw new Error(JSON.stringify(r.errors))
    expect(r.config.hostServer).toEqual({ port: 8443, hostname: '127.0.0.1' })
    expect(r.config.hosts).toEqual({
      'mini-2': { name: H('mini-2'), tokenEnv: 'HYDRA_HOST_TOKEN_MINI_2', maxSessions: 8, spawnCwd: '/work' },
      mini3: { name: H('mini3'), tokenEnv: 'MINI3_TOKEN', ssh: 'user@mini3.local', expectedHostname: 'mini3.lan', expectedStateDir: '/state/mini3' },
    } as HydraConfig['hosts'])
    const none = load('')
    expect(none.ok && none.config.hosts).toBeUndefined()
    expect(none.ok && none.config.hostServer).toBeUndefined()
  })

  test('remote hosts without [host_server] fail closed', () => {
    expect(errorsOf(`[hosts.mini2]\n`)).toContain('host_server: is required when [hosts.*] declares remote hosts: set port (and optional hostname)')
  })

  test('validates [host_server] port bounds and hostname whitespace', () => {
    expect(errorsOf(`[host_server]\nport = 0\n`)[0]).toContain('host_server.port')
    expect(errorsOf(`[host_server]\nport = 70000\n`)[0]).toContain('host_server.port')
    expect(errorsOf(`[host_server]\nport = 8443\nhostname = "127.0.0.1 bad"\n`)[0]).toContain('host_server.hostname')
    const ok = load(`[host_server]\nport = 8443\nhostname = "0.0.0.0"\n`)
    expect(ok.ok && ok.config.hostServer).toEqual({ port: 8443, hostname: '0.0.0.0' })
  })

  test('rejects local, invalid host names, bad token_env, bad ssh target, and removed command key', () => {
    expect(errorsOf(`${SERVER}[hosts.local]\n`)[0]).toContain('hosts.local: "local" is the machine the daemon runs on')
    expect(errorsOf(`${SERVER}[hosts."Mini 2"]\n`)[0]).toContain('is not a valid host name')
    expect(errorsOf(`${SERVER}[hosts.${'a'.repeat(25)}]\n`)[0]).toContain('is not a valid host name')
    expect(errorsOf(`${SERVER}[hosts.mini2]\ntoken_env = "lower"\n`)[0]).toContain('hosts.mini2.token_env')
    expect(errorsOf(`${SERVER}[hosts.mini2]\ntoken_env = "PATH"\n`)[0]).toContain('hosts.mini2.token_env')
    expect(errorsOf(`${SERVER}[hosts.mini2]\ntoken_env = "DISCORD_BOT_TOKEN"\n`)[0]).toContain('built-in daemon token variable')
    expect(errorsOf(`${SERVER}[hosts.mini2]\ntoken_env = "SLACK_BOT_TOKEN"\n`)[0]).toContain('built-in daemon token variable')
    expect(errorsOf(`${SERVER}[mcp_servers.dd]\ncommand = "/bin/sh"\ntoken_env = ["SHARED_KEY"]\n[hosts.mini2]\ntoken_env = "SHARED_KEY"\n`)[0]).toContain('mcp_servers.dd.token_env')
    expect(errorsOf(`${SERVER}[hosts.mini2]\ntoken_env = "DUP_HOST_TOK"\n[hosts.mini3]\ntoken_env = "DUP_HOST_TOK"\n`)[0]).toContain('hosts.mini2.token_env')
    expect(errorsOf(`${SERVER}[hosts.mini2]\nssh = "-oProxyCommand=x"\n`)[0]).toContain('no leading "-"')
    expect(errorsOf(`${SERVER}[hosts.mini2]\nssh = "a b"\n`)[0]).toContain('no spaces')
    expect(errorsOf(`${SERVER}[hosts.mini2]\ncommand = "/usr/local/bin/hydra"\n`)).toContain('hosts.mini2.command: unknown key "command"')
    expect(errorsOf(`${SERVER}[hosts.mini2]\nmax_sessions = 0\n`)[0]).toContain('hosts.mini2.max_sessions')
  })
})
