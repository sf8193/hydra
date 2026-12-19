import { expect, test } from 'bun:test'
import { printResponse } from '../helpers.js'

const health = (extra: object) => ({
  type: 'cli', command: 'health', id: 'x', ok: true,
  data: { sessions: { total: 1, connected: 1, disconnected: 0 }, tmux: 'ok', idempotency: { active: 0 }, ...extra },
}) as any

function printed(data: object): string[] {
  const lines: string[] = []
  const real = console.log
  console.log = (...a: unknown[]) => { lines.push(a.join(' ')) }
  try { printResponse(health(data), false) } finally { console.log = real }
  return lines
}

test('`hydra health` prints one line per server with a gap, and nothing for a server without', () => {
  const lines = printed({ permissionGaps: [{ server: 'Old server', missing: ['Add Reactions', 'Pin Messages'] }, { server: 'Other', missing: ['Attach Files'] }] })
  expect(lines.filter(l => l.includes('missing'))).toEqual(["Old server: missing Add Reactions, Pin Messages (the bot's role; a channel may grant it)", "Other: missing Attach Files (the bot's role; a channel may grant it)"])
})

test('no gaps, no line', () => {
  expect(printed({}).some(l => l.includes('missing'))).toBe(false)
  expect(printed({ permissionGaps: [] }).some(l => l.includes('missing'))).toBe(false)
})
