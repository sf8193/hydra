import { expect, test } from 'bun:test'
import { afterGatewayUp, type AfterGatewayDeps } from '../../app/boot-after-gateway.js'

/** Each step logs itself; recovery and the backfills finish only when the test says so. */
function steps(over: Partial<AfterGatewayDeps> = {}) {
  const order: string[] = []
  let finishRecovery!: () => void
  const recovered = new Promise<void>(r => { finishRecovery = r })
  const deps: AfterGatewayDeps = {
    startSlack: async () => { order.push('slack') },
    backfills: async () => { order.push('backfills') },
    recover: async () => { order.push('recover started'); await recovered; order.push('recover done') },
    resumeRuns: async () => { order.push('runs') },
    drainRestored: () => { order.push('held') },
    log: line => { order.push(`log: ${line.trim()}`) },
    ...over,
  }
  return { order, deps, finishRecovery }
}

// The held answers come first: a message Slack or Discord holds rewrites the file from memory, so it must already hold the old ones.
test('the answers held at the last stop are read back before Slack connects, and Slack connects before boot recovery finishes', async () => {
  const { order, deps, finishRecovery } = steps()
  const done = afterGatewayUp(deps)
  await new Promise(r => setTimeout(r, 5))
  // Recovery is still running, and Slack is already up.
  expect(order).toEqual(['held', 'runs', 'slack', 'backfills', 'recover started'])
  finishRecovery()
  await done
  expect(order).toEqual(['held', 'runs', 'slack', 'backfills', 'recover started', 'recover done'])
})

test('a run that cannot be taken up is logged and blocks nothing', async () => {
  const { order, deps, finishRecovery } = steps({ resumeRuns: async () => { throw new Error('bad file') } })
  finishRecovery()
  await afterGatewayUp(deps)
  await new Promise(r => setTimeout(r, 5))
  expect(order).toContain('log: daemon: resuming runs failed: bad file')
  expect(order).toContain('recover done')
})

test('a Slack connector that fails to start is logged and blocks nothing; a recovery that fails is logged', async () => {
  const { order, deps, finishRecovery } = steps({
    startSlack: async () => { throw new Error('no tokens') },
    recover: async () => { throw new Error('tmux gone') },
  })
  finishRecovery()
  await afterGatewayUp(deps)
  expect(order).toContain('log: daemon: slack connector failed to start: no tokens')
  expect(order).toContain('log: daemon: auto-recovery failed: tmux gone')
  expect(order[0]).toBe('held')
})
