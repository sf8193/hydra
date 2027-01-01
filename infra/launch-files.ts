// The spawn prompt, handed to a session's pane by file. A prompt on the pane's command line is matched by any `pkill -f` or
// `pgrep -f` that names a word of it, and so can end a live session. The command holds a file path instead; the pane's shell
// reads the file (`load`) into a shell variable and the engine's launch command uses the variable (`ref`).
//
// <state>/spawn-prompts/<session name>-<session id>.prompt, mode 0600 in a 0700 folder. Written by a launch, before the pane
// exists; removed when the session ends, by kill or by death (removeLaunchFiles), or when the launch fails. The next launch of
// the same name removes the earlier file. A relaunch writes its own, from the prompt the daemon builds for it: nothing reads an
// old file again, so a respawn after a crash needs none (a Claude resume takes no prompt at all).

import { chmodSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import { STATE_DIR, STATE_WRITABLE } from './state-dir.js'
import { removeRestrictedFiles } from './restricted-files.js'
import { SESSION_TOKEN_VAR } from '../shared/caller.js'
import { API_KEY_VAR } from '../shared/claude-signin.js'
import { CLAUDE_OAUTH_TOKEN_VAR, UUID } from '../shared/constants.js'
import { isSafeFilePart } from '../shared/host-wire.js'
import { shq, writeExported } from './exported-file.js'

export { shq }
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
function assertSafeFileKey(tmuxName: string, sessionId: string): void {
  if (!isSafeFilePart(tmuxName)) throw new Error(`unsafe tmuxName for launch file: ${JSON.stringify(tmuxName)}`)
  if (!isSafeFilePart(sessionId)) throw new Error(`unsafe sessionId for launch file: ${JSON.stringify(sessionId)}`)
}

export const spawnPromptDir = (stateDir: string = STATE_DIR) => join(stateDir, 'spawn-prompts')
const pathOf = (tmuxName: string, sessionId: string, stateDir: string = STATE_DIR) => {
  assertSafeFileKey(tmuxName, sessionId)
  return join(spawnPromptDir(stateDir), `${tmuxName}-${sessionId}.prompt`)
}

const VAR = '_hydra_prompt'

export type SpawnPromptFile = {
  path: string
  /** A step in the pane's `&&` chain: puts the file's exact bytes in a shell variable. Fails the chain when the file cannot be read. */
  load: string
  /** The variable, quoted: the prompt as one word. */
  ref: string
}

/**
 * Writes the prompt to its file (earlier files of this exact session name removed first) and gives the shell text that reads it.
 * `$(...; printf x)` and the strip after it keep trailing newlines, which `$(...)` alone would drop; `&&` inside the substitution
 * makes an unreadable file fail the chain, where `;` would leave an empty prompt.
 */
export function writeSpawnPrompt(tmuxName: string, sessionId: string, text: string, stateDir: string = STATE_DIR): SpawnPromptFile {
  // A shell variable cannot hold NUL, so `a\0b` would reach the session as `ab`. A command line could not carry it either (exec refuses): fail the same way, loudly.
  if (text.includes('\0')) throw new Error(`the spawn prompt for ${tmuxName} holds a NUL byte, which a session's prompt cannot carry`)
  const dir = spawnPromptDir(stateDir)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  chmodSync(dir, 0o700)   // mkdir's mode applies to a new folder only
  const earlier = new RegExp(`^${escapeRe(tmuxName)}-${UUID}\\.prompt$`)
  for (const f of readdirSync(dir)) if (earlier.test(f) && f !== `${tmuxName}-${sessionId}.prompt`) rmSync(join(dir, f), { force: true })
  const path = pathOf(tmuxName, sessionId, stateDir)
  writeFileSync(path, text, { mode: 0o600 })
  chmodSync(path, 0o600)   // the mode above is masked by the umask on create only
  return { path, load: `${VAR}=$(cat ${shq(path)} && printf x) && ${VAR}=\${${VAR}%x}`, ref: `"$${VAR}"` }
}

/** Removes one session's prompt file. Quiet when there is none. A process that does not own the state dir removes nothing. */
export function removeSpawnPrompt(session: { tmuxName: string; sessionId: string }, writable: boolean = STATE_WRITABLE, stateDir: string = STATE_DIR): void {
  if (!writable) return
  rmSync(pathOf(session.tmuxName, session.sessionId, stateDir), { force: true })
}

// The session's token (cli-caller.ts), handed to its pane the same way, so it is on no command line: <state>/session-tokens/<session name>-<session
// id>.token, mode 0600 in a 0700 folder. The pane's shell exports it and removes the file before the engine starts, so it outlives a launch only
// when the launch fails before the pane reads it (removeLaunchFiles). A Claude launch's sign-in secret (the fallback token or the API key) goes
// beside it, as <session name>-<session id>.claude-oauth or .anthropic-key, by the same step.
const SECRET_EXTS = ['token', 'claude-oauth', 'anthropic-key'] as const
type SecretExt = typeof SECRET_EXTS[number]
export const sessionTokenDir = (stateDir: string = STATE_DIR) => join(stateDir, 'session-tokens')
const secretPathOf = (tmuxName: string, sessionId: string, ext: SecretExt, stateDir: string = STATE_DIR) => {
  assertSafeFileKey(tmuxName, sessionId)
  return join(sessionTokenDir(stateDir), `${tmuxName}-${sessionId}.${ext}`)
}
/** Writes one secret of a launch to its 0600 file in the 0700 folder, with the step that exports it as `varName` and removes the file. */
function writeLaunchSecret(ext: SecretExt, varName: string, tmuxName: string, sessionId: string, value: string, stateDir: string): { path: string; load: string } {
  const path = secretPathOf(tmuxName, sessionId, ext, stateDir)
  const dir = sessionTokenDir(stateDir)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  chmodSync(dir, 0o700)   // mkdir's mode applies to a new folder only
  return writeExported(path, varName, value)
}

/** The session's token, exported as HYDRA_SESSION_TOKEN. */
export const writeSessionToken = (tmuxName: string, sessionId: string, token: string, stateDir: string = STATE_DIR) =>
  writeLaunchSecret('token', SESSION_TOKEN_VAR, tmuxName, sessionId, token, stateDir)

/** The fallback Claude sign-in token, exported as CLAUDE_CODE_OAUTH_TOKEN. */
export const writeClaudeOAuthToken = (tmuxName: string, sessionId: string, token: string, stateDir: string = STATE_DIR) =>
  writeLaunchSecret('claude-oauth', CLAUDE_OAUTH_TOKEN_VAR, tmuxName, sessionId, token, stateDir)

/** This machine's Anthropic API key, exported as ANTHROPIC_API_KEY. */
export const writeAnthropicApiKey = (tmuxName: string, sessionId: string, apiKey: string, stateDir: string = STATE_DIR) =>
  writeLaunchSecret('anthropic-key', API_KEY_VAR, tmuxName, sessionId, apiKey, stateDir)

/** Where a launch's sign-in secrets go (infra/claude-signin.ts signInSteps). */
export const signInStage = (tmuxName: string, sessionId: string, stateDir: string = STATE_DIR) => ({
  oauth: (token: string) => writeClaudeOAuthToken(tmuxName, sessionId, token, stateDir).load,
  apiKey: (key: string) => writeAnthropicApiKey(tmuxName, sessionId, key, stateDir).load,
})

/** Removes one session's token files (its own, the Claude sign-in token's, and the API key file). Quiet when there are none. A process that does not own the state dir removes nothing. */
export function removeTokenFiles(session: { tmuxName: string; sessionId: string }, writable: boolean = STATE_WRITABLE, stateDir: string = STATE_DIR): void {
  if (!writable) return
  for (const ext of SECRET_EXTS) rmSync(secretPathOf(session.tmuxName, session.sessionId, ext, stateDir), { force: true })
}

/** Everything a launch wrote for one session (its restricted config when in STATE_DIR, its prompt file, its token file): the one call for a session's end. */
export function removeLaunchFiles(session: { tmuxName: string; sessionId: string }, writable: boolean = STATE_WRITABLE, stateDir: string = STATE_DIR): void {
  if (stateDir === STATE_DIR) removeRestrictedFiles(session, writable)
  removeSpawnPrompt(session, writable, stateDir)
  removeTokenFiles(session, writable, stateDir)
}
