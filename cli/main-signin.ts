// Main's sign-in. The CLI starts main, not the daemon, so it takes the choice every session's launch takes (infra/claude-signin.ts)
// here, at each start; preflight reports the same choice (docs/claude-token.md).

import { execFileSync } from 'child_process'
import { existsSync, rmSync } from 'fs'
import { join } from 'path'
import { homedir } from 'os'
import type { HydraConfig } from './helpers.js'
import { shq } from './helpers.js'
import { CLAUDE_OAUTH_TOKEN_VAR } from '../shared/constants.js'
import { claudeSignInSync, loginStatusIO, signInSteps } from '../infra/claude-signin.js'
import { writeExported } from '../infra/exported-file.js'
import { API_KEY_VAR, type ClaudeSignIn } from '../shared/claude-signin.js'

/**
 * The step on main's launch line that signs it in. The same choice every session's launch makes: the API key, or with a
 * fallback token set the claude.ai login while it holds, else the fallback. With neither: CLAUDE_CODE_OAUTH_TOKEN when this CLI has it. A secret
 * goes by `<state>/.byte-token` (0600), never on the command line; the launch removes the file once it has read it.
 */
export function byteAuthExport(cfg: HydraConfig): { step: string; signIn: ClaudeSignIn | null } {
  const tokenFile = join(cfg.stateDir, '.byte-token')
  rmSync(tokenFile, { force: true })
  const oauth = (token: string): string => writeExported(tokenFile, CLAUDE_OAUTH_TOKEN_VAR, token).load
  const apiKey = (key: string): string => writeExported(tokenFile, API_KEY_VAR, key).load
  const signIn = claudeSignInSync(cfg.configDir)
  if (signIn) return { step: signInSteps(signIn, { oauth, apiKey }).join(' && '), signIn }
  const token = presetToken(cfg)
  if (!token) return { step: '', signIn }
  return { step: 'value' in token ? oauth(token.value) : `export ${CLAUDE_OAUTH_TOKEN_VAR}="$(cat ${shq(token.file)})"`, signIn }
}

/** With no fallback token set, the token main's launch is handed: CLAUDE_CODE_OAUTH_TOKEN when this CLI has it, else on Slack the angellist file's. */
function presetToken(cfg: Pick<HydraConfig, 'platform'>): { value: string } | { file: string } | null {
  const value = process.env[CLAUDE_OAUTH_TOKEN_VAR]
  if (value) return { value }
  const file = join(homedir(), '.angellist-claude-token')
  return cfg.platform === 'slack' && existsSync(file) ? { file } : null
}

/** Whether main is signed in once its launch runs; 'unknown' when it takes the login and the login's status could not be read. */
export type MainSignInVerdict = 'signed-in' | 'not-signed-in' | 'unknown'

/**
 * Preflight's verdict on what main's launch (startByte, which takes its token step from byteAuthExport) will do: signed in when it
 * is handed a secret (the API key, the fallback, or a preset token) or its config dir's login holds. With HYDRA_AUTH=keychain, startByte first copies
 * the keychain's login into the config dir; this checks only that the keychain entry exists, not that it parses.
 */
export function mainSignInVerdict(cfg: Pick<HydraConfig, 'platform' | 'configDir' | 'byteAuth'>, signIn: ClaudeSignIn | null, readStatus = loginStatusIO.readSync): MainSignInVerdict {
  // On the login, the choice already read the status: a login with an end time holds; with none, the status was unreadable.
  if (signIn) return signIn.via !== 'login' || signIn.until ? 'signed-in' : 'unknown'
  if (presetToken(cfg)) return 'signed-in'
  const status = readStatus(cfg.configDir)
  if (status?.loggedIn) return 'signed-in'
  if (cfg.byteAuth === 'keychain' && process.platform === 'darwin') {
    try { execFileSync('security', ['find-generic-password', '-s', 'Claude Code-credentials'], { stdio: 'pipe' }); return 'signed-in' } catch {}
  }
  return status ? 'not-signed-in' : 'unknown'
}

const SIGN_IN_WARN_MS = 3 * 86_400_000

/** Preflight's lines on the sign-in a launch now takes, and what that costs. None when neither an API key nor a fallback is set. */
export function signInReport(signIn: ClaudeSignIn | null, now: number, explicitToken: boolean, configDir: string): Array<['ok' | 'wrn', string]> {
  if (!signIn) return []
  const signInAgain = `sign in again (CLAUDE_CONFIG_DIR=${shq(configDir)} claude, then /login)`
  const lines: Array<['ok' | 'wrn', string]> = []
  if (signIn.via === 'api-key') {
    lines.push(['ok', `Claude sign-in: ${API_KEY_VAR}, which Claude takes ahead of the claude.ai login and the fallback token`])
  } else if (signIn.via === 'login' && !signIn.until) {
    lines.push(['wrn', `Claude sign-in: the claude.ai login, but its status could not be read (claude auth status). Launches take the login; a session it stops is moved to the fallback`])
  } else if (signIn.via === 'login') {
    lines.push(['ok', `Claude sign-in: the claude.ai login, until ${signIn.until}; the fallback token is set for when it ends`])
    if (Date.parse(signIn.until!) - now < SIGN_IN_WARN_MS) lines.push(['wrn', `the claude.ai login ends ${signIn.until}: sessions launched after that take the fallback token, with no claude.ai connectors or Remote Control. ${signInAgain[0].toUpperCase()}${signInAgain.slice(1)} to keep them`])
  } else {
    lines.push(['wrn', `Claude sign-in: the fallback token (${signIn.why}). Sessions have no claude.ai connectors or Remote Control until you ${signInAgain}`])
  }
  if (explicitToken) lines.push(['wrn', `${CLAUDE_OAUTH_TOKEN_VAR} is set as well: launches ignore it, with ${signIn.via === 'api-key' ? API_KEY_VAR : 'the fallback token'} set. Remove it`])
  return lines
}
