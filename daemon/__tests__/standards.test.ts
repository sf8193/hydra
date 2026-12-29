// `[standards.<name>]` on the daemon side: which sessions may take them, which tools they apply to, and once a local day per Claude session.
import { afterEach, beforeEach, expect, setSystemTime, spyOn, test } from 'bun:test'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { dirname, join } from 'path'
import { executeTool } from '../../app/bridge-dispatch.js'
import { confinementIdFor } from '../../app/restricted.js'
import { EMPTY_CONFIG } from '../../config/load.js'
import type { Standard } from '../../config/types.js'
import { _setHydraConfigForTesting } from '../../infra/hydra-config.js'
import { standardsShownPath } from '../../infra/standards.js'
import { transport } from '../../sessions/bridge-transport.js'
import { registry } from '../../sessions/registry.js'
import { advertiseTools, getToolsForSession, isToolAllowed, noteDeclaredRestrictions, pushChangedToolSurfaces } from '../../sessions/tool-surface.js'
import { mayApply } from '../../shared/standards.js'

const said: string[] = []
process.stderr.write = ((s: string) => { said.push(String(s)); return true }) as any

const REPLY = 'mcp__plugin_discord_discord__reply', DRAFT = 'mcp__claude_ai_Mail__create_draft__a1b2c3'
const TONE = '# Everyone\n- Put the question first.', FACTS = '- Check each number against its source.'
let dir: string
const ids: string[] = []
const mk = (id: string, extra: Record<string, unknown> = {}) => {
  ids.push(id)
  registry.set(id, { sessionId: id, tmuxName: id, topic: 't', threadId: `th-${id}`, createdAt: 1, lastActive: 1, listening: false, engine: 'claude', adapter: { stop: async () => {} }, sessionType: 'thread_owner', ...extra } as any)
}
const declare = (...standards: Standard[]) => _setHydraConfigForTesting({ ...EMPTY_CONFIG, standards })
/** A standard whose file is this test's own, holding `text`. */
const standard = (name: string, text: string, ...appliesTo: string[]): Standard => {
  const file = join(dir, `${name}.md`)
  writeFileSync(file, text)
  return { name, file, appliesTo }
}
const take = async (tool = REPLY, claude = 'c1', caller = 'st-own') => {
  const r = await executeTool('take_standards', { claude_session_id: claude, tool_name: tool }, caller)
  return { text: r.content[0]!.text, isError: !!r.isError }
}
const NONE = { text: '', isError: false }
const offered = (id: string) => getToolsForSession(id).find(t => t.name === 'take_standards')
const has = (id: string) => [isToolAllowed(id, 'take_standards'), !!offered(id)]

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'st-'))
  said.length = 0
  mk('st-own')
  declare(standard('tone', TONE, 'reply', 'create_draft'))
})
afterEach(() => {
  setSystemTime()
  _setHydraConfigForTesting(undefined)
  while (ids.length) registry.delete(ids.pop()!)
  rmSync(dir, { recursive: true, force: true })
  rmSync(standardsShownPath, { recursive: true, force: true })
})

test('with no standard, no session is offered the tool or may call it', async () => {
  _setHydraConfigForTesting(EMPTY_CONFIG)
  for (const id of ['main', 'st-own']) expect(has(id)).toEqual([false, false])
  expect((await take()).isError).toBe(true)
  expect(existsSync(standardsShownPath)).toBe(false)
})

test('main, an owner and a guest may read the standards; no confined, restricted, unregistered or mod-less session may', async () => {
  const w = { workdir: '/w', denyCommands: [], cannotRead: [], servers: [] }
  mk('st-guest', { sessionType: 'thread_guest' })
  mk('st-restricted', { policy: { specialist: 'helpdesk', restricted: true, id: 'r' } })
  mk('st-confined', { policy: { specialist: 'assistant', restricted: false, canOnlyWriteTo: w, id: confinementIdFor(w) } })
  mk('st-agy', { engine: 'agy' })
  // Confined by the bridge's word alone: the record says nothing of it.
  mk('st-said-restricted'); noteDeclaredRestrictions('st-said-restricted', { restricted: true })
  mk('st-said-confined'); noteDeclaredRestrictions('st-said-confined', { writeConfined: true })
  for (const id of ['main', 'st-own', 'st-guest']) expect(has(id), id).toEqual([true, true])
  for (const id of ['st-restricted', 'st-confined', 'st-said-restricted', 'st-said-confined', 'st-agy', 'st-unregistered']) {
    expect(has(id), id).toEqual([false, false])
    const r = await take(REPLY, 'c1', id)
    expect(r.isError, id).toBe(true)
    expect(r.text, id).not.toContain('Put the question first')
  }
  expect(existsSync(standardsShownPath)).toBe(false)
})

test('shown once a local day to each Claude session, under the standard\'s marker', async () => {
  setSystemTime(new Date(2026, 11, 28, 0, 5))
  const first = await take()
  expect(first.text).toStartWith('[tone page] This call was not made.')
  expect(first.text).toEndWith(TONE)
  setSystemTime(new Date(2026, 11, 28, 23, 55))
  expect(await take()).toEqual(NONE)
  expect((await take(REPLY, 'c2')).text).toContain('[tone page]')
  setSystemTime(new Date(2026, 11, 29, 0, 5))
  expect((await take()).text).toContain('[tone page]')
  // Yesterday's sessions are gone from the record.
  expect(JSON.parse(readFileSync(standardsShownPath, 'utf8'))).toEqual({ day: '2026-12-29', sessions: { tone: ['c1'] } })
})

test('the tools of one standard share its showing, whatever connector they are of; a tool it does not name shows nothing', async () => {
  for (const tool of ['mcp__arti__arti_reply_to_comment__707f', 'Bash', 'mcp__reply__search']) expect(await take(tool), tool).toEqual(NONE)
  expect((await take(DRAFT)).text).toContain(TONE)
  expect(await take()).toEqual(NONE)
})

test('two standards on one tool: one stop carries both, in config order', async () => {
  declare(standard('tone', TONE, 'reply'), standard('facts', FACTS, 'reply'))
  const { text } = await take()
  expect(text).toBe(`[tone page] This call was not made. Read what follows, revise the call where it asks, then make the call again: it passes.\n\n${TONE}\n\n[facts page]\n\n${FACTS}`)
  expect(await take()).toEqual(NONE)
})

test('two standards on different tools: each has its own showing, and one seen already is left out', async () => {
  declare(standard('tone', TONE, 'reply', 'create_draft'), standard('facts', FACTS, 'create_draft'))
  expect((await take()).text).not.toContain(FACTS)
  const second = (await take(DRAFT)).text
  expect(second).toStartWith('[facts page] This call was not made.')
  expect(second).not.toContain(TONE)
  expect(await take(DRAFT)).toEqual(NONE)
})

// A restart keeps nothing in memory: what a new daemon knows is the file, and a resumed session has a new hydra id but the same Claude id.
test('a record written before a restart holds for the resumed session', async () => {
  setSystemTime(new Date(2026, 11, 28, 12))
  writeFileSync(standardsShownPath, JSON.stringify({ day: '2026-12-28', sessions: { tone: ['c1'] } }))
  mk('st-resumed')
  expect(await take(REPLY, 'c1', 'st-resumed')).toEqual(NONE)
})

// Guards: an edit of hydra.toml waiting for a relaunch to reach the sessions that run.
test('a config edit reaches a running session: its list names the tools they now apply to, and the tool goes with the last standard', () => {
  const lists: (string | undefined)[] = []
  const spy = spyOn(transport, 'sendOrQueue').mockImplementation(((_: string, msg: { type: string; tools?: { name: string; description: string }[] }) => {
    if (msg.type === 'tools_update') lists.push(msg.tools?.find(t => t.name === 'take_standards')?.description)
  }) as any)
  try {
    declare(standard('tone', TONE, 'reply'))
    advertiseTools('st-own')
    pushChangedToolSurfaces()
    expect(lists).toEqual([])
    declare(standard('tone', TONE, 'reply'), standard('facts', FACTS, 'create_draft'))
    pushChangedToolSurfaces()
    expect(lists.map(d => [REPLY, DRAFT, 'Bash'].map(tool => mayApply(d!, tool)))).toEqual([[true, true, false]])
    declare()
    pushChangedToolSurfaces()
    expect(lists.slice(1)).toEqual([undefined])
  } finally { spy.mockRestore() }
})

test('an empty, missing or unreadable file shows nothing, uses up nothing, and leaves the standard beside it shown', async () => {
  const folder = join(dir, 'folder.md')
  mkdirSync(folder)
  const tone = standard('tone', ' \n\n', 'reply')
  for (const file of [tone.file, folder, join(dir, 'gone.md')]) {
    declare({ ...tone, file })
    expect(await take(), file).toEqual(NONE)
  }
  expect(existsSync(standardsShownPath)).toBe(false)
  declare({ ...tone, file: folder }, standard('facts', FACTS, 'reply'))
  expect((await take()).text).toStartWith('[facts page] This call was not made.')
  declare(standard('tone', TONE, 'reply'))
  expect((await take()).text).toContain('[tone page]')
})

test('a file that cannot be read is said once in the daemon log, by its path', async () => {
  const file = join(dir, 'typo.md')
  declare({ name: 'tone', file, appliesTo: ['reply'] })
  for (const claude of ['c1', 'c2', 'c1']) await take(REPLY, claude)
  const lines = said.filter(l => l.includes('[standards.tone]'))
  expect(lines).toHaveLength(1)
  expect(lines[0]).toContain(file)
  expect(lines[0]).toContain('ENOENT')
})

test('a record that cannot be saved, or read, shows nothing: the session may have been stopped today already', async () => {
  const nothing = { isError: true, text: expect.not.stringContaining('Put the question first') }
  mkdirSync(standardsShownPath)
  expect(await take()).toMatchObject(nothing)
  rmSync(standardsShownPath, { recursive: true })
  await take()
  chmodSync(standardsShownPath, 0o000)
  expect(await take()).toMatchObject(nothing)
})

// Guards: a save that fails unseen, so the file is shown again at every call. The record is read (there is none yet); only the write is refused.
test('a record that can be read but not saved shows nothing', async () => {
  const stateDir = dirname(standardsShownPath)
  const mode = statSync(stateDir).mode
  chmodSync(stateDir, 0o555)
  try {
    expect(await take()).toMatchObject({ isError: true, text: expect.not.stringContaining('Put the question first') })
  } finally { chmodSync(stateDir, mode) }
  expect((await take()).text).toContain('[tone page]')
})

// Guards: a file cut short by a power loss turning every standard off until someone deletes it.
test('a damaged record counts as empty: the file is shown, and the record is whole again', async () => {
  setSystemTime(new Date(2026, 11, 28, 12))
  for (const damaged of ['', '{"day":"2026-12-28","sess', 'null', '7', '{"day":"2026-12-28"}', '{"day":"2026-12-28","sessions":{"tone":7}}']) {
    writeFileSync(standardsShownPath, damaged)
    expect((await take()).text, damaged).toContain('[tone page]')
    expect(await take(), damaged).toEqual(NONE)
    expect(JSON.parse(readFileSync(standardsShownPath, 'utf8'))).toEqual({ day: '2026-12-28', sessions: { tone: ['c1'] } })
  }
})

test('no text of the file reaches the log or the record', async () => {
  await take()
  expect(said.join('')).not.toContain('Put the question first')
  expect(readFileSync(standardsShownPath, 'utf8')).not.toContain('question')
})
