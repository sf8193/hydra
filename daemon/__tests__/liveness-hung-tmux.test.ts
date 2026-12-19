// A tmux that does not answer is 'unreachable' for every engine that asks it, never 'dead': each wrapper of
// ClaudeEngine.liveness has to keep that answer, and the record with no adapter reads tmux the same way.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { AgyEngine } from '../../engines/agy-engine.js'
import { ClaudeEngine } from '../../engines/claude-engine.js'
import { OmpEngine } from '../../engines/omp-engine.js'
import { occupancyOf } from '../../sessions/occupancy.js'
import { BridgeTransport } from '../../sessions/bridge-transport.js'
import { mainAlive } from '../../sessions/main.js'
import { withFakeTmux, type FakeTmux } from './fake-tmux.js'

let tmux: FakeTmux
beforeEach(() => { tmux = withFakeTmux() })
afterEach(() => tmux.restore())

describe('a tmux that does not answer', () => {
  const info = { sessionId: 'liv-1', tmuxName: 'liv-1' } as any

  test('agy and omp report the Claude engine\'s answer: unreachable, and agy does not count as connected', () => {
    const claude = new ClaudeEngine(new BridgeTransport())
    tmux.hang()
    expect(new AgyEngine(claude).liveness(info)).toBe('unreachable')
    expect(new OmpEngine(claude).liveness(info)).toBe('unreachable')
    expect(new AgyEngine(claude).isConnected(info)).toBe(false)
  })

  test('main is not read as gone', () => {
    tmux.hang()
    expect(mainAlive()).toBe(true)
  })

  test('a record with no adapter is unreachable, not orphaned or dead', () => {
    tmux.hang()
    const record = { sessionId: 'liv-2', tmuxName: 'liv-2', createdAt: 0 }
    expect(occupancyOf(record, { connected: false }, Date.now(), [record])).toBe('unreachable')
  })
})
