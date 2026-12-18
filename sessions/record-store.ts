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
  return {
    async load(kind) {
      try {
        return JSON.parse(readFileSync(file(kind), 'utf8'))
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined
        throw err
      }
    },
    save(kind, records) {
      atomicWriteFileSync(file(kind), JSON.stringify(records, null, 2) + '\n')
    },
    async flush() {},
  }
}

export const recordStore = fileRecordStore(STATE_DIR)

export function refuseSaveBeforeLoad(kind: RecordKind): void {
  process.stderr.write(`hydra: not saving ${kind}: they are not loaded yet, so this save would overwrite them\n`)
}
