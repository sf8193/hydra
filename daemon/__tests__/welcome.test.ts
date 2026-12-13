import { expect, test } from 'bun:test'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { greetOperator } from '../../app/welcome.js'
import { WELCOME_PENDING_FILE } from '../../shared/welcome.js'

test('the welcome goes out once after init, never for an existing install, and waits when there is no operator DM', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hydra-welcome-'))
  try {
    const sent: string[] = []
    const send = async (t: string) => { sent.push(t) }
    greetOperator(dir, 'D123', send)
    expect(sent).toEqual([])

    writeFileSync(join(dir, WELCOME_PENDING_FILE), '')
    greetOperator(dir, '', send)
    expect(sent).toEqual([])
    expect(existsSync(join(dir, WELCOME_PENDING_FILE))).toBe(true)

    greetOperator(dir, 'D123', send)
    greetOperator(dir, 'D123', send)
    expect(sent).toHaveLength(1)
    expect(sent[0]).toContain('chat_id D123')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
