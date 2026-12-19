// `hydra kill`'s argv. The flag filter was in hydra.ts's switch with no test driving it: dropping `--drop-decisions` from the name filter would
// have made `hydra kill --drop-decisions x` kill a session named `--drop-decisions`.
import { expect, test } from 'bun:test'
import { parseKillArgs } from '../kill-args.js'

test('the session is the one argument that is no flag, wherever the flags sit', () => {
  expect(parseKillArgs(['x'])).toEqual({ name: 'x', destroy: false, dropDecisions: false })
  expect(parseKillArgs(['--destroy', 'x'])).toEqual({ name: 'x', destroy: true, dropDecisions: false })
  expect(parseKillArgs(['x', '+d'])).toEqual({ name: 'x', destroy: true, dropDecisions: false })
  expect(parseKillArgs(['--drop-decisions', '--destroy', 'x'])).toEqual({ name: 'x', destroy: true, dropDecisions: true })
  expect(parseKillArgs(['x', '+destroy', '--drop-decisions'])).toEqual({ name: 'x', destroy: true, dropDecisions: true })
})

test('--drop-decisions is never taken for the session\'s name', () => {
  expect(parseKillArgs(['--drop-decisions', '--destroy'])).toEqual({ error: 'session name required' })
  expect(parseKillArgs(['--drop-decisions'])).toEqual({ error: 'session name required' })
})

test('--drop-decisions without --destroy is refused, with its reason', () => {
  expect(parseKillArgs(['--drop-decisions', 'x'])).toEqual({ error: expect.stringContaining('goes with --destroy') })
  expect(parseKillArgs(['x', '--drop-decisions'])).toEqual({ error: expect.stringContaining('goes with --destroy') })
})
