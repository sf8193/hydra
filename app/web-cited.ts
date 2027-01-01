// The files a session names in chat, read for Preview. The browser names a message and which of its files; the path comes from the message.
// Routes every host (local and remote) through `Host.pull` (`cited_resolve` / `cited_read`); emits `cursor://` links only for local files.

import { networkInterfaces } from 'os'
import { readCited, resolve, type Folders } from '../infra/cited-files.js'
import { HostUnreachableError } from '../infra/host/errors.js'
import { hosts } from '../infra/host/pool.js'
import { citedIn, type Cite, type CitedFileResponse, type CitedResponse } from '../shared/cited.js'
import type { ChatMessage } from '../shared/chat-entry.js'
import { CITED_NOT_FOUND, MAX_CITED_RESOLVE_PATHS, type Host, type HostName } from '../shared/host-protocol.js'
import type { HostFolders } from './web-sessions.js'

export { readCited, resolve, type Folders }

/** How long whether a name opens is kept: a chat is asked again with each new message that names a file. */
const KEPT_MS = 60_000

/** Says where it starts (`/` or `~`), so it needs no search. */
const rooted = (c: Cite): boolean => /^[~/]/.test(c.path)

export type CitedDeps = {
  messages: (thread: string) => ChatMessage[]
  folders: (thread: string) => readonly HostFolders[]
  hostFor?: (host: HostName) => Host
  localHostName?: HostName
}

/** A session's own words only: a name someone else wrote is not the session naming a file. */
const citingIn = (messages: readonly ChatMessage[]) => messages.flatMap(m => m.from.who === 'session' ? [{ id: m.id, cites: citedIn(m.text) }].filter(c => c.cites.length) : [])

export function citedReader(deps: CitedDeps) {
  const localName = deps.localHostName ?? hosts.localName
  const hostFor = deps.hostFor ?? (host => hosts.of({ host }))
  const kept = new Map<string, { at: number; opens: boolean }>()
  /** The looks under way, which one asked meanwhile shares. */
  const looking = new Map<string, Promise<CitedResponse>>()
  const keyOf = (group: HostFolders, c: Cite) => JSON.stringify([group.host, group.folders, c.path])

  const look = async (thread: string, citing: ReturnType<typeof citingIn>, now: number): Promise<CitedResponse> => {
    const groups = deps.folders(thread)
    const allCites = citing.flatMap(c => c.cites)
    for (const group of groups) {
      const unknown = [...new Map(
        allCites
          .filter(c => !(now - (kept.get(keyOf(group, c))?.at ?? -KEPT_MS) < KEPT_MS))
          .map(c => [c.path, c]),
      ).values()]
      for (let i = 0; i < unknown.length; i += MAX_CITED_RESOLVE_PATHS) {
        const batch = unknown.slice(i, i + MAX_CITED_RESOLVE_PATHS)
        try {
          const res = await hostFor(group.host).pull({
            kind: 'cited_resolve',
            folders: group.folders,
            paths: batch.map(c => c.path),
          })
          if (res.ok) {
            batch.forEach((c, j) => kept.set(keyOf(group, c), { at: now, opens: res.resolved[j] !== null }))
          }
        } catch (err) {
          if (!(err instanceof HostUnreachableError)) throw err
          break   // its other batches would time out too. Not kept as a miss, so that a reconnect heals at once.
        }
      }
    }
    const open: CitedResponse['open'] = {}
    for (const { id, cites } of citing) {
      open[id] = cites.filter(c => {
        const on = groups.filter(g => kept.get(keyOf(g, c))?.opens).length
        return rooted(c) ? on > 0 : on === 1   // as `file` answers: a name two hosts have opens nothing
      }).map(c => c.span)
    }
    return { open }
  }

  return {
    list(thread: string, now: number): Promise<CitedResponse> {
      // Shared only by one asking about the same messages: a new one is not in the look under way.
      const citing = citingIn(deps.messages(thread)), key = JSON.stringify([thread, citing.map(c => c.id)])
      let was = looking.get(key)
      if (!was) looking.set(key, was = look(thread, citing, now).finally(() => looking.delete(key)))
      return was
    },
    /** `mine`: the browser is on this computer, so its Cursor can open local files (never emitted for remote hosts). */
    async file(thread: string, message: string, n: number, mine: boolean): Promise<CitedFileResponse | { refused: string }> {
      const cite = citingIn(deps.messages(thread)).find(c => c.id === message)?.cites[n]
      if (!cite) return { refused: 'that message names no such file' }
      // A rooted path is the first host's that has it. A relative one is a guess when two hosts have it, so every host is asked.
      const found: CitedFileResponse[] = []
      let specific: string | undefined, unreachable: string | undefined
      for (const group of deps.folders(thread)) {
        try {
          const res = await hostFor(group.host).pull({ kind: 'cited_read', folders: group.folders, path: cite.path })
          if (res.ok) {
            found.push({
              name: res.name,
              text: res.text,
              ...(cite.line !== undefined && { line: cite.line }),
              ...(mine && group.host === localName && { cursor: `cursor://file${encodeURI(res.path)}${cite.line === undefined ? '' : `:${cite.line}`}` }),
            })
            if (rooted(cite) || found.length > 1) break
          } else if (res.kind === 'refused') specific ??= res.reason
        } catch (err) {
          if (!(err instanceof HostUnreachableError)) throw err
          unreachable = 'host is unreachable'
        }
      }
      if (found.length === 1) return found[0]!
      return { refused: found.length ? CITED_NOT_FOUND : specific ?? unreachable ?? CITED_NOT_FOUND }
    },
  }
}

/** Whether a request is from this computer: through its own door, or from its own address on the network (the app opened by its Tailscale name). */
export const fromThisComputer = (device: string | undefined): boolean =>
  device === undefined || Object.values(networkInterfaces()).some(all => all?.some(i => i.address === device))
