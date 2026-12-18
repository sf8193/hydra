// `hydra list` marks a session ● unless it is disconnected: its status is the Home status (working, idle, needs_you, ...), not "connected".
import { expect, spyOn, test } from 'bun:test'
import { printResponse } from '../helpers.js'

test('every status but disconnected is drawn ●; disconnected ○', () => {
  const log = spyOn(console, 'log').mockImplementation(() => {})
  try {
    const items = ['working', 'idle', 'needs_you', 'login_required', 'disconnected'].map(status => ({ name: status, status, description: '', running_for: '1m' }))
    printResponse({ ok: true, command: 'list', data: items } as never, false)
    expect(log.mock.calls.map(c => String(c[0])[0])).toEqual(['●', '●', '●', '●', '○'])
  } finally { log.mockRestore() }
})
