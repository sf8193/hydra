import { expect, test } from 'bun:test'
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { OpencodeEngine, opencodeModelRef } from '../../engines/opencode-engine.js'
import { freshOpencodeId, opencodeIdOf, recordOpencodeId } from '../../engines/opencode-session.js'
import { STATE_DIR } from '../../infra/config.js'

// The OpenCode launch command, with tmux faked (a real OpenCode run needs a model login; this runs in CI).
async function launchCommand(prompt: string, extra: object = {}, sessionId = 's1'): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), 'hydra-opencode-launch-'))
  const saved = { PATH: process.env.PATH, TMUX: process.env.TMUX }
  writeFileSync(join(dir, 'tmux'), `#!/bin/sh\nprintf '%s\\n' "$@" >> ${join(dir, 'args')}\n`)
  chmodSync(join(dir, 'tmux'), 0o755)
  process.env.PATH = `${dir}:${saved.PATH}`
  delete process.env.TMUX
  try {
    await new OpencodeEngine({} as any).launch({ sessionId, tmuxName: 'oc-t', cwd: '/tmp', originalCwd: '/tmp', model: 'claude-sonnet-5-5[1m]', prompt, ...extra })
    return existsSync(join(dir, 'args')) ? readFileSync(join(dir, 'args'), 'utf8') : ''
  } finally {
    process.env.PATH = saved.PATH
    if (saved.TMUX !== undefined) process.env.TMUX = saved.TMUX
    rmSync(dir, { recursive: true, force: true })
  }
}

test('OpenCode names a model <provider>/<id>, without [1m]', () => {
  expect(opencodeModelRef('claude-sonnet-5-5[1m]')).toBe('anthropic/claude-sonnet-5-5')
  expect(opencodeModelRef('gpt-6.1-sol')).toBe('openai/gpt-6.1-sol')
})

test('launch runs its own server on hydra\'s config folder, with the model in the config, auto-approval and no project config', async () => {
  const cmd = await launchCommand('hello')
  expect(cmd).toContain('--standalone --auto')
  expect(cmd).toContain(`export OPENCODE_CONFIG_DIR='${join(STATE_DIR, 'opencode-config')}'`)
  expect(cmd).toContain(`export OPENCODE_CONFIG_CONTENT='{"model":"anthropic/claude-sonnet-5-5"}'`)
  expect(cmd).toContain('OPENCODE_DISABLE_PROJECT_CONFIG=1')
  expect(cmd).toContain('unset HYDRA_ROLE CLAUDE_CONFIG_DIR')
  const plugin = readFileSync(join(STATE_DIR, 'opencode-config', 'plugins', 'hydra', 'server.ts'), 'utf8')
  expect(plugin).toContain(join('opencode', 'hydra-bridge.ts'))
})

test('a fresh session gets its own OpenCode id, recorded, and the plugin is told it', async () => {
  const cmd = await launchCommand('hello', {}, 's-fresh')
  expect(opencodeIdOf('s-fresh')).toBe(freshOpencodeId('s-fresh'))
  expect(cmd).toContain(`-s '${freshOpencodeId('s-fresh')}'`)
  expect(cmd).toContain(`export HYDRA_OPENCODE_SESSION='${freshOpencodeId('s-fresh')}'`)
})

test('the spawn prompt is read from its file into -p, and only when there is one', async () => {
  const cmd = await launchCommand('say hi')
  expect(cmd).toContain('-p "$_hydra_prompt"')
  expect(cmd).not.toContain('say hi')
  expect(await launchCommand('')).not.toContain(' -p ')
})

test('a resume continues the dead session\'s OpenCode session under the new hydra session', async () => {
  recordOpencodeId('dead-oc', 'ses_hydra_dead')
  const cmd = await launchCommand('hello', { continuation: { kind: 'resume-session', fromSessionId: 'dead-oc' } }, 's-resumed')
  expect(cmd).toContain("-s 'ses_hydra_dead'")
  expect(opencodeIdOf('s-resumed')).toBe('ses_hydra_dead')
})

test('a resume with no OpenCode session recorded fails before OpenCode starts, so the caller falls back to a fresh session', async () => {
  await expect(launchCommand('hello', { continuation: { kind: 'resume-session', fromSessionId: 'never-recorded' } })).rejects.toThrow('nothing to resume')
})
