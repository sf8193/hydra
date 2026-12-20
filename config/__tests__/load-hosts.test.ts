// `[hosts.<name>]`: the only door a host name enters through. `local` is implicit, so declaring it is a load error; a name or target ssh would misread is refused.
import { describe, expect, test } from 'bun:test'
import { loadHydraConfig } from '../load.js'
import { testLoadEnv } from './load-env.js'
import type { HostName } from '../../shared/host-protocol.js'
import type { HydraConfig } from '../types.js'

const H = (s: string) => s as HostName

const BASE = `operator = "op"\n[people.op]\naddresses = ["slack:U0OP"]\n`
const load = (text: string) => loadHydraConfig(`${BASE}${text}`, testLoadEnv())
const errorsOf = (text: string): string[] => {
  const r = load(text)
  if (r.ok) throw new Error('expected the load to fail')
  return r.errors.map(e => `${e.path}: ${e.message}`)
}

describe('[hosts.<name>]', () => {
  test('a declared host carries its ssh target and cap; no table means no hosts', () => {
    const r = load(`[hosts.mini2]\nssh = "user@mini2.local"\nmax_sessions = 8\n[hosts.mini3]\nssh = "mini3"\n`)
    if (!r.ok) throw new Error(JSON.stringify(r.errors))
    expect(r.config.hosts).toEqual({ mini2: { name: H('mini2'), ssh: 'user@mini2.local', maxSessions: 8 }, mini3: { name: H('mini3'), ssh: 'mini3' } } as HydraConfig['hosts'])
    const none = load('')
    expect(none.ok && none.config.hosts).toBeUndefined()
  })

  test('`local` is always there, so declaring it is refused', () => {
    expect(errorsOf(`[hosts.local]\nssh = "me"\n`)[0]).toContain('hosts.local: "local" is the machine the daemon runs on')
  })

  test('a name that cannot be part of a socket path is refused', () => {
    expect(errorsOf(`[hosts."Mini 2"]\nssh = "m"\n`)[0]).toContain('is not a valid host name')
    expect(errorsOf(`[hosts.${'a'.repeat(25)}]\nssh = "m"\n`)[0]).toContain('is not a valid host name')
  })

  test('an ssh target is required, and one ssh would read as an option or as two words is refused', () => {
    expect(errorsOf(`[hosts.mini2]\nmax_sessions = 2\n`)).toContain('hosts.mini2.ssh: is required: what ssh connects to, like "mini2" or "user@mini2.local"')
    expect(errorsOf(`[hosts.mini2]\nssh = "-oProxyCommand=x"\n`)[0]).toContain('no leading "-"')
    expect(errorsOf(`[hosts.mini2]\nssh = "a b"\n`)[0]).toContain('no spaces')
    expect(errorsOf(`[hosts.mini2]\nssh = "a\\u0007b"\n`)[0]).toContain('control characters')
  })

  test('command is a program name or path; anything the remote shell would read as syntax is refused', () => {
    const r = load(`[hosts.mini2]\nssh = "m"\ncommand = "/usr/local/bin/hydra"\n`)
    expect(r.ok && r.config.hosts!['mini2' as HostName]!.command).toBe('/usr/local/bin/hydra')
    for (const bad of ['hydra; rm -rf ~', '-x', '$(id)', 'a b']) expect(errorsOf(`[hosts.mini2]\nssh = "m"\ncommand = "${bad}"\n`)[0]).toContain('hosts.mini2.command')
  })

  test('an unknown key and a zero cap are refused', () => {
    expect(errorsOf(`[hosts.mini2]\nssh = "m"\nport = 22\n`)).toContain('hosts.mini2.port: unknown key "port"')
    expect(errorsOf(`[hosts.mini2]\nssh = "m"\nmax_sessions = 0\n`)[0]).toContain('hosts.mini2.max_sessions')
  })
})
