// Main's sign-in. The CLI starts main, not the daemon, so it takes the choice every session's launch takes (infra/claude-signin.ts)
// here, at each start; preflight reports the same choice (docs/claude-token.md).

import { existsSync, rmSync } from 'fs'
import { join } from 'path'
import { homedir } from 'os'
import type { HydraConfig } from './helpers.js'
import { shq } from './helpers.js'
import { CLAUDE_OAUTH_TOKEN_VAR } from '../shared/constants.js'
import { claudeSignInSync, signInSteps } from '../infra/claude-signin.js'
import { writeExported } from '../infra/exported-file.js'
import type { ClaudeSignIn } from '../shared/claude-signin.js'

/**
 * The step on main's launch line that signs it in. With a fallback token set, the same choice every session's launch makes: the
 * claude.ai login while it holds, else the fallback. Without one, as before: CLAUDE_CODE_OAUTH_TOKEN when this CLI has it. A token
 * goes by `<state>/.byte-token` (0600), never on the command line; the launch removes the file once it has read it.
 */
export function byteAuthExport(cfg: HydraConfig): { step: string; signIn: ClaudeSignIn | null } {
  const tokenFile = join(cfg.stateDir, '.byte-token')
  rmSync(tokenFile, { force: true })
  const stage = (token: string): string => writeExported(tokenFile, CLAUDE_OAUTH_TOKEN_VAR, token).load
  const signIn = claudeSignInSync(cfg.configDir)
  if (signIn) return { step: signInSteps(signIn, stage).join(' && '), signIn }
  const oauthToken = process.env[CLAUDE_OAUTH_TOKEN_VAR]
  if (oauthToken) return { step: stage(oauthToken), signIn }
  const angellistToken = join(homedir(), '.angellist-claude-token')
  if (cfg.platform === 'slack' && existsSync(angellistToken)) return { step: `export ${CLAUDE_OAUTH_TOKEN_VAR}="$(cat ${shq(angellistToken)})"`, signIn }
  return { step: '', signIn }
}

const SIGN_IN_WARN_MS = 3 * 86_400_000

/** Preflight's lines on the fallback token: which sign-in a launch now takes, and what that costs. None when no fallback is set. */
export function signInReport(signIn: ClaudeSignIn | null, now: number, explicitToken: boolean, configDir: string): Array<['ok' | 'wrn', string]> {
  if (!signIn) return []
  const signInAgain = `sign in again (CLAUDE_CONFIG_DIR=${shq(configDir)} claude, then /login)`
  const lines: Array<['ok' | 'wrn', string]> = []
  if (signIn.via === 'login' && !signIn.until) {
    lines.push(['wrn', `Claude sign-in: the claude.ai login, but its status could not be read (claude auth status). Launches take the login; a session it stops is moved to the fallback`])
  } else if (signIn.via === 'login') {
    lines.push(['ok', `Claude sign-in: the claude.ai login, until ${signIn.until}; the fallback token is set for when it ends`])
    if (Date.parse(signIn.until!) - now < SIGN_IN_WARN_MS) lines.push(['wrn', `the claude.ai login ends ${signIn.until}: sessions launched after that take the fallback token, with no claude.ai connectors or Remote Control. ${signInAgain[0].toUpperCase()}${signInAgain.slice(1)} to keep them`])
  } else {
    lines.push(['wrn', `Claude sign-in: the fallback token (${signIn.why}). Sessions have no claude.ai connectors or Remote Control until you ${signInAgain}`])
  }
  if (explicitToken) lines.push(['wrn', `${CLAUDE_OAUTH_TOKEN_VAR} is set as well: with the fallback token set, launches ignore it (they unset it on the login). Remove it`])
  return lines
}
