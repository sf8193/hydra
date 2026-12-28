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
    startDecisions: () => { order.push('expiry') },
    startWaits: () => { order.push('waits') },
    releaseBootBackfill: () => { order.push('boot-fill') },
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
  expect(order).toEqual(['held', 'runs', 'slack', 'backfills', 'recover started', 'recover done', 'expiry', 'waits', 'boot-fill'])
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

// Guards: an expiry tells the thread's session only if one is in the thread, so one that ran out while the daemon was down, in a thread
// recovery revives, was closed silently and the session never applied its default.
test('the decision expiry sweeps after recovery has revived the sessions, and still when recovery fails', async () => {
  const ok = steps()
  ok.finishRecovery()
  await afterGatewayUp(ok.deps)
  expect(ok.order.indexOf('expiry')).toBeGreaterThan(ok.order.indexOf('recover done'))
  const failed = steps({ recover: async () => { throw new Error('tmux gone') } })
  failed.finishRecovery()
  await afterGatewayUp(failed.deps)
  expect(failed.order.slice(-3)).toEqual(['expiry', 'waits', 'boot-fill'])
  const threw = steps({ backfills: async () => { throw new Error('platform down') } })
  await afterGatewayUp(threw.deps).catch(() => {})
  expect(threw.order.slice(-3)).toEqual(['expiry', 'waits', 'boot-fill'])
})

// Guards: a message fetched again after the daemon's downtime goes to the session in its thread; before recovery that session is not there, and main takes it.
test('the boot fill is released after recovery has revived the sessions, and still when recovery or a backfill fails', async () => {
  const ok = steps()
  ok.finishRecovery()
  await afterGatewayUp(ok.deps)
  expect(ok.order.indexOf('boot-fill')).toBeGreaterThan(ok.order.indexOf('recover done'))
  const failed = steps({ recover: async () => { throw new Error('tmux gone') } })
  failed.finishRecovery()
  await afterGatewayUp(failed.deps)
  expect(failed.order).toContain('boot-fill')
  const broken = steps({ backfills: async () => { throw new Error('bad backfill') } })
  broken.finishRecovery()
  await expect(afterGatewayUp(broken.deps)).rejects.toThrow('bad backfill')
  expect(broken.order).toContain('boot-fill')
})

test('the decision expiry sweep starts even when a backfill throws', async () => {
  const { order, deps, finishRecovery } = steps({ backfills: async () => { throw new Error('bad backfill') } })
  finishRecovery()
  await expect(afterGatewayUp(deps)).rejects.toThrow('bad backfill')
  expect(order).toContain('expiry')
})
