// What `put` adds on the host: the helpers' own behavior is pinned in confined-inbox.test.ts and quiet-send.test.ts, and `pull`'s in
// write-confinement-files.test.ts (which reaches it through the tool). This pins the batch and the refusal as data.
import { afterAll, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { basename, join } from 'path'
import { INBOX_LIMITS } from '../../config/write-confinement.js'
import { STATE_DIR } from '../../infra/config.js'
import { stagePulled } from '../../app/pulled-files.js'
import { LocalHost } from '../../infra/host/local-host.js'
import { SPILL_THRESHOLD } from '../../infra/quiet-send.js'

const root = realpathSync(mkdtempSync(join(tmpdir(), 'host-put-')))
afterAll(() => rmSync(root, { recursive: true, force: true }))
const host = new LocalHost()
const file = (name: string, text = 'x') => ({ name, data: Buffer.from(text) })

describe('put inbox_batch', () => {
  // Regression: a message whose second file the inbox refuses must not leave its first file behind for a message that says none were saved.
  test('a refused file leaves none of the batch in the inbox, and the refusal is an answer, not a throw', async () => {
    const workdir = join(root, 'work'); mkdirSync(workdir)
    const answer = await host.put({ kind: 'inbox_batch', target: { mode: 'confined', workdir, limits: { ...INBOX_LIMITS, maxFiles: 1 } }, files: [file('a.txt'), file('b.txt')] })
    expect(answer).toMatchObject({ ok: false, reason: expect.stringContaining('is full') })
    expect(readdirSync(join(workdir, '.inbox'))).toEqual([])
  })
})

describe('put text_file', () => {
  const long = 'x'.repeat(SPILL_THRESHOLD + 1)
  test('a long text is saved and the answer is the head and the path; a short one writes nothing', async () => {
    const saved = await host.put({ kind: 'text_file', text: long, from: 'cedar', to: 'atlas' })
    if (!saved.ok) throw new Error(saved.reason)
    expect(saved.path!.startsWith(join(STATE_DIR, 'messages') + '/')).toBe(true)
    expect(readFileSync(saved.path!, 'utf8')).toBe(long)
    expect(saved.text).toContain(`[full text: ${saved.path}]`)
    expect(await host.put({ kind: 'text_file', text: 'short', from: 'cedar', to: 'atlas' })).toEqual({ ok: true, text: 'short' })
  })
  // Regression: a folder that cannot be written is a refusal the caller turns into inline delivery, never a throw that stops the send.
  test('a messages folder that cannot be written is a refusal', async () => {
    const messages = join(STATE_DIR, 'messages')
    rmSync(messages, { recursive: true, force: true }); writeFileSync(messages, 'a file where the folder goes')
    try { expect(await host.put({ kind: 'text_file', text: long, from: 'cedar', to: 'atlas' })).toMatchObject({ ok: false }) } finally { rmSync(messages) }
  })
})

describe('pull confined', () => {
  // Regression: the host reads every named file into memory at once, so a count past the gateway's cap is refused before anything is read.
  test('more files than maxFiles is refused before any file is read', async () => {
    const workdir = join(root, 'pullwork'); mkdirSync(workdir)
    const files = [join(workdir, 'a'), join(workdir, 'b')]
    expect(await host.pull({ kind: 'confined', policy: { workdir, denyCommands: [], cannotRead: [], servers: [] }, files, maxFiles: 1 })).toEqual({ ok: false, reason: 'at most 1 file can be attached to one message' })
  })

  // Regression: the snapshot already prefixes `${i}-`, so staging must not add a second one (`0-0-foo.png`).
  test('a confined pull of foo.png is staged as exactly 0-foo.png', async () => {
    const workdir = join(root, 'stagework'); mkdirSync(workdir)
    writeFileSync(join(workdir, 'foo.png'), 'x')
    const pulled = await host.pull({ kind: 'confined', policy: { workdir, denyCommands: [], cannotRead: [], servers: [] }, files: [join(workdir, 'foo.png')], maxFiles: 1 })
    if (!pulled.ok) throw new Error(pulled.reason)
    const staged = stagePulled(pulled.files)
    try { expect(staged.files.map(f => basename(f))).toEqual(['0-foo.png']) } finally { staged.cleanup() }
  })
})
