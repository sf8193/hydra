import { afterEach, expect, test } from 'bun:test'
import { chmodSync, existsSync, lstatSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { natsDir } from '../../shared/nats-config.js'
import { natsFilesRefusal, writeNatsFiles } from '../nats-files.js'

const roots: string[] = []
const stateDir = () => { const d = mkdtempSync(join(tmpdir(), 'hydra-nats-files-')); roots.push(d); return d }
afterEach(() => { for (const d of roots.splice(0)) rmSync(d, { recursive: true, force: true }) })

test('writes the folder 0700 and each file 0600, and the check accepts them', () => {
  const dir = stateDir()
  writeNatsFiles(dir, { 'server.conf': '{}', 'daemon.nk': 'SU...' })
  expect(lstatSync(natsDir(dir)).mode & 0o777).toBe(0o700)
  for (const f of ['server.conf', 'daemon.nk']) expect(lstatSync(join(natsDir(dir), f)).mode & 0o777).toBe(0o600)
  expect(natsFilesRefusal(dir, ['server.conf', 'daemon.nk'])).toBeUndefined()
})

test('narrows a folder that was already open', () => {
  const dir = stateDir()
  writeNatsFiles(dir, {})
  chmodSync(natsDir(dir), 0o755)
  writeNatsFiles(dir, { 'server.conf': '{}' })
  expect(lstatSync(natsDir(dir)).mode & 0o777).toBe(0o700)
})

test('refuses a creds file any group or other bit opens, naming it and its mode', () => {
  for (const mode of [0o644, 0o640, 0o604, 0o620, 0o602, 0o610]) {
    const dir = stateDir()
    writeNatsFiles(dir, { 'daemon.nk': 'SU...' })
    chmodSync(join(natsDir(dir), 'daemon.nk'), mode)
    expect(natsFilesRefusal(dir, ['daemon.nk'])).toBe(`${join(natsDir(dir), 'daemon.nk')} is mode ${mode.toString(8)}; it holds secrets, so make it 600`)
  }
})

test('refuses an open folder, a missing file, a missing folder and a symlink', () => {
  const dir = stateDir()
  expect(natsFilesRefusal(dir, [])).toBe(`${natsDir(dir)} is missing`)
  writeNatsFiles(dir, { 'server.conf': '{}' })
  expect(natsFilesRefusal(dir, ['daemon.nk'])).toBe(`${join(natsDir(dir), 'daemon.nk')} is missing`)
  const elsewhere = join(dir, 'elsewhere.nk')
  writeFileSync(elsewhere, 'SU...', { mode: 0o600 })
  symlinkSync(elsewhere, join(natsDir(dir), 'daemon.nk'))
  expect(natsFilesRefusal(dir, ['daemon.nk'])).toBe(`${join(natsDir(dir), 'daemon.nk')} is not a plain file`)
  for (const mode of [0o750, 0o730, 0o701]) {
    chmodSync(natsDir(dir), mode)
    expect(natsFilesRefusal(dir, ['server.conf'])).toBe(`${natsDir(dir)} is mode ${mode.toString(8)}; it holds secrets, so make it 700`)
  }
})

test('refuses a nats folder that is a file or a symlink', () => {
  const dir = stateDir()
  writeFileSync(natsDir(dir), '', { mode: 0o600 })
  expect(natsFilesRefusal(dir, [])).toBe(`${natsDir(dir)} is not a plain folder`)
  const real = stateDir()
  writeNatsFiles(real, {})
  const linked = stateDir()
  symlinkSync(natsDir(real), natsDir(linked))
  expect(natsFilesRefusal(linked, [])).toBe(`${natsDir(linked)} is not a plain folder`)
})

test('the writer refuses a symlinked nats folder and a name that leaves it, writing nothing', () => {
  const elsewhere = stateDir()
  chmodSync(elsewhere, 0o755)
  const dir = stateDir()
  symlinkSync(elsewhere, natsDir(dir))
  expect(() => writeNatsFiles(dir, { 'server.conf': '{}' })).toThrow('is not a plain folder')
  expect(lstatSync(elsewhere).mode & 0o777).toBe(0o755)
  expect(existsSync(join(elsewhere, 'server.conf'))).toBe(false)
  const clean = stateDir()
  for (const name of ['../x.conf', 'a/b', '..', '.', ''])
    expect(() => writeNatsFiles(clean, { [name]: '{}' })).toThrow('is not a plain file name')
  expect(existsSync(natsDir(clean))).toBe(false)
})

test('refuses files another user owns', () => {
  const dir = stateDir()
  writeNatsFiles(dir, { 'server.conf': '{}' })
  const getuid = process.getuid
  process.getuid = () => getuid!() + 1
  try {
    expect(natsFilesRefusal(dir, ['server.conf'])).toBe(`${natsDir(dir)} belongs to another user`)
  } finally { process.getuid = getuid }
})
