import { expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { executeTool } from '../../app/bridge-dispatch.js'
import { registry } from '../../sessions/registry.js'
import { gateway, STATE_DIR } from '../../infra/config.js'
import { HANDOFF_TEMPLATE_DIR } from '../../app/handoff-templates.js'
import { requestHandoff } from '../../app/session-lifecycle.js'
import { mkSession as mk, waitFor, withHandoffThread, type HandoffThread } from './handoff-thread.js'

process.stderr.write = (() => true) as any

test('handoff tool: refuses a missing or empty file; with a file, answers first and then hands off that session', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'handoff-'))
  try {
    await withHandoffThread(async ({ info, sent, spawned }) => {
      const calls = () => spawned.map(o => [o.handedOffFrom, o.artifact])
      const empty = join(dir, 'empty.md'); writeFileSync(empty, '')
      expect((await executeTool('handoff', { path: join(dir, 'nope.md') }, info.sessionId)).isError).toBe(true)
      expect((await executeTool('handoff', { path: empty }, info.sessionId)).isError).toBe(true)
      expect(calls()).toEqual([])

      const doc = join(dir, 'HANDOFF.md'); writeFileSync(doc, '# Goal\nx\n# Next action\ny\n')
      const res = await executeTool('handoff', { path: doc }, info.sessionId)
      expect(res.isError).toBeFalsy()
      expect(calls()).toEqual([])            // not yet: the caller must get its answer before it is killed
      await waitFor(() => sent.some(t => t.includes('handed off')))
      expect(calls()).toEqual([['flint', doc]])
      expect(sent.some(t => t.includes('`flint` handed off to `fresh`'))).toBe(true)
    }, 'flint')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('handoff command: asks the live session to write a handoff file under STATE_DIR/handoffs and call the tool', async () => {
  await withHandoffThread(async ({ intercept, delivered }) => {
    await intercept()
    expect(delivered.length).toBe(1)
    const content = delivered[0].content
    const path = content.match(/path="([^"]+)"/)?.[1]
    expect(path?.startsWith(join(STATE_DIR, 'handoffs', 'pulse-'))).toBe(true)
    expect(existsSync(join(STATE_DIR, 'handoffs'))).toBe(true)
    expect(content).toContain('Next action')
    expect(content).toContain('Non-goals')
  })
})

// Runs the `handoff` command in a fresh thread and returns the text sent to the live session.
async function requestText(msg: Record<string, unknown> = {}, selection?: { model: string; engine: any }): Promise<string> {
  return withHandoffThread(async ({ intercept, delivered }) => {
    await intercept(msg, selection)
    expect(delivered.length).toBe(1)
    return delivered[0].content
  })
}

test('handoff command: with no template, the built-in request names whoever typed it, or "the user"', async () => {
  const text = await requestText({ authorUsername: 'dan' })
  expect(text).toStartWith('[system] dan asked you to hand off')
  expect(text).toContain('Open questions for dan;')
  expect(text).not.toContain('Sam')
  const anon = await requestText()
  expect(anon).toStartWith('[system] the user asked you to hand off')
  expect(anon).toContain('Open questions for the user;')
})

test('handoff command: departing.md replaces the built-in request, placeholders filled, unknown ones kept', async () => {
  const file = join(HANDOFF_TEMPLATE_DIR, 'departing.md')
  mkdirSync(HANDOFF_TEMPLATE_DIR, { recursive: true })
  try {
    writeFileSync(file, '\n  {{requester}} {{session}} {{artifact}} {{model}} {{unknown}}\n\n')
    const text = await requestText({ authorUsername: 'dan' }, { model: 'claude-opus-5-5', engine: 'claude' })
    const [requester, session, artifact, model, unknown] = text.split(' ')
    expect([requester, session, model, unknown]).toEqual(['dan', 'pulse', 'claude-opus-5-5', '{{unknown}}'])
    expect(artifact).toMatch(new RegExp(`^${join(STATE_DIR, 'handoffs', 'pulse-').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\d+\\.md$`))
  } finally {
    rmSync(file, { force: true })
  }
})

test('handoff command: a whitespace-only departing.md falls back to the built-in request', async () => {
  const file = join(HANDOFF_TEMPLATE_DIR, 'departing.md')
  mkdirSync(HANDOFF_TEMPLATE_DIR, { recursive: true })
  try {
    writeFileSync(file, '  \n\t\n')
    const text = await requestText({ authorUsername: 'dan' })
    expect(text).toStartWith('[system] dan asked you to hand off')
    expect(text).toContain('Non-goals')
  } finally {
    rmSync(file, { force: true })
  }
})

test('handoff command: departing.md is re-read on every handoff, so an edit applies without a restart', async () => {
  const file = join(HANDOFF_TEMPLATE_DIR, 'departing.md')
  mkdirSync(HANDOFF_TEMPLATE_DIR, { recursive: true })
  try {
    writeFileSync(file, 'first {{session}}')
    expect(await requestText()).toBe('first pulse')
    writeFileSync(file, 'second {{session}}')
    expect(await requestText()).toBe('second pulse')
  } finally {
    rmSync(file, { force: true })
  }
})

// Runs the `handoff` command and returns what the thread is told.
async function noticeText(): Promise<string> {
  return withHandoffThread(async ({ intercept, sent }) => {
    await intercept({ authorUsername: 'dan' })
    await Bun.sleep(0)
    expect(sent.length).toBe(1)
    return sent[0]
  })
}

test('handoff command: the built-in thread notice says to peek before killing', async () => {
  const text = await noticeText()
  expect(text).toContain('`pulse`')
  expect(text).toContain('`peek` it before you `kill`')
})

test('handoff command: notice.md replaces the thread notice, re-read each time, placeholders filled', async () => {
  const file = join(HANDOFF_TEMPLATE_DIR, 'notice.md')
  mkdirSync(HANDOFF_TEMPLATE_DIR, { recursive: true })
  try {
    writeFileSync(file, '🤝 {{session}} for {{requester}}')
    expect(await noticeText()).toBe('🤝 pulse for dan')
    writeFileSync(file, 'second {{session}}')
    expect(await noticeText()).toBe('second pulse')
    writeFileSync(file, '  \n')
    expect(await noticeText()).toContain('`peek` it before you `kill`')
  } finally {
    rmSync(file, { force: true })
  }
})

test('handoff command: a notice.md longer than one message is chunked, not dropped', async () => {
  const file = join(HANDOFF_TEMPLATE_DIR, 'notice.md')
  mkdirSync(HANDOFF_TEMPLATE_DIR, { recursive: true })
  try {
    writeFileSync(file, 'word '.repeat(gateway.maxMessageLength))
    await withHandoffThread(async ({ intercept, sent }) => {
      await intercept()
      await Bun.sleep(0)
      expect(sent.length).toBeGreaterThan(1)
      expect(sent.every(t => t.length <= gateway.maxMessageLength)).toBe(true)
    })
  } finally {
    rmSync(file, { force: true })
  }
})

test('handOff: deliverables, PR watches and the `handoff <model>` choice reach the successor; a second concurrent handoff is refused', async () => {
  const { handOff, handoffIO } = await import('../../app/session-lifecycle.js')
  const { getWatchesBySession, unwatchPr } = await import('../../connectors/github/pr-watch.js')
  const { seedPrWatch } = await import('./test-harness.js')
  const orig = { ...handoffIO }
  mk('ho-4', 'flint', 'ho-thread-4')
  const info = registry.get('ho-4')!
  Object.assign(info, { artifacts: ['pr#1'], description: 'd', handoffSelection: { model: 'gpt-5.6-sol', engine: 'codex' } })
  seedPrWatch('https://github.com/o/r/pull/9', 'ho-thread-4')
  let killOpts: any
  let spawned: any
  let release!: () => void
  const gate = new Promise<void>(r => { release = r })
  handoffIO.killSession = (async (i: any, _r: string, o: any) => { await gate; killOpts = o; registry.delete(i.sessionId) }) as any
  handoffIO.doSpawnSession = (async (_t: string, _c?: string, _m?: string, o?: any) => { spawned = o; mk('ho-5', 'fresh', 'ho-thread-4'); return { name: 'fresh', sessionId: 'ho-5', threadId: 'ho-thread-4', url: '' } }) as any
  try {
    const first = handOff(info, '/h.md')
    const second = handOff(info, '/h.md')  // waits on the thread's lock, then finds the session already replaced
    release()
    expect((await first).name).toBe('fresh')
    await expect(second).rejects.toThrow('already handing off')
    expect(spawned).toMatchObject({ handedOffFrom: 'flint', carryOver: { artifacts: ['pr#1'], description: 'd' }, model: 'gpt-5.6-sol', engine: 'codex' })
    expect(killOpts).toMatchObject({ keepWatches: true })  // the thread goes on: its watch stays, and now reaches the successor
    expect(getWatchesBySession('ho-5').map(w => w.prUrl)).toEqual(['https://github.com/o/r/pull/9'])
  } finally {
    Object.assign(handoffIO, orig)
    unwatchPr('https://github.com/o/r/pull/9'); registry.delete('ho-4'); registry.delete('ho-5')
  }
})

test('successor prompt: no arriving.md leaves the prompt as built without one', async () => {
  const { handoffArrival } = await import('../../app/session-lifecycle.js')
  const { buildHandoffPrompt } = await import('../../shared/prompts/session.js')
  const p = { sessionId: 's-1', tmuxName: 'fresh', threadId: 'th-1', topic: 't', originFrom: 'flint', artifact: '/h.md' }
  const arrival = handoffArrival({ artifact: '/h.md' }, { from: 'flint', session: 'fresh', cwd: '/w', worktree: '', branch: '' })
  expect(arrival).toBeUndefined()
  expect(buildHandoffPrompt({ ...p, arrival })).toBe(buildHandoffPrompt(p))
  // Pinned to the bytes main produced before arriving.md could replace behavior lines.
  expect(buildHandoffPrompt(p)).toBe("You are fresh, a session created by handoff from flint. Topic: <request>t</request>\n\nYour chat thread chat_id is th-1. Your session_id is s-1.\nRead your handoff context from `/h.md`, then read your memory files.\nAfter reading the artifact, append a \"### Reception (by fresh)\" section to the artifact file noting what oriented you immediately, what needed code verification, and what was missing.\nSend a greeting to your thread using reply(chat_id=th-1). In your greeting, include one sentence on what the previous session was working on and one sentence on where this session is heading.\nThen call set_description(session_id=\"s-1\", description=\"...\") to name this thread. Lead with the domain if one is clear. 5 words max. Rewrite it whenever your focus shifts — the thread name updates live.\nAfter greeting, begin executing the Next action from the artifact immediately. Do not wait for user input unless there are critical questions that need the user's answer.")
})

test('successor prompt: arriving.md is filled, placed after the context line, and replaces the built-in arrival behavior', async () => {
  const { handoffArrival } = await import('../../app/session-lifecycle.js')
  const { buildHandoffPrompt } = await import('../../shared/prompts/session.js')
  const file = join(HANDOFF_TEMPLATE_DIR, 'arriving.md')
  mkdirSync(HANDOFF_TEMPLATE_DIR, { recursive: true })
  try {
    writeFileSync(file, 'Arriving {{session}} from {{from}} via {{artifact}} on {{branch}} in {{cwd}}.\n')
    const arrival = handoffArrival({ artifact: '/h.md' }, { from: 'flint', session: 'fresh', cwd: '/w', worktree: '/w', branch: 'feat/x' })
    expect(arrival).toBe('Arriving fresh from flint via /h.md on feat/x in /w.')
    const lines = buildHandoffPrompt({ sessionId: 's-1', tmuxName: 'fresh', threadId: 'th-1', topic: 't', originFrom: 'flint', artifact: '/h.md', arrival }).split('\n')
    const at = lines.indexOf(arrival!)
    expect(lines[at - 1]).toStartWith('Read your handoff context from `/h.md`')
    // Plumbing stays.
    expect(lines[0]).toBe('You are fresh, a session created by handoff from flint. Topic: <request>t</request>')
    expect(lines).toContain('Your chat thread chat_id is th-1. Your session_id is s-1.')
    expect(lines[at + 1]).toBe('Send a greeting to your thread using reply(chat_id=th-1).')
    expect(lines[at + 2]).toStartWith('Then call set_description(session_id="s-1"')
    expect(lines.length).toBe(at + 3)
    // The built-in behavior it replaces does not leak through.
    const prompt = lines.join('\n')
    expect(prompt).not.toContain('### Reception')
    expect(prompt).not.toContain('In your greeting, include')
    expect(prompt).not.toContain('begin executing the Next action')
  } finally {
    rmSync(file, { force: true })
  }
})

test('templates live under <STATE_DIR>/actions/handoff', () => {
  expect(HANDOFF_TEMPLATE_DIR).toBe(join(STATE_DIR, 'actions', 'handoff'))
})

test('handoffSpawnOpts carries the predecessor\'s claude session id, and none for a Codex predecessor', async () => {
  const { handoffSpawnOpts } = await import('../../app/session-lifecycle.js')
  mk('ho-6', 'flint', 'ho-thread-6')
  try {
    const info = registry.get('ho-6')!
    info.claudeSessionId = 'abc-123'
    expect(handoffSpawnOpts(info, '/h.md').handoffFromClaudeSessionId).toBe('abc-123')
    info.engine = 'codex'
    expect(handoffSpawnOpts(info, '/h.md').handoffFromClaudeSessionId).toBeUndefined()
  } finally {
    registry.delete('ho-6')
  }
})

test('handoffSpawnOpts: the successor starts where its predecessor launched (a specialist\'s workdir), while that folder exists', async () => {
  const { handoffSpawnOpts } = await import('../../app/session-lifecycle.js')
  mk('ho-7', 'flint', 'ho-thread-7')
  try {
    const info = registry.get('ho-7')!
    expect(handoffSpawnOpts(info, '/h.md').cwd).toBeUndefined()
    info.launchCwd = STATE_DIR
    expect(handoffSpawnOpts(info, '/h.md').cwd).toBe(STATE_DIR)
    info.launchCwd = join(STATE_DIR, 'gone')
    expect(handoffSpawnOpts(info, '/h.md').cwd).toBeUndefined()
  } finally {
    registry.delete('ho-7')
  }
})

test('arriving {{from_session}}: the predecessor\'s claude session id, empty when there is none (Codex)', async () => {
  const { handoffArrival } = await import('../../app/session-lifecycle.js')
  const file = join(HANDOFF_TEMPLATE_DIR, 'arriving.md')
  mkdirSync(HANDOFF_TEMPLATE_DIR, { recursive: true })
  const vars = { from: 'flint', session: 'fresh', cwd: '/w', worktree: '', branch: '' }
  try {
    writeFileSync(file, 'ask-predecessor [{{from_session}}]')
    expect(handoffArrival({ handoffFromClaudeSessionId: 'pred-1' }, vars)).toBe('ask-predecessor [pred-1]')
    expect(handoffArrival({}, vars)).toBe('ask-predecessor []')
  } finally {
    rmSync(file, { force: true })
  }
})

test('arriving {{from_transcript}}: the predecessor\'s transcript path when it exists, empty when the id is unknown', async () => {
  const { handoffArrival } = await import('../../app/session-lifecycle.js')
  const { projectsRoot } = await import('../../infra/usage.js')
  const projectDir = join(projectsRoot(), '-tmp-handoff-fixture')
  const transcript = join(projectDir, 'pred-1.jsonl')
  const file = join(HANDOFF_TEMPLATE_DIR, 'arriving.md')
  mkdirSync(projectDir, { recursive: true })
  mkdirSync(HANDOFF_TEMPLATE_DIR, { recursive: true })
  const vars = { from: 'flint', session: 'fresh', cwd: '/w', worktree: '', branch: '' }
  try {
    writeFileSync(transcript, '{}\n')
    writeFileSync(file, 'transcript=[{{from_transcript}}]')
    expect(handoffArrival({ handoffFromClaudeSessionId: 'pred-1' }, vars)).toBe(`transcript=[${transcript}]`)
    expect(handoffArrival({ handoffFromClaudeSessionId: 'no-such-id' }, vars)).toBe('transcript=[]')
    expect(handoffArrival({}, vars)).toBe('transcript=[]')
  } finally {
    rmSync(file, { force: true })
    rmSync(projectDir, { recursive: true, force: true })
  }
})

test('successor prompt: with arriving.md and a predecessor, the fork recipe stays and the built-in behavior is gone', async () => {
  const { buildHandoffPrompt } = await import('../../shared/prompts/session.js')
  const p = { sessionId: 's-2', tmuxName: 'fresh', threadId: 'th-2', topic: 't', originFrom: 'flint', artifact: '/h.md', arrival: 'Run /workstream-orient.', hasPredecessor: true, canAsk: true }
  const lines = buildHandoffPrompt(p).split('\n')
  const at = lines.indexOf('Run /workstream-orient.')
  expect(lines[at + 1]).toStartWith('If a question comes up that only flint can answer, call ask_predecessor(question)')
  expect(lines[at + 1]).toContain('spawn_session(fork_from="predecessor"')
  expect(lines[at + 2]).toBe('Send a greeting to your thread using reply(chat_id=th-2).')
  expect(lines.join('\n')).not.toMatch(/### Reception|In your greeting, include|begin executing the Next action/)
})

test('parseHandoffCommand: a note needs a separator; a chat line that starts with "handoff" is not a command', async () => {
  const { parseHandoffCommand } = await import('../../app/command-patterns.js')
  expect(parseHandoffCommand('handoff')).toEqual({})
  expect(parseHandoffCommand('/handoff opus')).toEqual({ model: 'opus' })
  expect(parseHandoffCommand('handoff: So next session can listen to each of these PRs')).toEqual({ note: 'So next session can listen to each of these PRs' })
  expect(parseHandoffCommand('handoff opus: watch CI\nand refine')).toEqual({ model: 'opus', note: 'watch CI\nand refine' })
  expect(parseHandoffCommand('handoff neon: finish the docs')).toEqual({ model: 'neon', note: 'finish the docs' })
  expect(parseHandoffCommand('handoff omp-sonnet: finish the docs')).toEqual({ model: 'omp-sonnet', note: 'finish the docs' })
  expect(parseHandoffCommand('Handoff Neon - finish the docs')).toEqual({ model: 'Neon', note: 'finish the docs' })
  expect(parseHandoffCommand('Handoff sonnet:let\'s do A')).toEqual({ model: 'sonnet', note: 'let\'s do A' })
  expect(parseHandoffCommand('handoff: ')).toEqual({})
  expect(parseHandoffCommand('handoff - ')).toEqual({})
  // Chat, not commands:
  expect(parseHandoffCommand('handoff status: is it done?')).toBeNull()   // not a model before the note
  expect(parseHandoffCommand('handoff-related bug in the tool')).toBeNull()
  // The dash form still works:
  expect(parseHandoffCommand('handoff - note')).toEqual({ note: 'note' })
  expect(parseHandoffCommand('handoff opus - note')).toEqual({ model: 'opus', note: 'note' })
  expect(parseHandoffCommand('Handoff — x')).toEqual({ note: 'x' })
  expect(parseHandoffCommand('handoff – en dash')).toEqual({ note: 'en dash' })
  expect(parseHandoffCommand('handoff looks broken, why?')).toBeNull()
  expect(parseHandoffCommand('handoffs are slow')).toBeNull()
  expect(parseHandoffCommand('please handoff')).toBeNull()
})

test('handoff command: a note reaches the built-in request and {{note}}; none leaves no trace', async () => {
  const file = join(HANDOFF_TEMPLATE_DIR, 'departing.md')
  try {
    await withHandoffThread(async ({ info, intercept, delivered }) => {
      const run = (note?: string) => intercept({ authorUsername: 'dan' }, undefined, note)
      await run('watch the PRs')
      expect(delivered[0].content).toContain('Their note for the next session: "watch the PRs".')
      expect(info.handoffNote?.text).toBe('watch the PRs')
      expect(info.handoffNote?.artifact).toMatch(/handoffs\/pulse-\d+\.md$/)
      await run()
      expect(delivered[1].content).not.toContain('Their note for the next session')
      expect(info.handoffNote).toBeUndefined()
      mkdirSync(HANDOFF_TEMPLATE_DIR, { recursive: true })
      writeFileSync(file, 'note=[{{note}}]')
      await run('x y')
      expect(delivered[2].content).toBe('note=[x y]')
    })
  } finally {
    rmSync(file, { force: true })
  }
})

test('handoff note: carried to the successor spawn, quoted in its prompt, and filled into arriving {{note}}', async () => {
  const { handoffSpawnOpts, handoffArrival } = await import('../../app/session-lifecycle.js')
  const { buildHandoffPrompt } = await import('../../shared/prompts/session.js')
  mk('ho-7', 'flint', 'ho-thread-7')
  const info = registry.get('ho-7')!
  try {
    expect(handoffSpawnOpts(info, '/h.md').handoffNote).toBeUndefined()
    info.handoffNote = { text: 'watch the PRs', artifact: '/h.md' }
    // A later handoff to a different letter (an abandoned request, then the session's own handoff) drops the note.
    expect(handoffSpawnOpts(info, '/other.md').handoffNote).toBeUndefined()
    const opts = handoffSpawnOpts(info, '/h.md')
    expect(opts.handoffNote).toBe('watch the PRs')
    const p = { sessionId: 's', tmuxName: 'fresh', threadId: 't', topic: 'x', originFrom: 'flint', artifact: '/h.md' }
    expect(buildHandoffPrompt({ ...p, note: opts.handoffNote })).toContain(`in the requester's words: "<request>watch the PRs</request>".`)
    expect(buildHandoffPrompt(p)).not.toContain("requester's words")
    mkdirSync(HANDOFF_TEMPLATE_DIR, { recursive: true })
    writeFileSync(join(HANDOFF_TEMPLATE_DIR, 'arriving.md'), 'n={{note}}')
    expect(handoffArrival(opts, { from: 'flint', session: 'fresh', cwd: '', worktree: '', branch: '' })).toBe('n=watch the PRs')
  } finally {
    rmSync(join(HANDOFF_TEMPLATE_DIR, 'arriving.md'), { force: true })
    registry.delete('ho-7')
  }
})

test('isHandoffNearMiss: an attempted note that did not parse is flagged; chat and real commands are not', async () => {
  const { isHandoffNearMiss } = await import('../../app/command-patterns.js')
  for (const t of ['handoff -- note', 'handoff -note', 'handoff- note', 'handoff status: is it done?', 'handoff status - is it done?'])
    expect([t, isHandoffNearMiss(t)]).toEqual([t, true])
  for (const t of ['handoff: note', 'handoff opus: note', 'handoff neon: note', 'handoff omp-sonnet: note', 'handoff - note', 'handoff opus - note', 'handoff neon - note', 'handoff', 'handoff opus', 'handoff neon', 'handoff-related bug', 'handoff looks broken', 'handoffs are slow', 'please handoff: x'])
    expect([t, isHandoffNearMiss(t)]).toEqual([t, false])
})

test('handoff command: a note is confirmed under the notice, local or built-in', async () => {
  const file = join(HANDOFF_TEMPLATE_DIR, 'notice.md')
  try {
    await withHandoffThread(async ({ intercept, sent }) => {
      const run = (note?: string) => intercept({}, undefined, note)
      await run('watch the PRs\nand refine'); await Bun.sleep(0)
      expect(sent[0]).toEndWith('\n> Note to pass on: watch the PRs\n> and refine')
      await run(); await Bun.sleep(0)
      expect(sent[1]).not.toContain('Note to pass on')
      mkdirSync(HANDOFF_TEMPLATE_DIR, { recursive: true })
      writeFileSync(file, 'local')
      await run('x'); await Bun.sleep(0)
      expect(sent[2]).toBe('local\n> Note to pass on: x')
    })
  } finally {
    rmSync(file, { force: true })
  }
})

test('the echoed note cannot ping: mentions are defused', async () => {
  await withHandoffThread(async ({ intercept, sent }) => {
    await intercept({}, undefined, 'tell @everyone and <@&123>')
    await Bun.sleep(0)
    expect(sent[0]).not.toContain('@everyone')
    expect(sent[0]).toContain('@\u200beveryone')
  })
})

test('handoffNoteFate: same letter however spelled is carried; another letter is dropped; no note is none', async () => {
  const { handoffNoteFate, handoffSpawnOpts } = await import('../../app/session-lifecycle.js')
  const { mkdtempSync, writeFileSync: wf, realpathSync } = await import('fs')
  const { tmpdir } = await import('os')
  const d = mkdtempSync(join(tmpdir(), 'fate-'))   // /var/… on macOS, which realpaths to /private/var/…
  const letter = join(d, 'l.md'); wf(letter, 'x')
  mk('ho-10', 'flint', 'ho-thread-10')
  const info = registry.get('ho-10')!
  try {
    expect(handoffNoteFate(info, letter)).toEqual({ kind: 'none' })
    info.handoffNote = { text: 'n', artifact: letter }
    expect(handoffNoteFate(info, realpathSync(letter))).toEqual({ kind: 'carried', text: 'n' })
    expect(handoffNoteFate(info, join(d, '.', 'l.md'))).toEqual({ kind: 'carried', text: 'n' })
    expect(handoffSpawnOpts(info, realpathSync(letter)).handoffNote).toBe('n')
    expect(handoffNoteFate(info, join(d, 'other.md'))).toEqual({ kind: 'dropped', requested: letter })
    expect(handoffSpawnOpts(info, join(d, 'other.md')).handoffNote).toBeUndefined()
  } finally {
    registry.delete('ho-10'); rmSync(d, { recursive: true, force: true })
  }
})

test('handoff tool: the handed-off message says whether the note reached the successor', async () => {
  const d = mkdtempSync(join(tmpdir(), 'fate-'))
  const asked = join(d, 'asked.md'), other = join(d, 'other.md'); writeFileSync(asked, '# Next action\ny\n'); writeFileSync(other, '# Next action\ny\n')
  try {
    for (const [letter, expected] of [[asked, 'Your note was passed on.'], [other, 'Your note was **not** passed on']] as const) {
      await withHandoffThread(async ({ info, sent }) => {
        info.handoffNote = { text: 'n', artifact: asked }
        await executeTool('handoff', { path: letter }, info.sessionId)
        await waitFor(() => sent.some(t => t.includes('handed off')))
        expect(sent.at(-1)).toContain(expected)
      }, 'flint')
    }
  } finally {
    rmSync(d, { recursive: true, force: true })
  }
})

// What a handoff request ties itself to: the `handoff` command's own message, or nothing when the daemon starts it.
async function requestTies(start: (t: HandoffThread) => Promise<void> | void) {
  return withHandoffThread(async t => {
    const reacted: unknown[][] = [], replyTo: unknown[] = []
    ;(gateway as any).react = async (...a: unknown[]) => { reacted.push(a) }
    ;(gateway as any).send = async (_c: string, _text: string, o?: { replyTo?: string }) => { replyTo.push(o?.replyTo); return { id: 'm' } }
    await start(t)
    await Bun.sleep(0)
    return { reacted, replyTo, meta: t.delivered[0].meta }
  })
}

test('handoff command: reacts 🤝 to the command message, replies to it, and tags the request with it', async () => {
  const r = await requestTies(t => t.intercept({ id: 'cmd-1' }))
  expect(r.reacted.map(a => [a[1], a[2]])).toEqual([['cmd-1', '🤝']])
  expect(r.replyTo).toEqual(['cmd-1'])
  expect(r.meta.message_id).toBe('cmd-1')
})

test('handoff command typed by the operator always goes ahead even when the session is complete', async () => {
  const r = await requestTies(t => {
    t.info.progress = { inFlight: 'done', next: 'none', needsYou: [], at: Date.now(), phase: ['complete'] }
    return t.intercept({ id: 'cmd-complete' })
  })
  expect(r.reacted.map(a => [a[1], a[2]])).toEqual([['cmd-complete', '🤝']])
  expect(r.replyTo).toEqual(['cmd-complete'])
})

test('a daemon-started handoff has no message to react to or reply to', async () => {
  const r = await requestTies(async t => { requestHandoff(t.info, { channelId: t.info.threadId, threadId: t.info.threadId }) })
  expect(r.reacted).toEqual([])
  expect(r.replyTo).toEqual([undefined])
  expect(r.meta.message_id).toBe('')
})

test('a handoff successor starts without read_only, and keeps any other blocked tools', async () => {
  const { handoffSpawnOpts, READ_ONLY_DISALLOWED_TOOLS } = await import('../../app/session-lifecycle.js')
  mk('ho-ro', 'flint', 'ho-thread-ro')
  try {
    const info = registry.get('ho-ro')!
    info.disallowedTools = [...READ_ONLY_DISALLOWED_TOOLS]
    expect(handoffSpawnOpts(info, '/h.md').carryOver!.disallowedTools).toBeUndefined()
    info.disallowedTools = [...READ_ONLY_DISALLOWED_TOOLS, 'WebFetch']
    expect(handoffSpawnOpts(info, '/h.md').carryOver!.disallowedTools).toEqual(['WebFetch'])
  } finally {
    registry.delete('ho-ro')
  }
})

test('a handoff successor never inherits its grandparent as predecessor', async () => {
  const { handoffSpawnOpts } = await import('../../app/session-lifecycle.js')
  mk('ho-gp', 'flint', 'ho-thread-gp')
  try {
    const info = registry.get('ho-gp')!
    info.predecessor = { engine: 'claude', fork: { claudeSessionId: 'grandparent', parentName: 'elder' }, cwd: '/x' } as any
    // No Claude session id of its own: predecessorOf has nothing to hand on.
    const opts = handoffSpawnOpts(info, '/h.md')
    expect(opts.predecessor).toBeUndefined()
    expect(opts.carryOver!.predecessor).toBeUndefined()
  } finally {
    registry.delete('ho-gp')
  }
})

test('handoffSpawnOpts carries sessionType into the successor spawn (#442)', async () => {
  const { handOff, handoffIO, handoffSpawnOpts } = await import('../../app/session-lifecycle.js')
  const orig = { ...handoffIO }
  mk('ho-mo', 'flint', 'ho-thread-mo')
  try {
    const info = registry.get('ho-mo')!
    expect(handoffSpawnOpts(info, '/h.md').sessionType).toBe('thread_owner')
    info.sessionType = 'master_orchestrator'
    expect(handoffSpawnOpts(info, '/h.md').sessionType).toBe('master_orchestrator')

    let spawnedOpts: any
    handoffIO.killSession = (async (i: any) => { registry.delete(i.sessionId) }) as any
    handoffIO.doSpawnSession = (async (_t: string, _c?: string, _m?: string, o?: any) => {
      spawnedOpts = o
      mk('ho-mo-2', 'fresh', 'ho-thread-mo')
      return { name: 'fresh', sessionId: 'ho-mo-2', threadId: 'ho-thread-mo', url: '' }
    }) as any
    await handOff(info, '/h.md')
    expect(spawnedOpts.sessionType).toBe('master_orchestrator')
  } finally {
    Object.assign(handoffIO, orig)
    registry.delete('ho-mo')
    registry.delete('ho-mo-2')
  }
})
