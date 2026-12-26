// Guards: hydra's instructions to a session showing in the operator's chat, or a worker's own words being cut.
import { expect, test } from 'bun:test'
import { relayed, wordsOf } from '../shared/relayed.js'

test('a relay is shown as the worker\'s words alone, and anything else as it is', () => {
  const words = 'Waiting for the brief [see notes].\n\nTo answer it: ask me.'
  expect(wordsOf(relayed('scout', 'ended its turn without send_to_thread to you', words))).toBe(words)
  expect(wordsOf('[last message from scout] hi')).toBe('[last message from scout] hi')
})
