import { expect, test } from 'bun:test'
import { CONFIG_PROPOSE_USAGE, parseProposeArgs, proposedLine } from '../config-propose.js'

test('propose takes --why and one file, or - for stdin; anything else is the usage', () => {
  expect(parseProposeArgs(['--why', 'let the guest in', 'new.toml'])).toEqual({ why: 'let the guest in', file: 'new.toml' })
  expect(parseProposeArgs(['-', '--why', 'x'])).toEqual({ why: 'x', file: '-' })
  for (const bad of [['new.toml'], ['--why', '', 'new.toml'], ['--why', 'x'], ['--why', 'x', 'a', 'b'], ['--why', 'x', '--dry-run'], ['new.toml', '--why']]) {
    expect(parseProposeArgs(bad)).toEqual({ error: CONFIG_PROPOSE_USAGE })
  }
})

test('the proposer is told when the diff went as an attached file', () => {
  expect(proposedLine({ id: 'ab' })).toStartWith('proposed as ab: the operator has the diff with Approve and Reject buttons; hydra.toml changes only')
  expect(proposedLine({ id: 'ab', attached: true }, '/w/rules.md')).toContain('the whole diff as an attached file (it is too long for the message) with Approve and Reject buttons; /w/rules.md changes only')
})
