// `[experiments] writing_rules_page` on the daemon side: which sessions may take the page, and once a local day per Claude session.
import { afterEach, beforeEach, expect, setSystemTime, test } from 'bun:test'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { executeTool } from '../../app/bridge-dispatch.js'
import { confinementIdFor } from '../../app/restricted.js'
import { EMPTY_CONFIG } from '../../config/load.js'
import { _setHydraConfigForTesting } from '../../infra/hydra-config.js'
import { writingRulesShownPath } from '../../infra/writing-rules.js'
import { registry } from '../../sessions/registry.js'
import { getToolsForSession, isToolAllowed, noteDeclaredRestrictions } from '../../sessions/tool-surface.js'

const said: string[] = []
process.stderr.write = ((s: string) => { said.push(String(s)); return true }) as any

const TOOL = 'take_writing_rules'
const RULES = '# Everyone\n- When asking, put the question first, not the background.'
let dir: string, page: string
const ids: string[] = []
const mk = (id: string, extra: Record<string, unknown> = {}) => {
  ids.push(id)
  registry.set(id, { sessionId: id, tmuxName: id, topic: 't', threadId: `th-${id}`, createdAt: 1, lastActive: 1, listening: false, engine: 'claude', adapter: { stop: async () => {} }, sessionType: 'thread_owner', ...extra } as any)
}
const turnOn = (path = page) => _setHydraConfigForTesting({ ...EMPTY_CONFIG, experiments: { writingRulesPage: path } })
const take = async (claude = 'c1', caller = 'wr-own') => {
  const r = await executeTool(TOOL, { claude_session_id: claude }, caller)
  return { text: r.content[0]!.text, isError: !!r.isError }
}
const has = (id: string) => [isToolAllowed(id, TOOL), getToolsForSession(id).some(t => t.name === TOOL)]

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'wr-'))
  page = join(dir, 'plain-words.md')
  writeFileSync(page, RULES)
  said.length = 0
  mk('wr-own')
  turnOn()
})
afterEach(() => {
  setSystemTime()
  _setHydraConfigForTesting(undefined)
  while (ids.length) registry.delete(ids.pop()!)
  rmSync(dir, { recursive: true, force: true })
  rmSync(writingRulesShownPath, { recursive: true, force: true })
})

test('off until the path is set: no session is offered the tool or may call it', async () => {
  _setHydraConfigForTesting(EMPTY_CONFIG)
  for (const id of ['main', 'wr-own']) expect(has(id)).toEqual([false, false])
  expect((await take()).isError).toBe(true)
  expect(existsSync(writingRulesShownPath)).toBe(false)
})

test('main, an owner and a guest may read the page; no confined, restricted, unregistered or mod-less session may', async () => {
  const w = { workdir: '/w', denyCommands: [], cannotRead: [], servers: [] }
  mk('wr-guest', { sessionType: 'thread_guest' })
  mk('wr-restricted', { policy: { specialist: 'helpdesk', restricted: true, id: 'r' } })
  mk('wr-confined', { policy: { specialist: 'assistant', restricted: false, canOnlyWriteTo: w, id: confinementIdFor(w) } })
  mk('wr-agy', { engine: 'agy' })
  // Confined by the bridge's word alone: the record says nothing of it.
  mk('wr-said-restricted'); noteDeclaredRestrictions('wr-said-restricted', { restricted: true })
  mk('wr-said-confined'); noteDeclaredRestrictions('wr-said-confined', { writeConfined: true })
  for (const id of ['main', 'wr-own', 'wr-guest']) expect(has(id), id).toEqual([true, true])
  for (const id of ['wr-restricted', 'wr-confined', 'wr-said-restricted', 'wr-said-confined', 'wr-agy', 'wr-unregistered']) {
    expect(has(id), id).toEqual([false, false])
    const r = await take('c1', id)
    expect(r.isError, id).toBe(true)
    expect(r.text, id).not.toContain('put the question first')
  }
  expect(existsSync(writingRulesShownPath)).toBe(false)
})

test('shown once a local day to each Claude session, under a marker made from the file name', async () => {
  setSystemTime(new Date(2026, 11, 28, 0, 5))
  const first = await take()
  expect(first.text).toStartWith('[plain-words page] ')
  expect(first.text).toEndWith(RULES)
  setSystemTime(new Date(2026, 11, 28, 23, 55))
  expect(await take()).toEqual({ text: '', isError: false })
  expect((await take('c2')).text).toContain('[plain-words page]')
  setSystemTime(new Date(2026, 11, 29, 0, 5))
  expect((await take()).text).toContain('[plain-words page]')
  // Yesterday's sessions are gone from the record.
  expect(JSON.parse(readFileSync(writingRulesShownPath, 'utf8'))).toEqual({ day: '2026-12-29', sessions: ['c1'] })
})

// A restart keeps nothing in memory: what a new daemon knows is the file, and a resumed session has a new hydra id but the same Claude id.
test('a record written before a restart holds for the resumed session', async () => {
  setSystemTime(new Date(2026, 11, 28, 12))
  writeFileSync(writingRulesShownPath, JSON.stringify({ day: '2026-12-28', sessions: ['c1'] }))
  mk('wr-resumed')
  expect((await take('c1', 'wr-resumed')).text).toBe('')
})

test('a missing, empty or unreadable page shows nothing and uses up nothing', async () => {
  const blank = join(dir, 'blank.md'), folder = join(dir, 'folder.md')
  writeFileSync(blank, ' \n\n')
  mkdirSync(folder)
  turnOn(join(dir, 'gone.md'))
  expect((await take()).isError).toBe(true)
  turnOn(folder)
  expect((await take()).isError).toBe(true)
  turnOn(blank)
  expect(await take()).toEqual({ text: '', isError: false })
  expect(existsSync(writingRulesShownPath)).toBe(false)
  turnOn()
  expect((await take()).text).toContain('[plain-words page]')
})

test('a record that cannot be saved, or read, shows nothing: the session may have been stopped today already', async () => {
  const nothing = { isError: true, text: expect.not.stringContaining('put the question first') }
  mkdirSync(writingRulesShownPath)
  expect(await take()).toMatchObject(nothing)
  rmSync(writingRulesShownPath, { recursive: true })
  await take()
  chmodSync(writingRulesShownPath, 0o000)
  expect(await take()).toMatchObject(nothing)
})

// Guards: a file cut short by a power loss turning the page off until someone deletes it.
test('a damaged record counts as empty: the page is shown, and the record is whole again', async () => {
  setSystemTime(new Date(2026, 11, 28, 12))
  for (const damaged of ['', '{"day":"2026-12-28","sess', 'null', '7', '{"day":"2026-12-28"}']) {
    writeFileSync(writingRulesShownPath, damaged)
    expect((await take()).text, damaged).toContain('[plain-words page]')
    expect((await take()).text, damaged).toBe('')
    expect(JSON.parse(readFileSync(writingRulesShownPath, 'utf8'))).toEqual({ day: '2026-12-28', sessions: ['c1'] })
  }
})

test('a page that cannot be read is said once in the daemon log, by its path', async () => {
  const wrong = join(dir, 'typo.md')
  turnOn(wrong)
  for (const claude of ['c1', 'c2', 'c1']) await take(claude)
  const lines = said.filter(l => l.includes('writing_rules_page'))
  expect(lines).toHaveLength(1)
  expect(lines[0]).toContain(wrong)
  expect(lines[0]).toContain('ENOENT')
})

test('no page text reaches the log or the record', async () => {
  await take()
  expect(said.join('')).not.toContain('put the question first')
  expect(readFileSync(writingRulesShownPath, 'utf8')).not.toContain('question')
})
