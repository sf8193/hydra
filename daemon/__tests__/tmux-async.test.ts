// tmuxAsync on the real execFile path (a tmux on PATH), which the seam-driven specs never reach: its kill and exit status
// must read as tmuxSync's do, or a hung tmux never starts the hold and an answer never ends it.
import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { _setTmuxForTesting, tmuxAsync, TMUX_HOLD_MS } from '../../infra/tmux.js'

let dir: string
let now: number
let logged: string[]
const savedPath = process.env.PATH
const stderr = spyOn(process.stderr, 'write')
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'hydra-asynctmux-'))
  writeFileSync(join(dir, 'tmux'), '#!/bin/sh\ncase "$1" in hang) exec sleep 5;; fail) exit 1;; *) echo ok;; esac\n')
  chmodSync(join(dir, 'tmux'), 0o755)
  process.env.PATH = `${dir}:${savedPath}`
  now = 1_000_000; logged = []
  stderr.mockImplementation(((t: string) => { logged.push(String(t)); return true }) as any)
  _setTmuxForTesting({ now: () => now })
})
afterEach(() => { process.env.PATH = savedPath; stderr.mockReset(); _setTmuxForTesting(); rmSync(dir, { recursive: true, force: true }) })

test('a read killed at its timeout starts the hold: the next read is refused', async () => {
  await expect(tmuxAsync(['hang'], 200)).rejects.toMatchObject({ code: 'ETIMEDOUT' })
  await expect(tmuxAsync(['ok'], 200)).rejects.toThrow('not asked')
})

test('a read that exits with a status after a hang is an answer: the hang ends', async () => {
  await expect(tmuxAsync(['hang'], 200)).rejects.toMatchObject({ code: 'ETIMEDOUT' })
  now += TMUX_HOLD_MS
  await expect(tmuxAsync(['fail'], 200)).rejects.toMatchObject({ status: 1 })
  expect(logged.join('')).toContain('tmux is answering again')
})
