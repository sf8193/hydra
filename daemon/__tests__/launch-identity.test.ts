// LaunchResult.identity omits ids the launch did not assign (peer c2-3 #5).
import { expect, test } from 'bun:test'
import { ClaudeEngine } from '../../engines/claude-engine.js'
import { withFakeTmux } from './fake-tmux.js'
import { LOCAL_HOST } from '../../shared/host-protocol.js'

const input = { sessionId: 'li-s', tmuxName: 'li-t', host: LOCAL_HOST, cwd: '/tmp', originalCwd: '/tmp', model: 'claude-opus-4-1', prompt: 'hi' }

test('Claude: a fresh launch assigns claudeSessionId; a resume keeps its id, a fork learns none and omits the key', async () => {
  const fake = withFakeTmux()
  const write = process.stderr.write
  process.stderr.write = (() => true) as any
  try {
    const claude = new ClaudeEngine({} as any)
    const fresh = await claude.launch(input)
    expect(fresh.identity.claudeSessionId).toMatch(/^[0-9a-f-]{36}$/)
    // Guards: a resumed session recorded with no conversation until its bridge registers, so its chat reads empty.
    expect((await claude.launch({ ...input, continuation: { kind: 'resume-claude', claudeSessionId: 'C-old' } })).identity).toEqual({ claudeSessionId: 'C-old' })
    const fork = await claude.launch({ ...input, continuation: { kind: 'fork-claude', claudeSessionId: 'C-parent' } })
    expect('claudeSessionId' in fork.identity).toBe(false)
  } finally { process.stderr.write = write; fake.restore() }
})
