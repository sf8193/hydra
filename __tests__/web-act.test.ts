import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { actOn, cardLines, openCardsByThread } from '../app/web-act.js'
import { asked, operatorConfig } from '../daemon/__tests__/decision-fixtures.js'
import { DECISIONS_LOG, readLog, type Entry } from '../infra/decision-log.js'
import { _setHydraConfigForTesting } from '../infra/hydra-config.js'
import { WebGateway } from '../gateways/web.js'

const open = { ...asked, expiresAt: '2099-01-01T00:00:00Z' }
const logWith = (...entries: Entry[]) => {
  const dir = mkdtempSync(join(tmpdir(), 'web-act-'))
  writeFileSync(join(dir, DECISIONS_LOG), entries.map(e => '\n' + JSON.stringify(e)).join(''))
  return dir
}
const tap = (dir: string, choice = 'b', thread = 't1') => actOn(thread, { kind: 'answer', id: open.id, choice }, '100', { board: () => Promise.reject(new Error('no merge here')), say: async () => true }, dir)
afterEach(() => _setHydraConfigForTesting(undefined))

describe('a tapped answer', () => {
  // Guards against a finished review striking its posts from the page: a by-id read that answers lets save-and-strike delete them.
  test('web reads a typed reply without becoming able to strike', async () => {
    const web = new WebGateway('/unused')
    await expect(web.fetchMessageById()).rejects.toThrow('keeps no messages')
    web.page.setChatReader(() => ({ messages: [{ id: 'm1', at: open.at, from: { who: 'session' }, text: 'x', files: [] }], notices: [], activity: [] }))
    expect((await web.readTyped('web-00000000-0000-4000-8000-000000000001', 'm1'))?.content).toBe('x')
  })
  // Guards against a retry after a lost answer being told "already answered", or closing the card twice.
  test('records once, and the same tap again succeeds', async () => {
    operatorConfig()
    const dir = logWith(open)
    expect(await tap(dir)).toBeUndefined()
    expect(await tap(dir)).toBeUndefined()
    expect(readLog(dir).filter(e => e.event === 'closed')).toHaveLength(1)
    expect(await tap(dir, 'a')).toContain('already answered')
    expect(cardLines('t1', dir).map(l => l.text)).toEqual(['Start where? → outcomes first'])
  })
  // Guards against a tap on a question that closed meanwhile counting, or saying nothing.
  test('a card voided meanwhile refuses the tap, and leaves its line', async () => {
    operatorConfig()
    const dir = logWith(open, { event: 'closed', id: open.id, how: 'voided', by: 'sloth', evidence: { text: 'moved on', at: open.at }, at: open.at })
    expect(await tap(dir)).toContain('voided')
    expect(openCardsByThread(dir)).toEqual({})
    expect(cardLines('t1', dir).map(l => l.text)).toEqual(['Start where? → the session withdrew the question'])
  })
  // Guards against another chat's page closing this chat's card.
  test('only the card of that chat', async () => {
    operatorConfig()
    const dir = logWith(open)
    expect(await tap(dir, 'b', 't2')).toContain('not in this chat')
    expect(readLog(dir)).toHaveLength(1)
  })
})
