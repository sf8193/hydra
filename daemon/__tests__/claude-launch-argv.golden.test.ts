// Golden: the Claude launch command for every non-restricted shape, byte for byte (after masking the one random UUID and
// the temp state dir). Written against the code before restricted specialists and kept green through them: an
// `restricted = false` specialist and every non-specialist session must launch exactly as they always have.
import { expect, test } from 'bun:test'
import { ClaudeEngine } from '../../engines/claude-engine.js'
import { STATE_DIR, CLAUDE_CONFIG, SOCK_PATH } from '../../infra/config.js'
import { mkdirSync, writeFileSync } from 'fs'
import { join } from 'path'
import { maskTmuxPath, withFakeTmux } from './fake-tmux.js'

const base = { sessionId: 'g-s', tmuxName: 'g-t', cwd: '/work', originalCwd: '/work', model: 'claude-opus-4-1', prompt: "it's a prompt" }

/** The shell command tmux was asked to run, with run-specific values masked. */
function launchCommand(fake: ReturnType<typeof withFakeTmux>): string {
  const call = fake.calls().find(c => c.startsWith('new-session'))
  if (!call) throw new Error('no new-session call: ' + fake.calls().join('\n'))
  return maskTmuxPath(call)
    .replaceAll(STATE_DIR, '<state>').replaceAll(CLAUDE_CONFIG, '<claude-config>').replaceAll(SOCK_PATH, '<sock>')
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, '<uuid>')
}

async function launched(extra: Record<string, unknown>): Promise<string> {
  const fake = withFakeTmux()
  const write = process.stderr.write
  process.stderr.write = (() => true) as any
  try {
    mkdirSync(join(STATE_DIR, 'mods', 'hydra'), { recursive: true })
    writeFileSync(join(STATE_DIR, 'mods', 'hydra', 'plugin.json'), '{}')
    await new ClaudeEngine({} as any).launch({ ...base, ...extra } as any)
    return launchCommand(fake)
  } finally { process.stderr.write = write; fake.restore() }
}

test('fresh, resume and fork launches are pinned byte for byte', async () => {
  expect(await launched({})).toMatchSnapshot('fresh')
  expect(await launched({ continuation: { kind: 'resume-claude', claudeSessionId: 'C-old' } })).toMatchSnapshot('resume')
  expect(await launched({ continuation: { kind: 'fork-claude', claudeSessionId: 'C-parent' } })).toMatchSnapshot('fork')
  expect(await launched({ tools: ['Read', 'Grep'], disallowedTools: ['Bash'] })).toMatchSnapshot('tools-and-disallowed')
})

// The tools that create Claude's own timers are off on every shape of a session that has waits, added to what a caller denied, and the ones that list and cancel an old cron are not.
// Only a continued conversation, which may have such a cron, is told of it (HYDRA_CONTINUED, read by bridge.ts).
test('every launch blocks the tools that create Claude\'s own timers, and only a continued one says so to the bridge', async () => {
  const resume = { continuation: { kind: 'resume-claude', claudeSessionId: 'C-old' } }
  const fork = { continuation: { kind: 'fork-claude', claudeSessionId: 'C-parent' } }
  const denied = (line: string): string[] => line.match(/--disallowedTools '([^']+)'/)![1]!.split(',')
  for (const [shape, extra, continued] of [['fresh', {}, false], ['resume', resume, true], ['fork', fork, true]] as const) {
    const line = await launched(extra)
    expect(denied(line), shape).toEqual(['CronCreate', 'ScheduleWakeup'])
    expect(line.includes('export HYDRA_CONTINUED=1'), shape).toBe(continued)
  }
  expect(denied(await launched({ disallowedTools: ['Bash', 'CronCreate'] }))).toEqual(['CronCreate', 'ScheduleWakeup', 'Bash'])
})

// Main is not launched here; a guest and a protocol's private helper are, and have no waits (spawn.ts ownTimers).
test('a session with no waits keeps Claude\'s own timers, less what a caller denied, and its bridge is told', async () => {
  const line = await launched({ ownTimers: true })
  expect(line).not.toContain('--disallowedTools'); expect(line).toContain('export HYDRA_OWN_TIMERS=1')
  expect(await launched({ ownTimers: true, disallowedTools: ['Bash'] })).toContain("--disallowedTools 'Bash'")
  expect(await launched({})).not.toContain('HYDRA_OWN_TIMERS')
})
