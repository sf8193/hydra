// Stages outbound tool `files` attachments onto the daemon's disk before gateway upload:
// write-confined sessions go through `pull({ kind: 'confined' })`, unconfined non-local sessions
// pull one file per RPC via `pull({ kind: 'file' })`.

import { basename, isAbsolute } from 'path'
import { fileRefusal } from '../config/write-confinement.js'
import { fileArgTools } from '../engines/write-confinement.js'
import { gateway } from '../infra/config.js'
import { hosts } from '../infra/host/pool.js'
import { registry } from '../sessions/registry.js'
import { isWriteConfinedSession } from '../sessions/tool-surface.js'
import { MAX_ATTACHMENT_BYTES } from '../shared/constants.js'
import type { InboxFile } from '../shared/host-protocol.js'
import { stagePulled } from './pulled-files.js'

const OUTBOUND_FILE_TOOLS: ReadonlySet<string> = new Set(['reply', 'send_to_thread', 'create_thread'])

/**
 * Pulls and stages `args.files` when the caller is write-confined or runs on a remote host.
 * Returns `undefined` when local paths should pass straight through to the tool handler.
 */
export async function prepareOutboundFiles(
  name: string,
  args: Record<string, unknown>,
  callerSessionId: string | undefined,
): Promise<{ files: string[]; cleanup: () => void } | undefined> {
  if (!callerSessionId || args.files === undefined) return undefined

  if (isWriteConfinedSession(callerSessionId)) {
    if (!fileArgTools().includes(name)) return undefined
    const record = registry.get(callerSessionId)
    const w = record?.policy?.canOnlyWriteTo
    if (!record || !w) throw new Error(`${name}: this session is write-confined but has no record to say which files it may read, so nothing is attached`)
    if (!Array.isArray(args.files)) throw new Error(`${name}: ${fileRefusal(String(args.files))}`)
    const pulled = await hosts.of(record).pull({ kind: 'confined', policy: w, files: args.files, maxFiles: gateway.maxAttachments })
    if (!pulled.ok) throw new Error(`${name}: ${pulled.reason}`)
    return stagePulled(pulled.files)
  }

  if (!OUTBOUND_FILE_TOOLS.has(name)) return undefined
  const record = registry.get(callerSessionId)
  if (!record) return undefined
  const host = hosts.of(record)
  if (host === hosts.local) return undefined
  if (!Array.isArray(args.files) || args.files.length === 0 || args.files.some(f => typeof f !== 'string')) return undefined
  if (args.files.length > gateway.maxAttachments) {
    throw new Error(`${name}: at most ${gateway.maxAttachments} ${gateway.maxAttachments === 1 ? 'file' : 'files'} can be attached to one message`)
  }

  const pulled: InboxFile[] = []
  for (const path of args.files as string[]) {
    if (!path.trim() || !isAbsolute(path)) throw new Error(`${name}: ${path} is not an absolute path`)
    const res = await host.pull({ kind: 'file', path, maxBytes: MAX_ATTACHMENT_BYTES })
    if (!res.ok) throw new Error(`${name}: ${res.reason}`)
    // Prefix with index + basename so `/` or duplicate names across paths never collide in `stagePulled` (`flag: 'wx'`).
    pulled.push({ name: `${pulled.length}-${basename(res.file.name)}`, data: res.file.data })
  }
  return stagePulled(pulled)
}
