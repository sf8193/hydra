import { afterEach, expect, test } from 'bun:test'
import { mkdtempSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { FALLBACK_TOKEN_VAR } from '../../shared/claude-signin.js'
import { sourceFallbackToken } from '../env-files.js'

const saved = process.env[FALLBACK_TOKEN_VAR]
afterEach(() => { if (saved === undefined) delete process.env[FALLBACK_TOKEN_VAR]; else process.env[FALLBACK_TOKEN_VAR] = saved })

// Guards: the checkout's token outranking the state dir's, which main and every session would then launch with.
test("the state .env's fallback token wins over the checkout's, even after a blank line for it", () => {
  delete process.env[FALLBACK_TOKEN_VAR]
  const stateDir = mkdtempSync(join(tmpdir(), 'state-'))
  const hydraDir = mkdtempSync(join(tmpdir(), 'hydra-'))
  writeFileSync(join(stateDir, '.env'), `${FALLBACK_TOKEN_VAR}=\n${FALLBACK_TOKEN_VAR}=from-state\n`)
  writeFileSync(join(hydraDir, '.env'), `${FALLBACK_TOKEN_VAR}=from-checkout\n`)
  sourceFallbackToken(hydraDir, stateDir)
  expect(process.env[FALLBACK_TOKEN_VAR]).toBe('from-state')
})
