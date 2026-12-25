// The record of a web chat's conversations and visitors, on disk.
import { expect, test } from 'bun:test'
import { readFileSync, writeFileSync } from 'fs'
import { join } from 'path'
import { conversationsOf } from '../../infra/conversations.js'
import { STATE_DIR } from '../../infra/config.js'

test('a damaged record is kept aside, not overwritten', () => {
  const path = join(STATE_DIR, 'web-conversations.json')
  writeFileSync(path, '{half')
  expect(conversationsOf('s', 'a')).toEqual(['a'])
  expect(readFileSync(`${path}.damaged`, 'utf8')).toBe('{half')
})
