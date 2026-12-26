// The web page's keys into a session's terminal. The tmux here is scripts/test.sh's private server.
import { afterAll, afterEach, expect, spyOn, test } from 'bun:test'
import { execFileSync } from 'child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { keysCommand, keysRequest, typeKeys } from '../../app/session-keys.js'
import { hosts } from '../../infra/host/pool.js'
import { _setDaemonStartedAtForTesting } from '../../sessions/occupancy.js'
import { registry, threadRegistry, type SessionInfo } from '../../sessions/registry.js'
import { fakeAdapter } from './test-harness.js'
import './arm-gate.js'

process.stderr.write = (() => true) as any

const THREAD = 'web-00000000-0000-4000-8000-0000000000bb'
const dir = mkdtempSync(join(tmpdir(), 'web-keys-')), tmux = (...args: string[]) => execFileSync('tmux', args, { encoding: 'utf8' })
const made: string[] = []
afterAll(() => { for (const name of made) tmux('kill-session', '-t', `=${name}`); rmSync(dir, { recursive: true, force: true }) })

function seed(name: string, over: Record<string, unknown> = {}) {
  _setDaemonStartedAtForTesting(0)
  registry.set(name, { sessionId: name, tmuxName: name, topic: 't', threadId: THREAD, createdAt: 1, lastActive: 1, listening: false, engine: 'claude', sessionType: 'thread_owner',
    adapter: fakeAdapter({ liveness: () => 'alive' }), ...over } as unknown as SessionInfo)
  registry.setThread(THREAD, name)
}
afterEach(() => { for (const s of [...registry.values()]) if (s.threadId === THREAD) registry.delete(s.sessionId); registry.deleteThread(THREAD); _setDaemonStartedAtForTesting(undefined) })

/** A tmux session that writes what is typed into it to a file. Waits until `cat` has created the file instead of sleeping blindly. */
async function terminal(name: string): Promise<(want?: string) => Promise<string>> {
  const file = join(dir, name)
  made.push(name)
  tmux('new-session', '-d', '-s', name, `stty -echo -ixon; printf '\\033[?2004h'; cat > ${file}`)   // asks for bracketed paste, as the TUIs do
  for (let i = 0; i < 300 && !existsSync(file); i++) await Bun.sleep(15)
  if (!existsSync(file)) throw new Error(`terminal ${name} never created ${file}`)
  return async (want?: string) => {
    if (want !== undefined) {
      for (let i = 0; i < 300; i++) {
        const got = readFileSync(file, 'utf8')
        if (got === want) return got
        await Bun.sleep(15)
      }
      return readFileSync(file, 'utf8')
    }
    await Bun.sleep(150)
    return readFileSync(file, 'utf8')
  }
}

// Guards: keys reaching a session the page was not showing, a paused one, or as control codes that quit or escape a paste.
test('keys are refused for another session, a paused one, control characters and oversize text', async () => {
  const interact = spyOn(hosts.local, 'interact')
  try {
    seed('wk-shown')
    const no = async (session: string, text: string) => expect(await typeKeys(THREAD, { session, text })).toBeString()
    await no('wk-replaced', 'y')
    for (const text of ['\x03', 'a\x04', 'x\n\x1b[201~y', 'a\rb', 'x'.repeat(9000)]) await no('wk-shown', text)
    registry.get('wk-shown')!.paused = true
    await no('wk-shown', 'y')
    expect(interact).not.toHaveBeenCalled()
  } finally { interact.mockRestore() }
  expect([{ session: 's', key: 'C-c' }, { session: 's', key: 'Up', text: 'a' }, { session: 's', text: '' }, { text: 'a' }, null].map(keysRequest)).toEqual([undefined, undefined, undefined, undefined, undefined])
})

// Guards: a session that typed /clear, by the keys command or in the page's terminal, never told its thread's holds again.
test('a typed /clear has the next message bring the holds again', async () => {
  const interact = spyOn(hosts.local, 'interact').mockResolvedValue(undefined as never)
  try {
    threadRegistry.set(THREAD, { threadId: THREAD, sessionHistory: [], holds: [{ id: 'h-1', dont: 'merge', until: 'approved', by: 'you', setAt: 1, setBy: 'a' }] } as never)
    seed('wk-clear', { adapter: fakeAdapter({ liveness: () => 'alive', surface: () => 'pane', sendKeys: async () => ({ queued: true }) }) })
    const info = registry.get('wk-clear')!
    const page = async (...keys: object[]) => { for (const k of keys) expect(await typeKeys(THREAD, { session: 'wk-clear', ...k } as never)).toBeUndefined() }
    const forgot = () => { const was = info.holdsUntold; delete info.holdsUntold; return was }
    await page({ text: '/' }, { text: 'clear' })
    expect(forgot()).toBeUndefined()
    await page({ key: 'Enter' })
    expect(forgot()).toBe(true)
    await keysCommand({ id: 'm', channelId: THREAD } as never, info, '/clearly not')
    expect(forgot()).toBeUndefined()
    await keysCommand({ id: 'm', channelId: THREAD } as never, info, '/clear')
    expect(forgot()).toBe(true)
    interact.mockRejectedValueOnce(new Error('no answer'))
    expect(await typeKeys(THREAD, { session: 'wk-clear', key: 'Enter' })).toContain('may or may not')
    expect(forgot()).toBe(true)
    // Enter marks nothing where delivery watches the conversation id.
    info.adapter.currentConversationId = () => 'c'
    await page({ key: 'Enter' })
    expect(forgot()).toBeUndefined()
  } finally { interact.mockRestore(); threadRegistry.delete(THREAD) }
})

// Guards: text read as a key name or tmux command, an Enter added, or keys sent close together landing out of order.
test('text is typed as is, with no Enter, in the order sent; a paste keeps its lines', async () => {
  const read = await terminal('wk-real')
  seed('wk-real')
  const texts = ['Enter', ' ', '; kill-session', 'ls;', 'a\\;', '-t x', ';']
  const sent = [...texts.map(text => typeKeys(THREAD, { session: 'wk-real', text })),
    typeKeys(THREAD, { session: 'wk-real', key: 'Enter' }),
    typeKeys(THREAD, { session: 'wk-real', text: 'one\r\ntwo' }),
    typeKeys(THREAD, { session: 'wk-real', key: 'Enter' })]
  expect(await Promise.all(sent)).toEqual(sent.map(() => undefined))
  const want = `${texts.join('')}\n\x1b[200~one\ntwo\x1b[201~\n`
  expect(await read(want)).toBe(want)
})

// Guards: a held key pressed the wrong number of times, or landing out of order with the text around it.
test('a key with times is pressed that many times, in its place', async () => {
  const read = await terminal('wk-times')
  seed('wk-times')
  const session = 'wk-times'
  await Promise.all([typeKeys(THREAD, { session, text: 'a' }), typeKeys(THREAD, keysRequest({ session, key: 'Left', times: 3 })!), typeKeys(THREAD, { session, text: 'b' }), typeKeys(THREAD, { session, key: 'Enter' })])
  const want = `a${'\x1b[D'.repeat(3)}b\n`
  expect(await read(want)).toBe(want)
  expect([0, 101, 1.5, '3', -1].map(times => keysRequest({ session, key: 'Left', times }))).toEqual([undefined, undefined, undefined, undefined, undefined])
  expect(keysRequest({ session, text: 'a', times: 2 })).toBeUndefined()
})

// Guards: with the pane scrolled back, tmux ran the typed text as its own commands and the page was told it went in.
test('keys typed into a scrolled-back pane reach the program', async () => {
  const read = await terminal('wk-copy')
  seed('wk-copy')
  tmux('copy-mode', '-t', '=wk-copy:')
  expect(tmux('display-message', '-p', '-t', '=wk-copy:', '#{pane_in_mode}').trim()).toBe('1')
  await typeKeys(THREAD, { session: 'wk-copy', text: 'hello' })
  await typeKeys(THREAD, { session: 'wk-copy', key: 'Enter' })
  expect(await read('hello\n')).toBe('hello\n')
})

// Guards: with `wk-pre-2` running and `wk-pre` gone, its keys went to wk-pre-2.
test('keys never reach a session whose name only starts with the one shown', async () => {
  const read = await terminal('wk-pre-2')
  seed('wk-pre')
  expect(await typeKeys(THREAD, { session: 'wk-pre', text: 'rm' })).toContain('nothing was typed')
  await typeKeys(THREAD, { session: 'wk-pre', key: 'Enter' })
  expect(await read()).toBe('')
})
