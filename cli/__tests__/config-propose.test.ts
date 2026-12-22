import { expect, test } from 'bun:test'
import { CONFIG_PROPOSE_USAGE, parseProposeArgs, proposedLine, voidedLine } from '../config-propose.js'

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

test('--replaces names the proposal to void; an empty one is the usage; the proposer is told it is voided', () => {
  expect(parseProposeArgs(['--why', 'x', '--replaces', 'ab12', 'new.toml'])).toEqual({ why: 'x', file: 'new.toml', replaces: 'ab12' })
  expect(parseProposeArgs(['--why', 'x', '--replaces', ' ', 'new.toml'])).toEqual({ error: CONFIG_PROPOSE_USAGE })
  expect(parseProposeArgs(['--why', 'x', 'new.toml', '--replaces'])).toEqual({ error: CONFIG_PROPOSE_USAGE })
  expect(proposedLine({ id: 'cd', replaced: 'ab' })).toEndWith('a session hears the outcome in its thread. ab is voided')
})

test('a void says what the operator\'s cards now show, and an old proposal decided meanwhile is said too', () => {
  expect(voidedLine('ab', { closed: 2, cards: 2 })).toBe("voided ab; nothing was written. The operator's card says so and has no buttons")
  expect(voidedLine('ab', { closed: 1, cards: 2 })).toBe("voided ab; nothing was written. 1 of the operator's 2 cards could not be updated and still show buttons; a click on one is refused as no longer waiting")
  expect(proposedLine({ id: 'cd', notReplaced: 'proposal ab is no longer waiting: the operator rejected it' })).toEndWith('. Nothing was voided: proposal ab is no longer waiting: the operator rejected it')
})
