// `hydra health`'s event loop line, as a person reads it: the stall, what the daemon did across it, when, and what held it.
import { expect, spyOn, test } from 'bun:test'
import { printResponse } from '../helpers.js'

const lineFor = (data: Record<string, unknown>): string => {
  const out: string[] = []
  const spy = spyOn(console, 'log').mockImplementation(((line: string) => { out.push(line) }) as any)
  try { printResponse({ type: 'cli-response', id: 'h', ok: true, command: 'health', data: { sessions: { total: 0, connected: 0, disconnected: 0 }, tmux: 'running', idempotency: { active: 0 }, ...data } } as any, false) } finally { spy.mockRestore() }
  return out.find(l => l.startsWith('event loop:'))!
}

test('the last stall says its length, the CPU and page-ins beside it, when, then what held it', () => {
  expect(lineFor({ loopLagMaxMs: 1_600, loopLastStall: { ms: 1_600, at: '2026-12-28T22:00:00.000Z', cpuMs: 140, pageIns: 12, cause: 'held by cli list 2050ms (tmux capture-pane 1900ms ×60)' } }))
    .toBe('event loop: worst lag 1600ms since start; last stall 1600ms (cpu 140ms, 12 page-ins) at 2026-12-28T22:00:00.000Z: held by cli list 2050ms (tmux capture-pane 1900ms ×60)')
})

test('a daemon that reports no CPU or cause still reads right', () => {
  expect(lineFor({ loopLagMaxMs: 1_600, loopLastStall: { ms: 1_600, at: '2026-12-28T22:00:00.000Z' } })).toBe('event loop: worst lag 1600ms since start; last stall 1600ms at 2026-12-28T22:00:00.000Z')
})
