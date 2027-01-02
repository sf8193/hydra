import { expect, test } from 'bun:test'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { greetOperator } from '../../app/welcome.js'
import type { DeliverOutcome } from '../../app/targets.js'
import { WELCOME_PENDING_FILE } from '../../shared/welcome.js'

test('the welcome goes out once, only when main is connected and the operator DM is known, whichever comes last', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hydra-welcome-'))
  try {
    const sent: string[] = []
    const send = async (t: string): Promise<DeliverOutcome> => { sent.push(t); return { ok: true, sessionName: 'main', threadId: 'D123', revived: false, sessionId: 'main', status: 'delivered' } }
    greetOperator(dir, 'D123', true, send)
    expect(sent).toEqual([])

    writeFileSync(join(dir, WELCOME_PENDING_FILE), '')
    greetOperator(dir, '', true, send)
    greetOperator(dir, 'D123', false, send)
    expect(sent).toEqual([])
    expect(existsSync(join(dir, WELCOME_PENDING_FILE))).toBe(true)

    greetOperator(dir, 'D123', true, send)
    greetOperator(dir, 'D123', true, send)
    expect(sent).toHaveLength(1)
    expect(sent[0]).toContain('chat_id D123')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('a welcome that fails to deliver is logged with its reason', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hydra-welcome-'))
  const lines: string[] = []
  const real = process.stderr.write.bind(process.stderr)
  process.stderr.write = ((s: string) => { lines.push(String(s)); return true }) as typeof process.stderr.write
  try {
    writeFileSync(join(dir, WELCOME_PENDING_FILE), '')
    greetOperator(dir, 'D123', true, async () => ({ ok: false, failure: { kind: 'stuck', reason: 'main is stuck on a dialog' } }))
    await new Promise(r => setTimeout(r, 0))
  } finally { process.stderr.write = real; rmSync(dir, { recursive: true, force: true }) }
  expect(lines.join('')).toContain('welcome not delivered to main: main is stuck on a dialog')
})
