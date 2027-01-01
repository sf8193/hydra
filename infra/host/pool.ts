import { LOCAL_HOST, type AuthCapabilities, type ClaudeLaunchAnswer, type Host, type HostName, type HostView, type InboxFile, type InboxTarget, type PaneTarget, type SessionLiveness, type StopOutcome } from '../../shared/host-protocol.js'
import type { VitalsSnapshot } from '../../shared/vitals-types.js'
import { CLAUDE_CONFIG } from '../config.js'
import { LocalHost } from './local-host.js'
import { HostUnreachableError } from './errors.js'

/**
 * The host a record names when hydra.toml does not declare that name (a host removed from the file, a record from another state dir). It cannot say anything about the
 * session, so every answer is the unreachable one: never `dead` (nothing would be revived elsewhere) and never local. Built once per name.
 */
class UnknownHost implements Host {
  /** Nothing starts here: `start` answers unreachable before the command is run. */
  readonly bridgeEndpoint = undefined
  stateDir(): undefined { return undefined }
  constructor(private readonly name: string) {}
  view(): HostView { return { liveness: (): SessionLiveness => 'unreachable' } }
  reading(): undefined { return undefined }
  cachedSnapshot(): undefined { return undefined }
  sshTarget(): undefined { return undefined }
  authCapabilities(): AuthCapabilities { return { hasOwnAuth: false, hasOwnFallback: false } }
  private down(): Promise<never> { return Promise.reject(new HostUnreachableError(this.name, 'not declared in hydra.toml')) }
  snapshot(): Promise<VitalsSnapshot> { return this.down() }
  start(): Promise<SessionLiveness> { return Promise.resolve('unreachable') }
  launch(): Promise<ClaudeLaunchAnswer> { return this.down() }
  stop(): Promise<StopOutcome> { return Promise.resolve('unreachable') }
  cleanLaunchFiles(): Promise<'cleaned' | 'unreachable'> { return Promise.resolve('unreachable') }
  screen(_target: PaneTarget): Promise<string> { return this.down() }
  interact(): Promise<void> { return this.down() }
  worktree(): Promise<never> { return this.down() }
  put(): Promise<never> { return this.down() }
  pull(): Promise<never> { return this.down() }
  runTask(): Promise<never> { return this.down() }
}

const local = new LocalHost({ claudeConfigDir: () => CLAUDE_CONFIG })
const LOCAL: HostName = LOCAL_HOST
const nameOf = (session: { host?: HostName }): HostName => session.host ?? LOCAL
let byName = new Map<HostName, PoolHost>([[LOCAL, local]])
const unknown = new Map<string, Host>()
/** A declared host, as the pool takes it: a `Host` that knows its name. */
export type DeclaredHost = Host & { readonly name: HostName; readonly maxSessions?: number }
/** A host in the pool; `maxSessions` is its cap from boot (`local` has none). */
type PoolHost = Host & { readonly maxSessions?: number }

/** Which host runs a session: the one its record names. `local` is the machine the daemon runs on, for what is about that machine and no session. */
export const hosts = {
  /** Total: a record naming a host nobody answers for gets an `UnknownHost`, whose every answer is unreachable. */
  of: (session: { host?: HostName }): Host => {
    const name = nameOf(session)
    const known = byName.get(name)
    if (known) return known
    const made = unknown.get(name) ?? new UnknownHost(name)
    unknown.set(name, made)
    return made
  },
  /** The name a session's record gives its host. */
  nameOf,
  /** The name of the machine the daemon runs on. */
  localName: LOCAL,
  local,
  /** Every host the pool answers for, `local` first. */
  all: (): { name: HostName; host: Host; maxSessions?: number }[] => [...byName].map(([name, host]) => ({ name, host, ...(host.maxSessions !== undefined && { maxSessions: host.maxSessions }) })),
  /** Boot, once, from hydra.toml's `[hosts.*]`: the pool is `local` and these. With none declared the pool is `local` alone, as it always was. */
  configure: (declared: readonly DeclaredHost[]): void => {
    byName = new Map<HostName, PoolHost>([[LOCAL, local], ...declared.map(h => [h.name, h] as const)])
  },
}

/**
 * Saves `files` into `target` on `host`. Local and write-confined batches stay atomic in one `inbox_batch` RPC.
 * Remote `shared` uploads transfer one file per RPC so multi-file batches over 36 MiB never stall or close WSS;
 * on failure of a later file, earlier files remain in the remote shared inbox and the error reports them.
 */
export async function putFilesToHost(host: Host, target: InboxTarget, files: readonly InboxFile[]): Promise<string[]> {
  if (files.length === 0) return []
  if (host === hosts.local || target.mode === 'confined') {
    const saved = await host.put({ kind: 'inbox_batch', target, files })
    if (!saved.ok) throw new Error(saved.reason)
    return saved.paths
  }
  const paths: string[] = []
  for (const file of files) {
    try {
      const saved = await host.put({ kind: 'inbox_batch', target, files: [file] })
      if (!saved.ok) throw new Error(saved.reason)
      paths.push(...saved.paths)
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      throw new Error(paths.length ? `${msg} (${paths.length} of ${files.length} already saved: ${paths.join(', ')})` : msg)
    }
  }
  return paths
}

/** Runs host-owned launch-file cleanup and logs unreachable hosts or failures in one place. */
export function cleanLaunchFilesOf(info: { host?: HostName; tmuxName: string; sessionId: string }): Promise<'cleaned' | 'unreachable'> {
  const host = hosts.of(info)
  const p = host.cleanLaunchFiles({ tmuxName: info.tmuxName, sessionId: info.sessionId })
  void p.then(out => {
    if (out === 'unreachable') {
      process.stderr.write(`daemon: cleanLaunchFiles ${info.tmuxName} (${hosts.nameOf(info)}): host unreachable; launch files may remain\n`)
    }
  }, err => {
    process.stderr.write(`daemon: cleanLaunchFiles ${info.tmuxName} (${hosts.nameOf(info)}): failed: ${err instanceof Error ? err.message : String(err)}\n`)
  })
  return p
}
