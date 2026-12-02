import { describe, test, expect } from 'bun:test'
import { postFlags, POST_USAGE } from '../post.js'

describe('hydra post flags', () => {
  test('all four, in any order', () => {
    expect(postFlags(['--to', 'slack:C1:1.000001', '--as', 'app:opal', '--text-file', '/t.md', '--key', 'td:BOTS-1:v1'])).toEqual({ as: 'app:opal', to: 'slack:C1:1.000001', key: 'td:BOTS-1:v1', textFile: '/t.md' })
  })
  test('a missing, repeated, unknown or valueless flag is the usage', () => {
    for (const args of [
      ['--as', 'app:opal', '--to', 'slack:C1:1.000001', '--key', 'k'],
      ['--as', 'app:opal', '--as', 'app:gemma', '--to', 'slack:C1:1.000001', '--key', 'k', '--text-file', '/t'],
      ['--as', 'app:opal', '--to', 'slack:C1:1.000001', '--key', 'k', '--text-file', '/t', '--text', 'hi'],
      ['--as', 'app:opal', '--to', 'slack:C1:1.000001', '--key', 'k', '--text-file'],
    ]) expect(postFlags(args)).toEqual({ error: POST_USAGE })
  })
})
