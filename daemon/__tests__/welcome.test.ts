import { expect, test } from 'bun:test'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { greetOperator } from '../../app/welcome.js'
import { WELCOME_PENDING_FILE } from '../../shared/welcome.js'

test('the welcome goes out once, only when main is connected and the operator DM is known, whichever comes last', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hydra-welcome-'))
  try {
    const sent: string[] = []
    const send = async (t: string) => { sent.push(t) }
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
