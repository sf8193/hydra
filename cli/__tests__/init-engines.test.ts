import { describe, expect, test } from 'bun:test'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { ensureEnginesSignedIn, type EngineIO, type EngineState } from '../init-engines.js'

function run(over: Partial<EngineIO> & { files?: string[] }) {
  const home = mkdtempSync(join(tmpdir(), 'hydra-eng-'))
  const stateDir = join(home, 'state')
  mkdirSync(join(home, '.gemini'), { recursive: true }); mkdirSync(stateDir)
  for (const f of over.files ?? []) writeFileSync(join(home, f), '')
  const logs: string[] = []; const asked: string[] = []; const logins: number[] = []
  const io: EngineIO = {
    log: l => logs.push(l), ask: async p => { asked.push(p); return '' }, home, stateDir,
    codexState: () => 'missing' as EngineState, codexLogin: () => { logins.push(1); return true }, ghState: () => 'missing' as EngineState, ghLogin: () => { logins.push(2); return true }, agyInstalled: () => false, ...over,
  }
  return ensureEnginesSignedIn(io).then(() => { rmSync(home, { recursive: true, force: true }); return { logs: logs.join('\n'), asked, logins } })
}

describe('ensureEnginesSignedIn', () => {
  test('a missing engine is skipped and an existing login is reused without a prompt', async () => {
    expect(await run({})).toEqual({ logs: '', asked: [], logins: [] })
    const r = await run({ codexState: () => 'signed-in', agyInstalled: () => true, files: ['.gemini/oauth_creds.json'] })
    expect(r.logs).toBe('  ✓ Codex is signed in\n  ✓ agy login found')
    expect(r.asked).toEqual([])
  })

  test('an installed but signed-out Codex asks once and logs in on yes; no skips it and names the command', async () => {
    const r = await run({ codexState: () => 'signed-out' })
    expect(r.asked).toHaveLength(1); expect(r.logins).toEqual([1])
    const n = await run({ codexState: () => 'signed-out', ask: async () => 'n' })
    expect(n.logins).toEqual([]); expect(n.logs).toContain('run `codex login`')
  })

  test('a Gemini key file counts as an agy login, and a failed codex login names the command', async () => {
    expect((await run({ agyInstalled: () => true, files: ['state/agy-api-key'] })).logs).toBe('  ✓ agy login found')
    expect((await run({ codexState: () => 'signed-out', codexLogin: () => false })).logs).toContain('sign-in did not finish: run `codex login`')
  })

  test('gh: a login is reused, a signed-out gh asks once and logs in, and a missing gh is silent', async () => {
    expect((await run({ ghState: () => 'signed-in' })).logs).toBe('  ✓ GitHub (gh) is signed in')
    const r = await run({ ghState: () => 'signed-out' })
    expect(r.asked).toHaveLength(1); expect(r.logins).toEqual([2])
    expect((await run({ ghState: () => 'signed-out', ask: async () => 'n' })).logs).toContain('run `gh auth login`')
  })

  test('an installed agy with no login is named, not run', async () => {
    const r = await run({ agyInstalled: () => true })
    expect(r.logs).toContain('agy is installed but has no login')
    expect(r.asked).toEqual([])
  })
})
