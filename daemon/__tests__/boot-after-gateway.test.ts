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
    restoreHeld: () => { order.push('held') },
    log: line => { order.push(`log: ${line.trim()}`) },
    ...over,
  }
  return { order, deps, finishRecovery }
}

test('Slack connects before boot recovery finishes, and the answers held at the last stop go out only after it', async () => {
  const { order, deps, finishRecovery } = steps()
  const done = afterGatewayUp(deps)
  await new Promise(r => setTimeout(r, 5))
  // Recovery is still running (4 Dec: about 3 minutes for 43 sessions), and Slack is already up.
  expect(order).toEqual(['slack', 'backfills', 'recover started'])
  finishRecovery()
  await done
  expect(order).toEqual(['slack', 'backfills', 'recover started', 'recover done', 'held'])
})

test('a Slack connector that fails to start is logged and blocks nothing; a recovery that fails is logged and the held answers still go', async () => {
  const { order, deps, finishRecovery } = steps({
    startSlack: async () => { throw new Error('no tokens') },
    recover: async () => { throw new Error('tmux gone') },
  })
  finishRecovery()
  await afterGatewayUp(deps)
  expect(order).toContain('log: daemon: slack connector failed to start: no tokens')
  expect(order).toContain('log: daemon: auto-recovery failed: tmux gone')
  expect(order.at(-1)).toBe('held')
})
