import { afterAll, beforeAll, expect, test } from 'bun:test'
import { mkdirSync, readdirSync, readlinkSync } from 'fs'
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { dirname, join } from 'path'
import { discord } from '../../shared/gateways/discord.js'
import { AGY_API_KEY_FILE, AgyEngine, agySettings } from '../../engines/agy-engine.js'
import { ClaudeEngine } from '../../engines/claude-engine.js'
import { BridgeTransport } from '../../sessions/bridge-transport.js'
import { claudeConfigDir } from '../../shared/constants.js'
import { buildSessionInstructions, initialToolsForBridgeEnv } from '../../shared/session-instructions.js'
import { _setTmuxForTesting } from '../../infra/tmux.js'
import * as hydraConfig from '../../infra/hydra-config.js'
import { _setHydraConfigForTesting, currentHydraConfig } from '../../infra/hydra-config.js'
import { operatorConfig } from './decision-fixtures.js'
import { agyStateDir, agyStateFile } from '../../engines/agy-session.js'
import { STATE_DIR } from '../../infra/config.js'
import { sessionTokenDir, spawnPromptDir } from '../../infra/launch-files.js'
import { LOCAL_HOST } from '../../shared/host-protocol.js'

const configDir = join(mkdtempSync(join(tmpdir(), 'hydra-agy-mcp-')), 'config')
const mcpConfig = join(configDir, 'mcp_config.json')
const hooksConfig = join(configDir, 'hooks.json')
mkdirSync(configDir, { recursive: true })

// The agy launch command, with tmux faked (a real agy needs a login and a model; this runs in CI).
async function launchCommand(prompt: string, extra: object = {}, tmuxExit = 0): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), 'hydra-agy-launch-'))
  const saved = { PATH: process.env.PATH, TMUX: process.env.TMUX }
  writeFileSync(join(dir, 'tmux'), `#!/bin/sh\nprintf '%s\\n' "$@" >> ${join(dir, 'args')}\nexit ${tmuxExit}\n`)
  chmodSync(join(dir, 'tmux'), 0o755)
  process.env.PATH = `${dir}:${saved.PATH}`
  delete process.env.TMUX
  try {
    await new AgyEngine({} as any, configDir).launch({ host: LOCAL_HOST, sessionId: 's1', tmuxName: 'agy-t', cwd: '/tmp/work', originalCwd: '/tmp/work', model: 'gemini-4-neon-high', prompt, ...extra })
    return existsSync(join(dir, 'args')) ? readFileSync(join(dir, 'args'), 'utf8') : ''
  } finally {
    process.env.PATH = saved.PATH
    if (saved.TMUX !== undefined) process.env.TMUX = saved.TMUX
    rmSync(dir, { recursive: true, force: true })
  }
}

// Guards: an agy session told nothing of the checklist where hydra draws it, or told of it where nothing does.
test('the launch asks for the checklist only where hydra draws the chats', async () => {
  expect(await launchCommand('hi')).not.toContain('HYDRA_PLAN')
  discord.drawsChats = true
  try { expect(await launchCommand('hi')).toContain('export HYDRA_PLAN=1') } finally { delete discord.drawsChats }
})

test('launch runs agy on the model, trusting only its folder, approving tools, with the prompt by file and the hydra tools registered', async () => {
  const cmd = await launchCommand('say hi')
  expect(cmd).toContain("--model 'gemini-4-neon-high'")
  expect(cmd).toContain(`--settings '${agySettings('/tmp/work', false)}'`)
  expect(cmd).toContain('--dangerously-skip-permissions')
  expect(cmd).toContain('-i "$_hydra_prompt"')
  expect(cmd).toContain('unset HYDRA_ROLE CLAUDE_CONFIG_DIR')
  expect(cmd).toContain('export DAEMON_SOCK=')
  expect(cmd).toContain(`export HYDRA_AGY_STATE='${agyStateFile('s1')}'`)
  expect(JSON.parse(readFileSync(hooksConfig, 'utf8')).hydra.Stop[0].command).toContain('/engines/agy-hook.ts')
  expect(cmd).not.toContain('say hi')
  expect(cmd).not.toContain('GEMINI_API_KEY')
  expect(JSON.parse(readFileSync(mcpConfig, 'utf8')).mcpServers.hydra.args[0]).toEndWith('/engines/codex-mcp-server.ts')
})

test('a launch tells its bridge decisions are on (HYDRA_DECISIONS), so its instructions follow the switch; off, it says nothing', async () => {
  try {
    expect(await launchCommand('hi')).not.toContain('HYDRA_DECISIONS')
    operatorConfig()
    expect(await launchCommand('hi')).toContain('export HYDRA_DECISIONS=1')
  } finally { _setHydraConfigForTesting(undefined) }
})

const plantClaude = () => {
  const claude = claudeConfigDir()
  mkdirSync(join(claude, 'skills', 'retro'), { recursive: true })
  writeFileSync(join(claude, 'skills', 'retro', 'SKILL.md'), 'retro')
  writeFileSync(join(claude, 'CLAUDE.md'), 'rules')
  writeFileSync(join(claude, '.claude.json'), JSON.stringify({ mcpServers: { linear: { type: 'http', url: 'https://mcp.linear.app/mcp' } } }))
  return claude
}
const dropCopies = () => {
  const config = JSON.parse(readFileSync(mcpConfig, 'utf8'))
  delete config.mcpServers.linear
  writeFileSync(mcpConfig, JSON.stringify(config))
}

test('with [agy] link_claude off, launch links nothing', async () => {
  plantClaude()
  await launchCommand('hi')
  expect(existsSync(join(configDir, 'skills'))).toBe(false)
  expect(existsSync(join(dirname(configDir), 'GEMINI.md'))).toBe(false)
  expect(existsSync(join(configDir, 'hydra-links.json'))).toBe(false)
  expect(JSON.parse(readFileSync(mcpConfig, 'utf8')).mcpServers.linear).toBeUndefined()
})

test('with [agy] link_claude on, launch links the Claude skills and CLAUDE.md beside the agy config it was given, not into the real home', async () => {
  const claude = plantClaude()
  _setHydraConfigForTesting({ ...currentHydraConfig(), agyLinkClaude: true })
  const made = [join(configDir, 'skills'), join(dirname(configDir), 'GEMINI.md'), join(configDir, 'hydra-links.json'), join(configDir, 'hydra-mcp-servers.json')]
  try {
    await launchCommand('hi')
    expect(readlinkSync(join(configDir, 'skills', 'retro'))).toBe(join(claude, 'skills', 'retro'))
    expect(readlinkSync(join(dirname(configDir), 'GEMINI.md'))).toBe(join(claude, 'CLAUDE.md'))
    expect(JSON.parse(readFileSync(join(configDir, 'hydra-links.json'), 'utf8'))).toEqual({ [join(configDir, 'skills', 'retro')]: join(claude, 'skills', 'retro'), [join(dirname(configDir), 'GEMINI.md')]: join(claude, 'CLAUDE.md') })
    expect(JSON.parse(readFileSync(mcpConfig, 'utf8')).mcpServers.linear).toEqual({ url: 'https://mcp.linear.app/mcp' })
  } finally {
    _setHydraConfigForTesting(undefined)
    for (const path of made) rmSync(path, { recursive: true, force: true })
    dropCopies()
  }
})

const linkedPaths = () => [join(configDir, 'skills'), join(dirname(configDir), 'GEMINI.md'), join(configDir, 'hydra-links.json'), join(configDir, 'hydra-mcp-servers.json')]
const launchWith = async (agyLinkClaude: boolean) => {
  _setHydraConfigForTesting({ ...currentHydraConfig(), agyLinkClaude })
  try { await launchCommand('hi') } finally { _setHydraConfigForTesting(undefined) }
}

test('with [agy] link_claude switched off after it was on, the next launch removes hydra\'s links', async () => {
  plantClaude()
  try {
    await launchWith(true)
    expect(existsSync(join(configDir, 'skills', 'retro'))).toBe(true)
    await launchWith(false)
    expect(existsSync(join(configDir, 'skills', 'retro'))).toBe(false)
    expect(existsSync(join(dirname(configDir), 'GEMINI.md'))).toBe(false)
    expect(JSON.parse(readFileSync(mcpConfig, 'utf8')).mcpServers.linear).toBeUndefined()
  } finally { for (const path of linkedPaths()) rmSync(path, { recursive: true, force: true }); dropCopies() }
})

test('while hydra.toml has not loaded, a launch neither links nor removes: the switch is unknown', async () => {
  const claude = plantClaude()
  const err = process.stderr.write
  try {
    await launchWith(true)
    writeFileSync(join(STATE_DIR, 'hydra.toml'), 'this is = = not toml')
    process.stderr.write = (() => true) as any
    hydraConfig.startHydraConfig({ alert: async () => true })
    expect(hydraConfig.hydraConfigLoadedOk()).toBe(false)
    await launchCommand('hi')
    expect(readlinkSync(join(configDir, 'skills', 'retro'))).toBe(join(claude, 'skills', 'retro'))
  } finally {
    hydraConfig.stopHydraConfig()
    process.stderr.write = err
    rmSync(join(STATE_DIR, 'hydra.toml'), { force: true })
    for (const path of linkedPaths()) rmSync(path, { recursive: true, force: true })
    dropCopies()
  }
})

test('the first prompt is hydra\'s reply rules, then the spawn prompt', async () => {
  const cmd = await launchCommand('say hi')
  const file = /cat '([^']+\.prompt)'/.exec(cmd)![1]
  expect(readFileSync(file, 'utf8')).toBe(`${buildSessionInstructions({ tools: initialToolsForBridgeEnv({ sessionType: 'thread_owner' }), platform: 'discord', engine: 'agy' })}\n\nsay hi`)
  expect(readFileSync(file, 'utf8')).not.toContain('decision tool')   // decisions are off here: the first prompt names no decision tool
})

test('the spawn env names the session, its thread and type, empty when unknown', async () => {
  const cmd = await launchCommand('hi', { threadId: 'th-own', sessionType: 'thread_owner' })
  expect(cmd).toContain("export HYDRA_SESSION_ID='s1'")
  expect(cmd).toContain("export HYDRA_THREAD_ID='th-own'")
  expect(cmd).toContain("export HYDRA_SESSION_TYPE='thread_owner'")
  expect(await launchCommand('hi')).toContain("export HYDRA_THREAD_ID=''")
})

test('the session token goes by file and is exported in the pane, never on the command line; a launch that fails leaves no prompt or token file', async () => {
  const cmd = await launchCommand('hi', { sessionToken: 'tok-secret' })
  expect(cmd).toContain('export HYDRA_SESSION_TOKEN')
  expect(cmd).not.toContain('tok-secret')
  const left = () => [...(existsSync(spawnPromptDir()) ? readdirSync(spawnPromptDir()) : []), ...(existsSync(sessionTokenDir()) ? readdirSync(sessionTokenDir()) : [])].filter(n => n.includes('agy-fail'))
  await expect(launchCommand('hi', { tmuxName: 'agy-fail', sessionToken: 'tok-secret' }, 1)).rejects.toThrow()
  expect(left()).toEqual([])
})

test('an API key file switches agy to its API-key mode, and only the file\'s path is on the command line', async () => {
  writeFileSync(AGY_API_KEY_FILE, 'AQ.secret-key', { mode: 0o600 })
  try {
    const cmd = await launchCommand('hi')
    expect(cmd).toContain(`--settings '${agySettings('/tmp/work', true)}'`)
    expect(cmd).toContain(`GEMINI_API_KEY=$(cat '${AGY_API_KEY_FILE}') && export GEMINI_API_KEY`)
    expect(cmd).not.toContain('AQ.secret-key')
  } finally { rmSync(AGY_API_KEY_FILE, { force: true }) }
})

test('a key file other users can read is refused before anything starts', async () => {
  writeFileSync(AGY_API_KEY_FILE, 'AQ.secret-key', { mode: 0o644 })
  chmodSync(AGY_API_KEY_FILE, 0o644)
  try { await expect(launchCommand('hi')).rejects.toThrow('chmod 600') } finally { rmSync(AGY_API_KEY_FILE, { force: true }) }
})

// delivery: a real tmux pane (the suite's private server) whose terminal is raw like a TUI's (`cat` in cooked mode drops a long paste), showing what arrives
const tmuxUp = Bun.spawnSync(['tmux', '-V']).exitCode === 0
const name = `agy-deliver-${process.pid}`
const info = { sessionId: 'deliver-1', tmuxName: name } as any
const engine = new AgyEngine(new ClaudeEngine(new BridgeTransport()), configDir, { landedWaitMs: 4_000, pollMs: 25 })
// For panes that intentionally never echo the pasted text, don't wait the full 8s production landing timeout.
const fastRejectEngine = new AgyEngine(new ClaudeEngine(new BridgeTransport()), configDir, { landedWaitMs: 250, pollMs: 25 })

beforeAll(() => { if (tmuxUp) Bun.spawnSync(['tmux', 'new-session', '-d', '-s', name, '-x', '200', '-y', '50', 'stty -icanon -echo min 1 time 0; cat']) })
afterAll(() => { if (tmuxUp) Bun.spawnSync(['tmux', 'kill-session', '-t', name]) })

test.skipIf(!tmuxUp)('a message with quotes, backticks, $vars, a blank line, an emoji and 400 lines is pasted whole, in order, and reported landed', async () => {
  const content = `a "quoted" 'single' \`tick\` $HOME {braces} 🙂\n\n    indented\n${('word '.repeat(15) + '\n').repeat(400)}END`
  const r = await engine.deliver(info, { type: 'notification', content, meta: { chat_id: '1', message_id: '9' } })
  expect(r).toEqual({ status: 'accepted', via: 'tmux-paste' })
  const pane = Bun.spawnSync(['tmux', 'capture-pane', '-p', '-S', '-', '-t', name]).stdout.toString()
  const trimmed = (t: string) => t.split('\n').map(l => l.trimEnd()).join('\n')   // the pane drops trailing spaces
  expect(trimmed(pane)).toContain(`<channel source="hydra" chat_id="1" message_id="9">\n${trimmed(content)}\n</channel>`)
  // nothing is left behind: no tmux paste buffer
  const buffers = Bun.spawnSync(['tmux', 'list-buffers', '-F', '#{buffer_name}']).stdout.toString().split('\n')
  expect(buffers.filter(b => b.startsWith('hydra-'))).toEqual([])
})

test.skipIf(!tmuxUp)('a message to a session still starting waits for agy\'s first event before it is pasted', async () => {
  const young = { sessionId: 'deliver-young', tmuxName: name, createdAt: Date.now() } as any
  const sent = engine.deliver(young, { type: 'notification', content: 'MARKER-young-start', meta: { chat_id: '1', message_id: '10' } })
  await Bun.sleep(150)
  expect(Bun.spawnSync(['tmux', 'capture-pane', '-p', '-t', name]).stdout.toString()).not.toContain('MARKER-young-start')
  mkdirSync(agyStateDir(), { recursive: true })
  writeFileSync(agyStateFile('deliver-young'), JSON.stringify({ conversationId: 'c', transcriptPath: '/none', live: 'idle', backgroundWork: false }))
  try { expect(await sent).toEqual({ status: 'accepted', via: 'tmux-paste' }) } finally { rmSync(agyStateFile('deliver-young'), { force: true }) }
})

test.skipIf(!tmuxUp)('a busy agy queues the message and draws only its first line, which counts as landed', async () => {
  const queued = `${name}-queued`
  Bun.spawnSync(['tmux', 'new-session', '-d', '-s', queued, '-x', '200', '-y', '50', `stty -icanon -echo; IFS= read -r line; printf '%s...\\n' "$line"; cat > /dev/null`])
  try {
    const r = await engine.deliver({ sessionId: 'deliver-queued', tmuxName: queued } as any, { type: 'notification', content: 'line one\nline two\nline three', meta: { chat_id: '1', message_id: '2', user: 'sam' } })
    expect(r).toEqual({ status: 'accepted', via: 'tmux-paste' })
  } finally { Bun.spawnSync(['tmux', 'kill-session', '-t', queued]) }
}, 20_000)

test.skipIf(!tmuxUp)('a message already shown on the screen is not taken as landed when its paste shows nothing new', async () => {
  const shown = `${name}-shown`
  Bun.spawnSync(['tmux', 'new-session', '-d', '-s', shown, '-x', '200', '-y', '50', `printf '<channel source="hydra">\\nhi\\n</channel>\\n'; stty -icanon -echo; cat > /dev/null`])
  try {
    for (let i = 0; i < 200 && !Bun.spawnSync(['tmux', 'capture-pane', '-p', '-t', shown]).stdout.toString().includes('</channel>'); i++) await Bun.sleep(10)
    const write = process.stderr.write.bind(process.stderr); let err = ''
    process.stderr.write = ((s: string) => { err += s; return true }) as any
    let r: Awaited<ReturnType<typeof fastRejectEngine.deliver>>
    try { r = await fastRejectEngine.deliver({ sessionId: 'deliver-7', tmuxName: shown } as any, { type: 'notification', content: 'hi' }) } finally { process.stderr.write = write }
    expect(r).toMatchObject({ status: 'rejected', retryable: false })
    expect(err).toMatch(new RegExp(`agy ${shown} paste not seen: agy=\\S+ head=\\d+ tail=\\d+ before=\\d+`))   // the rejection leaves counts in the log
    expect(err).not.toContain('</channel>')   // and no pane text
  } finally { Bun.spawnSync(['tmux', 'kill-session', '-t', shown]) }
}, 20_000)

// a terminal that asks for bracketed paste, like agy's TUI, and writes every byte it gets to a file as it arrives: returns that file
async function bytesTerminal(session: string): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), 'hydra-agy-bytes-'))
  const log = join(dir, 'bytes')
  const ready = join(dir, 'ready')
  writeFileSync(join(dir, 'tty.sh'), `printf '\\033[?2004h'; stty -icanon -echo min 1 time 0; exec python3 -c "import os; f = open('${log}', 'ab', 0); open('${ready}', 'w').close()\nwhile True: f.write(os.read(0, 4096))"`)
  Bun.spawnSync(['tmux', 'new-session', '-d', '-s', session, '-x', '200', '-y', '50', `sh ${join(dir, 'tty.sh')}`])
  for (let i = 0; i < 200 && !existsSync(ready); i++) await Bun.sleep(10)
  return log
}

test.skipIf(!tmuxUp)('the message arrives as one bracketed paste followed by one Enter, so its line breaks do not send it early', async () => {
  const bp = `${name}-bp`
  const log = await bytesTerminal(bp)
  try {
    const r = await fastRejectEngine.deliver({ sessionId: 'deliver-3', tmuxName: bp } as any, { type: 'notification', content: 'line one\nline two' })
    expect(r).toMatchObject({ status: 'rejected', retryable: false })   // this terminal shows nothing on its screen, so the landing is not seen
    expect(readFileSync(log, 'utf8')).toBe('\x1b[200~<channel source="hydra">\nline one\nline two\n</channel>\x1b[201~\n')
  } finally { Bun.spawnSync(['tmux', 'kill-session', '-t', bp]) }
}, 20_000)

test.skipIf(!tmuxUp)('a pane that does not exist is a rejection, not an acceptance', async () => {
  const dead = { sessionId: 'deliver-2', tmuxName: `${name}-gone` } as any
  const r = await engine.deliver(dead, { type: 'notification', content: 'hello' })
  expect(r.status).toBe('rejected')   // no such pane: the paste itself fails
})

test.skipIf(!tmuxUp)('two messages sent at once are pasted and sent one after the other, in order', async () => {
  const two = `${name}-two`
  const log = await bytesTerminal(two)
  try {
    const at = { sessionId: 'deliver-4', tmuxName: two } as any
    await Promise.all([fastRejectEngine.deliver(at, { type: 'notification', content: 'AAAA' }), fastRejectEngine.deliver(at, { type: 'notification', content: 'BBBB' })])
    expect(readFileSync(log, 'utf8')).toBe('\x1b[200~<channel source="hydra">\nAAAA\n</channel>\x1b[201~\n\x1b[200~<channel source="hydra">\nBBBB\n</channel>\x1b[201~\n')
  } finally { Bun.spawnSync(['tmux', 'kill-session', '-t', two]) }
}, 30_000)

test('an Enter that fails after the paste is a non-retryable rejection (the text is already in the input, and a caller retries an unknown)', async () => {
  const calls: string[] = []
  _setTmuxForTesting({ exec: ((_cmd: string, args: string[]) => { calls.push(args[0]); if (args[0] === 'send-keys') throw new Error('no server'); return '' }) as any })
  try {
    const r = await engine.deliver({ sessionId: 'deliver-5', tmuxName: 'x' } as any, { type: 'notification', content: 'hi' })
    expect(r).toMatchObject({ status: 'rejected', retryable: false })
    expect(calls).toEqual(['capture-pane', 'load-buffer', 'paste-buffer', 'send-keys'])
  } finally { _setTmuxForTesting() }
})

test('a message the paste cannot reach is a retryable rejection', async () => {
  _setTmuxForTesting({ exec: ((_cmd: string, args: string[]) => { if (args[0] === 'paste-buffer') throw new Error('no such pane'); return '' }) as any })
  try {
    const r = await engine.deliver({ sessionId: 'deliver-6', tmuxName: 'x' } as any, { type: 'notification', content: 'hi' })
    expect(r).toMatchObject({ status: 'rejected', retryable: true })
  } finally { _setTmuxForTesting() }
})

test('a relaunch of a session id starts with no word from the earlier agy', async () => {
  mkdirSync(agyStateDir(), { recursive: true })
  writeFileSync(agyStateFile('s1'), '{"conversationId":"old"}')
  await launchCommand('hi')
  expect(existsSync(agyStateFile('s1'))).toBe(false)
})

test('the turn reports agy\'s own word: working or idle, the answer once it is over, and nothing before agy has spoken', () => {
  const t = { sessionId: 'turn-1', tmuxName: 'agy-turn-1' } as any
  mkdirSync(agyStateDir(), { recursive: true })
  expect(engine.turn(t, 0)).toMatchObject({ confirmedComplete: false, live: null, workingSilenceLimitS: 600 })
  const transcriptPath = join(configDir, 'turn.jsonl')
  writeFileSync(transcriptPath, `{"type":"USER_INPUT","created_at":"2026-11-21T04:55:17Z"}\n{"type":"PLANNER_RESPONSE","created_at":"2026-11-21T04:55:20Z","content":"done"}\n`)
  const say = (live: string, backgroundWork = false) => writeFileSync(agyStateFile('turn-1'), JSON.stringify({ conversationId: 'c', transcriptPath, live, backgroundWork }))
  const since = Date.UTC(2026, 10, 21, 4, 55, 17)
  say('working')
  expect(engine.turn(t, since)).toMatchObject({ confirmedComplete: false, live: 'working' })
  // Guards: a chat left saying "on it" after a turn that died with no answer. The stop is the word of the state file, not of the transcript.
  expect(engine.turnEndedAt(t)).toBeUndefined()
  say('idle')
  const idle = engine.turn(t, since)
  expect(idle).toMatchObject({ confirmedComplete: true, live: 'idle' })
  expect(idle.answer()).toBe('done')
  expect(engine.turnEndedAt(t)).toBeGreaterThan(since)
  say('idle', true)
  expect(engine.turn(t, since)).toMatchObject({ confirmedComplete: false, live: 'idle', backgroundWork: true })
  expect(engine.usage({ ...t, sessionMetadata: { model: 'gemini-4-neon-high' } })).toEqual({ usedTokens: 0, contextWindow: 1_048_576, percent: 0 })
})

// Guards: a chat left "on it" after Interrupt, since agy runs no hook on Escape; and a turn that goes on, or a new one, read as over.
test('a turn Escape ended reads as idle from agy\'s transcript, and is no answer', () => {
  const t = { sessionId: 'turn-2', tmuxName: 'agy-turn-2' } as any
  mkdirSync(agyStateDir(), { recursive: true })
  const transcriptPath = join(configDir, 'canceled.jsonl')
  const steps = (...more: object[]) => writeFileSync(transcriptPath, [{ type: 'USER_INPUT', created_at: '2026-11-21T04:55:17Z' }, ...more].map(s => JSON.stringify(s)).join('\n'))
  const canceled = { type: 'PLANNER_RESPONSE', status: 'CANCELED', content: 'half an ans' }
  const hookSaid = (agoMs: number) => { writeFileSync(agyStateFile('turn-2'), JSON.stringify({ conversationId: 'c', transcriptPath, live: 'working', backgroundWork: false })); const at = new Date(Date.now() - agoMs); utimesSync(agyStateFile('turn-2'), at, at) }
  steps(canceled)
  hookSaid(60_000)
  expect(engine.turn(t, 0)).toMatchObject({ confirmedComplete: false, live: 'idle' })
  expect(engine.turnEndedAt(t)).toBe(statSync(transcriptPath).mtimeMs)
  hookSaid(-60_000)   // the model was called again after the canceled step
  expect(engine.turn(t, 0).live).toBe('working')
  hookSaid(60_000)
  steps(canceled, { type: 'USER_INPUT', created_at: '2026-11-21T04:56:00Z' })
  expect(engine.turn(t, 0).live).toBe('working')
  // A command still running in the background keeps the interrupted session busy; its own message ends that.
  const started = { type: 'GENERIC', status: 'RUNNING', content: 'Tool is running as a background task with task id: c/task-4\nTask Description: tests' }
  steps(started, canceled)
  expect(engine.turn(t, 0)).toMatchObject({ live: 'idle', backgroundWork: true })
  const said = (content: string) => ({ type: 'SYSTEM_MESSAGE', content })
  // Guards: a task reporting after the Escape read as the turn going on.
  steps(started, canceled, said('Task id "c/task-4" finished with result:'))
  expect(engine.turn(t, 0).live).toBe('idle')
  const launched = { type: 'GENERIC', status: 'DONE', content: 'Created At: a\nCompleted At: b\nCreated the following subagent:\n{\n  "conversationId":  "sub-1"\n}' }
  steps(launched, canceled)
  expect(engine.turn(t, 0).backgroundWork).toBe(true)
  steps(launched, said('sender=sub-1 priority=high content=done'), canceled)
  expect(engine.turn(t, 0).backgroundWork).toBeUndefined()
  // agy writes the time header twice on some launches, and can start several subagents in one.
  const two = { ...launched, content: 'Created At: a\nCompleted At: b\nCreated At: a\nCompleted At: b\nCreated the following subagents:\n{"conversationId": "sub-1"}\n{"conversationId": "sub-2"}' }
  steps(two, said('sender=sub-1 content=done'), said('sender=sub-20 content=done'), canceled)
  expect(engine.turn(t, 0).backgroundWork).toBe(true)
  steps({ ...launched, content: `the log says:\n${launched.content}` }, canceled)   // only quoted
  expect(engine.turn(t, 0).backgroundWork).toBeUndefined()
  // A start further back than the first read of the transcript.
  steps(started, { type: 'GENERIC', content: 'x'.repeat(300 * 1024) }, canceled)
  expect(engine.turn(t, 0).backgroundWork).toBe(true)
  // An older restart line, a start step itself and a tool's output end nothing.
  steps(said('background tasks have been stopped due to server restart'), started, { type: 'GENERIC', content: 'Task id "c/task-4" finished' }, canceled)
  expect(engine.turn(t, 0).backgroundWork).toBe(true)
  steps(started, said('sender=c/task-4 content=Background command is still running after 90s'), said('Task id "c/task-40" finished with result:'), canceled)
  expect(engine.turn(t, 0).backgroundWork).toBe(true)
  for (const end of ['Task id "c/task-4" finished with result:', 'Task id "c/task-4" was canceled with result:', 'sender=system [Notice] All your background tasks have been stopped due to server restart.']) {
    steps(started, said(end), canceled)
    expect(engine.turn(t, 0).backgroundWork).toBeUndefined()
  }
  steps({ ...started, status: 'DONE' }, canceled)   // a tool's output that only quotes the words
  expect(engine.turn(t, 0).backgroundWork).toBeUndefined()
})

test('a resume continues the dead session\'s conversation, found in the dead session\'s record', async () => {
  mkdirSync(agyStateDir(), { recursive: true })
  writeFileSync(agyStateFile('dead-1'), '{"conversationId":"conv-dead","transcriptPath":"/t","live":"idle","backgroundWork":false}')
  const cmd = await launchCommand('hello', { continuation: { kind: 'resume-session', fromSessionId: 'dead-1' } })
  expect(cmd).toContain("--conversation 'conv-dead'")
  expect(await launchCommand('hello')).not.toContain('--conversation')
})

test('a resume with no conversation on record fails before agy starts, so the caller falls back to a fresh session', async () => {
  rmSync(agyStateFile('gone-1'), { force: true })
  await expect(launchCommand('hello', { continuation: { kind: 'resume-session', fromSessionId: 'gone-1' } })).rejects.toThrow('has no conversation to resume')
})

test('recoveryPlan resumes the dead session by id, is generic (boot recovery and `recover` take it), and cannot fork', () => {
  const e = new AgyEngine({} as any, configDir)
  expect(e.recoveryPlan({ tmuxName: 't', sessionId: 'dead-1' })).toEqual({ generic: true, resume: { kind: 'at-launch', resumeSession: { fromSessionId: 'dead-1' } }, fork: null })
  expect(e.recoveryPlan({ tmuxName: 't' })).toEqual({ generic: true, resume: null, fork: null })
})

test('agy reads connected only while its host answers alive: a hung tmux is unreachable, not connected', () => {
  const engine = new AgyEngine({ liveness: () => 'unreachable' } as unknown as ClaudeEngine)
  expect(engine.isConnected({} as never)).toBe(false)
})

// Guards: a helium session silently running another model, which agy does with its login id once there is a key.
test('helium is asked for by the name agy knows in each mode, on a spawn', async () => {
  const helium = () => launchCommand('hi', { model: 'gemini-helium-high' })
  expect(await helium()).toContain("--model 'gemini-helium-high'")
  writeFileSync(AGY_API_KEY_FILE, 'AQ.secret-key', { mode: 0o600 })
  try { expect(await helium()).toContain("--model 'gemini-api://gemini-helium' --effort high") } finally { rmSync(AGY_API_KEY_FILE, { force: true }) }
})
