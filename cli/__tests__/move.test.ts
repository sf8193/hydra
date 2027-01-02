// `hydra move`: the source session is stopped only after the target's import answers ok, every preflight refusal happens before
// anything is copied, imported or killed, and the source's Claude dir never comes from this process's environment.
import { describe, test, expect, beforeEach, afterEach, spyOn } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { homedir, tmpdir } from 'os'
import { join } from 'path'
import { envClaudeDir, moveDeps, parseMoveArgs, runMove, type MoveOpts } from '../move.js'
import { OWES_REPLY_NEXT } from '../../infra/home-status.js'
import { SPAWNING_REQUEST_TIMEOUT_MS } from '../helpers.js'
import { EX_ALREADY_THERE } from '../../shared/cli-protocol.js'
import { platformStateDir, SPECIALIST_THREADS } from '../../shared/constants.js'

let root: string, src: string, dst: string, srcClaude: string, dstClaude: string
let calls: { daemon: 'src' | 'dst'; command: string; params: any; timeout?: number }[]
let replies: Record<string, { ok: boolean; data?: unknown; error?: string; exitCode?: number }>
let out: string[]
let scratch: string[]
const real = { ...moveDeps }
let spies: { mockRestore(): void }[]
const CONFIG_DIR = process.env.CLAUDE_CONFIG_DIR

const session = { sessionId: 's1', tmuxName: 'haze', threadId: 't1', claudeSessionId: 'cid-1', engine: 'claude', sessionType: 'thread_owner', sessionMetadata: { model: 'opus', cwd: tmpdir() } }
const tree = { repo: '/r', path: '/r/w', branch: 'b', birthtimeMs: 7 }
const json = (path: string, value: unknown) => writeFileSync(path, JSON.stringify(value))
const record = (patch: object = {}) => json(join(src, 'sessions.json'), [{ ...session, ...patch }])
const claudeStatus = (status: string) => json(join(srcClaude, 'sessions', '1.json'), { tmux: 'haze:@1.%1', sessionId: 'cid-1', status, pid: process.pid })
const run = (patch: Partial<MoveOpts> = {}) => runMove({ name: 'haze', srcStateDir: src, dstStateDir: dst, fromPlatform: 'discord', dryRun: false, json: false, ...patch })
const sent = () => calls.map(c => `${c.daemon}:${c.command}`)
const acted = () => sent().filter(c => c === 'dst:import' || c === 'src:kill')
const copied = () => existsSync(join(dstClaude, 'projects', '-work', 'cid-1.jsonl'))

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'move-'))
  ;[src, dst, srcClaude, dstClaude] = ['src', 'dst', 'src-claude', 'dst-claude'].map(d => join(root, d))
  for (const d of [src, dst, join(srcClaude, 'sessions'), join(srcClaude, 'projects', '-work')]) mkdirSync(d, { recursive: true })
  writeFileSync(join(src, '.env'), `CLAUDE_CONFIG_DIR=${srcClaude}\n`)
  writeFileSync(join(srcClaude, 'projects', '-work', 'cid-1.jsonl'), '{}\n')
  record()
  json(join(src, 'threads.json'), [{ threadId: 't1', topic: 'the topic', description: 'the description' }])
  calls = []
  scratch = []
  out = []
  replies = {
    'src:list': { ok: true, data: [{ sessionId: 's1', status: 'idle' }] },
    'src:health': { ok: true, data: { keepWorktree: true, movesWaits: true } },
    'dst:health': { ok: true, data: { claudeConfigDir: dstClaude, groups: ['ops'], movesWaits: true } },
    'src:waits-pause': { ok: true, data: { waits: [] } },
    'dst:import': { ok: true, data: { name: 'haze', threadId: 'w1' } },
    'src:kill': { ok: true, data: {} },
  }
  moveDeps.scratchpads = () => scratch
  moveDeps.send = async (sock, req, timeout) => {
    const daemon = sock === join(src, 'daemon.sock') ? 'src' : 'dst'
    calls.push({ daemon, command: req.command, params: req.params, timeout })
    return { type: 'cli-response', command: req.command, id: req.id, ...replies[`${daemon}:${req.command}`]! }
  }
  const keep = (line: unknown) => { out.push(String(line)) }
  spies = [spyOn(console, 'log').mockImplementation(keep), spyOn(console, 'error').mockImplementation(keep)]
})
afterEach(() => {
  Object.assign(moveDeps, real)
  for (const s of spies) s.mockRestore()
  if (CONFIG_DIR === undefined) delete process.env.CLAUDE_CONFIG_DIR
  else process.env.CLAUDE_CONFIG_DIR = CONFIG_DIR
  rmSync(root, { recursive: true, force: true })
})

describe('hydra move arguments', () => {
  test('reads every flag', () => {
    expect(parseMoveArgs(['haze', '--from', 'discord', '--group', 'none', '--dry-run'])).toEqual({ name: 'haze', srcStateDir: platformStateDir('discord'), fromPlatform: 'discord', group: null, dryRun: true })
    expect(parseMoveArgs(['haze', '--from-state-dir', '/a', '--from-claude-dir', '/c', '--group', 'ops'])).toEqual({ name: 'haze', srcStateDir: '/a', fromClaudeDir: '/c', group: 'ops', dryRun: false })
  })

  test('refuses a missing name or source, an unknown flag and an unknown platform', () => {
    for (const args of [['--from', 'discord'], ['haze'], ['haze', '--from', 'irc'], ['haze', '--from'], ['haze', '--from', 'discord', '--force'], ['haze', 'x', '--from', 'discord']]) {
      expect(() => parseMoveArgs(args), args.join(' ')).toThrow()
    }
  })

  // hydra-web's wrapper sets CLAUDE_CONFIG_DIR to the target's dir: reading it would look for the transcript in the wrong place.
  test('takes a daemon\'s Claude dir from its .env, never this process\'s environment', async () => {
    process.env.CLAUDE_CONFIG_DIR = '/wrong'
    expect(envClaudeDir(src)).toBe(srcClaude)
    expect(envClaudeDir(dst)).toBe(join(homedir(), '.claude'))
    writeFileSync(join(dst, '.env'), 'CLAUDE_CONFIG_DIR=~/.claude-x\n')
    expect(envClaudeDir(dst)).toBe(join(homedir(), '.claude-x'))
    expect(await run()).toBe(0)
    expect(copied()).toBe(true)
  })
})

describe('hydra move preflight', () => {
  const refusals: [string, () => void, RegExp][] = [
    ['no such session', () => record({ tmuxName: 'other' }), /no session/],
    ['a dead session', () => record({ deadAt: 1 }), /revive it first/],
    ['another engine', () => record({ engine: 'codex' }), /only Claude/],
    ['a guest', () => record({ sessionType: 'thread_guest' }), /guest/],
    ['a specialist by policy', () => record({ policy: { specialist: 'ops' } }), /specialist/],
    ['a specialist by thread', () => json(join(src, SPECIALIST_THREADS), { ops: { threadId: 't1' } }), /specialist/],
    ['no conversation id', () => record({ claudeSessionId: undefined }), /no Claude session id/],
    ['a turn in progress', () => { replies['src:list'] = { ok: true, data: [{ sessionId: 's1', status: 'working' }] } }, /busy/],
    ['an owed reply', () => { replies['src:list'] = { ok: true, data: [{ sessionId: 's1', status: 'idle', holder: 'me', next: OWES_REPLY_NEXT }] } }, /busy/],
    ['an unanswered operator', () => { replies['src:list'] = { ok: true, data: [{ sessionId: 's1', status: 'needs_you', next: 'answer the operator' }] } }, /busy/],
    ['Claude mid-turn', () => claudeStatus('busy'), /currently busy/],
    ['a conversation cleared since hydra recorded it', () => json(join(srcClaude, 'sessions', '1.json'), { tmux: 'haze:@1.%1', sessionId: 'cid-2', status: 'idle', pid: process.pid }), /another conversation/],
    ['two Claudes under one name', () => { claudeStatus('idle'); json(join(srcClaude, 'sessions', '2.json'), { tmux: 'haze:@1.%2', sessionId: 'cid-1', status: 'idle', pid: process.pid }) }, /2 Claudes/],
    ['a background shell', () => claudeStatus('shell'), /currently shell/],
    ['no transcript', () => rmSync(join(srcClaude, 'projects'), { recursive: true }), /no transcript/],
    ['a worktree on an older source', () => { record({ worktree: { ...tree, path: root } }); replies['src:health'] = { ok: true, data: {} } }, /keep-worktree/],
    ['a scratchpad worktree on an older source', () => {
      mkdirSync(join(root, 'scratch', 'wt'), { recursive: true })
      writeFileSync(join(root, 'scratch', 'wt', '.git'), 'gitdir: /x\n')
      scratch = [join(root, 'scratch')]
      replies['src:health'] = { ok: true, data: {} }
    }, /keep-worktree/],
    ['a predecessor\'s scratchpad worktree on an older source', () => {
      json(join(src, 'threads.json'), [{ threadId: 't1', sessionHistory: [{ claudeSessionId: 'cid-0' }] }])
      mkdirSync(join(root, 'scratch', 'wt'), { recursive: true })
      writeFileSync(join(root, 'scratch', 'wt', '.git'), 'gitdir: /x\n')
      moveDeps.scratchpads = id => id === 'cid-0' ? [join(root, 'scratch')] : []
      replies['src:health'] = { ok: true, data: {} }
    }, /keep-worktree/],
    ['a specialist on an unmigrated source', () => json(join(src, 'specialists.json'), { ops: { threadId: 't1' } }), /specialist/],
    ['a working directory that is gone', () => record({ sessionMetadata: { cwd: join(root, 'gone') } }), /does not exist/],
    ['a source that does not answer health', () => { replies['src:health'] = { ok: false, error: 'connection timed out' } }, /health/],
    ['an older target', () => { replies['dst:health'] = { ok: true, data: {} } }, /too old/],
    ['a session on another host', () => record({ host: 'box' }), /runs on host/],
    ['a second, busy Claude under the same name', () => {
      claudeStatus('idle')
      json(join(srcClaude, 'sessions', '2.json'), { tmux: 'haze:@1.%2', sessionId: 'other', status: 'busy', pid: process.pid })
    }, /currently busy/],
    ['an adopted worktree on an older source', () => { record({ adoptedWorktrees: [{ ...tree, path: root }] }); replies['src:health'] = { ok: true, data: {} } }, /keep-worktree/],
    ['an unreachable target', () => { replies['dst:health'] = { ok: false, error: 'socket error' } }, /not reachable/],
  ]
  for (const [what, arrange, message] of refusals) {
    test(`refuses ${what}, touching nothing`, async () => {
      arrange()
      expect(await run()).toBe(1)
      expect(out.join('\n')).toMatch(message)
      expect(acted()).toEqual([])
      expect(copied()).toBe(false)
    })
  }

  test('refuses a group the target lacks, before anything is copied', async () => {
    expect(await run({ group: 'typo' })).toBe(1)
    expect(out.join('\n')).toContain('the target has no group typo')
    expect(copied()).toBe(false)
  })

  // Guards: a worktree left behind by an earlier handoff going unmentioned, when nothing will ever remove it.
  test('warns of a worktree from before a handoff, which the target will not track', async () => {
    mkdirSync(join(root, 'old', 'wt'), { recursive: true })
    writeFileSync(join(root, 'old', 'wt', '.git'), 'gitdir: /x\n')
    json(join(src, 'threads.json'), [{ threadId: 't1', topic: 'x', sessionHistory: [{ claudeSessionId: 'cid-0' }] }])
    moveDeps.scratchpads = id => id === 'cid-0' ? [join(root, 'old')] : []
    expect(await run()).toBe(0)
    expect(out.join('\n')).toContain('the target will not remove it')
  })

  test('refuses one daemon as both source and target', async () => {
    expect(await run({ dstStateDir: src })).toBe(1)
    expect(calls).toEqual([])
  })

  test('--dry-run prints the plan and the PR watches, and does nothing', async () => {
    json(join(src, 'pr-watches.json'), [{ prUrl: 'https://github.com/o/r/pull/1', threadId: 't1' }, { prUrl: 'https://github.com/o/r/pull/2', threadId: 't2' }])
    expect(await run({ dryRun: true })).toBe(0)
    expect(out.join('\n')).toContain('pull/1')
    expect(out.join('\n')).not.toContain('pull/2')
    expect(acted()).toEqual([])
    expect(copied()).toBe(false)
  })
})

describe('hydra move order', () => {
  test('a failed import leaves the source running', async () => {
    replies['dst:import'] = { ok: false, error: 'did not connect' }
    expect(await run()).toBe(1)
    expect(acted()).toEqual(['dst:import'])
  })

  // Guards: an idle session refused because it is the one to act next, on something it has put off.
  test('an idle session whose own next step is later work is moved', async () => {
    replies['src:list'] = { ok: true, data: [{ sessionId: 's1', status: 'idle', holder: 'me', next: 'run the monthly job on the 1st' }] }
    expect(await run()).toBe(0)
    expect(acted()).toEqual(['dst:import', 'src:kill'])
  })

  test('a chat moved before sends every id it has had, the one it leaves first', async () => {
    json(join(src, 'threads.json'), [{ threadId: 't1', topic: 'x', formerThreadIds: ['d9'] }])
    expect(await run()).toBe(0)
    expect(calls.find(c => c.command === 'import')!.params.formerThreadIds).toEqual(['t1', 'd9'])
  })

  test('carries active holds in --dry-run and forwards them to import', async () => {
    const hold = { id: 'h-1', dont: 'merge yet', until: 'operator approves', by: 'you' as const, setAt: 100, setBy: 'haze' }
    json(join(src, 'threads.json'), [{ threadId: 't1', topic: 'the topic', description: 'the description', holds: [hold], sessionHistory: [] }])
    expect(await run({ dryRun: true })).toBe(0)
    expect(out.join('\n')).toContain('holds: 1 active (carried over)')
    out = []
    expect(await run()).toBe(0)
    expect(calls.find(c => c.command === 'import')!.params.holds).toEqual([hold])
  })

  test('imports with the worktrees as recorded, waits for the spawn, then stops the source keeping them', async () => {
    record({ adoptedWorktrees: [{ ...tree, path: root }] })
    expect(await run({ group: null })).toBe(0)
    expect(acted()).toEqual(['dst:import', 'src:kill'])
    const imp = calls.find(c => c.command === 'import')!
    expect(imp.timeout).toBe(SPAWNING_REQUEST_TIMEOUT_MS)
    expect(imp.params).toMatchObject({ claudeSessionId: 'cid-1', cwd: tmpdir(), name: 'haze', topic: 'the topic', description: 'the description', model: 'opus', group: null, fromPlatform: 'discord', formerThreadIds: ['t1'], adoptedWorktrees: [{ ...tree, path: root }] })
    expect(calls.find(c => c.command === 'kill')!.params).toEqual({ name: 'haze', keepWorktree: true })
  })

  test('a copy that fails leaves the source running, with nothing imported', async () => {
    moveDeps.copy = () => { throw new Error('disk full') }
    expect(await run()).toBe(1)
    expect(acted()).toEqual([])
  })

  test('a dead record neither hides the live session nor counts as a copy running on the target', async () => {
    json(join(src, 'sessions.json'), [{ ...session, sessionId: 'old', deadAt: 1 }, session])
    json(join(dst, 'sessions.json'), [{ claudeSessionId: 'cid-1', deadAt: 1 }])
    expect(await run()).toBe(0)
    expect(copied()).toBe(true)
  })

  test('warns when the source wrote on during the move', async () => {
    const send = moveDeps.send
    moveDeps.send = async (sock, req, timeout) => {
      if (req.command === 'import') writeFileSync(join(srcClaude, 'projects', '-work', 'cid-1.jsonl'), '{}\n{}\n')
      return send(sock, req, timeout)
    }
    expect(await run()).toBe(0)
    expect(out.join('\n')).toContain('wrote to its conversation')
  })

  test('one Claude dir for both daemons: the target writing on is not reported as the source\'s', async () => {
    replies['dst:health'] = { ok: true, data: { claudeConfigDir: srcClaude, groups: [] } }
    const send = moveDeps.send
    moveDeps.send = async (sock, req, timeout) => {
      if (req.command === 'kill') writeFileSync(join(srcClaude, 'projects', '-work', 'cid-1.jsonl'), '{}\n{}\n')
      return send(sock, req, timeout)
    }
    expect(await run()).toBe(0)
    expect(out.join('\n')).not.toContain('wrote to its conversation')
  })

  test('a failed stop says the session runs twice, and a retry that finds it imported stops the source', async () => {
    replies['src:kill'] = { ok: false, error: 'boom' }
    expect(await run()).toBe(1)
    expect(out.join('\n')).toContain('IS now live on the target')
    replies['src:kill'] = { ok: true, data: {} }
    replies['dst:import'] = { ok: true, data: { name: 'haze', threadId: 'w1', alreadyImported: true } }
    calls = []
    // The target's copy is live by now: a source that wrote on since must not replace it.
    json(join(dst, 'sessions.json'), [{ claudeSessionId: 'cid-1' }])
    moveDeps.copy = () => { throw new Error('copied over a live transcript') }
    expect(await run()).toBe(0)
    expect(acted()).toEqual(['dst:import', 'src:kill'])
  })
})

describe('hydra move and the waits of the session', () => {
  const wait = { id: 'w-1', at: 5_000, why: 'the build', note: 'read the log', setAt: 100, setBy: 'haze' }
  const waiting = (waits: object[] = [wait]) => {
    json(join(src, 'threads.json'), [{ threadId: 't1', topic: 'the topic', waits, sessionHistory: [] }])
    replies['src:waits-pause'] = { ok: true, data: { waits } }
  }
  const pauses = () => calls.filter(c => c.command === 'waits-pause').map(c => c.params)

  test('pauses them before the copy, sends what the source answers, and stops the source last', async () => {
    waiting()
    const asked = { ...wait, id: 'w-2', why: 'set since the file was read' }
    replies['src:waits-pause'] = { ok: true, data: { waits: [wait, asked] } }
    const copy = moveDeps.copy
    moveDeps.copy = (...a) => { expect(sent()).toContain('src:waits-pause'); return copy(...a) }
    expect(await run()).toBe(0)
    expect(sent().slice(-3)).toEqual(['src:waits-pause', 'dst:import', 'src:kill'])
    expect(calls.find(c => c.command === 'import')!.params.waits).toEqual([wait, asked])
    expect(pauses()).toEqual([{ name: 'haze', paused: true }])
    expect(out.join('\n')).toContain('waits: 2 pending (carried over)')
  })

  test('--dry-run counts them and pauses nothing', async () => {
    waiting()
    expect(await run({ dryRun: true })).toBe(0)
    expect(out.join('\n')).toContain('waits: 1 pending (carried over)')
    expect(pauses()).toEqual([])
  })

  // Guards: a move that drops what the session asks of the operator without a word.
  test('open items go along, and a target too old to take them is refused by name of what is lost', async () => {
    const item = { key: 'Wire', normKey: 'wire', on: { kind: 'me' }, text: 'send it', rev: 1, createdAt: 1, updatedAt: 1, life: { state: 'open' } }
    json(join(src, 'threads.json'), [{ threadId: 't1', topic: 'the topic', items: [item, { key: 'bad' }] }])
    expect(await run()).toBe(1)
    expect([out.join('\n'), acted(), copied()]).toEqual([expect.stringContaining('would lose its 1 open item (Wire): the target daemon is too old'), [], false])
    Object.assign(replies['dst:health']!.data as object, { movesItems: true })
    out = []
    expect(await run()).toBe(0)
    expect(calls.find(c => c.command === 'import')!.params).toMatchObject({ items: [item] })
    expect(out.join('\n')).toMatch(/items: 1 open[^]*malformed item/)
    // A retry says what the first try took, not what the source has now.
    replies['dst:import'] = { ok: true, data: { name: 'haze', threadId: 'w1', alreadyImported: true } }
    json(join(dst, 'threads.json'), [{ threadId: 'w1' }])
    out = []
    expect(await run({ json: true })).toBe(0)
    expect(JSON.parse(out.at(-1)!).items).toEqual([])
  })

  test.each(['src', 'dst'])('a %s daemon too old to move them is refused by name of what is lost, touching nothing; with no waits it moves', async old => {
    waiting()
    const { movesWaits: _, ...data } = replies[`${old}:health`]!.data as Record<string, unknown>
    replies[`${old}:health`] = { ok: true, data }
    expect(await run()).toBe(1)
    expect(out.join('\n')).toContain('would lose its 1 wait (the build)')
    expect(out.join('\n')).toContain(old === 'src' ? 'the source daemon is too old' : 'the target daemon is too old')
    expect([...acted(), ...pauses()]).toEqual([])
    expect(copied()).toBe(false)
    waiting([])
    expect(await run()).toBe(0)
    expect(pauses()).toEqual([])
  })

  test('a source that will not pause them (a wake on its way) is not moved', async () => {
    waiting()
    replies['src:waits-pause'] = { ok: false, error: 'haze is being woken for a wait right now' }
    expect(await run()).toBe(1)
    expect(out.join('\n')).toContain('being woken for a wait')
    expect(acted()).toEqual([])
    expect(copied()).toBe(false)
  })

  test('a copy or an import that fails lets them go on, on the source', async () => {
    waiting()
    replies['dst:import'] = { ok: false, error: 'did not connect' }
    expect(await run()).toBe(1)
    expect(pauses()).toEqual([{ name: 'haze', paused: true }, { name: 'haze', paused: false }])
    calls = []
    moveDeps.copy = () => { throw new Error('disk full') }
    expect(await run()).toBe(1)
    expect(out.join('\n')).toContain('disk full')
    expect(pauses()).toEqual([{ name: 'haze', paused: true }, { name: 'haze', paused: false }])
    expect(acted()).toEqual([])
  })

  // The target may have taken the session, and its waits, without the answer arriving.
  test('an import that does not answer, and a stop that fails, leave them paused', async () => {
    waiting()
    const send = moveDeps.send
    moveDeps.send = async (sock, req, timeout) => { const r = await send(sock, req, timeout); if (req.command === 'import') throw new Error('timed out'); return r }
    expect(await run()).toBe(1)
    expect(pauses()).toEqual([{ name: 'haze', paused: true }])
    expect(out.join('\n')).toContain('stay paused on the source for up to 10m')
    moveDeps.send = send
    replies['src:kill'] = { ok: false, error: 'boom' }
    calls = []
    expect(await run()).toBe(1)
    expect(pauses()).toEqual([{ name: 'haze', paused: true }])
  })

  test('a target that already has the conversation, or is still taking it: they stay paused', async () => {
    waiting()
    replies['dst:import'] = { ok: false, error: 'already runs here', exitCode: EX_ALREADY_THERE }
    expect(await run()).toBe(1)
    expect(pauses()).toEqual([{ name: 'haze', paused: true }])
    expect(out.join('\n')).toContain('stay paused on the source')
  })

  test('a retry that finds the session imported says which waits the target does not have', async () => {
    waiting([wait, { ...wait, id: 'w-2', why: 'set since the first try' }])
    replies['dst:import'] = { ok: true, data: { name: 'haze', threadId: 'w1', alreadyImported: true } }
    json(join(dst, 'threads.json'), [{ threadId: 'w1', waits: [wait] }])
    expect(await run()).toBe(0)
    expect(out.join('\n')).toContain('set since the first try')
    expect(out.join('\n')).not.toContain('the build')
  })
})
