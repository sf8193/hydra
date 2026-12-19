// `decisions` names its list with or without a slash, in any case; nothing else, so the router goes on.
import { expect, test } from 'bun:test'
import { decisionsAsked } from '../../app/commands/decisions.js'

test('a message asks for the decisions list only when it is the word alone', () => {
  expect(['decisions', '/DECISIONS', ' decisions  '.trim()].map(decisionsAsked)).toEqual([true, true, true])
  expect(['decision', 'my decisions', 'decisions please', 'watches', ''].map(decisionsAsked)).toEqual([false, false, false, false, false])
})
