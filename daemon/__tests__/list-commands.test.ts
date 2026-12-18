// `watches` and `decisions` each name their list, with or without a slash, in any case; nothing else, so the router goes on.
import { expect, test } from 'bun:test'
import { listAsked } from '../../app/commands/lists.js'

test('a message asks for a list only when it is the list\'s name alone', () => {
  expect(['watches', '/watches', 'Watches  ', 'decisions', '/DECISIONS'].map(listAsked)).toEqual(['watches', 'watches', 'watches', 'decisions', 'decisions'])
  expect(['watch', 'watches please', 'my decisions', '/decision', 'list', ''].map(listAsked)).toEqual([undefined, undefined, undefined, undefined, undefined, undefined])
})
