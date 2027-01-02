import { expect, spyOn, test } from 'bun:test'
import { printResponse } from '../helpers.js'

// Guards: a kill or a destroy that took the thread's open asks with it, and a terminal that does not say so.
test('hydra kill prints what was withdrawn, with the thread destroyed or not', () => {
  const out: string[] = []
  const spy = spyOn(console, 'log').mockImplementation(l => { out.push(l) })
  const withdrawn_items = 'Withdrew 1 open item: Wire.'
  try { for (const data of [{ killed: 'kid', withdrawn_items }, { destroyed: 't-1', withdrawn_items }]) printResponse({ ok: true, command: 'kill', data } as never, false) } finally { spy.mockRestore() }
  expect(out).toEqual(['killed: kid', withdrawn_items, 'destroyed: t-1', withdrawn_items])
})
