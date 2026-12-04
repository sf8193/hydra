import { expect, test } from 'bun:test'
import { CONFIG_PROPOSE_USAGE, parseProposeArgs } from '../config-propose.js'

test('propose takes --why and one file, or - for stdin; anything else is the usage', () => {
  expect(parseProposeArgs(['--why', 'let the guest in', 'new.toml'])).toEqual({ why: 'let the guest in', file: 'new.toml' })
  expect(parseProposeArgs(['-', '--why', 'x'])).toEqual({ why: 'x', file: '-' })
  for (const bad of [['new.toml'], ['--why', '', 'new.toml'], ['--why', 'x'], ['--why', 'x', 'a', 'b'], ['--why', 'x', '--dry-run'], ['new.toml', '--why']]) {
    expect(parseProposeArgs(bad)).toEqual({ error: CONFIG_PROPOSE_USAGE })
  }
})
