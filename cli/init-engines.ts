import { existsSync } from 'fs'
import { join } from 'path'

export type EngineState = 'missing' | 'signed-in' | 'signed-out'

/** What init needs to know about the optional engines (Codex, agy); Claude has its own step because main runs on it. */
export type EngineIO = {
  log: (line: string) => void
  ask: (prompt: string) => Promise<string>
  home: string
  stateDir: string
  codexState: () => EngineState
  codexLogin: () => boolean
  /** Whether the `agy` binary is on PATH. */
  agyInstalled: () => boolean
}

/** agy's own login file, or the Gemini key hydra reads from `<state>/agy-api-key` (engines/agy-engine.ts). */
export function agySignedIn(home: string, stateDir: string): boolean {
  return existsSync(join(home, '.gemini', 'oauth_creds.json')) || existsSync(join(stateDir, 'agy-api-key'))
}

/**
 * Reuses a login that already exists and only prompts when an installed engine has none. A missing engine is skipped silently:
 * hydra runs fine on Claude alone. agy signs in through its own TUI, so init names the step instead of running it.
 */
export async function ensureEnginesSignedIn(io: EngineIO): Promise<void> {
  const codex = io.codexState()
  if (codex === 'signed-in') io.log('  ✓ Codex is signed in')
  else if (codex === 'signed-out') {
    const answer = await io.ask('Codex is installed but not signed in. Sign in now? Opens your browser. [Y/n]: ')
    if (/^n/i.test(answer.trim())) io.log('  skipped: run `codex login`')
    else io.log(io.codexLogin() ? '  ✓ Codex is signed in' : '  ! sign-in did not finish: run `codex login`')
  }
  if (!io.agyInstalled()) return
  if (agySignedIn(io.home, io.stateDir)) io.log('  ✓ agy is signed in')
  else io.log(`  ! agy is installed but not signed in: run \`agy\` once and sign in with a Google account, or put a Gemini API key in ${join(io.stateDir, 'agy-api-key')} (mode 0600)`)
}
