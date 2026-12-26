import { expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

const script = join(import.meta.dir, '..', '..', 'engines', 'agy-hook.ts')
const event = { conversationId: 'c-1', transcriptPath: '/t/transcript.jsonl', workspacePaths: ['/w'], modelName: 'gemini-4-neon-high' }

// agy runs the hook with the event on stdin and the session's environment.
function hook(name: string, input: object, state?: string) {
  const r = Bun.spawnSync([process.execPath, script, name], { stdin: Buffer.from(JSON.stringify(input)), env: { PATH: process.env.PATH!, ...(state ? { HYDRA_AGY_STATE: state } : {}) } })
  return { out: r.stdout.toString(), code: r.exitCode, state: state && existsSync(state) ? JSON.parse(readFileSync(state, 'utf8')) : null }
}
const stateFile = () => join(mkdtempSync(join(tmpdir(), 'hydra-agy-hook-')), 'sess.json')

test('a session start and a model call say working, with the conversation and its transcript', () => {
  for (const name of ['SessionStart', 'PreInvocation']) {
    const r = hook(name, event, stateFile())
    expect(r).toMatchObject({ out: '{}', code: 0, state: { conversationId: 'c-1', transcriptPath: '/t/transcript.jsonl', live: 'working', backgroundWork: false } })
  }
})

test('a stop says idle, and says so when a command agy started still runs; agy is told to stop', () => {
  expect(hook('Stop', { ...event, fullyIdle: true }, stateFile())).toMatchObject({ out: '{"decision":"stop"}', state: { live: 'idle', backgroundWork: false } })
  expect(hook('Stop', { ...event, fullyIdle: false }, stateFile()).state).toMatchObject({ live: 'idle', backgroundWork: true })
})

test('a stop is answered even when the state cannot be written', () => {
  const r = hook('Stop', { ...event, fullyIdle: true }, join(tmpdir(), 'hydra-agy-no-such-folder', 'sess.json'))
  expect(r.out).toBe('{"decision":"stop"}')
})

test('a stop is answered even when its input is not JSON', () => {
  const r = Bun.spawnSync([process.execPath, script, 'Stop'], { stdin: Buffer.from('not json'), env: { PATH: process.env.PATH!, HYDRA_AGY_STATE: stateFile() } })
  expect(r.stdout.toString()).toBe('{"decision":"stop"}')
})

test('an agy outside a hydra session records nothing, and still answers a stop', () => {
  expect(hook('Stop', event)).toMatchObject({ out: '{"decision":"stop"}', code: 0 })
  expect(hook('PreInvocation', event)).toMatchObject({ out: '{}', code: 0 })
})

// One `sh` is one agy process: it is the hook's parent, as agy is in a real run. Returns the state file as it stood after each event (null while there is none).
function hooksFrom(events: Array<[string, object]>, state: string): Array<Record<string, unknown> | null> {
  const dir = mkdtempSync(join(tmpdir(), 'hydra-agy-in-'))
  const cmd = events.map(([name, input], i) => {
    writeFileSync(join(dir, `in${i}.json`), JSON.stringify(input))
    return `'${process.execPath}' '${script}' ${name} < '${join(dir, `in${i}.json`)}'; cp '${state}' '${join(dir, `after${i}.json`)}' 2>/dev/null`
  }).join('; ')
  Bun.spawnSync(['sh', '-c', `${cmd}; true`], { env: { PATH: process.env.PATH!, HYDRA_AGY_STATE: state } })
  return events.map((_, i) => existsSync(join(dir, `after${i}.json`)) ? JSON.parse(readFileSync(join(dir, `after${i}.json`), 'utf8')) : null)
}

test('an agy run started by a session (another process) does not overwrite the session\'s file; the session\'s own later events still do', () => {
  const state = stateFile()
  hooksFrom([['SessionStart', event], ['PreInvocation', event]], state)
  hooksFrom([['SessionStart', { ...event, conversationId: 'child' }], ['Stop', { ...event, conversationId: 'child', fullyIdle: true }]], state)
  expect(JSON.parse(readFileSync(state, 'utf8'))).toMatchObject({ conversationId: 'c-1', live: 'working' })
})

// agy 1.6.4's hook events carry rootConversationId, the top conversation (seen in `agy -p`, `agy -i` and `--conversation` runs). A subagent runs in the session's
// own agy process, so its hooks have the same parent, and its conversationId differs from the root. The first test replays a recorded run event by event; the second
// is built from what another run's state snapshots showed.
const own = { ...event, rootConversationId: 'c-1' }
const sub = { ...event, conversationId: 'sub-1', transcriptPath: '/t/sub/transcript.jsonl', rootConversationId: 'c-1', lastUserInput: '' }

test('a subagent\'s events, from the session\'s own process, leave the file on the session\'s conversation at every step', () => {
  // The session starts a subagent and stops to wait (fullyIdle: false, the subagent still runs), is woken by its result while the subagent stops, and answers.
  const steps = hooksFrom([
    ['SessionStart', own], ['PreInvocation', own], ['PreInvocation', own],
    ['SessionStart', sub], ['PreInvocation', sub],
    ['Stop', { ...own, fullyIdle: false }],
    ['PreInvocation', sub], ['PreInvocation', sub], ['PreInvocation', sub],
    ['PreInvocation', own],
    ['Stop', { ...sub, fullyIdle: true }],
    ['Stop', { ...own, fullyIdle: true }],
  ], stateFile())
  for (const s of steps) expect(s).toMatchObject({ conversationId: 'c-1', transcriptPath: '/t/transcript.jsonl' })
  expect(steps.map(s => `${s?.live}${s?.backgroundWork ? '+bg' : ''}`)).toEqual([
    'working', 'working', 'working', 'working', 'working',
    'idle+bg', 'idle+bg', 'idle+bg', 'idle+bg',
    'working',
    'working',   // the subagent's stop is not the session's
    'idle',
  ])
})

// A subagent's fullyIdle says nothing about the session's work: in a real run its stop said fullyIdle: true while a background command the session started still ran (the session's next
// stop said false). So when the session's last stop comes while the subagent is still winding down, the subagent's later stop cannot say the session's work is done.
test('a subagent\'s stop after the session\'s last one leaves the session\'s background work as the session reported it', () => {
  const steps = hooksFrom([['SessionStart', own], ['PreInvocation', own], ['SessionStart', sub], ['PreInvocation', own], ['Stop', { ...own, fullyIdle: false }], ['Stop', { ...sub, fullyIdle: true }]], stateFile())
  expect(steps.at(-1)).toMatchObject({ conversationId: 'c-1', live: 'idle', backgroundWork: true })
})

test('a new top conversation in the same process (a /clear) is followed', () => {
  // As an `agy -i` sent it: the conversation after /clear is its own root.
  const next = { ...event, conversationId: 'c-2', transcriptPath: '/t/c2/transcript.jsonl', rootConversationId: 'c-2' }
  const steps = hooksFrom([['SessionStart', own], ['PreInvocation', own], ['Stop', { ...own, fullyIdle: true }], ['SessionStart', next], ['PreInvocation', next]], stateFile())
  expect(steps.at(-1)).toMatchObject({ conversationId: 'c-2', transcriptPath: '/t/c2/transcript.jsonl', live: 'working' })
})

test('an event without rootConversationId (an agy that does not send it) is recorded as before', () => {
  expect(hooksFrom([['PreInvocation', { ...event, conversationId: 'c-3' }]], stateFile())[0]).toMatchObject({ conversationId: 'c-3', live: 'working' })
})
