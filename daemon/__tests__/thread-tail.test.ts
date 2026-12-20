// The newest message a thread holds only moves forward, whatever order the reports come in, for both id shapes.
import { beforeEach, expect, test } from 'bun:test'
import { _resetTails, noteTail, tailOf } from '../../infra/thread-tail.js'
import { isMessageId, newerMessage } from '../../shared/rolling-notes.js'

beforeEach(() => _resetTails())

test('a snowflake past 2^53 and a Slack ts both compare as numbers', () => {
  expect(newerMessage('1584252982396551681', '1584252982396551680')).toBe(true)
  expect(newerMessage('1584252982396551680', '1584252982396551681')).toBe(false)
  expect(newerMessage('1700000000.000100', '1700000000.000099')).toBe(true)
  expect(newerMessage('1700000000.000099', '1700000000.000100')).toBe(false)
  expect(newerMessage('1700000000.5', '1700000000.12')).toBe(true)
  expect(newerMessage('1700000001.0', '1700000000.999999')).toBe(true)
  expect(newerMessage('9', '10')).toBe(false)
})

test('an older report, late or out of order, leaves the newest where it is', () => {
  noteTail('T', '1584252982396551681')
  noteTail('T', '1584252982396551000')
  expect(tailOf('T')).toBe('1584252982396551681')
  noteTail('T', '1584252982396551682')
  expect(tailOf('T')).toBe('1584252982396551682')
  noteTail('S', '1700000000.000100')
  noteTail('S', '1700000000.000050')
  expect(tailOf('S')).toBe('1700000000.000100')
})

test('what counts as a message id', () => {
  for (const ok of ['1584252982396551681', '1700000000.000100']) expect(isMessageId(ok)).toBe(true)
  for (const bad of ['', 'm1', '../x', '1700000000.', '.5', '12 34', 7, undefined]) expect(isMessageId(bad)).toBe(false)
})
