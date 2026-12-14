import { existsSync } from 'fs'
import { join } from 'path'
import { AGY_API_KEY_NAME, AGY_LOGIN_FILE } from '../shared/constants.js'

export type EngineState = 'missing' | 'signed-in' | 'signed-out'

/** What init needs to know about the optional engines (Codex, agy) and GitHub's `gh`; Claude has its own step because main runs on it. */
export type EngineIO = {
  log: (line: string) => void
  /** A closed input answers `n` here: the engines are optional, so init skips them and goes on. A Ctrl-C still throws, so init stops. */
  ask: (prompt: string) => Promise<string>
  home: string
  stateDir: string
  codexState: () => EngineState
  codexLogin: () => boolean
  /** `gh auth status`: PR watching reads its token from `gh auth token`, so without a login no PR is watched. */
  ghState: () => EngineState
  ghLogin: () => boolean
  /** Whether the `agy` binary is on PATH. */
  agyInstalled: () => boolean
}

/** Whether a login file or Gemini key exists; an expired login still counts, so the log says "found". */
export function agySignedIn(home: string, stateDir: string): boolean {
  return existsSync(join(home, AGY_LOGIN_FILE)) || existsSync(join(stateDir, AGY_API_KEY_NAME))
}

/**
 * Reuses a login that already exists and only prompts when an installed engine or `gh` has none. A missing one is skipped silently:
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
  const gh = io.ghState()
  if (gh === 'signed-in') io.log('  ✓ GitHub (gh) is signed in')
  else if (gh === 'signed-out') {
    const answer = await io.ask('gh is installed but not signed in, so hydra cannot watch pull requests. Sign in now? Opens your browser. [Y/n]: ')
    if (/^n/i.test(answer.trim())) io.log('  skipped: run `gh auth login`')
    else io.log(io.ghLogin() ? '  ✓ GitHub (gh) is signed in' : '  ! sign-in did not finish: run `gh auth login`')
  }
  if (!io.agyInstalled()) return
  if (agySignedIn(io.home, io.stateDir)) io.log('  ✓ agy login found')
  else io.log(`  ! agy is installed but has no login: run \`agy\` once and sign in with a Google account, or put a Gemini API key in ${join(io.stateDir, AGY_API_KEY_NAME)} (mode 0600)`)
}
