import { readFileSync } from 'fs'
import { join } from 'path'
import { STATE_DIR } from '../infra/config.js'
import { atomicWriteFileSync } from '../infra/util.js'

export type RecordKind = 'sessions' | 'threads'

export interface RecordStore {
  load(kind: RecordKind): Promise<unknown[] | undefined>
  save(kind: RecordKind, records: readonly object[]): void
  flush(): Promise<void>
  where(kind: RecordKind): string
}

export function fileRecordStore(dir: string): RecordStore {
  const file = (kind: RecordKind) => join(dir, `${kind}.json`)
  return {
    async load(kind) {
      let text: string
      try {
        text = readFileSync(file(kind), 'utf8')
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined
        throw err
      }
      const records: unknown = JSON.parse(text)
      if (!Array.isArray(records)) throw new Error(`it holds ${JSON.stringify(records).slice(0, 40)}, not a list of ${kind}`)
      return records
    },
    save(kind, records) {
      atomicWriteFileSync(file(kind), JSON.stringify(records, null, 2) + '\n')
    },
    async flush() {},
    where: file,
  }
}

export const recordStore = fileRecordStore(STATE_DIR)

export class SaveGate {
  private state: 'before load' | 'loaded' | { unreadable: string } = 'before load'

  constructor(private readonly kind: RecordKind, private readonly where: string) {}

  loaded(): void {
    this.state = 'loaded'
  }

  unreadable(err: unknown): void {
    this.state = { unreadable: err instanceof Error ? err.message : String(err) }
    process.stderr.write(`daemon: ${this.notice}\n`)
  }

  allowsSave(): boolean {
    if (this.state === 'before load') process.stderr.write(`daemon: not saving ${this.kind}: they are not loaded yet, so this save would overwrite them\n`)
    return this.state === 'loaded'
  }

  get notice(): string | undefined {
    if (typeof this.state !== 'object') return undefined
    const Kind = this.kind[0].toUpperCase() + this.kind.slice(1)
    return `${Kind} are not being saved. ${this.where} couldn't be loaded (${this.state.unreadable}), so hydra started without some or all of the ${this.kind} saved in it. Anything that changes from now on is lost at the next restart. Fix: repair the file and restart. Moving it aside instead restarts with none of the saved ${this.kind}.`
  }
}
