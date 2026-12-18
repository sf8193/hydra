import { readFileSync } from 'fs'
import { join } from 'path'
import { STATE_DIR } from '../infra/config.js'
import { atomicWriteFileSync } from '../infra/util.js'

export type RecordKind = 'sessions' | 'threads'

export interface RecordStore {
  load(kind: RecordKind): Promise<unknown[] | undefined>
  save(kind: RecordKind, records: readonly object[]): void
  flush(): Promise<void>
}

export function fileRecordStore(dir: string): RecordStore {
  const file = (kind: RecordKind) => join(dir, `${kind}.json`)
  const loaded = new Set<RecordKind>()
  return {
    async load(kind) {
      loaded.add(kind)
      try {
        return JSON.parse(readFileSync(file(kind), 'utf8'))
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined
        throw err
      }
    },
    save(kind, records) {
      if (!loaded.has(kind)) {
        process.stderr.write(`hydra: not saving ${kind} to ${file(kind)}: they were never loaded, so this save would overwrite them\n`)
        return
      }
      atomicWriteFileSync(file(kind), JSON.stringify(records, null, 2) + '\n')
    },
    async flush() {},
  }
}

export const recordStore = fileRecordStore(STATE_DIR)
